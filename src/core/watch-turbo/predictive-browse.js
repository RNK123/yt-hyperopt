import { trimBrowseOrSearchPayload } from '../payload-trimmer.js';
import { clearTimer, isFn, isStr, setBounded } from '../dom-helpers.js';
import {
  BROWSE_STATIC_MAP,
  LOCAL_ONLY_BROWSE_IDS,
  WT_EXPLICIT_HOME_TTL_MS,
  getBrowseCacheKey,
  parseOriginUrl,
  wtFindSameOriginPathStart,
  wtIsWatchOrLivePath,
  wtPreparseJson,
  wtScheduleIdlePreparse,
} from './constants.js';
import {
  extractBrowseTarget,
  extractBrowseTargetFromAnchor,
  extractBrowseTargetFromInteractive,
} from './extractors.js';
import {
  buildYtiContext,
  getFreshCache,
  makeTextRecord,
  wtClosestAnchor,
  wtCreateAbortController,
  wtCreateHoverDwell,
  wtHasFreshExplicitBrowseHist,
  wtMakeBytesRecord,
  wtSafeAbort,
  wtTrimPayloadAndCount,
} from './body-utils.js';

const PRED_BROWSE_HOVER_DWELL_MS = 15;
const PRED_BROWSE_SCROLL_COOLDOWN_MS = 250;
const PRED_BROWSE_HOME_SETTLE_MS = 650;
const PRED_BROWSE_HOME_RETRY_MS = 1500;
const PRED_BROWSE_HOME_COOLDOWN_MS = 240_000;
const PRED_BROWSE_HOME_TTL_MS = 180_000;

function hasValidHomeFeedItems(data) {
  const tabs = data?.contents?.twoColumnBrowseResultsRenderer?.tabs;
  if (!Array.isArray(tabs)) return false;
  for (let i = 0; i < tabs.length; i++) {
    const gridContents = tabs[i]?.tabRenderer?.content?.richGridRenderer?.contents;
    if (!Array.isArray(gridContents) || gridContents.length === 0) continue;
    for (let j = 0; j < gridContents.length; j++) {
      const item = gridContents[j];
      if (item && (item.richItemRenderer || item.richSectionRenderer)) return true;
    }
  }
  return false;
}

