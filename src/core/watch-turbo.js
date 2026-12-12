import { clearTimer, extractCurrentVideoId, getRequestUrl, getYtcfgValue, isFn, isObj, isStr, onSharedEvent, runWhenDomReady, scheduleIdle } from './dom-helpers.js';
import { extractCommentsTokenFromWatchNext } from './payload-trimmer.js';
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
import { createPredictiveNextPrefetcher } from './watch-turbo/predictive-next.js';
import { createPredictiveBrowsePrefetcher } from './watch-turbo/predictive-browse.js';
import { createOptimisticWatchUi } from './watch-turbo/optimistic-ui.js';
import { createWatchTurboFetchHandlers } from './watch-turbo/fetch-handlers.js';
import { attachAutoplayPrefetch, attachWatchTurboInteractions } from './watch-turbo/interactions.js';

export * from './watch-turbo/extractors.js';

export function installWatchTurbo(ctx) {
  const { win, doc, config, natives } = ctx;

  // 1. Warp Hydration Boost (Watch QUZ comments scheduler promotion + watch updatePageData unblock)
  const boost = ctx.idleBoost || createIdleSchedulerBoost(ctx);
  ctx.runWithWatchPageDataUpdate = boost.runWithWatchPageDataUpdate;

  // 2. Shared Runtime State (caches, auth/context capture, active SPA navigation targets)
  const nativeFetch = natives.fetch || (isFn(win.fetch) ? win.fetch.bind(win) : null);

  const nextCache = new Map();
  const nextInFlight = new Map();
  const commentsCache = new Map();
  const commentsInFlight = new Map();
  const getWatchCache = new Map();
  const getWatchInFlight = new Map();
  const ytSpecGetWatch = new Map();
  const shortsCache = new Map();
  const shortsInFlight = new Map();
  const shortsPlayerCache = new Map();
  const shortsPlayerInFlight = new Map();
  const knownShortsIds = new Set();
  const seenShortsMeta = new Set();
  const seenShortsPlayer = new Set();
  const browseCache = new Map();
  const browseInFlight = new Map();
  const historyCache = new Map();
  const searchPrefetchCache = new Map();
  const searchInFlight = new Map();

  let shorts = null;
  let predNext = null;
  let predBrowse = null;
  let optUi = null;
  let poTokenProbeMisses = 0;

  const auth = createWatchTurboAuthContext(ctx, () => {
    poTokenProbeMisses = 0;
    for (const rec of historyCache.values()) wtCancelRecordPreparse(rec);
    historyCache.clear();
    for (const rec of searchPrefetchCache.values()) wtCancelRecordPreparse(rec);
    searchPrefetchCache.clear();
    predNext?.clearAll?.();
    predBrowse?.clearAll?.();
    wtCancelRecordPreparse(rt.homeRec);
    rt.homeRec = null;
    rt.homeWarmedAuth = '';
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
    ctC: commentsCache,
    ctF: commentsInFlight,
    gwC: getWatchCache,
    gwF: getWatchInFlight,
    ytSpecGw: ytSpecGetWatch,
    shC: shortsCache,
    shF: shortsInFlight,
    shPC: shortsPlayerCache,
    shPF: shortsPlayerInFlight,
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
    hasSpecNext: null,
    claimSpecNext: null,
    onPredictivePointerDown: null,
    onPredictiveVideoPlaying: null,
    onPredictiveBrowsePointerDown: null,
    hasFreshExplicitBrowseCache: null,
    isStream: isStreamingWatchEnabled,
    curVid: getCachedCurrentVideoId,
    isVideoLoading: boost.isVideoLoading,
    seekBoost: triggerSeekBoost,
    navVid: extractNavVideoId,
    setPend: setPendingNav,
    getPend: getActivePendingNav,
    clrNav: clearActiveNav,
    onShortsPlaying: null,
    markShortId: null,
    bufferedGw: false,
    markBufferedGw: () => {
      rt.bufferedGw = true;
    },
    capPoToken: (sid) => {
      auth.capturePoToken(sid);
      if (auth.captured.poToken) poTokenProbeMisses = 0;
    },
    getPoToken: auth.getFreshPoToken,
    needsPoTokenCapture: () =>
      (!auth.captured.poToken && poTokenProbeMisses < 3) ||
      Boolean(auth.captured.poToken && Date.now() - auth.captured.poTokenAt >= 300_000),
    notePoTokenProbeMiss: () => {
      if (!auth.captured.poToken) poTokenProbeMisses += 1;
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
          : cleanUrl && (cleanUrl.includes('lc') || cleanUrl.includes('%'))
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
      (isStr(destUrl) && (destUrl.includes('lc') || destUrl.includes('%')) && hasLinkedCommentParam(win, destUrl)) ||
      (metaUrl && (metaUrl.includes('lc') || metaUrl.includes('%')) && hasLinkedCommentParam(win, metaUrl)) ||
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
      rt.navS = { videoId: ep.reelWatchEndpoint.videoId, ts: Date.now() };
      return;
    }
    const shortsId = extractShortsId(destUrl, win.location?.origin);
    if (shortsId) {
      rt.navS = { videoId: shortsId, ts: Date.now() };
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
    getWatchCache, ytSpecGetWatch, nextCache, nextInFlight, commentsCache, commentsInFlight,
    shortsCache, shortsInFlight, shortsPlayerCache, shortsPlayerInFlight, seenShortsMeta, seenShortsPlayer,
  ];
  const wt2BrowseFlightMaps = [browseInFlight, searchInFlight];
  const wt2BrowseClearMaps = [browseCache, browseInFlight, historyCache, searchPrefetchCache, searchInFlight];
  const wt2PruneMaps = [
    nextCache, commentsCache, getWatchCache, shortsCache, shortsPlayerCache,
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
    if (m instanceof Map) {
      for (const rec of m.values()) wtCancelRecordPreparse(rec);
    }
    m.clear();
  }

  function clearWatchCaches() {
    rt.wGen += 1;
    pendingCommentsToken = null;
    commentsDeferTimer = clearTimer(natives, commentsDeferTimer);
    cancelUnclaimedGetWatchStreams();
    shorts?.abortInFlight?.();
    for (let i = 0; i < wt2WatchClearMaps.length; i++) releaseAndClearMap(wt2WatchClearMaps[i]);
    shorts?.resetSequence?.();
    predNext?.clearAll?.();
    optUi?.clear?.();
  }

  function clearBrowseCaches() {
    rt.bGen += 1;
    wtCancelRecordPreparse(rt.homeRec);
    rt.homeRec = null;
    rt.homeWarmedAuth = '';
    predBrowse?.clearAll?.();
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
    predNext?.pruneExpired?.();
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
  rt.onShortsPlaying = () => shorts.onShortsPlaying?.();
  const autoplay = attachAutoplayPrefetch(ctx, rt, pf);
  predNext = createPredictiveNextPrefetcher(ctx, rt, scannerApi, pf);
  predBrowse = createPredictiveBrowsePrefetcher(ctx, rt, pf);
  optUi = createOptimisticWatchUi(ctx);
  if ((win.location?.pathname || '') === '/') {
    runWhenDomReady(ctx, () => {
      scheduleIdle(natives, () => predBrowse.snapshotInitialHome(), 1200, 0, win);
    });
  }
  rt.hasSpecNext = predNext.hasSpecNext;
  rt.claimSpecNext = predNext.claimSpecNext;
  let optPointerActivatedAt = 0;
  rt.onPredictivePointerDown = (anchor, target) => {
    predNext.onPointerDown(target);
    predBrowse.onPointerDown(null);
    optUi.captureFromCard(anchor, target);
    if (target?.videoId && wtIsWatchOrLivePath(win)) {
      if (optUi.activate(target.videoId, { failsafeMs: 600 })) {
        optPointerActivatedAt = Date.now();
      }
    }
  };
  if (doc && isFn(doc.addEventListener)) {
    onSharedEvent(doc, 'pointercancel', () => {
      if (!rt.navPending && optUi.isActive()) optUi.clear();
    }, { passive: true, capture: true });
  }
  let pendingCommentsToken = null;
  let pendingCommentsGen = 0;
  let commentsDeferTimer = null;
  let watchVideoPlayedForNav = false;

  function flushPendingWatchComments() {
    const tok = pendingCommentsToken;
    const gen = pendingCommentsGen;
    pendingCommentsToken = null;
    if (!tok || gen !== rt.wGen) return false;
    return pf.comments(tok);
  }

  function scheduleDeferredWatchComments() {
    if (!pendingCommentsToken || pendingCommentsGen !== rt.wGen) return;
    if (!config.enabled || !config.warpWatchPrefetch || rt.navPending || !watchVideoPlayedForNav) return;
    if (!wtIsWatchOrLivePath(win) || doc?.hidden === true) return;
    commentsDeferTimer = clearTimer(natives, commentsDeferTimer);
    const gen = rt.wGen;
    const sched = natives?.setTimeout || setTimeout;
    commentsDeferTimer = sched(() => {
      commentsDeferTimer = null;
      if (rt.wGen !== gen || rt.navPending || !pendingCommentsToken || doc?.hidden === true) return;
      scheduleIdle(
        natives,
        () => {
          if (rt.wGen !== gen || rt.navPending || !pendingCommentsToken || doc?.hidden === true) return;
          flushPendingWatchComments();
        },
        1500,
        0,
        win
      );
    }, 1500);
  }

  rt.onPredictiveVideoPlaying = () => {
    if (watchVideoPlayedForNav) return;
    if (!doc?.hidden && win.navigator?.connection?.saveData !== true) {
      watchVideoPlayedForNav = true;
    }
    scheduleDeferredWatchComments();
    predNext.onVideoPlaying();
    predBrowse.onVideoPlaying();
  };
  rt.onPredictiveBrowsePointerDown = (browseKey) => predBrowse.onPointerDown(browseKey);
  rt.hasFreshExplicitBrowseCache = (browseKey) => predBrowse.hasFreshExplicitCache(browseKey);
  const handleFetch = createWatchTurboFetchHandlers(ctx, rt, scannerApi, hist, boost, shorts);

  onSharedEvent(win, 'yt-navigate-start', (ev) => {
    const destUrl = ev?.detail?.url || '';
    const navUrl = typeof destUrl === 'string' ? destUrl : '';
    if ((win.location?.pathname || '') === '/' && navUrl && navUrl !== '/') {
      predBrowse.snapshotInitialHome();
    }
    autoplay.reset();
    pendingCommentsToken = null;
    commentsDeferTimer = clearTimer(natives, commentsDeferTimer);
    watchVideoPlayedForNav = false;
    commentsCache.clear();
    commentsInFlight.clear();
    rt.lastNavStartAt = Date.now();
    rt.navPending = true;
    const prevNavW = rt.navW;
    const prevNavB = rt.navB;
    recordNavTargetFromEndpoint(ev?.detail?.endpoint, destUrl);
    if (!rt.navW && !rt.navS && !rt.navB) {
      if (prevNavW && Date.now() - prevNavW.ts < 500) {
        rt.navW = { target: prevNavW.target, ts: prevNavW.ts, confirmed: true };
      } else if (
        prevNavB &&
        Date.now() - prevNavB.ts < 500 &&
        !(ev?.detail?.endpoint?.browseEndpoint?.params) &&
        (!navUrl || /^\/@[^/?#]+\/?$/.test(navUrl))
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
      destUrl.includes('/watch') ||
      destUrl.includes('/live/') ||
      Boolean(rt.navW) ||
      (!destUrl && !rt.navB && !rt.navS && wtIsWatchOrLivePath(win));
    const isShortsDest =
      destUrl.includes('/shorts/') || destUrl === '/shorts' || Boolean(rt.navS);
    shorts.onShortsNavStart(isShortsDest);
    if (isWatchDest) {
      if (getWatchInFlight.size > 0) {
        const hintT = rt.navW?.hintStartTimeSecs || prevNavW?.target?.startTimeSecs || null;
        const keepKeys = rt.navW?.target ? getWatchLookupKeys(rt.navW.target, hintT) : null;
        const keepPrefix = rt.navW?.target?.videoId
          ? `gw:${rt.navW.target.videoId}:${rt.navW.target.playlistId || ''}:`
          : null;
        abortUnclaimedGetWatchStreams(keepKeys, { includeUrgent: false, keepPrefix });
      }
      predNext.onNavStart(rt.navW?.target || null);
      const destWatchVid = rt.navW?.target?.videoId || extractNavVideoId(navUrl);
      if (destWatchVid) {
        optUi.activate(destWatchVid, { fromNavStart: true });
      } else if (!(optUi.isActive() && Date.now() - optPointerActivatedAt < 500)) {
        optUi.clear();
      }
      hist.invFeed();
    } else {
      abortUnclaimedGetWatchStreams(null, { includeUrgent: true });
      predNext.onNavStart(null);
      optUi.clear();
      if (isShortsDest && rt.navS?.videoId) shorts.markId(rt.navS.videoId);
    }
    predBrowse.onNavStart(rt.navB?.key || null);
    if (isWatchDest || isShortsDest) {
      boost.markNavStart();
      boost.boost(2500);
      ctx.onWarmPlayerAssets?.();
    } else {
      boost.markNavPlaying?.();
    }
    boost.wrapYt();
  }, { passive: true });

  function prefetchWatchComments(wnData) {
    if (!config.enabled || !config.warpWatchPrefetch || !isObj(wnData)) return false;
    if (scannerApi.isLcFor()) return false;
    const tok = extractCommentsTokenFromWatchNext(wnData);
    if (!tok) return false;
    pendingCommentsToken = tok;
    pendingCommentsGen = rt.wGen;
    scheduleDeferredWatchComments();
    return false;
  }

  onSharedEvent(win, 'yt-page-data-fetched', (ev) => {
    const pd = ev?.detail?.pageData;
    const curPath = win.location?.pathname || '';
    const isWatchPage = curPath === '/watch' || (isStr(pd?.url) && pd.url.includes('/watch'));
    if (!isWatchPage) return;
    boost.boost(2500);
    if (isObj(pd?.response)) {
      prefetchWatchComments(pd.response);
    }
  }, { passive: true });

  onSharedEvent(win, 'yt-page-data-updated', () => {
    optUi.onNavReady();
    predNext.onPageDataUpdated();
    predBrowse.onPageDataUpdated();
  }, { passive: true });

  onSharedEvent(win, 'yt-navigate-finish', () => {
    optUi.onNavReady();
    rt.navPending = false;
    rt.pendNav = null;
    rt.navW = null;
    rt.navB = null;
    rt.navS = null;
    if (auth.isLoggedIn() && (!auth.captured.hasAuth || auth.getAuthAgeMs() > 180_000)) {
      auth.refreshSapisidAuth({ force: true });
    }
    abortUnclaimedGetWatchStreams(null, { includeUrgent: true });
    if (wtIsWatchOrLivePath(win)) {
      boost.boost(2500);
      hist.invFeed();
      if (!watchVideoPlayedForNav) {
        const v = doc?.querySelector?.('#movie_player video');
        if (v && v.readyState >= 2) {
          rt.onPredictiveVideoPlaying();
        }
      }
      scheduleDeferredWatchComments();
    } else if ((win.location?.pathname || '').startsWith('/shorts/')) {
      boost.boost(2500);
      const curShortVid = getCachedCurrentVideoId();
      if (curShortVid) shorts.markId(curShortVid);
      shorts.onShortsNavFinish(curShortVid);
      const activeShortVideo = doc?.querySelector?.('#shorts-player video');
      if (activeShortVideo && activeShortVideo.readyState >= 2 && !activeShortVideo.paused) {
        rt.onShortsPlaying?.();
      }
    }
    pruneExpiredCaches(false);
    boost.wrapYt();
  }, { passive: true });

  onSharedEvent(win, 'popstate', () => {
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

  // 5. Confirmed-intent navigation listeners (pointerdown, touchstart, focusin, Enter, submit, seek/fullscreen)
  attachWatchTurboInteractions(ctx, rt, pf, boost);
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

  function updateConfig() {
    if (!config.enabled || !config.warpWatchPrefetch) clearWatchCaches();
    if (!config.enabled || !config.predictiveWatchUi) {
      predNext?.clearAll?.();
      optUi?.clear?.();
    }
    if (!config.enabled || !config.warpBrowsePrefetch || !config.predictiveWatchUi) {
      predBrowse?.clearAll?.();
    }
    if (!config.enabled || !config.warpBrowsePrefetch) clearBrowseCaches();
  }

  let hiddenPurgeTimer = null;
  onSharedEvent(doc, 'visibilitychange', () => {
    if (doc.hidden) {
      commentsDeferTimer = clearTimer(natives, commentsDeferTimer);
      cancelUnclaimedGetWatchStreams();
      predBrowse?.onHidden?.();
      pruneExpiredCaches(false);
      if (hiddenPurgeTimer === null && isFn(natives.setTimeout)) {
        hiddenPurgeTimer = natives.setTimeout(() => {
          hiddenPurgeTimer = null;
          if (doc.hidden) pruneExpiredCaches(true);
        }, 6_000);
      }
    } else {
      hiddenPurgeTimer = clearTimer(natives, hiddenPurgeTimer);
      if (config.enabled && auth.isAuthStale()) {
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

  return {
    handleFetch,
    captureFromFetch: auth.captureFromFetch,
    captureHeaders: auth.captureHeaders,
    capturePoToken: auth.capturePoToken,
    warmAuth: auth.warmAuth,
    prefetchWatchComments,
    isWatchNavActive,
    isShortsNavActive,
    updateConfig,
    pruneExpiredCaches,
  };
}
