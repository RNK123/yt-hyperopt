import { extractCurrentVideoId, getRequestUrl, getYtcfgValue, isFn, isObj, isStr, onSharedEvent, runWhenDomReady, scheduleIdle } from './dom-helpers.js';
import {
  LOCAL_ONLY_BROWSE_IDS,
  getBrowseCacheKey,
  parseOriginUrl,
  wtCancelRecordPreparse,
  wtFindSameOriginPathStart,
  wtIsWatchOrLivePath,
} from './watch-turbo/constants.js';
import {
  extractBrowseTarget,
  extractShortsId,
  extractWatchTarget,
} from './watch-turbo/extractors.js';
import {
  cancelStreamState,
  createIndexedWatchMap,
  getWatchLookupKeys,
  hasLinkedCommentParam,
  wtSafeAbort,
} from './watch-turbo/body-utils.js';
import { createWatchTurboAuthContext } from './watch-turbo/auth-context.js';
import { createIdleSchedulerBoost } from './watch-turbo/idle-scheduler.js';
import { createStreamScanner } from './watch-turbo/stream-scanner.js';
import { createHistoryCache } from './watch-turbo/history-cache.js';
import { createWatchTurboPrefetcher } from './watch-turbo/prefetch.js';
import { createShortsTurbo } from './watch-turbo/shorts-turbo.js';
import { createWatchTurboFetchHandlers } from './watch-turbo/fetch-handlers.js';
import { attachAutoplayPrefetch, attachWatchTurboInteractions } from './watch-turbo/interactions.js';

export * from './watch-turbo/extractors.js';

