import { SAFE_YTI_HEADERS, clearTimer, extractCurrentVideoId, forEachHeader, getRequestUrl, getYtcfgValue, isFn, isObj, isStr, onSharedEvent, runWhenDomReady } from './dom-helpers.js';
import {
  LOCAL_ONLY_BROWSE_IDS,
  getBrowseCacheKey,
  parseOriginUrl,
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
  sanitizeCapturedApiUrl,
} from './watch-turbo/body-utils.js';
import { createIdleSchedulerBoost } from './watch-turbo/idle-scheduler.js';
import { createCommentsAndScanner } from './watch-turbo/comments-scanner.js';
import { createHistoryCache } from './watch-turbo/history-cache.js';
import { createWatchTurboPrefetcher } from './watch-turbo/prefetch.js';
import { createShortsTurbo } from './watch-turbo/shorts-turbo.js';
import { createWatchSidebarPrefetch } from './watch-turbo/sidebar-prefetch.js';
import { attachAutoplayPrefetch } from './watch-turbo/autoplay-prefetch.js';
import { createWatchTurboFetchHandlers } from './watch-turbo/fetch-handlers.js';
import { attachWatchTurboInteractions } from './watch-turbo/interactions.js';

export * from './watch-turbo/extractors.js';

export function installWatchTurbo(ctx) {
  const { win, doc, config, natives } = ctx;

  // 1. Warp Hydration Boost (opt-in requestIdleCallback time-slicing + Watch comments job acceleration)
  const boost = createIdleSchedulerBoost(ctx);
  boost.ensure();

  // 2. Shared Runtime State (caches, auth/context capture, active SPA navigation targets)
  const captured = {
    apiUrl: null,
    playerUrl: null,
    getWatchUrl: null,
    browseUrl: null,
    searchUrl: null,
    reelItemWatchUrl: null,
    shortsDisablePr: null,
    shortsDefaultPlayerParams: null,
    headers: null,
    context: null,
    hasAuth: false,
    subsSettingsState: null,
    poToken: null,
    poTokenAt: 0,
  };
  const nativeFetch = natives.fetch || (isFn(win.fetch) ? win.fetch.bind(win) : null);

  let sharedDecoder = null;
  let sharedEncoder = null;
  const makeLazyCodec = (name, getCached, setCached) => () => {
    const cached = getCached();
    if (cached) return cached;
    const Ctor = win[name] || globalThis[name];
    if (!isFn(Ctor)) return null;
    try {
      const inst = new Ctor();
      setCached(inst);
      return inst;
    } catch {
      return null;
    }
  };
  const getTextDecoder = makeLazyCodec('TextDecoder', () => sharedDecoder, (v) => { sharedDecoder = v; });
  const getTextEncoder = makeLazyCodec('TextEncoder', () => sharedEncoder, (v) => { sharedEncoder = v; });

  function isMobileYouTube() {
    const clientName = getYtcfgValue(win, 'INNERTUBE_CLIENT_NAME');
    if (clientName === 'MWEB') return true;
    if (clientName === 'WEB') return false;
    const hostOrOrigin = String(win.location?.hostname || win.location?.origin || '');
    return hostOrOrigin.startsWith('m.') || hostOrOrigin.includes('://m.');
  }

  function getContext() {
    return captured.context || getYtcfgValue(win, 'INNERTUBE_CONTEXT') || null;
  }

  function isLoggedIn() {
    return Boolean(getYtcfgValue(win, 'LOGGED_IN'));
  }

  function getApiUrl(endpoint, capturedUrl) {
    const cleanCaptured = sanitizeCapturedApiUrl(capturedUrl);
    if (cleanCaptured) return cleanCaptured;
    const key = getYtcfgValue(win, 'INNERTUBE_API_KEY');
    return key
      ? `/youtubei/v1/${endpoint}?key=${encodeURIComponent(key)}&prettyPrint=false`
      : `/youtubei/v1/${endpoint}?prettyPrint=false`;
  }

  function buildAuthHeaders() {
    const out = { ...(captured.headers || {}), 'content-type': 'application/json' };
    if (!out['x-youtube-client-name']) {
      const cn = getYtcfgValue(win, 'INNERTUBE_CONTEXT_CLIENT_NAME');
      if (cn !== undefined && cn !== null) out['x-youtube-client-name'] = String(cn);
    }
    if (!out['x-youtube-client-version']) {
      const cv = getYtcfgValue(win, 'INNERTUBE_CONTEXT_CLIENT_VERSION');
      if (cv) out['x-youtube-client-version'] = String(cv);
    }
    if (!out['x-goog-eom-visitor-id']) {
      const eomVid = getYtcfgValue(win, 'EOM_VISITOR_DATA');
      if (eomVid) out['x-goog-eom-visitor-id'] = String(eomVid);
    }
    if (out['x-goog-eom-visitor-id']) {
      delete out['x-goog-visitor-id'];
    } else if (!out['x-goog-visitor-id']) {
      const vid = getYtcfgValue(win, 'VISITOR_DATA');
      if (vid) out['x-goog-visitor-id'] = String(vid);
    }
    if (!out['x-youtube-bootstrap-logged-in']) {
      const li = getYtcfgValue(win, 'LOGGED_IN');
      if (li !== undefined) out['x-youtube-bootstrap-logged-in'] = String(Boolean(li));
    }
    if (isLoggedIn()) {
      if (!out['x-origin']) {
        out['x-origin'] = win.location?.origin || 'https://www.youtube.com';
      }
      if (!out['x-goog-authuser']) {
        const si = getYtcfgValue(win, 'SESSION_INDEX');
        const siStr = si !== undefined && si !== null ? String(si).trim() : '';
        out['x-goog-authuser'] = siStr || '0';
      }
      if (!out['x-goog-pageid']) {
        const pid = getYtcfgValue(win, 'DELEGATED_SESSION_ID');
        const pidStr = pid !== undefined && pid !== null ? String(pid).trim() : '';
        if (pidStr) out['x-goog-pageid'] = pidStr;
      }
    }
    return out;
  }

  function captureContext(parsed) {
    const c = parsed?.context;
    if (isObj(c) && !Array.isArray(c) && c.client?.clientScreen !== 'CHANNEL') {
      const graft = c.client?.mainAppWebInfo?.graftUrl;
      if (!(isStr(graft) && graft.includes('/shorts/') && captured.context)) captured.context = c;
    }
  }

  // When YouTube streams /get_watch, it never calls /next on click, so prefetching /next is pure waste.
  function isStreamingWatchEnabled() {
    const flags = getYtcfgValue(win, 'EXPERIMENT_FLAGS');
    return Boolean(flags && (flags.web_streaming_watch || flags.mweb_streaming_watch));
  }

  function getLocationKey() {
    return `${win.location?.href || ''}\0${win.location?.search || ''}`;
  }

  function extractNavVideoId(rawUrl) {
    if (!rawUrl || !isStr(rawUrl)) return null;
    const origin = win.location?.origin;
    if (origin) {
      const isRootRel = rawUrl.charCodeAt(0) === 47 && rawUrl.charCodeAt(1) !== 47;
      if (!isRootRel) {
        let sameOriginPrefix = false;
        if (rawUrl.startsWith(origin)) {
          const after = rawUrl.charCodeAt(origin.length);
          sameOriginPrefix = Number.isNaN(after) || after === 47 || after === 63 || after === 35;
        }
        if (!sameOriginPrefix) {
          const u = parseOriginUrl(rawUrl, origin);
          if (!u) return null;
        }
      }
    }
    return extractCurrentVideoId(rawUrl, origin || 'https://www.youtube.com');
  }

  const nextCache = new Map();
  const nextInFlight = new Map();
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
  const contCache = new Map();
  const contInFlight = new Map();
  const historyCache = new Map();
  const searchPrefetchCache = new Map();
  const searchInFlight = new Map();
  const prewarmedUrls = new Set();

  let lastHeaderCaptureAt = 0;
  let authGeneratedAt = 0;
  let authSource = '';
  let authGeneratedWithUid = false;
  let generatedAuthBackoffUntil = 0;
  let lastHistoryAuthKey = '';
  let com = null;
  let shorts = null;
  let interactions = null;
  let sidebarPrefetch = null;

  // Compact shared runtime state passed across watch-turbo submodules
  const rt = {
    cap: captured,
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
    shIds: knownShortsIds,
    shSeenMeta: seenShortsMeta,
    shSeenPlayer: seenShortsPlayer,
    brC: browseCache,
    brF: browseInFlight,
    homeRec: null,
    homeWarmedAt: 0,
    homeWarmedAuth: '',
    ctC: contCache,
    ctF: contInFlight,
    hiC: historyCache,
    srC: searchPrefetchCache,
    srF: searchInFlight,
    pwU: prewarmedUrls,
    actPf: 0,
    wGen: 0,
    bGen: 0,
    cGen: 0,
    popUntil: 0,
    seekUntil: 0,
    lastNavStartAt: 0,
    navPending: false,
    navW: null,
    navB: null,
    navS: null,
    pendNav: null,
    dec: getTextDecoder,
    enc: getTextEncoder,
    isMob: isMobileYouTube,
    capCtx: captureContext,
    capFetch: captureFromFetch,
    ctx: getContext,
    apiUrl: getApiUrl,
    authHdr: buildAuthHeaders,
    authKey: getAuthKey,
    canPf: canPrefetch,
    canStart: canStartPrefetch,
    refreshAuth: refreshSapisidAuth,
    onAuthRejected: handleAuthRejected,
    isAuthExpired,
    isAuthStale,
    isLoggedIn,
    abortHover: abortUnclaimedGetWatchStreams,
    isStream: isStreamingWatchEnabled,
    isVideoLoading: boost.isVideoLoading,
    seekBoost: triggerSeekBoost,
    navVid: extractNavVideoId,
    setPend: setPendingNav,
    getPend: getActivePendingNav,
    clrNav: clearActiveNav,
    onGwReady: null,
    onPlayerReady: null,
    onSlotFreed: null,
    onScrollSettled: null,
    onPrefetchBackoff: null,
    onHoverTarget: null,
    onAutoplayTarget: null,
    onVideoPlaying: null,
    onShortsPlaying: null,
    markShortId: null,
    pauseSidebar: null,
    bufferedGw: false,
    markBufferedGw: () => {
      rt.bufferedGw = true;
    },
    capPoToken: capturePoToken,
    getPoToken: getFreshPoToken,
    isPoTokenAging: () => Boolean(captured.poToken && Date.now() - captured.poTokenAt >= 300_000),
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
          : cleanUrl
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
      hasLinkedCommentParam(win, destUrl) ||
      hasLinkedCommentParam(win, metaUrl) ||
      Boolean(!navUrl && prevNav && weVid && prevNav.videoId === weVid && prevNav.hasLc);
    if (navUrl) {
      setPendingNav(navUrl, weVid, 15_000, navHasLc);
    } else if (prevNav && weVid && prevNav.videoId === weVid) {
      setPendingNav(prevNav.url, weVid, 15_000, prevNav.hasLc);
    } else {
      rt.pendNav = null;
    }

    if (navHasLc) {
      return;
    }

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
      if (LOCAL_ONLY_BROWSE_IDS.has(ep.browseEndpoint.browseId)) {
        return;
      }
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

  function captureHeaders(source) {
    if (!source) return;
    const delegatedIdRaw = getYtcfgValue(win, 'DELEGATED_SESSION_ID');
    const needsPageId = Boolean(
      delegatedIdRaw !== undefined && delegatedIdRaw !== null && String(delegatedIdRaw).trim()
    );
    const hasCompleteAuth = Boolean(
      captured.hasAuth &&
      authSource === 'captured' &&
      captured.headers &&
      captured.headers['x-goog-authuser'] &&
      (!needsPageId || captured.headers['x-goog-pageid'])
    );
    if (hasCompleteAuth && Date.now() - lastHeaderCaptureAt < 45_000) return;
    const out = captured.headers || {};
    let gotFirstAuth = false;
    const acceptHeader = (k, v) => {
      if (v === undefined || v === null) return;
      const lower = String(k).toLowerCase();
      if (!SAFE_YTI_HEADERS.has(lower)) return;
      const val = String(v).trim();
      if (!val) return;
      out[lower] = val;
      if (lower === 'authorization') {
        if (!captured.hasAuth) gotFirstAuth = true;
        captured.hasAuth = true;
        authSource = 'captured';
        generatedAuthBackoffUntil = 0;
        lastHeaderCaptureAt = Date.now();
      }
    };

    if (isFn(source.next)) return;
    forEachHeader(source, acceptHeader);
    if (Object.keys(out).length > 0) {
      captured.headers = out;
    }
    if (gotFirstAuth) {
      com.flushIfReady();
    }
  }

  function captureFromFetch(input, init) {
    const isStrInput = isStr(input);
    if (init && init.headers) captureHeaders(init.headers);
    else if (!isStrInput && input && input.headers) captureHeaders(input.headers);
  }

  function triggerSeekBoost(ms = 1500) {
    rt.seekUntil = Math.max(rt.seekUntil, Date.now() + ms);
    boost.boost(ms);
  }

  function getAuthAgeMs() {
    return Date.now() - Math.max(lastHeaderCaptureAt, authGeneratedAt);
  }

  function isAuthStale() {
    return isLoggedIn() && (!captured.hasAuth || getAuthAgeMs() > 180_000);
  }

  function isAuthExpired() {
    return isLoggedIn() && (!captured.hasAuth || getAuthAgeMs() > 300_000);
  }

  function canPrefetch(urgent = false) {
    if (!urgent && Date.now() < rt.seekUntil) return false;
    if (!getContext()) return false;
    if (isLoggedIn()) {
      if (!captured.hasAuth) {
        refreshSapisidAuth();
        return false;
      }
      const authAge = getAuthAgeMs();
      if (authAge > 180_000) {
        refreshSapisidAuth({ force: true });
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

  function handleAuthRejected(status) {
    if (status !== 401 && status !== 403) return;
    if (authSource === 'generated') {
      captured.hasAuth = false;
      authGeneratedAt = 0;
      authSource = '';
      authGeneratedWithUid = false;
      if (captured.headers) delete captured.headers.authorization;
      generatedAuthBackoffUntil = Date.now() + 60_000;
    }
  }

  let sapisidRefreshPromise = null;
  function refreshSapisidAuth({ force = false } = {}) {
    if (!isLoggedIn()) return null;
    if (Date.now() < generatedAuthBackoffUntil) return null;
    if (!force && captured.hasAuth) return null;
    if (sapisidRefreshPromise) return sapisidRefreshPromise;
    const subtle = win.crypto?.subtle || globalThis.crypto?.subtle;
    if (!subtle || !isFn(subtle.digest)) return null;
    let cookieStr = '';
    try { cookieStr = isStr(doc?.cookie) ? doc.cookie : ''; } catch { return null; }
    if (!cookieStr) return null;
    const entries = [];
    for (const [scheme, cname] of [['SAPISIDHASH', 'SAPISID'], ['SAPISID1PHASH', '__Secure-1PAPISID'], ['SAPISID3PHASH', '__Secure-3PAPISID']]) {
      const m = cookieStr.match(new RegExp(`(?:^|;\\s*)${cname}=([^;]+)`));
      if (m?.[1]) entries.push([scheme, m[1]]);
    }
    if (entries.length === 0) return null;
    const encoder = getTextEncoder();
    if (!encoder) return null;
    const origin = win.location?.origin || 'https://www.youtube.com';
    const rawUid = getYtcfgValue(win, 'USER_SESSION_ID');
    const uid = rawUid != null ? String(rawUid).trim() : '';
    const sec = Math.floor(Date.now() / 1000);
    const startCaptureAt = lastHeaderCaptureAt;
    const p = Promise.all(
      entries.map(([scheme, val]) => {
        const hashInput = uid ? `${uid} ${sec} ${val} ${origin}` : `${sec} ${val} ${origin}`;
        return Promise.resolve(subtle.digest('SHA-1', encoder.encode(hashInput))).then((buf) => {
          if (!buf) return null;
          const bytes = new Uint8Array(buf);
          let hex = '';
          for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
          return uid ? `${scheme} ${sec}_${hex}_u` : `${scheme} ${sec}_${hex}`;
        });
      })
    )
      .then((parts) => {
        if (lastHeaderCaptureAt > startCaptureAt) return true;
        const headerVal = parts.filter(Boolean).join(' ');
        if (!headerVal) return false;
        const out = captured.headers || {};
        out.authorization = headerVal;
        out['x-origin'] = origin;
        captured.headers = out;
        captured.hasAuth = true;
        authSource = 'generated';
        authGeneratedWithUid = Boolean(uid);
        authGeneratedAt = Date.now();
        com?.flushIfReady?.();
        return true;
      })
      .catch(() => false)
      .finally(() => {
        if (sapisidRefreshPromise === p) sapisidRefreshPromise = null;
      });
    sapisidRefreshPromise = p;
    return p;
  }

  function capturePoToken(sid) {
    if (isObj(sid) && isStr(sid.poToken) && sid.poToken) {
      captured.poToken = sid;
      captured.poTokenAt = Date.now();
    }
  }

  function getFreshPoToken() {
    if (!captured.poToken || Date.now() - captured.poTokenAt >= 600_000) return null;
    return captured.poToken;
  }

  function getAuthKey() {
    const loggedIn = getYtcfgValue(win, 'LOGGED_IN') ?? '';
    const sessionIdx = getYtcfgValue(win, 'SESSION_INDEX') ?? '';
    const delegatedId = getYtcfgValue(win, 'DELEGATED_SESSION_ID') ?? '';
    const authUser = captured.headers?.['x-goog-authuser'] ?? '';
    const pageId = captured.headers?.['x-goog-pageid'] ?? '';
    const key = `${loggedIn}:${sessionIdx}:${delegatedId}:${authUser}:${pageId}`;
    if (lastHistoryAuthKey && lastHistoryAuthKey !== key) {
      historyCache.clear(); searchPrefetchCache.clear();
      rt.homeRec = null; rt.homeWarmedAt = 0; rt.homeWarmedAuth = '';
      captured.poToken = null; captured.poTokenAt = 0;
    }
    lastHistoryAuthKey = key;
    return key;
  }

  function abortUnclaimedGetWatchStreams(keep = null, { includeUrgent = true, keepPrefix = null, lowPriorityOnly = false } = {}) {
    const isKept = (k) =>
      (keepPrefix && isStr(k) && k.startsWith(keepPrefix)) ||
      (keep !== null &&
        (isStr(keep) ? k === keep : Array.isArray(keep) ? keep.includes(k) : false));
    for (const [k, entry] of getWatchInFlight.entries()) {
      if (!entry || entry.claimed || isKept(k)) continue;
      if (!includeUrgent && entry.urgent) continue;
      if (lowPriorityOnly && !entry.lowPriority) continue;
      if (entry.streamState) {
        cancelStreamState(entry.streamState);
      }
      if (entry.splitState) {
        entry.splitState.cancelled = true;
      }
      try {
        entry.abortController?.abort?.();
      } catch {
        // Ignore abort errors
      }
      entry.releaseSlot?.();
      getWatchInFlight.delete(k);
    }
  }

  function cancelUnclaimedGetWatchStreams() {
    abortUnclaimedGetWatchStreams(null, { includeUrgent: true });
  }

  function clearWatchCaches() {
    rt.wGen += 1;
    cancelUnclaimedGetWatchStreams();
    for (const m of [
      getWatchCache, ytSpecGetWatch, nextCache, nextInFlight, shortsCache, shortsInFlight,
      shortsPlayerCache, shortsPlayerInFlight, seenShortsMeta, seenShortsPlayer,
    ]) m.clear();
    shorts?.resetSequence?.();
  }

  function clearBrowseCaches() {
    rt.bGen += 1;
    rt.homeRec = null; rt.homeWarmedAt = 0; rt.homeWarmedAuth = '';
    for (const entry of browseInFlight.values()) {
      if (entry && !entry.claimed) {
        try { entry.abortController?.abort?.(); } catch {}
      }
    }
    for (const m of [browseCache, browseInFlight, historyCache, searchPrefetchCache, searchInFlight]) m.clear();
  }

  function clearCommentCaches() {
    rt.cGen += 1;
    contCache.clear();
    contInFlight.clear();
  }

  function pruneExpiredCaches(clearAll = false) {
    if (clearAll) {
      clearWatchCaches();
      clearBrowseCaches();
      clearCommentCaches();
      prewarmedUrls.clear();
      com.clearPrewarm();
      return;
    }
    const now = Date.now();
    for (const m of [
      nextCache, getWatchCache, shortsCache, shortsPlayerCache,
      browseCache, contCache, historyCache, searchPrefetchCache,
    ]) {
      for (const [k, rec] of m.entries()) {
        if (!rec || rec.expiresAt <= now) m.delete(k);
      }
    }
    for (const [k, exp] of ytSpecGetWatch.entries()) {
      if (!exp || exp <= now) ytSpecGetWatch.delete(k);
    }
    if (prewarmedUrls.size > 32) prewarmedUrls.clear();
  }

  // 3. Submodule wiring & exact lifecycle event ordering
  boost.wrapYt();
  win.addEventListener?.('script-load-dpj', boost.wrapYt);
  runWhenDomReady(ctx, boost.wrapYt);
  onSharedEvent(win, 'load', boost.wrapYt, { passive: true });

  com = createCommentsAndScanner(ctx, rt);
  const hist = createHistoryCache(ctx, rt);
  const pf = createWatchTurboPrefetcher(ctx, rt, com);
  shorts = createShortsTurbo(ctx, rt, com, boost);
  pf.shorts = shorts.prefetch;
  rt.markShortId = shorts.markId;
  sidebarPrefetch = createWatchSidebarPrefetch(ctx, rt, pf);
  rt.onGwReady = sidebarPrefetch.onGetWatchReady;
  rt.onPlayerReady = sidebarPrefetch.onPlayerReady;
  rt.onSlotFreed = sidebarPrefetch.onSlotFreed;
  rt.onScrollSettled = sidebarPrefetch.onScrollSettled;
  rt.onPrefetchBackoff = sidebarPrefetch.onBackoff;
  rt.onHoverTarget = sidebarPrefetch.onIntentionalHover;
  rt.onAutoplayTarget = sidebarPrefetch.onAutoplayTarget;
  rt.onVideoPlaying = sidebarPrefetch.onVideoPlaying;
  rt.onShortsPlaying = () => {
    sidebarPrefetch.onShortsPlaying?.();
    shorts.onShortsPlaying?.();
  };
  rt.pauseSidebar = sidebarPrefetch.pause;
  rt.onRouteReady = sidebarPrefetch.onRouteReady;
  const autoplay = attachAutoplayPrefetch(ctx, rt, pf);
  const handleFetch = createWatchTurboFetchHandlers(ctx, rt, com, hist, boost, shorts);

  onSharedEvent(win, 'yt-navigate-start', (ev) => {
    com.reset();
    autoplay.reset();
    sidebarPrefetch.reset();
    interactions?.armGuard();
    rt.lastNavStartAt = Date.now();
    rt.navPending = true;
    const prevNavW = rt.navW;
    const destUrl = ev?.detail?.url || '';
    recordNavTargetFromEndpoint(ev?.detail?.endpoint, destUrl);
    if (!rt.navW && !rt.navS && !rt.navB && prevNavW && Date.now() - prevNavW.ts < 500) {
      rt.navW = { target: prevNavW.target, ts: prevNavW.ts, confirmed: true };
    } else if (
      rt.navW?.target &&
      prevNavW?.target &&
      rt.navW.target.videoId === prevNavW.target.videoId &&
      !rt.navW.target.startTimeSecs &&
      prevNavW.target.startTimeSecs
    ) {
      rt.navW.hintStartTimeSecs = prevNavW.target.startTimeSecs;
    }
    const hintT = rt.navW?.hintStartTimeSecs || prevNavW?.target?.startTimeSecs || null;
    const keepKeys = rt.navW?.target ? getWatchLookupKeys(rt.navW.target, hintT) : null;
    const keepPrefix = rt.navW?.target?.videoId
      ? `gw:${rt.navW.target.videoId}:${rt.navW.target.playlistId || ''}:`
      : null;
    const isWatchDest =
      destUrl.includes('/watch') ||
      destUrl.includes('/live/') ||
      Boolean(rt.navW) ||
      (!destUrl && !rt.navB && !rt.navS && (win.location?.pathname === '/watch' || win.location?.pathname?.startsWith('/live/')));
    const isShortsDest =
      destUrl.includes('/shorts/') || destUrl === '/shorts' || Boolean(rt.navS);
    shorts.onShortsNavStart(isShortsDest);
    if (isWatchDest) {
      abortUnclaimedGetWatchStreams(keepKeys, { includeUrgent: false, keepPrefix });
      hist.invFeed();
    } else {
      abortUnclaimedGetWatchStreams(null, { includeUrgent: true });
      if (isShortsDest && rt.navS?.videoId) shorts.markId(rt.navS.videoId);
    }
    if (isWatchDest || isShortsDest) {
      boost.markNavStart();
      boost.boost(2500);
      ctx.onWarmPlayerAssets?.();
      ctx.onWarmMediaOrigin?.();
    } else {
      boost.markNavPlaying?.();
    }
    boost.wrapYt();
  }, { passive: true });

  onSharedEvent(win, 'yt-navigate-finish', (ev) => {
    rt.navPending = false;
    rt.pendNav = null;
    rt.navW = null;
    rt.navB = null;
    rt.navS = null;
    interactions?.armGuard();
    refreshSapisidAuth({ force: getAuthAgeMs() > 180_000 });
    abortUnclaimedGetWatchStreams(null, { includeUrgent: true });
    const curPath = win.location?.pathname || '';
    if (curPath === '/watch' || curPath.startsWith('/live/')) {
      boost.boost(2500);
      hist.invFeed();
      const navResp = ev?.detail?.response;
      const watchResp = navResp?.response || (navResp?.contents ? navResp : null);
      if (watchResp) {
        com.handlePageData(
          watchResp,
          navResp?.url || null,
          ev?.detail?.endpoint?.watchEndpoint?.videoId || navResp?.endpoint?.watchEndpoint?.videoId || null
        );
      }
      const activeVideo = doc?.querySelector?.('#movie_player video');
      if (activeVideo && activeVideo.readyState >= 3 && !activeVideo.paused) {
        sidebarPrefetch.onVideoPlaying();
      }
    } else if (curPath.startsWith('/shorts/')) {
      boost.boost(2500);
      const curShortVid = extractCurrentVideoId(win.location?.href);
      if (curShortVid) shorts.markId(curShortVid);
      shorts.onShortsNavFinish(curShortVid);
      const activeShortVideo = doc?.querySelector?.('#shorts-player video');
      if (activeShortVideo && activeShortVideo.readyState >= 2 && !activeShortVideo.paused) {
        rt.onShortsPlaying?.();
      }
    }
    pruneExpiredCaches(false);
    sidebarPrefetch.onNavFinish?.();
    boost.wrapYt();
  }, { passive: true });

  onSharedEvent(win, 'popstate', () => {
    com.reset();
    clearActiveNav(true);
    rt.popUntil = Date.now() + 2500;
  }, { passive: true });

  ctx.onInitialCommentsToken = com.handleInit;

  // 4. Standalone fetch() wrapper (when net-pipeline unified fetch is not active)
  if (!ctx.useUnifiedFetch && nativeFetch) {
    win.fetch = function hyperWatchFetch(input, init) {
      const urlStr = getRequestUrl(input);
      return handleFetch(input, init, urlStr, nativeFetch, this, arguments);
    };
  }

  // 5. Hover, pointerdown, touch, focus, search, seek/fullscreen, and FastClick listeners
  interactions = attachWatchTurboInteractions(ctx, rt, com, pf, boost);
  if (isFn(ctx.onDomReady)) {
    ctx.onDomReady(() => {
      refreshSapisidAuth();
      sidebarPrefetch.onRouteReady?.();
    });
  } else {
    refreshSapisidAuth();
    sidebarPrefetch.onRouteReady?.();
  }

  function updateConfig() {
    boost.ensure();
    if (!config.enabled) interactions.resetHover();
    if (!config.enabled || !config.warpWatchPrefetch) {
      sidebarPrefetch.reset();
      clearWatchCaches();
    }
    if (!config.enabled || !config.warpBrowsePrefetch) clearBrowseCaches();
    if (!config.enabled || !config.warpCommentsPrefetch) {
      com.clearPending();
      clearCommentCaches();
    }
  }

  let hiddenPurgeTimer = null;
  onSharedEvent(doc, 'visibilitychange', () => {
    if (doc.hidden) {
      sidebarPrefetch.pause();
      cancelUnclaimedGetWatchStreams();
      pruneExpiredCaches(false);
      if (hiddenPurgeTimer === null && isFn(natives.setTimeout)) {
        hiddenPurgeTimer = natives.setTimeout(() => {
          hiddenPurgeTimer = null;
          if (doc.hidden) pruneExpiredCaches(true);
        }, 15_000);
      }
    } else {
      hiddenPurgeTimer = clearTimer(natives, hiddenPurgeTimer);
      if (config.enabled && isAuthStale()) {
        refreshSapisidAuth({ force: true });
      }
      sidebarPrefetch.onVisible?.();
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

  function warmAuth() {
    if (!config.enabled || !isLoggedIn()) return;
    const rawUid = getYtcfgValue(win, 'USER_SESSION_ID');
    const hasUid = rawUid !== undefined && rawUid !== null && String(rawUid).trim().length > 0;
    if (captured.hasAuth) {
      if (hasUid && authSource === 'generated' && !authGeneratedWithUid) {
        refreshSapisidAuth({ force: true });
      }
      return;
    }
    if (hasUid || (doc?.readyState !== 'loading' && getYtcfgValue(win, 'INNERTUBE_CONTEXT') !== undefined)) {
      refreshSapisidAuth();
    }
  }
  return { handleFetch, captureFromFetch, captureHeaders, capturePoToken, warmAuth, isWatchNavActive, isShortsNavActive, updateConfig, pruneExpiredCaches };
}
