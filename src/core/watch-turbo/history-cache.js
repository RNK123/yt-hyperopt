import { stripAdsFromFeedData, trimBrowseOrSearchPayload } from '../payload-trimmer.js';
import { isFn, isJsonContentType, isObj, isStr, makeBytesResponse, makeJsonResponse, setBounded } from '../dom-helpers.js';
import { wtCancelRecordPreparse } from './constants.js';
import { getFreshCache, isJsonResponse, makeTextRecord, wtTrimPayloadAndCount } from './body-utils.js';

export function createHistoryCache(ctx, rt) {
  const { win, doc, config, stats } = ctx;
  const trimmedFeeds = ctx.trimmedFeedObjs || (ctx.trimmedFeedObjs = new WeakSet());

  function getHistoryTtl(histKey) {
    if (isStr(histKey)) {
      if (histKey.startsWith('browse:FEwhat_to_watch::')) return 300_000;
      if (histKey.startsWith('browse:FEsubscriptions::')) return 120_000;
      if (histKey.startsWith('browse:UC') || histKey.startsWith('browse:VL')) return 60_000;
    }
    return 45_000;
  }

  function invalidateBrowseIds(ids) {
    for (const [k, rec] of rt.hiC.entries()) {
      if (ids.some((id) => k.startsWith(`browse:${id}`))) {
        wtCancelRecordPreparse(rec);
        rt.hiC.delete(k);
      }
    }
    for (const m of [rt.brC, rt.brF]) {
      for (const [k, rec] of m.entries()) {
        if (ids.some((id) => k === id || k.startsWith(`${id}::`))) {
          if (m === rt.brC) wtCancelRecordPreparse(rec);
          m.delete(k);
        }
      }
    }
  }

  function storeHistory(histKey, rec) {
    const now = Date.now();
    if (rt.hiC.has(histKey)) {
      wtCancelRecordPreparse(rt.hiC.get(histKey));
      rt.hiC.delete(histKey);
    } else if (rt.hiC.size >= 6) {
      const oldestKey = rt.hiC.keys().next().value;
      wtCancelRecordPreparse(rt.hiC.get(oldestKey));
      rt.hiC.delete(oldestKey);
    }
    setBounded(rt.hiC, histKey, { ...rec, storedAt: now, expiresAt: now + getHistoryTtl(histKey) }, 6);
  }

  function recordHistoryTextEntry(histKey, rec) {
    if (!histKey || !rec || !config.enabled || !config.warpBrowsePrefetch) return;
    const ct = rec.contentType || 'application/json';
    if (!isJsonContentType(ct)) return;
    if (rec.bytes && rec.bytes.byteLength > 0 && rec.bytes.byteLength <= 1_048_576) {
      storeHistory(histKey, {
        bytes: rec.bytes,
        status: rec.status || 200,
        statusText: rec.statusText || 'OK',
        contentType: ct,
      });
      return;
    }
    if (!isStr(rec.bodyText) || rec.bodyText.length === 0 || rec.bodyText.length > 1_048_576) return;
    storeHistory(histKey, {
      bodyText: rec.bodyText,
      status: rec.status || 200,
      statusText: rec.statusText || 'OK',
      contentType: ct,
    });
  }

  function shouldCloneForHistory(histKey) {
    if (!isStr(histKey)) return false;
    if (histKey.startsWith('browse:FEwhat_to_watch::')) {
      const hr = rt.homeRec;
      if (hr && hr.expiresAt > Date.now() && histKey === `browse:FEwhat_to_watch::${rt.homeWarmedAuth || ''}`) {
        return false;
      }
      return true;
    }
    return (
      histKey.startsWith('browse:FEsubscriptions::') ||
      histKey.startsWith('browse:UC') ||
      (histKey.startsWith('browse:VL') && !histKey.startsWith('browse:VLLL::')) ||
      histKey.startsWith('search:')
    );
  }

  function recordHistoryEntry(histKey, res) {
    if (!histKey || res?.status !== 200 || !isFn(res.clone)) return;
    if (!config.enabled || !config.warpBrowsePrefetch) return;
    if (!shouldCloneForHistory(histKey)) return;
    if (doc?.hidden === true || rt.isVideoLoading?.()) return;
    const existing = rt.hiC.get(histKey);
    const now = Date.now();
    if (existing && existing.expiresAt > now && existing.storedAt && now - existing.storedAt < 15_000) {
      return;
    }
    const ct = res.headers?.get?.('Content-Type') || 'application/json';
    if (!isJsonContentType(ct)) return;
    const cl = Number(res.headers?.get?.('Content-Length'));
    if (Number.isFinite(cl) && cl > 1_048_576) return;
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
        if (!buf || buf.byteLength === 0 || buf.byteLength > 1_048_576) return;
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
    if (!res || !isFn(res.json) || !isFn(trimFn)) return res;
    const origJson = res.json.bind(res);
    try {
      res.json = function hyperTrimmedJson() {
        return origJson().then((obj) => {
          if (isObj(obj)) trimFn(obj);
          return obj;
        });
      };
    } catch {
      // Ignore non-writable response.json
    }
    return res;
  }

  function trimFeedObjOnce(obj) {
    if (!isObj(obj) || trimmedFeeds.has(obj)) return;
    trimmedFeeds.add(obj);
    if (isFn(ctx.onFeedParsed)) {
      ctx.onFeedParsed(obj);
      return;
    }
    const r = stripAdsFromFeedData(obj, config);
    if (r.trimmedItems > 0) stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + r.trimmedItems;
  }

  function tapHistoryResponse(res, histKey) {
    if (!res || res.status !== 200) return res;
    if (config.enabled && config.trimWatchPayload && isJsonResponse(res)) {
      if (ctx.hasJsonParseHook) {
        wrapResponseJsonTrim(res, trimFeedObjOnce);
        if (histKey) recordHistoryEntry(histKey, res);
        return res;
      }
      if (isFn(res.text) && isFn(win.Response)) {
        const startGen = rt.bGen;
        return res.text().then((rawText) => {
          const { text: bodyText, trimmedItems } = wtTrimPayloadAndCount(trimBrowseOrSearchPayload, rawText, config, stats);
          if (histKey && rt.bGen === startGen) {
            recordHistoryTextEntry(histKey, makeTextRecord(res, bodyText, getHistoryTtl(histKey)));
          }
          const outRes = makeJsonResponse(win, makeTextRecord(res, bodyText, 0));
          return trimmedItems === 0 ? wrapResponseJsonTrim(outRes, trimFeedObjOnce) : outRes;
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
      isStr(rec.bodyText)
        ? makeJsonResponse(win, rec)
        : makeBytesResponse(win, rec);
    return { response, rec, isPopstate: Date.now() < rt.popUntil };
  }

  return {
    invFeed: () => invalidateBrowseIds(['FEhistory']),
    invLikedOnly: () => invalidateBrowseIds(['VLLL', 'FEplaylist_aggregation']),
    tap: tapHistoryResponse,
    lookup: lookupHistoryCache,
    recText: recordHistoryTextEntry,
  };
}
