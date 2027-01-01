import { isFn, isObj, isStr, makeAbortError } from '../dom-helpers.js';
import { getBrowseCacheKey, wt2ReadJsonStr, wtIsHomeOrSubsPath, wtMakeFastCachedResponse } from './constants.js';
import {
  canInspectOpaqueBody,
  getFreshCache,
  getRequestSignal,
  hasEmptyBody,
  hasUninspectableInitBody,
  parseInitJsonBody,
  readRequestBodyJson,
  wtHasFreshExplicitBrowseHist,
  wtCancelBodySafe,
  wtWaitFlightWithTimeoutAndAbort,
} from './body-utils.js';
import { hasFreshHomeRec } from './predictive-browse.js';

const WT_BROWSE_EXCLUDE_RE = /"(?:continuation|params|subscriptionSettingsState)"/;

export function createBrowseSearchHandlers(ctx, rt, hist) {
  const { win, config, stats } = ctx;
  const toBrowseResp = (rec) => wtMakeFastCachedResponse(win, rec);

  function extractBrowseIdFromBody(parsed) {
    if (!isObj(parsed)) return null;
    rt.capCtx(parsed);
    if (parsed.browseId === 'FEsubscriptions') {
      rt.cap.subsSettingsState = isStr(parsed.subscriptionSettingsState)
        ? parsed.subscriptionSettingsState
        : null;
    }
    if (parsed.continuation) return null;
    return getBrowseCacheKey(parsed.browseId, parsed.params);
  }

  function resolveBrowseId(input, init) {
    if (init && isStr(init.body)) {
      const parsed = parseInitJsonBody(init);
      return parsed ? extractBrowseIdFromBody(parsed) : null;
    }
    if (hasEmptyBody(input, init) || hasUninspectableInitBody(init)) return null;
    if (rt.navB) {
      const nav = rt.navB;
      rt.navB = null;
      if (Date.now() - nav.ts < 1500) {
        return nav.key;
      }
    }
    return null;
  }

  function lookupBrowseCacheOrInFlight(browseId, baseFetch, thisArg, args, histKey = null, preAuthKey = null) {
    const reqSignal = getRequestSignal(args[0], args[1]);
    if (!browseId) {
      return baseFetch.apply(thisArg, args);
    }
    if (reqSignal?.aborted) {
      return Promise.reject(makeAbortError(win));
    }

    const authKey = preAuthKey !== null ? preAuthKey : rt.authKey();
    if (browseId === 'FEwhat_to_watch' && hasFreshHomeRec(rt, authKey)) {
      const homeRec = rt.homeRec;
      rt.homeRec = null;
      rt.brC.delete(browseId);
      rt.navB = null;
      stats.browseHits += 1;
      if (histKey) hist.recText(histKey, homeRec);
      return Promise.resolve(toBrowseResp(homeRec));
    }

    const cached = rt.brC.size > 0 ? getFreshCache(rt.brC, browseId) : null;
    if (cached) {
      rt.brC.delete(browseId);
      if (browseId === 'FEwhat_to_watch') rt.homeRec = null;
      rt.navB = null;
      stats.browseHits += 1;
      if (histKey) hist.recText(histKey, cached);
      return Promise.resolve(toBrowseResp(cached));
    }

    if (rt.brF.size > 0 && rt.brF.has(browseId)) {
      const flight = rt.brF.get(browseId);
      rt.brF.delete(browseId);
      const p = isFn(flight?.then) ? flight : flight?.promise;
      if (flight && !isFn(flight.then)) flight.claimed = true;
      if (!p) {
        return histKey
          ? baseFetch.apply(thisArg, args).then((res) => hist.tap(res, histKey))
          : baseFetch.apply(thisArg, args);
      }
      let fellBack = false;
      const fallbackOnce = () => {
        if (fellBack) return Promise.reject(makeAbortError(win));
        fellBack = true;
        if (histKey) {
          return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, histKey));
        }
        return baseFetch.apply(thisArg, args);
      };
      return wtWaitFlightWithTimeoutAndAbort(p, reqSignal, flight?.abortController, 5000).then(
        (rec) => {
          if (reqSignal?.aborted) {
            wtCancelBodySafe(rec?.rawRes);
            return Promise.reject(makeAbortError(win));
          }
          if (rec) {
            rt.brC.delete(browseId);
            if (browseId === 'FEwhat_to_watch') rt.homeRec = null;
            rt.navB = null;
            stats.browseHits += 1;
            if (rec.rawRes) {
              return hist.tap(rec.rawRes, histKey);
            }
            if (histKey) hist.recText(histKey, rec);
            return toBrowseResp(rec);
          }
          if (histKey) {
            return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, histKey));
          }
          return baseFetch.apply(thisArg, args);
        },
        (err) => {
          if (reqSignal?.aborted) {
            return Promise.reject(makeAbortError(win));
          }
          return fallbackOnce();
        }
      );
    }

    if (histKey) {
      return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, histKey));
    }
    return baseFetch.apply(thisArg, args);
  }

  function serveOrLookupBrowse(browseId, baseFetch, thisArg, args) {
    if (!browseId) {
      return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, null));
    }
    const curPath = win.location?.pathname || '';
    const nowTs = Date.now();
    const isPopstate = rt.popUntil > 0 && nowTs < rt.popUntil;
    const isCrossRouteNav = Boolean(rt.navB && rt.navB.key === browseId && rt.navB.fromCrossRoute && nowTs - rt.navB.ts < 2500);
    const authKey = rt.authKey();
    if (!isPopstate && !isCrossRouteNav && wtIsHomeOrSubsPath(browseId, curPath)) {
      if (browseId === 'FEwhat_to_watch') rt.homeRec = null;
      // Claim an in-flight OR freshly completed (<=2500ms) pointerdown/hover prefetch
      // (e.g. Watch->Home where pushState updates pathname to '/' before fetch('/browse')),
      // while still invalidating stale completed cache entries on genuine '/' self-refresh.
      const cachedRec = rt.brC.size > 0 ? rt.brC.get(browseId) : null;
      const hasFreshPrefetch = Boolean(cachedRec && nowTs - (cachedRec.ts || 0) <= 2500);
      if (!(rt.brF.size > 0 && rt.brF.has(browseId)) && !hasFreshPrefetch) {
        if (rt.brC.size > 0) rt.brC.delete(browseId);
        return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, null));
      }
    }
    return lookupBrowseCacheOrInFlight(browseId, baseFetch, thisArg, args, null, authKey);
  }

  function handleBrowseFetch(input, init, urlStr, baseFetch, thisArg, args) {
    rt.cap.browseUrl = urlStr;
    if (!config.warpBrowsePrefetch) {
      return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, null));
    }
    if (init && isStr(init.body)) {
      const body = init.body;
      if (rt.cap.context && !WT_BROWSE_EXCLUDE_RE.test(body)) {
        const browseId = wt2ReadJsonStr(body, '"browseId"');
        if (browseId) {
          if (browseId === 'FEsubscriptions') rt.cap.subsSettingsState = null;
          return serveOrLookupBrowse(browseId, baseFetch, thisArg, args);
        }
      }
      const parsed = parseInitJsonBody(init);
      const browseId = parsed ? extractBrowseIdFromBody(parsed) : null;
      return serveOrLookupBrowse(browseId, baseFetch, thisArg, args);
    }
    if (hasEmptyBody(input, init) || hasUninspectableInitBody(init)) {
      return baseFetch.apply(thisArg, args);
    }
    const now = Date.now();
    const hasHiC = rt.hiC.size > 0;
    const canUseHist = hasHiC && now < rt.popUntil;
    const freshNavB = rt.navB && now - rt.navB.ts < 1500 ? rt.navB : null;
    const authKey = rt.authKey();
    const canUseHomeRec = Boolean((freshNavB || now < rt.popUntil) && hasFreshHomeRec(rt, authKey));
    if ((rt.brC.size > 0 || rt.brF.size > 0 || canUseHist || canUseHomeRec) && canInspectOpaqueBody(input, init)) {
      const navHistKey = hasHiC && freshNavB?.key ? `browse:${freshNavB.key}::${authKey}` : null;
      if (
        freshNavB &&
        freshNavB.key &&
        (getFreshCache(rt.brC, freshNavB.key) ||
          rt.brF.has(freshNavB.key) ||
          (freshNavB.key === 'FEwhat_to_watch' && hasFreshHomeRec(rt, authKey)) ||
          (canUseHist && getFreshCache(rt.hiC, navHistKey)) ||
          (hasHiC && wtHasFreshExplicitBrowseHist(config, rt, freshNavB.key, navHistKey, now)))
      ) {
        rt.navB = null;
        return serveOrLookupBrowse(freshNavB.key, baseFetch, thisArg, args);
      }
      const fallbackNav = freshNavB;
      return readRequestBodyJson(win, rt.dec, input, init).then((parsed) => {
        if (parsed) {
          return serveOrLookupBrowse(extractBrowseIdFromBody(parsed), baseFetch, thisArg, args);
        }
        if (fallbackNav && rt.navB === fallbackNav) {
          rt.navB = null;
          if (Date.now() - fallbackNav.ts < 1500 && fallbackNav.key) {
            return serveOrLookupBrowse(fallbackNav.key, baseFetch, thisArg, args);
          }
        }
        return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, null));
      });
    }
    const browseId = resolveBrowseId(input, init);
    if (browseId) {
      return serveOrLookupBrowse(browseId, baseFetch, thisArg, args);
    }
    return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, null));
  }

  function serveParsedSearch(parsed, baseFetch, thisArg, args) {
    if (!parsed || !isStr(parsed.query) || parsed.continuation || parsed.params) {
      return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, null));
    }
    const q = parsed.query.trim();
    if (!q) return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, null));
    const reqSignal = getRequestSignal(args[0], args[1]);
    if (reqSignal?.aborted) return Promise.reject(makeAbortError(win));
    const authKey = rt.authKey();
    const sKey = `${q}::${authKey}`;
    const histKey = `search:${sKey}`;
    const toSearchResp = (rec) => wtMakeFastCachedResponse(win, rec);

    const cached = getFreshCache(rt.srC, sKey);
    if (cached) {
      rt.srC.delete(sKey);
      stats.browseHits += 1;
      hist.recText(histKey, cached);
      return Promise.resolve(toSearchResp(cached));
    }
    const flight = rt.srF.get(sKey);
    if (flight) {
      rt.srF.delete(sKey);
      flight.claimed = true;
      const p = isFn(flight?.then) ? flight : flight?.promise;
      if (!p) {
        return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, histKey));
      }
      let fellBack = false;
      const fallbackOnce = () => {
        if (fellBack) return Promise.reject(makeAbortError(win));
        fellBack = true;
        return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, histKey));
      };
      return wtWaitFlightWithTimeoutAndAbort(p, reqSignal, flight?.abortController, 5000).then(
        (rec) => {
          if (reqSignal?.aborted) {
            wtCancelBodySafe(rec?.rawRes);
            return Promise.reject(makeAbortError(win));
          }
          if (rec) {
            rt.srC.delete(sKey);
            stats.browseHits += 1;
            if (rec.rawRes) {
              return hist.tap(rec.rawRes, histKey);
            }
            hist.recText(histKey, rec);
            return toSearchResp(rec);
          }
          return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, histKey));
        },
        (err) => {
          if (reqSignal?.aborted) {
            return Promise.reject(makeAbortError(win));
          }
          return fallbackOnce();
        }
      );
    }
    if (Date.now() < rt.popUntil) {
      const histHit = hist.lookup(histKey);
      if (histHit) {
        stats.browseHits += 1;
        return Promise.resolve(histHit.response);
      }
    }
    return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, histKey));
  }

  function handleSearchFetch(input, init, urlStr, baseFetch, thisArg, args) {
    rt.cap.searchUrl = urlStr;
    if (!config.warpBrowsePrefetch) {
      return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, null));
    }
    if (init && isStr(init.body)) {
      return serveParsedSearch(parseInitJsonBody(init), baseFetch, thisArg, args);
    }
    if (hasEmptyBody(input, init) || hasUninspectableInitBody(init)) {
      return baseFetch.apply(thisArg, args);
    }
    const canUseHist = rt.hiC.size > 0 && Date.now() < rt.popUntil;
    if ((rt.srC.size > 0 || rt.srF.size > 0 || canUseHist) && canInspectOpaqueBody(input, init)) {
      return readRequestBodyJson(win, rt.dec, input, init).then((parsed) =>
        serveParsedSearch(parsed, baseFetch, thisArg, args)
      );
    }
    return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, null));
  }

  return {
    handleBrowse: handleBrowseFetch,
    handleSearch: handleSearchFetch,
  };
}
