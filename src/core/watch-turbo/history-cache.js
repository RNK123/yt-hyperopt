import { stripAdsFromFeedData, stripServiceTrackingParams, trimBrowseOrSearchPayload } from '../payload-trimmer.js';
import { isFn, isJsonContentType, isObj, isStr, makeBytesResponse, makeJsonResponse, setBounded } from '../dom-helpers.js';
import { getFreshCache, isJsonResponse, makeTextRecord } from './body-utils.js';

export function createHistoryCache(ctx, rt) {
  const { win, config, stats } = ctx;
  const historyRevalidating = new Set();

  function getHistoryTtl(histKey) {
    if (typeof histKey === 'string') {
      if (histKey.startsWith('browse:FEwhat_to_watch::')) return 300_000;
      if (histKey.startsWith('browse:FEsubscriptions::')) return 120_000;
    }
    return 45_000;
  }

  function invalidateBrowseIds(ids) {
    for (const k of rt.hiC.keys()) {
      if (ids.some((id) => k.startsWith(`browse:${id}`))) rt.hiC.delete(k);
    }
    for (const m of [rt.brC, rt.brF]) {
      for (const k of m.keys()) {
        if (ids.some((id) => k === id || k.startsWith(`${id}::`))) m.delete(k);
      }
    }
  }

  function storeHistory(histKey, rec) {
    setBounded(rt.hiC, histKey, { ...rec, expiresAt: Date.now() + getHistoryTtl(histKey) }, 6);
  }

  function recordHistoryTextEntry(histKey, rec) {
    if (!histKey || !isStr(rec?.bodyText) || !config.enabled || !config.warpBrowsePrefetch) return;
    if (rec.bodyText.length === 0 || rec.bodyText.length > 2_097_152) return;
    const ct = rec.contentType || 'application/json';
    if (!isJsonContentType(ct)) return;
    storeHistory(histKey, {
      bodyText: rec.bodyText,
      status: rec.status || 200,
      statusText: rec.statusText || 'OK',
      contentType: ct,
    });
  }

  function recordHistoryEntry(histKey, res) {
    if (!histKey || res?.status !== 200 || !isFn(res.clone)) return;
    if (!config.enabled || !config.warpBrowsePrefetch) return;
    const ct = res.headers?.get?.('Content-Type') || 'application/json';
    if (!isJsonContentType(ct)) return;
    const cl = Number(res.headers?.get?.('Content-Length'));
    if (Number.isFinite(cl) && cl > 2_097_152) return;
    const startGen = rt.bGen;
    let cloned;
    try {
      cloned = res.clone();
    } catch {
      return;
    }
    cloned
      .arrayBuffer()
      .then((buf) => {
        if (!config.enabled || !config.warpBrowsePrefetch || rt.bGen !== startGen) return;
        if (!buf || buf.byteLength === 0 || buf.byteLength > 2_097_152) return;
        storeHistory(histKey, {
          bytes: new Uint8Array(buf),
          status: 200,
          statusText: res.statusText || 'OK',
          contentType: ct,
        });
      })
      .catch(() => {});
  }

  function wrapResponseJsonTrim(res, trimFn) {
    if (!res || typeof res.json !== 'function' || typeof trimFn !== 'function') return res;
    const origJson = res.json.bind(res);
    try {
      res.json = function hyperTrimmedJson() {
        return origJson().then((obj) => {
          if (obj && typeof obj === 'object') trimFn(obj);
          return obj;
        });
      };
    } catch {
      // Ignore non-writable response.json
    }
    return res;
  }

  function trimAndCount(rawText) {
    const { text, trimmedItems } = trimBrowseOrSearchPayload(rawText, config);
    if (trimmedItems > 0) stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + trimmedItems;
    return text;
  }

  function tapHistoryResponse(res, histKey) {
    if (!res || res.status !== 200) return res;
    if (config.enabled && config.trimWatchPayload && isJsonResponse(res)) {
      if (ctx.hasJsonParseHook) {
        const trimFn = isFn(ctx.onFeedParsed)
          ? ctx.onFeedParsed
          : (obj) => {
              const r = stripAdsFromFeedData(obj, config);
              const total = (r.trimmedItems || 0) + (stripServiceTrackingParams(obj) ? 1 : 0);
              if (total > 0) stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + total;
            };
        wrapResponseJsonTrim(res, trimFn);
        if (histKey) recordHistoryEntry(histKey, res);
        return res;
      }
      if (isFn(res.text) && isFn(win.Response)) {
        const startGen = rt.bGen;
        return res.text().then((rawText) => {
          const bodyText = trimAndCount(rawText);
          if (histKey && rt.bGen === startGen) {
            recordHistoryTextEntry(histKey, makeTextRecord(res, bodyText, getHistoryTtl(histKey)));
          }
          return makeJsonResponse(win, makeTextRecord(res, bodyText, 0));
        });
      }
    }
    if (histKey) recordHistoryEntry(histKey, res);
    return res;
  }

  function lookupHistoryCache(histKey) {
    if (!histKey) return null;
    const rec = getFreshCache(rt.hiC, histKey);
    if (!rec) return null;
    const response =
      typeof rec.bodyText === 'string'
        ? makeJsonResponse(win, rec)
        : makeBytesResponse(win, rec);
    return { response, rec, isPopstate: Date.now() < rt.popUntil };
  }

  function revalidateHistoryCacheEntry(histKey, input, init, baseFetch, thisArg) {
    if (!histKey || historyRevalidating.has(histKey)) return;
    if (!config.enabled || !config.warpBrowsePrefetch) return;
    if (win.navigator?.connection?.saveData === true) return;
    let bgInput = input;
    if (typeof input !== 'string' && typeof input?.clone === 'function') {
      try {
        bgInput = input.clone();
      } catch {
        return;
      }
    }
    const bgInit = init && typeof init === 'object' ? { ...init, priority: 'low' } : { priority: 'low' };
    delete bgInit.signal;
    const startGen = rt.bGen;
    historyRevalidating.add(histKey);
    Promise.resolve(baseFetch.call(thisArg, bgInput, bgInit))
      .then((res) => {
        if (!res || res.status !== 200 || !isJsonResponse(res)) return;
        if (isFn(res.text)) {
          return res.text().then((rawText) => {
            if (!config.enabled || !config.warpBrowsePrefetch || rt.bGen !== startGen) return;
            recordHistoryTextEntry(histKey, makeTextRecord(res, trimAndCount(rawText), getHistoryTtl(histKey)));
          });
        }
        recordHistoryEntry(histKey, res);
      })
      .catch(() => {})
      .finally(() => {
        historyRevalidating.delete(histKey);
      });
  }

  return {
    invFeed: () => invalidateBrowseIds(['FEhistory']),
    invLikedOnly: () => invalidateBrowseIds(['VLLL', 'FEplaylist_aggregation']),
    tap: tapHistoryResponse,
    lookup: lookupHistoryCache,
    reval: revalidateHistoryCacheEntry,
    recText: recordHistoryTextEntry,
  };
}
