import { stripAdsFromFeedData, stripServiceTrackingParams, trimBrowseOrSearchPayload } from '../payload-trimmer.js';
import { isJsonContentType, makeBytesResponse, makeJsonResponse, setBounded } from '../dom-helpers.js';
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

  function invalidateLikedFeedCache() {
    for (const k of rt.hiC.keys()) {
      if (k.startsWith('browse:VLLL') || k.startsWith('browse:FEplaylist_aggregation')) {
        rt.hiC.delete(k);
      }
    }
    for (const k of rt.brC.keys()) {
      if (k === 'VLLL' || k.startsWith('VLLL::') || k === 'FEplaylist_aggregation' || k.startsWith('FEplaylist_aggregation::')) {
        rt.brC.delete(k);
      }
    }
    for (const k of rt.brF.keys()) {
      if (k === 'VLLL' || k.startsWith('VLLL::') || k === 'FEplaylist_aggregation' || k.startsWith('FEplaylist_aggregation::')) {
        rt.brF.delete(k);
      }
    }
  }

  function invalidateHistoryFeedCache() {
    for (const k of rt.hiC.keys()) {
      if (k.startsWith('browse:FEhistory')) {
        rt.hiC.delete(k);
      }
    }
    for (const k of rt.brC.keys()) {
      if (k === 'FEhistory' || k.startsWith('FEhistory::')) {
        rt.brC.delete(k);
      }
    }
    for (const k of rt.brF.keys()) {
      if (k === 'FEhistory' || k.startsWith('FEhistory::')) {
        rt.brF.delete(k);
      }
    }
  }

  function recordHistoryTextEntry(histKey, rec) {
    if (!histKey || !rec || typeof rec.bodyText !== 'string') return;
    if (!config.enabled || !config.warpBrowsePrefetch) return;
    if (rec.bodyText.length === 0 || rec.bodyText.length > 2_097_152) return;
    const ct = rec.contentType || 'application/json';
    if (!isJsonContentType(ct)) return;
    setBounded(
      rt.hiC,
      histKey,
      {
        bodyText: rec.bodyText,
        status: rec.status || 200,
        statusText: rec.statusText || 'OK',
        contentType: ct,
        expiresAt: Date.now() + getHistoryTtl(histKey),
      },
      6
    );
  }

  function recordHistoryEntry(histKey, res) {
    if (!histKey || !res || res.status !== 200 || typeof res.clone !== 'function') return;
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
        const bytes = new Uint8Array(buf);
        setBounded(
          rt.hiC,
          histKey,
          {
            bytes,
            status: 200,
            statusText: res.statusText || 'OK',
            contentType: ct,
            expiresAt: Date.now() + getHistoryTtl(histKey),
          },
          6
        );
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

  function tapHistoryResponse(res, histKey) {
    if (!res || res.status !== 200) return res;
    if (config.enabled && config.trimWatchPayload && isJsonResponse(res)) {
      if (ctx.hasJsonParseHook) {
        const trimFn =
          typeof ctx.onFeedParsed === 'function'
            ? ctx.onFeedParsed
            : (obj) => {
                const r = stripAdsFromFeedData(obj, config);
                const stp = stripServiceTrackingParams(obj) ? 1 : 0;
                const total = (r.trimmedItems || 0) + stp;
                if (total > 0) stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + total;
              };
        wrapResponseJsonTrim(res, trimFn);
        if (histKey) recordHistoryEntry(histKey, res);
        return res;
      }
      if (typeof res.text === 'function' && typeof win.Response === 'function') {
        const startGen = rt.bGen;
        return res.text().then((rawText) => {
          const { text: bodyText, trimmedItems } = trimBrowseOrSearchPayload(rawText, config);
          if (trimmedItems > 0) {
            stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + trimmedItems;
          }
          if (histKey && rt.bGen === startGen) {
            recordHistoryTextEntry(histKey, makeTextRecord(res, bodyText, getHistoryTtl(histKey)));
          }
          return makeJsonResponse(win, makeTextRecord(res, bodyText, 0));
        });
      }
    }
    if (histKey) {
      recordHistoryEntry(histKey, res);
    }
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
        if (typeof res.text === 'function') {
          return res.text().then((rawText) => {
            if (!config.enabled || !config.warpBrowsePrefetch || rt.bGen !== startGen) return;
            const { text: bodyText, trimmedItems } = trimBrowseOrSearchPayload(rawText, config);
            if (trimmedItems > 0) {
              stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + trimmedItems;
            }
            recordHistoryTextEntry(histKey, makeTextRecord(res, bodyText, getHistoryTtl(histKey)));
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
    invFeed: invalidateHistoryFeedCache,
    invLikedOnly: invalidateLikedFeedCache,
    tap: tapHistoryResponse,
    lookup: lookupHistoryCache,
    reval: revalidateHistoryCacheEntry,
    recText: recordHistoryTextEntry,
  };
}
