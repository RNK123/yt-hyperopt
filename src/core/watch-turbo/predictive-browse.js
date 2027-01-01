import { trimBrowseOrSearchPayload } from '../payload-trimmer.js';
import { isFn, isStr } from '../dom-helpers.js';
import {
  getBrowseCacheKey,
  parseOriginUrl,
  wtFindSameOriginPathStart,
  wtScheduleIdlePreparse,
  wtSetBoundedRecord,
} from './constants.js';
import { extractBrowseTarget } from './extractors.js';
import {
  buildYtiContext,
  getFreshCache,
  makeTextRecord,
  wtCancelBodySafe,
  wtCreateAbortController,
  wtMakeBytesRecord,
  wtTrimPayloadAndCount,
} from './body-utils.js';

export function hasFreshHomeRec(rt, authKey) {
  return Boolean(
    rt?.homeRec &&
      rt.homeRec.expiresAt > Date.now() &&
      rt.homeWarmedAuth === authKey
  );
}

function wtIsSameCurrentBrowseRoute(win, target, anchorHref) {
  const curHref = win.location?.href;
  if (anchorHref && curHref) {
    if (anchorHref === curHref) return true;
    const origin = win.location.origin;
    const dStart = wtFindSameOriginPathStart(anchorHref, origin);
    const cStart = wtFindSameOriginPathStart(curHref, origin);
    if (dStart !== -1 && cStart !== -1 && !anchorHref.includes('/.', dStart) && !curHref.includes('/.', cStart)) {
      const dHash = anchorHref.indexOf('#', dStart);
      const cHash = curHref.indexOf('#', cStart);
      const dEnd = dHash === -1 ? anchorHref.length : dHash;
      const cEnd = cHash === -1 ? curHref.length : cHash;
      const dLen = dEnd - dStart;
      const cLen = cEnd - cStart;
      if (dLen === cLen) {
        if (dLen === 0) return true;
        let same = true;
        for (let i = 0; i < dLen; i++) {
          if (anchorHref.charCodeAt(dStart + i) !== curHref.charCodeAt(cStart + i)) {
            same = false;
            break;
          }
        }
        if (same) return true;
      } else if (
        (dLen === 0 && cLen === 1 && curHref.charCodeAt(cStart) === 47) ||
        (cLen === 0 && dLen === 1 && anchorHref.charCodeAt(dStart) === 47)
      ) {
        return true;
      }
    } else {
      const dest = parseOriginUrl(anchorHref, origin);
      const cur = parseOriginUrl(curHref, origin);
      if (dest && cur && dest.pathname === cur.pathname && dest.search === cur.search) {
        return true;
      }
    }
  }
  if (!target.params) {
    const curBrowse = extractBrowseTarget(curHref, win.location?.origin);
    if (curBrowse && curBrowse.browseId === target.browseId) return true;
  }
  return false;
}

