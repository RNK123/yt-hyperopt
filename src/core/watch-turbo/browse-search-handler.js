import { isFn, isObj, isStr, makeBytesResponse, makeJsonResponse } from '../dom-helpers.js';
import { getBrowseCacheKey } from './constants.js';
import {
  canInspectOpaqueBody,
  getFreshCache,
  getRequestSignal,
  hasEmptyBody,
  parseInitJsonBody,
  readRequestBodyJson,
} from './body-utils.js';
import { hasFreshHomeRec } from './browse-prefetch.js';

const EXPLICIT_HOME_TTL_MS = 150_000;
const EXPLICIT_SUBS_TTL_MS = 75_000;

export function createBrowseSearchHandlers(ctx, rt, hist) {
  const { win, config, stats } = ctx;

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
    if (hasEmptyBody(input, init)) return null;
    if (rt.navB) {
      const nav = rt.navB;
      rt.navB = null;
      if (Date.now() - nav.ts < 1500) {
        return nav.key;
      }
    }
    return null;
  }

  function lookupBrowseCacheOrInFlight(browseId, baseFetch, thisArg, args, histKey = null) {
    const reqSignal = getRequestSignal(args[0], args[1]);
    if (!browseId || reqSignal?.aborted) {
      return baseFetch.apply(thisArg, args);
    }

    const authKey = rt.authKey();
    const toBrowseResp = (rec) => (rec.bytes ? makeBytesResponse(win, rec) : makeJsonResponse(win, rec));
    if (browseId === 'FEwhat_to_watch' && hasFreshHomeRec(rt, authKey)) {
      const homeRec = rt.homeRec;
      rt.homeRec = null;
      rt.brC.delete(browseId);
      rt.navB = null;
      stats.browseHits += 1;
      if (histKey) hist.recText(histKey, homeRec);
      return Promise.resolve(toBrowseResp(homeRec));
    }

    const cached = getFreshCache(rt.brC, browseId);
    if (cached) {
      rt.brC.delete(browseId);
      if (browseId === 'FEwhat_to_watch') rt.homeRec = null;
      rt.navB = null;
      stats.browseHits += 1;
      if (histKey) hist.recText(histKey, cached);
      return Promise.resolve(toBrowseResp(cached));
    }

    if (rt.brF.has(browseId)) {
      const flight = rt.brF.get(browseId);
      rt.brF.delete(browseId);
      const p = isFn(flight?.then) ? flight : flight?.promise;
      if (flight && !isFn(flight.then)) flight.claimed = true;
      if (!p) {
        return histKey
          ? baseFetch.apply(thisArg, args).then((res) => hist.tap(res, histKey))
          : baseFetch.apply(thisArg, args);
      }
      let onReqAbort = null;
      const detachAbort = () => {
        if (onReqAbort && reqSignal && isFn(reqSignal.removeEventListener)) {
          reqSignal.removeEventListener('abort', onReqAbort);
        }
        onReqAbort = null;
      };
      const waitFlight =
        reqSignal && isFn(reqSignal.addEventListener)
          ? new Promise((resolve) => {
              let settled = false;
              const finish = (val) => {
                if (settled) return;
                settled = true;
                detachAbort();
                resolve(val);
              };
              onReqAbort = () => {
                try { flight?.abortController?.abort?.(); } catch {}
                finish({ aborted: true });
              };
              reqSignal.addEventListener('abort', onReqAbort, { once: true });
              p.then(
                (rec) => finish({ aborted: false, rec }),
                () => finish({ aborted: false, rec: null })
              );
            })
          : p.then((rec) => ({ aborted: false, rec }));
      return waitFlight.then(({ aborted, rec }) => {
        if (aborted || reqSignal?.aborted) {
          rec?.rawRes?.body?.cancel?.().catch?.(() => {});
          return baseFetch.apply(thisArg, args);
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
      });
    }

    if (histKey) {
      return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, histKey));
    }
    return baseFetch.apply(thisArg, args);
  }

  function hasFreshExplicitHist(browseId, histKey, now = Date.now()) {
    if (!config.enabled || !config.warpBrowsePrefetch || !config.predictiveWatchUi) return false;
    const explicitTtl =
      browseId === 'FEwhat_to_watch'
        ? EXPLICIT_HOME_TTL_MS
        : browseId === 'FEsubscriptions'
          ? EXPLICIT_SUBS_TTL_MS
          : 0;
    if (!explicitTtl) return false;
    const rec = rt.hiC.get(histKey);
    return Boolean(
      rec &&
        rec.expiresAt > now &&
        typeof rec.storedAt === 'number' &&
        now - rec.storedAt < explicitTtl
    );
  }

  function serveOrLookupBrowse(browseId, baseFetch, thisArg, args) {
    if (!browseId) {
      return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, null));
    }
    const curPath = win.location?.pathname || '';
    const now = Date.now();
    const isPopstate = now < rt.popUntil;
    const isHomeSelfRefresh =
      browseId === 'FEwhat_to_watch' &&
      (curPath === '/' || curPath === '') &&
      !isPopstate;
    const isSubsSelfRefresh =
      browseId === 'FEsubscriptions' &&
      curPath === '/feed/subscriptions' &&
      !isPopstate;
    const authKey = rt.authKey();
    const histKey = `browse:${browseId}::${authKey}`;
    if (isHomeSelfRefresh || isSubsSelfRefresh) {
      rt.hiC.delete(histKey);
      if (browseId === 'FEwhat_to_watch') rt.homeRec = null;
      return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, histKey));
    }
    if (
      (isPopstate || hasFreshExplicitHist(browseId, histKey, now)) &&
      !(browseId === 'FEwhat_to_watch' && hasFreshHomeRec(rt, authKey)) &&
      !getFreshCache(rt.brC, browseId) &&
      !rt.brF.has(browseId)
    ) {
      const histHit = hist.lookup(histKey);
      if (histHit) {
        stats.browseHits += 1;
        return Promise.resolve(histHit.response);
      }
    }
    return lookupBrowseCacheOrInFlight(browseId, baseFetch, thisArg, args, histKey);
  }

  function handleBrowseFetch(input, init, urlStr, baseFetch, thisArg, args) {
    rt.cap.browseUrl = urlStr;
    if (!config.warpBrowsePrefetch) {
      return baseFetch.apply(thisArg, args).then((res) => hist.tap(res, null));
    }
    if (init && isStr(init.body)) {
      const parsed = parseInitJsonBody(init);
      const browseId = parsed ? extractBrowseIdFromBody(parsed) : null;
      return serveOrLookupBrowse(browseId, baseFetch, thisArg, args);
    }
    if (hasEmptyBody(input, init)) {
      return baseFetch.apply(thisArg, args);
    }
    const now = Date.now();
    const canUseHist = rt.hiC.size > 0 && now < rt.popUntil;
    const freshNavB = rt.navB && now - rt.navB.ts < 1500 ? rt.navB : null;
    const canUseHomeRec = Boolean(rt.homeRec && (freshNavB || now < rt.popUntil));
    if ((rt.brC.size > 0 || rt.brF.size > 0 || canUseHist || canUseHomeRec || freshNavB) && canInspectOpaqueBody(input, init)) {
      const authKey = rt.authKey();
      const navHistKey = freshNavB?.key ? `browse:${freshNavB.key}::${authKey}` : null;
      if (
        freshNavB &&
        freshNavB.key &&
        (getFreshCache(rt.brC, freshNavB.key) ||
          rt.brF.has(freshNavB.key) ||
          (freshNavB.key === 'FEwhat_to_watch' && hasFreshHomeRec(rt, authKey)) ||
          (canUseHist && getFreshCache(rt.hiC, navHistKey)) ||
          hasFreshExplicitHist(freshNavB.key, navHistKey, now))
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
    if (reqSignal?.aborted) return baseFetch.apply(thisArg, args);
    const authKey = rt.authKey();
    const sKey = `${q}::${authKey}`;
    const histKey = `search:${sKey}`;
    const toSearchResp = (rec) => (rec.bytes ? makeBytesResponse(win, rec) : makeJsonResponse(win, rec));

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
      let onReqAbort = null;
      const detachAbort = () => {
        if (onReqAbort && reqSignal && isFn(reqSignal.removeEventListener)) {
          reqSignal.removeEventListener('abort', onReqAbort);
        }
        onReqAbort = null;
      };
      const waitFlight =
        reqSignal && isFn(reqSignal.addEventListener)
          ? new Promise((resolve) => {
              let settled = false;
              const finish = (val) => {
                if (settled) return;
                settled = true;
                detachAbort();
                resolve(val);
              };
              onReqAbort = () => {
                try { flight.abortController?.abort?.(); } catch {}
                finish({ aborted: true });
              };
              reqSignal.addEventListener('abort', onReqAbort, { once: true });
              flight.promise.then(
                (rec) => finish({ aborted: false, rec }),
                () => finish({ aborted: false, rec: null })
              );
            })
          : flight.promise.then((rec) => ({ aborted: false, rec }));
      return waitFlight.then(({ aborted, rec }) => {
        if (aborted || reqSignal?.aborted) {
          rec?.rawRes?.body?.cancel?.().catch?.(() => {});
          return baseFetch.apply(thisArg, args);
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
      });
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
    if (hasEmptyBody(input, init)) {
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