export function hasFreshHomeRec(rt, authKey) {
  return Boolean(
    rt.homeRec &&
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
          return null;
        }
        if (entry.claimed && ctx.hasJsonParseHook) {
          stats.browsePrefetched += 1;
          return { rawRes: res };
        }
        let rec;
        if (ctx.hasJsonParseHook && isFn(res.arrayBuffer)) {
          const buf = await res.arrayBuffer();
          if (!entry.claimed && (!config.enabled || !config.warpBrowsePrefetch || rt.bGen !== startGen)) {
            return null;
          }
          const bytes = new Uint8Array(buf);
          rec = wtMakeBytesRecord(res, bytes, ttlMs, !entry.claimed ? { parsedObj: wtScheduleIdlePreparse(ctx, rt, bytes) } : null);
        } else {
          const rawText = await res.text();
          if (!entry.claimed && (!config.enabled || !config.warpBrowsePrefetch || rt.bGen !== startGen)) {
            return null;
          }
          const bodyText = ctx.hasJsonParseHook
            ? rawText
            : wtTrimPayloadAndCount(trimBrowseOrSearchPayload, rawText, config, stats).text;
          rec = makeTextRecord(res, bodyText, ttlMs, !entry.claimed ? { parsedObj: wtScheduleIdlePreparse(ctx, rt, bodyText) } : null);
        }
        if (!entry.claimed) {
          setBounded(cacheMap, key, rec, maxEntries);
          onStore?.(rec);
        }
        stats.browsePrefetched += 1;
        return rec;
      })
      .catch(() => null)
      .finally(() => {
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
      ttlMs: ttlMs || (key === 'FEwhat_to_watch' ? 300_000 : 60_000),
      cacheMap: rt.brC,
      flightMap: rt.brF,
      key,
      maxEntries: 6,
      pendingAuth,
      handleAuthReject: true,
      onStore:
        key === 'FEwhat_to_watch'
          ? (rec) => {
              rt.homeRec = rec;
              rt.homeWarmedAuth = authKey;
            }
          : null,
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

export function createPredictiveBrowsePrefetcher(ctx, rt, pf) {
  const { win, doc, config, natives } = ctx;
  const schedTimeout = natives?.setTimeout || setTimeout;

  let activeSpecKey = null;
  let homeWarmTimer = null;
  let homeWarmGen = 0;
  let lastHomeWarmAt = 0;
  let videoPlayedForPage = false;
  let pageDataUpdatedForPage = wtIsWatchOrLivePath(win);

  function hasFreshExplicitCache(browseKey) {
    if (!config.enabled || !config.warpBrowsePrefetch || !config.predictiveWatchUi || !browseKey) return false;
    if (!rt.homeRec && rt.hiC.size === 0) return false;
    const authKey = rt.authKey();
    if (browseKey === 'FEwhat_to_watch' && hasFreshHomeRec(rt, authKey)) return true;
    return wtHasFreshExplicitBrowseHist(config, rt, browseKey, `browse:${browseKey}::${authKey}`);
  }

  function canRunSpeculative() {
    if (!config.enabled || !config.warpBrowsePrefetch || !config.predictiveWatchUi) return false;
    if (doc?.hidden === true || win.navigator?.connection?.saveData === true) return false;
    if (rt.navPending || rt.isVideoLoading?.() || Date.now() < rt.seekUntil) return false;
    return true;
  }

  function cancelHomeWarmTimer() {
    homeWarmTimer = clearTimer(natives, homeWarmTimer);
    homeWarmGen += 1;
  }

  function abortUnclaimedSpec(keepKey = null) {
    if (!activeSpecKey || (keepKey && activeSpecKey === keepKey)) return;
    const key = activeSpecKey;
    activeSpecKey = null;
    const entry = rt.brF.get(key);
    if (entry && !entry.claimed) {
      wtSafeAbort(entry.abortController);
      rt.brF.delete(key);
    }
  }

  function hasBrowseCacheOrFlight(key) {
    return hasFreshExplicitCache(key) || Boolean(getFreshCache(rt.brC, key)) || rt.brF.has(key);
  }

  function tryLaunchHomeWarmup(gen, allowRetry) {
    if (gen !== homeWarmGen) return;
    if (!wtIsWatchOrLivePath(win) || !canRunSpeculative() || hasBrowseCacheOrFlight('FEwhat_to_watch')) return;
    const now = Date.now();
    if (lastHomeWarmAt > 0 && now - lastHomeWarmAt < PRED_BROWSE_HOME_COOLDOWN_MS) return;

    if (rt.actPf > 0) {
      if (allowRetry) {
        homeWarmTimer = schedTimeout(() => {
          homeWarmTimer = null;
          tryLaunchHomeWarmup(gen, false);
        }, PRED_BROWSE_HOME_RETRY_MS);
      }
      return;
    }
    if (!rt.canStart(1, false)) return;

    abortUnclaimedSpec('FEwhat_to_watch');
    pf.browse(
      { browseId: 'FEwhat_to_watch' },
      '/',
      { urgent: false, lowPriority: true, ttlMs: PRED_BROWSE_HOME_TTL_MS }
    );
    if (rt.brF.has('FEwhat_to_watch')) {
      lastHomeWarmAt = Date.now();
      activeSpecKey = 'FEwhat_to_watch';
    }
  }

  function maybeScheduleHomeWarmup() {
    if (!videoPlayedForPage || (!pageDataUpdatedForPage && rt.navPending)) return;
    if (!wtIsWatchOrLivePath(win)) return;
    if (!config.enabled || !config.warpBrowsePrefetch || !config.predictiveWatchUi) return;
    if (doc?.hidden === true || win.navigator?.connection?.saveData === true) return;
    if (hasBrowseCacheOrFlight('FEwhat_to_watch')) return;
    if (lastHomeWarmAt > 0 && Date.now() - lastHomeWarmAt < PRED_BROWSE_HOME_COOLDOWN_MS) return;

    cancelHomeWarmTimer();
    const gen = homeWarmGen;
    homeWarmTimer = schedTimeout(() => {
      homeWarmTimer = null;
      tryLaunchHomeWarmup(gen, true);
    }, PRED_BROWSE_HOME_SETTLE_MS);
  }

  const hover = wtCreateHoverDwell(ctx, {
    dwellMs: PRED_BROWSE_HOVER_DWELL_MS,
    cooldownMs: PRED_BROWSE_SCROLL_COOLDOWN_MS,
    isEnabled: () => Boolean(config.enabled && config.warpBrowsePrefetch && config.predictiveWatchUi),
    allowPointer: (ev) => ev.pointerType !== 'touch',
    resolve(ev, preEl, preDirect) {
      let target = null;
      let anchorHref = null;
      let host = null;

      const anchor = preDirect || wtClosestAnchor(ev.target, false, preDirect !== undefined ? preDirect : undefined);
      if (anchor) {
        const href = anchor.href;
        if (!href || href.includes('/watch?') || href.includes('/shorts/') || href.includes('/live/')) return null;
        if ((anchor.target && anchor.target !== '_self') || anchor.hasAttribute?.('download')) return null;
        const origin = win.location?.origin;
        if (origin && href.startsWith(origin)) {
          const staticId = BROWSE_STATIC_MAP.get(href.slice(origin.length));
          if (staticId) target = { browseId: staticId, params: null };
        }
        if (!target) target = extractBrowseTargetFromAnchor(anchor, origin);
        if (!target || !target.browseId || LOCAL_ONLY_BROWSE_IDS.has(target.browseId)) return null;
        anchorHref = href;
        host = isFn(anchor.closest)
          ? anchor.closest('ytd-topbar-logo-renderer, ytd-guide-entry-renderer, ytd-mini-guide-entry-renderer') || anchor
          : anchor;
      } else {
        const el = preEl !== undefined ? preEl : ev.target && ev.target.nodeType === 3 ? ev.target.parentElement : ev.target;
        target = extractBrowseTargetFromInteractive(el);
        if (!target || !target.browseId || LOCAL_ONLY_BROWSE_IDS.has(target.browseId)) return null;
        host = isFn(el?.closest)
          ? el.closest('yt-tab-shape, yt-chip-cloud-chip-renderer') || el
          : el;
      }

      const key = getBrowseCacheKey(target.browseId, target.params);
      if (!key || wtIsSameCurrentBrowseRoute(win, target, anchorHref) || hasBrowseCacheOrFlight(key)) return null;
      return { key, host, target, anchorHref };
    },
    onDwell({ key, target, anchorHref }) {
      if (!canRunSpeculative() || !rt.canStart(2, false)) return;
      if (wtIsSameCurrentBrowseRoute(win, target, anchorHref) || hasBrowseCacheOrFlight(key)) return;
      abortUnclaimedSpec(key);
      pf.browse(target, anchorHref, { urgent: false, lowPriority: true });
      if (rt.brF.has(key)) activeSpecKey = key;
    },
  });

  let pendingHomeSnapMaterialize = null;
  let pendingHomeSnapTimer = null;

  function snapshotInitialHome() {
    if (!config.enabled || !config.warpBrowsePrefetch) return false;
    const p = win.location?.pathname || '';
    if (p !== '/' && p !== '') return false;
    const authKey = rt.authKey();
    if (hasFreshHomeRec(rt, authKey)) return false;
    const initData = win.ytInitialData;
    if (!initData || typeof initData !== 'object' || !hasValidHomeFeedItems(initData)) return false;

    let cachedText = null;
    let parsedCache = null;
    const materializeText = () => {
      if (cachedText === null) {
        try {
          const s = JSON.stringify(initData);
          cachedText = s && s.length >= 32 ? s : '';
        } catch {
          cachedText = '';
        }
      }
      return cachedText;
    };
    const lazyParsedHolder = {
      __ythoLazyPreparse: true,
      resolve() {
        if (parsedCache === null) {
          const t = materializeText();
          parsedCache = t ? wtPreparseJson(ctx, rt, t) : null;
        }
        return parsedCache;
      },
    };
    const rec = {
      get bodyText() {
        return materializeText();
      },
      parsedObj: lazyParsedHolder,
      status: 200,
      statusText: 'OK',
      contentType: 'application/json; charset=UTF-8',
      expiresAt: Date.now() + WT_EXPLICIT_HOME_TTL_MS,
      fromInitialData: true,
    };
    rt.homeRec = rec;
    rt.homeWarmedAuth = authKey;

    pendingHomeSnapMaterialize = () => {
      pendingHomeSnapTimer = clearTimer(natives, pendingHomeSnapTimer);
      if (rt.homeRec === rec) materializeText();
    };
    const armDelayedMaterialize = () => {
      pendingHomeSnapTimer = clearTimer(natives, pendingHomeSnapTimer);
      pendingHomeSnapTimer = schedTimeout(() => {
        pendingHomeSnapTimer = null;
        if (rt.homeRec === rec) {
          const t = materializeText();
          if (t && rec.parsedObj === lazyParsedHolder) {
            rec.parsedObj = wtScheduleIdlePreparse(ctx, rt, t);
          }
        }
      }, 600);
    };
    if (doc?.readyState === 'complete' || !isFn(win?.addEventListener)) {
      armDelayedMaterialize();
    } else {
      win.addEventListener('load', armDelayedMaterialize, { once: true, passive: true });
    }
    return true;
  }

  return {
    hasFreshExplicitCache,
    snapshotInitialHome,
    onPointerDown(browseKey = null) {
      hover.clear();
      cancelHomeWarmTimer();
      abortUnclaimedSpec(browseKey);
    },
    onNavStart(destBrowseKey = null) {
      if (pendingHomeSnapMaterialize) {
        const mat = pendingHomeSnapMaterialize;
        pendingHomeSnapMaterialize = null;
        mat();
      }
      hover.bumpCooldown();
      cancelHomeWarmTimer();
      videoPlayedForPage = false;
      pageDataUpdatedForPage = false;
      abortUnclaimedSpec(destBrowseKey);
    },
    onPageDataUpdated() {
      hover.bumpCooldown();
      if (!wtIsWatchOrLivePath(win)) {
        videoPlayedForPage = false;
        pageDataUpdatedForPage = false;
        return;
      }
      pageDataUpdatedForPage = true;
      const v = doc?.querySelector?.('#movie_player video');
      videoPlayedForPage = Boolean(v && v.readyState >= 2 && !v.paused);
      if (videoPlayedForPage) maybeScheduleHomeWarmup();
    },
    onVideoPlaying() {
      if (!wtIsWatchOrLivePath(win)) return;
      videoPlayedForPage = true;
      if (pageDataUpdatedForPage || !rt.navPending) maybeScheduleHomeWarmup();
    },
    onHidden() {
      hover.clear();
      cancelHomeWarmTimer();
      abortUnclaimedSpec(null);
    },
    clearAll() {
      hover.clear();
      cancelHomeWarmTimer();
      abortUnclaimedSpec(null);
      lastHomeWarmAt = 0;
    },
  };
}
