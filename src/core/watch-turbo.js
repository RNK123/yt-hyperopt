import {
  extractCurrentVideoId,
  getRequestUrl,
  getYtcfgValue,
  onSharedEvent,
} from './dom-helpers.js';
import {
  LOCAL_ONLY_BROWSE_IDS,
  SAFE_HEADERS,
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
    poToken: null,
    poTokenAt: 0,
  };
  const nativeFetch = natives.fetch || (typeof win.fetch === 'function' ? win.fetch.bind(win) : null);

  let sharedDecoder = null;
  function getTextDecoder() {
    if (sharedDecoder) return sharedDecoder;
    const TD = win.TextDecoder || globalThis.TextDecoder;
    if (typeof TD !== 'function') return null;
    try {
      sharedDecoder = new TD();
    } catch {
      return null;
    }
    return sharedDecoder;
  }

  let sharedEncoder = null;
  function getTextEncoder() {
    if (sharedEncoder) return sharedEncoder;
    const TE = win.TextEncoder || globalThis.TextEncoder;
    if (typeof TE !== 'function') return null;
    try {
      sharedEncoder = new TE();
    } catch {
      return null;
    }
    return sharedEncoder;
  }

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
    if (capturedUrl) return capturedUrl;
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
    if (!out['x-goog-visitor-id']) {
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
        if (siStr) out['x-goog-authuser'] = siStr;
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
    if (!c || typeof c !== 'object' || Array.isArray(c) || c.client?.clientScreen === 'CHANNEL') {
      return;
    }
    const graft = c.client?.mainAppWebInfo?.graftUrl;
    if (typeof graft === 'string' && graft.includes('/shorts/') && captured.context) {
      return;
    }
    captured.context = c;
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
    if (!rawUrl || typeof rawUrl !== 'string') return null;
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
  };

  function setPendingNav(url, videoId = null, ttlMs = 10_000, hasLcOverride = null) {
    const cleanUrl = typeof url === 'string' && url.length > 0 ? url : null;
    rt.pendNav = {
      url: cleanUrl,
      videoId:
        typeof videoId === 'string' && videoId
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

    const ep = endpoint && typeof endpoint === 'object' ? endpoint : null;
    const metaUrl = typeof ep?.commandMetadata?.webCommandMetadata?.url === 'string'
      ? ep.commandMetadata.webCommandMetadata.url
      : '';
    const navUrl = (typeof destUrl === 'string' && destUrl) || metaUrl || '';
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
          params: typeof we.params === 'string' && we.params ? we.params : null,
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
      if (!SAFE_HEADERS.has(lower)) return;
      const val = String(v).trim();
      if (!val) return;
      out[lower] = val;
      if (lower === 'authorization') {
        if (!captured.hasAuth) gotFirstAuth = true;
        captured.hasAuth = true;
        lastHeaderCaptureAt = Date.now();
      }
    };

    if (Array.isArray(source)) {
      for (let i = 0; i < source.length; i++) {
        const entry = source[i];
        if (Array.isArray(entry) && entry.length >= 2) acceptHeader(entry[0], entry[1]);
      }
    } else if (typeof source.next === 'function') {
      // Never drain single-use HeadersInit iterators via ES2025 Iterator.prototype.forEach before nativeFetch
      return;
    } else if (typeof source.forEach === 'function') {
      source.forEach((v, k) => acceptHeader(k, v));
    } else if (typeof source === 'object') {
      for (const [k, v] of Object.entries(source)) {
        acceptHeader(k, v);
      }
    }
    if (Object.keys(out).length > 0) {
      captured.headers = out;
    }
    if (gotFirstAuth) {
      com.flushIfReady();
    }
  }

  function captureFromFetch(input, init) {
    const isStrInput = typeof input === 'string';
    if (init && init.headers) captureHeaders(init.headers);
    else if (!isStrInput && input && input.headers) captureHeaders(input.headers);
  }

  function triggerSeekBoost(ms = 1500) {
    rt.seekUntil = Math.max(rt.seekUntil, Date.now() + ms);
    boost.boost(ms);
  }

  function canPrefetch(urgent = false) {
    if (!urgent && Date.now() < rt.seekUntil) return false;
    if (!getContext()) return false;
    if (isLoggedIn()) {
      if (!captured.hasAuth) {
        refreshSapisidAuth();
        return false;
      }
      const authAge = Date.now() - Math.max(lastHeaderCaptureAt, authGeneratedAt);
      if (authAge > 180_000) {
        refreshSapisidAuth({ force: true });
        if (!urgent && authAge > 600_000) return false;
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

  let sapisidRefreshInFlight = false;
  function refreshSapisidAuth({ force = false } = {}) {
    if (sapisidRefreshInFlight || !isLoggedIn()) return;
    if (!force && captured.hasAuth) return;
    const subtle = win.crypto?.subtle || globalThis.crypto?.subtle;
    if (!subtle || typeof subtle.digest !== 'function') return;
    let cookieStr = '';
    try {
      cookieStr = typeof doc?.cookie === 'string' ? doc.cookie : '';
    } catch {
      return;
    }
    if (!cookieStr) return;
    const readCookie = (name) => {
      const m = cookieStr.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
      return m ? m[1] : null;
    };
    const entries = [];
    const sapisid = readCookie('SAPISID');
    const sapisid1p = readCookie('__Secure-1PAPISID');
    const sapisid3p = readCookie('__Secure-3PAPISID');
    if (sapisid) entries.push(['SAPISIDHASH', sapisid]);
    if (sapisid1p) entries.push(['SAPISID1PHASH', sapisid1p]);
    if (sapisid3p) entries.push(['SAPISID3PHASH', sapisid3p]);
    if (entries.length === 0) return;
    const encoder = getTextEncoder();
    if (!encoder) return;
    sapisidRefreshInFlight = true;
    const origin = win.location?.origin || 'https://www.youtube.com';
    const sec = Math.floor(Date.now() / 1000);
    const startCaptureAt = lastHeaderCaptureAt;
    Promise.all(
      entries.map(([scheme, val]) =>
        Promise.resolve(subtle.digest('SHA-1', encoder.encode(`${sec} ${val} ${origin}`))).then((buf) => {
          if (!buf) return null;
          const bytes = new Uint8Array(buf);
          let hex = '';
          for (let i = 0; i < bytes.length; i++) {
            hex += bytes[i].toString(16).padStart(2, '0');
          }
          return `${scheme} ${sec}_${hex}`;
        })
      )
    )
      .then((parts) => {
        if (lastHeaderCaptureAt > startCaptureAt) return;
        const headerVal = parts.filter(Boolean).join(' ');
        if (!headerVal) return;
        const out = captured.headers || {};
        out.authorization = headerVal;
        out['x-origin'] = origin;
        captured.headers = out;
        captured.hasAuth = true;
        authGeneratedAt = Date.now();
        com?.flushIfReady?.();
      })
      .catch(() => {})
      .finally(() => {
        sapisidRefreshInFlight = false;
      });
  }

  function capturePoToken(sid) {
    if (sid && typeof sid === 'object' && typeof sid.poToken === 'string' && sid.poToken) {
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
      (keepPrefix && typeof k === 'string' && k.startsWith(keepPrefix)) ||
      (keep !== null &&
        (typeof keep === 'string' ? k === keep : Array.isArray(keep) ? keep.includes(k) : false));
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

  function pruneExpiredCaches(clearAll = false) {
    const caches = [
      nextCache,
      getWatchCache,
      shortsCache,
      shortsPlayerCache,
      browseCache,
      contCache,
      historyCache,
      searchPrefetchCache,
    ];
    if (clearAll) {
      rt.wGen += 1;
      rt.bGen += 1;
      rt.cGen += 1;
      cancelUnclaimedGetWatchStreams();
      nextInFlight.clear();
      shortsInFlight.clear();
      shortsPlayerInFlight.clear();
      seenShortsMeta.clear();
      seenShortsPlayer.clear();
      shorts?.resetSequence?.();
      rt.homeRec = null;
      rt.homeWarmedAt = 0;
      rt.homeWarmedAuth = '';
      browseInFlight.clear();
      contInFlight.clear();
      searchInFlight.clear();
      for (let i = 0; i < caches.length; i++) caches[i].clear();
      prewarmedUrls.clear();
      com.clearPrewarm();
      return;
    }
    const now = Date.now();
    for (let i = 0; i < caches.length; i++) {
      const m = caches[i];
      for (const [k, rec] of m.entries()) {
        if (!rec || rec.expiresAt <= now) m.delete(k);
      }
    }
    if (prewarmedUrls.size > 32) prewarmedUrls.clear();
  }

  // 3. Submodule wiring & exact lifecycle event ordering
  boost.wrapYt();
  win.addEventListener?.('script-load-dpj', boost.wrapYt);
  if (typeof ctx.onDomReady === 'function') {
    ctx.onDomReady(boost.wrapYt);
  } else {
    doc?.addEventListener?.('DOMContentLoaded', boost.wrapYt);
  }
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
      Boolean(rt.navW) ||
      (!destUrl && !rt.navB && !rt.navS && win.location?.pathname === '/watch');
    const isShortsDest =
      destUrl.includes('/shorts/') || destUrl === '/shorts' || Boolean(rt.navS);
    if (isWatchDest) {
      abortUnclaimedGetWatchStreams(keepKeys, { includeUrgent: false, keepPrefix });
      boost.markNavStart();
      boost.boost(2500);
      hist.invFeed();
      ctx.onWarmPlayerAssets?.();
      ctx.onWarmMediaOrigin?.();
    } else if (isShortsDest) {
      abortUnclaimedGetWatchStreams(null, { includeUrgent: true });
      if (rt.navS?.videoId) shorts.markId(rt.navS.videoId);
      boost.markNavStart();
      boost.boost(2500);
      ctx.onWarmPlayerAssets?.();
      ctx.onWarmMediaOrigin?.();
    } else {
      abortUnclaimedGetWatchStreams(null, { includeUrgent: true });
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
    refreshSapisidAuth({ force: Date.now() - Math.max(lastHeaderCaptureAt, authGeneratedAt) > 180_000 });
    const curPath = win.location?.pathname || '';
    if (curPath === '/watch') {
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
  if (typeof ctx.onDomReady === 'function') {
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
    if (!config.enabled) {
      interactions.resetHover();
    }
    if (!config.enabled || !config.warpWatchPrefetch) {
      rt.wGen += 1;
      sidebarPrefetch.reset();
      cancelUnclaimedGetWatchStreams();
      getWatchCache.clear();
      nextCache.clear();
      nextInFlight.clear();
      shortsCache.clear();
      shortsInFlight.clear();
      shortsPlayerCache.clear();
      shortsPlayerInFlight.clear();
      seenShortsMeta.clear();
      seenShortsPlayer.clear();
      shorts.resetSequence();
    }
    if (!config.enabled || !config.warpBrowsePrefetch) {
      rt.bGen += 1;
      rt.homeRec = null;
      rt.homeWarmedAt = 0;
      rt.homeWarmedAuth = '';
      browseCache.clear();
      browseInFlight.clear();
      historyCache.clear();
      searchPrefetchCache.clear();
      searchInFlight.clear();
    }
    if (!config.enabled || !config.warpCommentsPrefetch) {
      rt.cGen += 1;
      com.clearPending();
      contCache.clear();
      contInFlight.clear();
    }
  }

  let hiddenPurgeTimer = null;
  onSharedEvent(doc, 'visibilitychange', () => {
    if (doc.hidden) {
      sidebarPrefetch.pause();
      cancelUnclaimedGetWatchStreams();
      pruneExpiredCaches(false);
      if (hiddenPurgeTimer === null && typeof natives.setTimeout === 'function') {
        hiddenPurgeTimer = natives.setTimeout(() => {
          hiddenPurgeTimer = null;
          if (doc.hidden) pruneExpiredCaches(true);
        }, 60_000);
      }
    } else {
      if (hiddenPurgeTimer !== null) {
        natives.clearTimeout?.(hiddenPurgeTimer);
        hiddenPurgeTimer = null;
      }
      sidebarPrefetch.onVisible?.();
    }
  }, { passive: true });

  function isWatchNavActive() {
    if (rt.navW && Date.now() - rt.navW.ts < 15_000) return true;
    const pNav = getActivePendingNav();
    return Boolean(pNav && typeof pNav.url === 'string' && pNav.url.includes('/watch'));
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
        typeof pNav.url === 'string' &&
        pNav.url.includes('/shorts/') &&
        (!videoId || !pNav.videoId || pNav.videoId === videoId)
    );
  }

  return {
    activateBoost: boost.boost,
    tryWrapYtScheduler: boost.wrapYt,
    handleFetch,
    captureFromFetch,
    captureHeaders,
    isWatchNavActive,
    isShortsNavActive,
    updateConfig,
    pruneExpiredCaches,
  };
}
