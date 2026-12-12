import { stripAdsFromFeedData, trimBrowseOrSearchPayload } from '../payload-trimmer.js';
import { isFn, isObj, makeJsonResponse } from '../dom-helpers.js';
import { wtCancelRecordPreparse } from './constants.js';
import { isJsonResponse, makeTextRecord, wtTrimPayloadAndCount } from './body-utils.js';

export function createHistoryCache(ctx, rt) {
  const { win, config, stats } = ctx;
  const trimmedFeeds = ctx.trimmedFeedObjs || (ctx.trimmedFeedObjs = new WeakSet());

  function invalidateBrowseIds(ids) {
    for (const m of [rt.brC, rt.brF]) {
      if (!m || m.size === 0) continue;
      for (const [k, rec] of m.entries()) {
        if (ids.some((id) => k === id || k.startsWith(`${id}::`))) {
          if (m === rt.brC) wtCancelRecordPreparse(rec);
          m.delete(k);
        }
      }
    }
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

  function tapHistoryResponse(res) {
    if (!res || res.status !== 200) return res;
    if (config.enabled && config.trimWatchPayload && isJsonResponse(res)) {
      if (ctx.hasJsonParseHook) {
        return wrapResponseJsonTrim(res, trimFeedObjOnce);
      }
      if (isFn(res.text) && isFn(win.Response)) {
        return res.text().then((rawText) => {
          const { text: bodyText, trimmedItems } = wtTrimPayloadAndCount(trimBrowseOrSearchPayload, rawText, config, stats);
          const outRes = makeJsonResponse(win, makeTextRecord(res, bodyText, 0));
          return trimmedItems === 0 ? wrapResponseJsonTrim(outRes, trimFeedObjOnce) : outRes;
        });
      }
    }
    return res;
  }

  return {
    invFeed: () => invalidateBrowseIds(['FEhistory']),
    invLikedOnly: () => invalidateBrowseIds(['VLLL', 'FEplaylist_aggregation']),
    tap: tapHistoryResponse,
    lookup: () => null,
    recText() {},
  };
}