const WT_HANDLE_PATH_RE = /^\/@[^/?#]+\/?$/;
const WT_SHORTS_NAV_RE = /(?:^|\/)shorts(?:\/|[?#]|$)/;
const WT_LC_PARAM_RE = /[?&]lc(?:=|&|$)/;

export function installWatchTurbo(ctx) {
  const { win, doc, config, natives } = ctx;

  // 1. Warp Hydration Boost (Watch QUZ comments scheduler promotion + watch updatePageData unblock)
  const boost = ctx.idleBoost || createIdleSchedulerBoost(ctx);
  ctx.runWithWatchPageDataUpdate = boost.runWithWatchPageDataUpdate;
  ctx.runWithWatchUiUpdate = boost.runWithWatchUiUpdate;
  ctx.isVideoLoading = boost.isVideoLoading;

  // 2. Shared Runtime State (caches, auth/context capture, active SPA navigation targets)
  const nativeFetch = natives.fetch || (isFn(win.fetch) ? win.fetch.bind(win) : null);

  const nextCache = new Map();
  const nextInFlight = new Map();
  const getWatchCache = createIndexedWatchMap();
  const getWatchInFlight = createIndexedWatchMap();
  const ytSpecGetWatch = new Map();
  const shortsCache = new Map();
  const shortsInFlight = new Map();
  const shortsPlayerCache = new Map();
  const shortsPlayerInFlight = new Map();
  const shortsSeqCache = new Map();
  const shortsSeqInFlight = new Map();
  const knownShortsIds = new Set();
  const seenShortsMeta = new Set();
  const seenShortsPlayer = new Set();
  const browseCache = new Map();
  const browseInFlight = new Map();
  const historyCache = new Map();
  const searchPrefetchCache = new Map();
  const searchInFlight = new Map();

  let shorts = null;
  let poTokenProbeMisses = 0;

  const auth = createWatchTurboAuthContext(ctx, () => {
    poTokenProbeMisses = 0;
    clearBrowseCaches();
  });

  function isStreamingWatchEnabled() {
    const ytData = win.ytcfg?.data_;
    const flags = (ytData && typeof ytData === 'object' && ytData.EXPERIMENT_FLAGS !== undefined)
      ? ytData.EXPERIMENT_FLAGS
      : getYtcfgValue(win, 'EXPERIMENT_FLAGS');
    return Boolean(flags && (flags.web_streaming_watch || flags.mweb_streaming_watch));
  }

  let wt2LastHref = '';
  let wt2LastCurVid = null;
  function getCachedCurrentVideoId() {
    const href = win.location?.href || '';
    if (href !== wt2LastHref) {
      wt2LastHref = href;
      wt2LastCurVid = extractCurrentVideoId(href);
    }
    return wt2LastCurVid;
  }

  function getLocationKey() {
    return win.location?.href || '';
  }

  function extractNavVideoId(rawUrl) {
    if (!rawUrl || !isStr(rawUrl)) return null;
    const origin = win.location?.origin;
    if (origin && wtFindSameOriginPathStart(rawUrl, origin) === -1 && !parseOriginUrl(rawUrl, origin)) {
      return null;
    }
    return extractCurrentVideoId(rawUrl, origin || 'https://www.youtube.com');
  }

  function triggerSeekBoost(ms = 1500) {
    rt.seekUntil = Math.max(rt.seekUntil, Date.now() + ms);
    boost.boost(ms);
  }

  function canPrefetch(urgent = false) {
    if (!urgent && Date.now() < rt.seekUntil) return false;
    if (!auth.getContext()) return false;
    if (auth.isLoggedIn()) {
      if (!auth.captured.hasAuth) {
        auth.refreshSapisidAuth();
        return false;
      }
      const authAge = auth.getAuthAgeMs();
      if (authAge > 180_000) {
        auth.refreshSapisidAuth({ force: true });
        if (authAge > 300_000) return false;
      }
    }
    return true;
  }

  function canStartPrefetch(maxActive = 2, urgent = false) {
    if (!nativeFetch || !canPrefetch(urgent)) return false;
    if (!urgent && rt.actPf >= maxActive) return false;
    if (win.navigator?.connection?.saveData) return false;
    return true;
  }

  const rt = {
    cap: auth.captured,
    nf: nativeFetch,
    nextC: nextCache,
    nextF: nextInFlight,
    gwC: getWatchCache,
    gwF: getWatchInFlight,
    ytSpecGw: ytSpecGetWatch,
    shC: shortsCache,
    shF: shortsInFlight,
    shPC: shortsPlayerCache,
    shPF: shortsPlayerInFlight,
    shSeqC: shortsSeqCache,
    shSeqF: shortsSeqInFlight,
    shIds: knownShortsIds,
    shSeenMeta: seenShortsMeta,
    shSeenPlayer: seenShortsPlayer,
    brC: browseCache,
    brF: browseInFlight,
    homeRec: null,
    homeWarmedAuth: '',
    hiC: historyCache,
    srC: searchPrefetchCache,
    srF: searchInFlight,
    actPf: 0,
    wGen: 0,
    bGen: 0,
    popUntil: 0,
    seekUntil: 0,
    lastNavStartAt: 0,
    navPending: false,
    navW: null,
    navB: null,
    navS: null,
    pendNav: null,
    dec: auth.getTextDecoder,
    enc: auth.getTextEncoder,
    isMob: auth.isMobileYouTube,
    capCtx: auth.captureContext,
    capFetch: auth.captureFromFetch,
    ctx: auth.getContext,
    apiUrl: auth.getApiUrl,
    authHdr: auth.buildAuthHeaders,
    authKey: auth.getAuthKey,
    canPf: canPrefetch,
    canStart: canStartPrefetch,
    refreshAuth: auth.refreshSapisidAuth,
    onAuthRejected: auth.handleAuthRejected,
    isAuthExpired: auth.isAuthExpired,
    isAuthStale: auth.isAuthStale,
    isLoggedIn: auth.isLoggedIn,
    abortHover: abortUnclaimedGetWatchStreams,
    isStream: isStreamingWatchEnabled,
    curVid: getCachedCurrentVideoId,
    isVideoLoading: boost.isVideoLoading,
    seekBoost: triggerSeekBoost,
    navVid: extractNavVideoId,
    setPend: setPendingNav,
    getPend: getActivePendingNav,
    clrNav: clearActiveNav,
    markShortId: null,
    bufferedGw: false,
    markBufferedGw: () => {
      rt.bufferedGw = true;
    },
    splitNextBackoffUntil: 0,
    markSplitNextFailed: () => {
      rt.splitNextBackoffUntil = Date.now() + 30_000;
    },
    capPoToken: (sid) => {
      auth.capturePoToken(sid);
      if (auth.captured.poToken) poTokenProbeMisses = 0;
    },
    getPoToken: auth.getFreshPoToken,
    hasSeenPoToken: auth.hasSeenPoToken,
    expectsPoToken: () => Boolean(auth.hasSeenPoToken() || (poTokenProbeMisses < 3 && auth.hasPoTokenHint())),
    capSts: auth.captureSts,
    getSts: auth.getSts,
    needsPoTokenCapture: () =>
      (!auth.captured.poToken && poTokenProbeMisses < 3) ||
      Boolean(auth.captured.poToken && Date.now() - auth.captured.poTokenAt >= 300_000),
    notePoTokenProbeMiss: () => {
      if (!auth.captured.poToken) {
        poTokenProbeMisses += 1;
        if (poTokenProbeMisses >= 3) auth.clearPoSeenHint();
      }
    },
    watchNextContAborters: new Set(),
    abortWatchNextConts: (keepVid = null) => {
      ctx.commentGuard?.abortInFlight?.(keepVid);
      if (rt.watchNextContAborters.size === 0) return;
      const entries = Array.from(rt.watchNextContAborters);
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (keepVid && entry.startVid === keepVid) continue;
        rt.watchNextContAborters.delete(entry);
        try { entry.abort(); } catch {}
      }
    },
  };

  function setPendingNav(url, videoId = null, ttlMs = 10_000, hasLcOverride = null) {
    const cleanUrl = isStr(url) && url.length > 0 ? url : null;
    rt.pendNav = {
      url: cleanUrl,
      videoId:
        isStr(videoId) && videoId
          ? videoId
          : cleanUrl
            ? extractNavVideoId(cleanUrl)
            : null,
      hasLc:
        typeof hasLcOverride === 'boolean'
          ? hasLcOverride
          : cleanUrl && (WT_LC_PARAM_RE.test(cleanUrl) || cleanUrl.includes('%'))
            ? hasLinkedCommentParam(win, cleanUrl)
            : false,
      fromKey: getLocationKey(),
      expiresAt: Date.now() + ttlMs,
    };
  }

  function getActivePendingNav(now = Date.now()) {
    if (!rt.pendNav) return null;
    if (rt.pendNav.expiresAt <= now || getLocationKey() !== rt.pendNav.fromKey) {
      rt.pendNav = null;
      return null;
    }
    return rt.pendNav;
  }

  function clearActiveNav(clearPending = false) {
    rt.navW = null;
    rt.navB = null;
    rt.navS = null;
    if (clearPending) rt.pendNav = null;
  }

  function recordNavTargetFromEndpoint(endpoint, destUrl) {
    const prevNav = getActivePendingNav();
    clearActiveNav();

    const ep = isObj(endpoint) ? endpoint : null;
    const metaUrl = isStr(ep?.commandMetadata?.webCommandMetadata?.url)
      ? ep.commandMetadata.webCommandMetadata.url
      : '';
    const navUrl = (isStr(destUrl) && destUrl) || metaUrl || '';
    const weVid = ep?.watchEndpoint?.videoId || (navUrl ? extractNavVideoId(navUrl) : null) || null;
    const navHasLc =
      (isStr(destUrl) && (WT_LC_PARAM_RE.test(destUrl) || destUrl.includes('%')) && hasLinkedCommentParam(win, destUrl)) ||
      (metaUrl && (WT_LC_PARAM_RE.test(metaUrl) || metaUrl.includes('%')) && hasLinkedCommentParam(win, metaUrl)) ||
      Boolean(!navUrl && prevNav && weVid && prevNav.videoId === weVid && prevNav.hasLc);
    if (navUrl) {
      setPendingNav(navUrl, weVid, 15_000, navHasLc);
    } else if (prevNav && weVid && prevNav.videoId === weVid) {
      setPendingNav(prevNav.url, weVid, 15_000, prevNav.hasLc);
    } else {
      rt.pendNav = null;
    }

    if (navHasLc) return;

    if (ep?.watchEndpoint?.videoId) {
      const we = ep.watchEndpoint;
      rt.navW = {
        target: {
          videoId: we.videoId,
          playlistId: we.playlistId || null,
          playlistIndex: typeof we.index === 'number' ? we.index : null,
          startTimeSecs: typeof we.startTimeSeconds === 'number' && we.startTimeSeconds > 0 ? Math.floor(we.startTimeSeconds) : null,
          params: isStr(we.params) && we.params ? we.params : null,
        },
        ts: Date.now(),
        confirmed: true,
      };
      return;
    }
    const watchTarget = extractWatchTarget(navUrl, win.location?.origin);
    if (watchTarget) {
      rt.navW = { target: watchTarget, ts: Date.now(), confirmed: true };
      return;
    }
    if (ep?.reelWatchEndpoint?.videoId) {
      const rwe = ep.reelWatchEndpoint;
      rt.navS = {
        videoId: rwe.videoId,
        sequenceParams: isStr(rwe.sequenceParams) && rwe.sequenceParams ? rwe.sequenceParams : null,
        ts: Date.now(),
      };
      return;
    }
    const shortsId = extractShortsId(destUrl, win.location?.origin);
    if (shortsId) {
      rt.navS = { videoId: shortsId, sequenceParams: null, ts: Date.now() };
      return;
    }
    if (ep?.browseEndpoint?.browseId) {
      if (LOCAL_ONLY_BROWSE_IDS.has(ep.browseEndpoint.browseId)) return;
      const key = getBrowseCacheKey(ep.browseEndpoint.browseId, ep.browseEndpoint.params);
      if (!key) return;
      rt.navB = { key, ts: Date.now() };
      return;
    }
    const browseTarget = extractBrowseTarget(destUrl, win.location?.origin);
    if (browseTarget && !LOCAL_ONLY_BROWSE_IDS.has(browseTarget.browseId)) {
      rt.navB = { key: browseTarget.browseId, ts: Date.now() };
    }
  }

  const wt2WatchClearMaps = [
    getWatchCache, ytSpecGetWatch, nextCache, nextInFlight,
    shortsCache, shortsInFlight, shortsPlayerCache, shortsPlayerInFlight,
    shortsSeqCache, shortsSeqInFlight, seenShortsMeta, seenShortsPlayer,
  ];
  const wt2BrowseFlightMaps = [browseInFlight, searchInFlight];
  const wt2BrowseClearMaps = [browseCache, browseInFlight, historyCache, searchPrefetchCache, searchInFlight];
  const wt2PruneMaps = [
    nextCache, getWatchCache, shortsCache, shortsPlayerCache, shortsSeqCache,
    browseCache, historyCache, searchPrefetchCache,
  ];

  function abortUnclaimedGetWatchStreams(keep = null, { includeUrgent = true, keepPrefix = null, lowPriorityOnly = false } = {}) {
    if (getWatchInFlight.size === 0) return;
    const isKeepStr = isStr(keep);
    const isKeepArr = !isKeepStr && Array.isArray(keep);
    for (const [k, entry] of getWatchInFlight.entries()) {
      if (!entry || entry.claimed) continue;
      if (
        (keepPrefix && isStr(k) && k.startsWith(keepPrefix)) ||
        (keep !== null && (isKeepStr ? k === keep : isKeepArr ? keep.includes(k) : false))
      ) {
        continue;
      }
      if (!includeUrgent && entry.urgent) continue;
      if (lowPriorityOnly && !entry.lowPriority) continue;
      if (entry.streamState) cancelStreamState(entry.streamState);
      if (entry.splitState) entry.splitState.cancelled = true;
      wtSafeAbort(entry.abortController);
      entry.releaseSlot?.();
      getWatchInFlight.delete(k);
    }
  }

  function cancelUnclaimedGetWatchStreams() {
    abortUnclaimedGetWatchStreams(null, { includeUrgent: true });
  }

  function releaseAndClearMap(m) {
    if (m.size === 0) return;
    if (m === nextInFlight && rt.nextAbortControllers && rt.nextAbortControllers.size > 0) {
      const toAbort = [];
      for (const k of rt.nextAbortControllers.keys()) {
        if (m.has(k)) {
          toAbort.push(rt.nextAbortControllers.get(k));
          rt.nextAbortControllers.delete(k);
        }
      }
      for (let i = 0; i < toAbort.length; i++) wtSafeAbort(toAbort[i]);
    }
    if (m instanceof Map) {
      for (const rec of m.values()) wtCancelRecordPreparse(rec);
    }
    m.clear();
  }

  function clearWatchCaches() {
    rt.wGen += 1;
    cancelUnclaimedGetWatchStreams();
    shorts?.abortInFlight?.();
    for (let i = 0; i < wt2WatchClearMaps.length; i++) releaseAndClearMap(wt2WatchClearMaps[i]);
    if (rt.nextAbortControllers && rt.nextAbortControllers.size > 0) {
      const pending = [...rt.nextAbortControllers.values()];
      rt.nextAbortControllers.clear();
      for (let i = 0; i < pending.length; i++) wtSafeAbort(pending[i]);
    }
    shorts?.resetSequence?.();
  }

  function clearBrowseCaches() {
    rt.bGen += 1;
    wtCancelRecordPreparse(rt.homeRec);
    rt.homeRec = null;
    rt.homeWarmedAuth = '';
    for (let i = 0; i < wt2BrowseFlightMaps.length; i++) {
      const m = wt2BrowseFlightMaps[i];
      if (m.size === 0) continue;
      for (const entry of m.values()) {
        if (entry && !entry.claimed) wtSafeAbort(entry.abortController);
      }
    }
    for (let i = 0; i < wt2BrowseClearMaps.length; i++) releaseAndClearMap(wt2BrowseClearMaps[i]);
  }

  function pruneExpiredCaches(clearAll = false) {
    if (clearAll) {
      clearWatchCaches();
      clearBrowseCaches();
      return;
    }
    let now = 0;
    for (let i = 0; i < wt2PruneMaps.length; i++) {
      const m = wt2PruneMaps[i];
      if (m.size === 0) continue;
      if (now === 0) now = Date.now();
      for (const [k, rec] of m.entries()) {
        if (!rec || rec.expiresAt <= now) {
          wtCancelRecordPreparse(rec);
          m.delete(k);
        }
      }
    }
    if (ytSpecGetWatch.size > 0) {
      if (now === 0) now = Date.now();
      for (const [k, exp] of ytSpecGetWatch.entries()) {
        if (!exp || exp <= now) ytSpecGetWatch.delete(k);
      }
    }
  }

  // 3. Submodule wiring & exact lifecycle event ordering
  boost.wrapYt();
  win.addEventListener?.('script-load-dpj', boost.wrapYt);
  runWhenDomReady(ctx, boost.wrapYt);
  onSharedEvent(win, 'load', boost.wrapYt, { passive: true });

  const scannerApi = createStreamScanner(ctx, rt);
  rt.warmKnownGv = scannerApi.warmKnownGv;
  if (wtIsWatchOrLivePath(win) || (win.location?.pathname || '').startsWith('/shorts/')) {
    if (!scannerApi.warmInitialPlayer()) {
      runWhenDomReady(ctx, () => scannerApi.warmInitialPlayer());
    }
  }
  const hist = createHistoryCache(ctx, rt);
  const pf = createWatchTurboPrefetcher(ctx, rt, scannerApi);
  shorts = createShortsTurbo(ctx, rt, scannerApi, boost);
  pf.shorts = shorts.prefetch;
  rt.markShortId = shorts.markId;
  attachAutoplayPrefetch(ctx, rt, pf);
  const handleFetch = createWatchTurboFetchHandlers(ctx, rt, scannerApi, hist, boost, shorts);

  onSharedEvent(win, 'yt-navigate-start', (ev) => {
    const destUrl = ev?.detail?.url || '';
    const navUrl = typeof destUrl === 'string' ? destUrl : '';
    rt.lastNavStartAt = Date.now();
    rt.navPending = true;
    const prevNavW = rt.navW;
    const prevNavB = rt.navB;
    const prevNavS = rt.navS;
    recordNavTargetFromEndpoint(ev?.detail?.endpoint, destUrl);
    const curWatchVid = getCachedCurrentVideoId();
    const destWatchVid = rt.navW?.target?.videoId || extractCurrentVideoId(navUrl, win.location?.origin || 'https://www.youtube.com');
    if (!curWatchVid || !destWatchVid || destWatchVid !== curWatchVid) {
      rt.abortWatchNextConts(destWatchVid || null);
    }
    if (
      rt.navS &&
      !rt.navS.sequenceParams &&
      prevNavS &&
      prevNavS.videoId === rt.navS.videoId &&
      prevNavS.sequenceParams &&
      Date.now() - prevNavS.ts < 1500
    ) {
      rt.navS.sequenceParams = prevNavS.sequenceParams;
    }
    if (!rt.navW && !rt.navS && !rt.navB) {
      if (prevNavW && Date.now() - prevNavW.ts < 500) {
        rt.navW = { target: prevNavW.target, ts: prevNavW.ts, confirmed: true };
      } else if (
        prevNavB &&
        Date.now() - prevNavB.ts < 500 &&
        !(ev?.detail?.endpoint?.browseEndpoint?.params) &&
        (!navUrl || WT_HANDLE_PATH_RE.test(navUrl))
      ) {
        rt.navB = prevNavB;
      }
    } else if (
      rt.navW?.target &&
      prevNavW?.target &&
      rt.navW.target.videoId === prevNavW.target.videoId &&
      !rt.navW.target.startTimeSecs &&
      prevNavW.target.startTimeSecs
    ) {
      rt.navW.hintStartTimeSecs = prevNavW.target.startTimeSecs;
    }
    const isWatchDest =
      navUrl.includes('/watch') ||
      navUrl.includes('/live/') ||
      Boolean(rt.navW) ||
      (!navUrl && !rt.navB && !rt.navS && wtIsWatchOrLivePath(win));
    const isShortsDest =
      WT_SHORTS_NAV_RE.test(navUrl) || Boolean(rt.navS);
    shorts.onShortsNavStart(isShortsDest);
    if (isWatchDest) {
      if (getWatchInFlight.size > 0) {
        const hintT = rt.navW?.hintStartTimeSecs || prevNavW?.target?.startTimeSecs || null;
        const keepKeys = rt.navW?.target ? getWatchLookupKeys(rt.navW.target, hintT) : null;
        const keepPrefix = rt.navW?.target?.videoId
          ? `gw:${rt.navW.target.videoId}:${rt.navW.target.playlistId || ''}:`
          : destWatchVid
            ? `gw:${destWatchVid}:`
            : null;
        abortUnclaimedGetWatchStreams(keepKeys, { includeUrgent: false, keepPrefix });
      }
      hist.invFeed();
    } else {
      abortUnclaimedGetWatchStreams(null, { includeUrgent: true });
      if (isShortsDest && rt.navS?.videoId) shorts.markId(rt.navS.videoId);
    }
    if (isWatchDest || isShortsDest) {
      boost.markNavStart();
      boost.boost(2500);
      ctx.onWarmPlayerAssets?.();
    } else {
      boost.markNavPlaying?.();
    }
    boost.wrapYt();
  }, { passive: true });

  function prefetchWatchComments() {
    return false;
  }

  onSharedEvent(win, 'yt-page-data-fetched', (ev) => {
    const pd = ev?.detail?.pageData;
    const curPath = win.location?.pathname || '';
    const isWatchPage = curPath === '/watch' || (isStr(pd?.url) && pd.url.includes('/watch'));
    if (!isWatchPage) return;
    boost.boost(2500);
  }, { passive: true });

  onSharedEvent(win, 'yt-navigate-finish', () => {
    rt.navPending = false;
    rt.pendNav = null;
    rt.navW = null;
    rt.navB = null;
    rt.navS = null;
    const curVid = getCachedCurrentVideoId();
    rt.abortWatchNextConts(curVid);
    if (config.warpWatchPrefetch || config.warpBrowsePrefetch) {
      if (auth.isLoggedIn() && (!auth.captured.hasAuth || auth.getAuthAgeMs() > 180_000)) {
        auth.refreshSapisidAuth({ force: true });
      }
    }
    abortUnclaimedGetWatchStreams(null, {
      includeUrgent: true,
      keepPrefix: curVid ? `gw:${curVid}:` : null,
    });
    if (wtIsWatchOrLivePath(win)) {
      boost.boost(2500);
      hist.invFeed();
    } else if ((win.location?.pathname || '').startsWith('/shorts/')) {
      boost.boost(2500);
      const curShortVid = getCachedCurrentVideoId();
      if (curShortVid) shorts.markId(curShortVid);
      shorts.onShortsNavFinish(curShortVid);
    }
    pruneExpiredCaches(false);
    boost.wrapYt();
  }, { passive: true });

  onSharedEvent(win, 'popstate', () => {
    rt.abortWatchNextConts(getCachedCurrentVideoId());
    clearActiveNav(true);
    const now = Date.now();
    rt.popUntil = now + 2500;
    const href = win.location?.href;
    if (isStr(href) && href) {
      const origin = win.location?.origin;
      const watchTarget = extractWatchTarget(href, origin);
      if (watchTarget && watchTarget.videoId) {
        rt.navW = { target: watchTarget, ts: now, confirmed: true };
      } else {
        const browseTarget = extractBrowseTarget(href, origin);
        if (browseTarget && browseTarget.browseId && !LOCAL_ONLY_BROWSE_IDS.has(browseTarget.browseId)) {
          rt.navB = { key: getBrowseCacheKey(browseTarget.browseId, browseTarget.params), ts: now };
        }
      }
    }
  }, { passive: true });

  // 4. Standalone fetch() wrapper (when net-pipeline unified fetch is not active)
  if (!ctx.useUnifiedFetch && nativeFetch) {
    win.fetch = function hyperWatchFetch(input, init) {
      const urlStr = getRequestUrl(input);
      return handleFetch(input, init, urlStr, nativeFetch, this, arguments);
    };
  }

  // 5. Confirmed-intent navigation listeners (pointerdown, click, Enter, submit, seek/fullscreen)
  attachWatchTurboInteractions(ctx, rt, pf, boost);
  if (config.warpWatchPrefetch || config.warpBrowsePrefetch) {
    if (wtIsWatchOrLivePath(win)) {
      let coldAuthWarmed = false;
      const warmColdAuth = () => {
        if (coldAuthWarmed) return;
        coldAuthWarmed = true;
        auth.refreshSapisidAuth();
      };
      const scheduleColdAuthIdle = () => {
        if (coldAuthWarmed) return;
        scheduleIdle(natives, warmColdAuth, 2000, 0, win);
      };
      if (!doc || !doc.readyState || doc.readyState === 'complete' || !isFn(win.addEventListener)) {
        scheduleColdAuthIdle();
      } else {
        win.addEventListener('load', scheduleColdAuthIdle, { once: true, passive: true });
      }
    } else {
      runWhenDomReady(ctx, () => auth.refreshSapisidAuth());
    }
  }

  let hiddenPurgeTimer = null;
  function clearHiddenPurgeTimer() {
    if (hiddenPurgeTimer !== null && isFn(natives.clearTimeout)) {
      natives.clearTimeout(hiddenPurgeTimer);
    }
    hiddenPurgeTimer = null;
  }

  function updateConfig() {
    if (!config.enabled) clearHiddenPurgeTimer();
    if (!config.enabled || !config.warpWatchPrefetch) clearWatchCaches();
    if (!config.enabled || !config.warpBrowsePrefetch) clearBrowseCaches();
    if (config.enabled && (config.warpWatchPrefetch || config.warpBrowsePrefetch) && auth.isLoggedIn() && !auth.captured.hasAuth) {
      auth.refreshSapisidAuth();
    }
  }

  onSharedEvent(doc, 'visibilitychange', () => {
    if (doc.hidden) {
      cancelUnclaimedGetWatchStreams();
      pruneExpiredCaches(false);
      if (config.enabled && hiddenPurgeTimer === null && isFn(natives.setTimeout)) {
        hiddenPurgeTimer = natives.setTimeout(() => {
          hiddenPurgeTimer = null;
          if (config.enabled && doc.hidden) pruneExpiredCaches(false);
        }, 1_500);
      }
    } else {
      clearHiddenPurgeTimer();
      if (config.enabled && (config.warpWatchPrefetch || config.warpBrowsePrefetch) && auth.isAuthStale()) {
        auth.refreshSapisidAuth({ force: true });
      }
    }
  }, { passive: true });

  function isWatchNavActive() {
    if (rt.navW && Date.now() - rt.navW.ts < 15_000) return true;
    const pNav = getActivePendingNav();
    return Boolean(pNav && isStr(pNav.url) && pNav.url.includes('/watch'));
  }

  function isShortsNavActive(videoId = null) {
    if (videoId && knownShortsIds.has(videoId)) return true;
    if (
      rt.navS &&
      Date.now() - rt.navS.ts < 15_000 &&
      (!videoId || !rt.navS.videoId || rt.navS.videoId === videoId)
    ) {
      return true;
    }
    const pNav = getActivePendingNav();
    return Boolean(
      pNav &&
        isStr(pNav.url) &&
        pNav.url.includes('/shorts/') &&
        (!videoId || !pNav.videoId || pNav.videoId === videoId)
    );
  }

  function invalidateVideo(videoId) {
    if (!isStr(videoId) || !videoId) return;
    const gwPrefix = `gw:${videoId}:`;
    for (const [k, rec] of getWatchCache.entries()) {
      if (isStr(k) && k.startsWith(gwPrefix)) {
        wtCancelRecordPreparse(rec);
        getWatchCache.delete(k);
      }
    }
    for (const [k, entry] of getWatchInFlight.entries()) {
      if (isStr(k) && k.startsWith(gwPrefix)) {
        if (entry?.streamState) cancelStreamState(entry.streamState);
        if (entry?.splitState) entry.splitState.cancelled = true;
        wtSafeAbort(entry?.abortController);
        entry?.releaseSlot?.();
        getWatchInFlight.delete(k);
      }
    }
    ytSpecGetWatch.delete(videoId);
  }

  return {
    handleFetch,
    captureFromFetch: auth.captureFromFetch,
    captureHeaders: auth.captureHeaders,
    capturePoToken: auth.capturePoToken,
    invalidateVideo,
    warmAuth: auth.warmAuth,
    prefetchWatchComments,
    isWatchNavActive,
    isShortsNavActive,
    updateConfig,
    pruneExpiredCaches,
  };
}