export function createBrowsePrefetcher(ctx, rt) {
  const { win, config, stats } = ctx;

  function buildBrowseContext(baseCtx, browseId) {
    const client = baseCtx?.client;
    const cs = client?.clientScreen;
    const rawGraft = client?.mainAppWebInfo?.graftUrl;
    return buildYtiContext(
      baseCtx,
      cs === 'WATCH' || cs === 'SHORTS' || cs === 'CHANNEL',
      'BROWSE',
      browseId === 'FEwhat_to_watch' &&
        isStr(rawGraft) &&
        (rawGraft.startsWith('/watch') || rawGraft.startsWith('/shorts/') || rawGraft.startsWith('/live/')),
      '/'
    );
  }

  function runJsonPrefetch({
    url,
    bodyObj,
    priority,
    ttlMs,
    cacheMap,
    flightMap,
    key,
    maxEntries,
    pendingAuth = null,
    handleAuthReject = false,
    onStore = null,
  }) {
    const startGen = rt.bGen;
    const abortController = wtCreateAbortController(win);
    const entry = { promise: null, claimed: false, abortController };
    rt.actPf += 1;
    let abortTimer = null;
    if (abortController) {
      const st = win?.setTimeout || globalThis.setTimeout;
      if (isFn(st)) {
        abortTimer = st(() => {
          try { abortController.abort(); } catch {}
        }, 6000);
      }
    }
    const fire = () => {
      const fetchOpts = {
        method: 'POST',
        credentials: 'include',
        priority,
        headers: rt.authHdr(),
        body: JSON.stringify(bodyObj),
      };
      if (abortController) fetchOpts.signal = abortController.signal;
      return rt.nf(url, fetchOpts);
    };
    const fetchPromise = pendingAuth
      ? pendingAuth.then((ok) => {
          if (!config.enabled || !config.warpBrowsePrefetch || rt.bGen !== startGen) return null;
          if (!ok && rt.isAuthExpired?.()) return null;
          return fire();
        })
      : fire();
    const p = fetchPromise
      .then(async (res) => {
        if (!res || res.status !== 200) {
          if (handleAuthReject && res && (res.status === 401 || res.status === 403)) {
            rt.onAuthRejected?.(res.status);
          }
          wtCancelBodySafe(res);
          return null;
        }
        if (entry.claimed) {
          stats.browsePrefetched += 1;
          return { rawRes: res };
        }
        let rec;
        try {
          if (ctx.hasJsonParseHook && isFn(res.arrayBuffer)) {
            const buf = await res.arrayBuffer();
            if (!entry.claimed && (!config.enabled || !config.warpBrowsePrefetch || rt.bGen !== startGen)) {
              wtCancelBodySafe(res);
              return null;
            }
            const bytes = new Uint8Array(buf);
            rec = wtMakeBytesRecord(res, bytes, ttlMs, !entry.claimed ? { parsedObj: wtScheduleIdlePreparse(ctx, rt, bytes) } : null);
          } else {
            const rawText = await res.text();
            if (!entry.claimed && (!config.enabled || !config.warpBrowsePrefetch || rt.bGen !== startGen)) {
              wtCancelBodySafe(res);
              return null;
            }
            const bodyText = ctx.hasJsonParseHook
              ? rawText
              : wtTrimPayloadAndCount(trimBrowseOrSearchPayload, rawText, config, stats).text;
            rec = makeTextRecord(res, bodyText, ttlMs, !entry.claimed ? { parsedObj: wtScheduleIdlePreparse(ctx, rt, bodyText) } : null);
          }
        } catch {
          wtCancelBodySafe(res);
          return null;
        }
        if (!entry.claimed) {
          wtSetBoundedRecord(cacheMap, key, rec, maxEntries);
          onStore?.(rec);
        }
        stats.browsePrefetched += 1;
        return rec;
      })
      .catch(() => null)
      .finally(() => {
        if (abortTimer !== null) {
          const ct = win?.clearTimeout || globalThis.clearTimeout;
          try { if (isFn(ct)) ct(abortTimer); } catch {}
          abortTimer = null;
        }
        rt.actPf = Math.max(0, rt.actPf - 1);
        if (flightMap.get(key) === entry) flightMap.delete(key);
      });

    entry.promise = p;
    flightMap.set(key, entry);
  }

  function prefetchBrowse(target, anchorHref = null, { urgent = false, lowPriority = false, ttlMs = null } = {}) {
    if (!config.enabled || !config.warpBrowsePrefetch || !target?.browseId) return;
    if (urgent) rt.abortHover(null, { includeUrgent: true });
    else if (!lowPriority && rt.actPf >= 3) {
      rt.abortHover(null, { includeUrgent: false, lowPriorityOnly: true });
    }
    let pendingAuth = null;
    if (urgent && rt.isAuthStale?.()) {
      if (!rt.nf || !rt.ctx() || win.navigator?.connection?.saveData) return;
      pendingAuth = rt.refreshAuth?.({ force: true }) || null;
      if (!pendingAuth && rt.isAuthExpired?.()) return;
    } else if (!rt.canStart(lowPriority ? 2 : 3, urgent)) {
      return;
    }

    const key = getBrowseCacheKey(target.browseId, target.params);
    if (!key || wtIsSameCurrentBrowseRoute(win, target, anchorHref)) return;

    const authKey = rt.authKey();
    if (key === 'FEwhat_to_watch' && hasFreshHomeRec(rt, authKey)) return;
    if (getFreshCache(rt.brC, key) || rt.brF.has(key)) return;

    const context = buildBrowseContext(rt.ctx(), target.browseId);
    const bodyObj = target.params
      ? { context, browseId: target.browseId, params: target.params }
      : { context, browseId: target.browseId };
    if (target.browseId === 'FEsubscriptions' && rt.cap.subsSettingsState) {
      bodyObj.subscriptionSettingsState = rt.cap.subsSettingsState;
    }
    runJsonPrefetch({
      url: rt.apiUrl('browse', rt.cap.browseUrl),
      bodyObj,
      priority: lowPriority ? 'low' : 'high',
      ttlMs: ttlMs || 30_000,
      cacheMap: rt.brC,
      flightMap: rt.brF,
      key,
      maxEntries: 2,
      pendingAuth,
      handleAuthReject: true,
    });
  }

  function prefetchSearch(query) {
    const q = isStr(query) ? query.trim() : '';
    if (!q || q.length > 256 || !config.enabled || !config.warpBrowsePrefetch) return;
    if (!rt.canStart(3)) return;
    const sKey = `${q}::${rt.authKey()}`;
    if (getFreshCache(rt.srC, sKey) || rt.srF.has(sKey)) return;

    runJsonPrefetch({
      url: rt.apiUrl('search', rt.cap.searchUrl),
      bodyObj: { context: rt.ctx(), query: q },
      priority: 'high',
      ttlMs: 8_000,
      cacheMap: rt.srC,
      flightMap: rt.srF,
      key: sKey,
      maxEntries: 2,
    });
  }

  return {
    browse: prefetchBrowse,
    search: prefetchSearch,
  };
}
