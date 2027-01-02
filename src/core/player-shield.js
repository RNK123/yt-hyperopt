import {
  extractCurrentVideoId,
  extractQueryParamFast,
  hookWindowObjectProp,
  isFn,
  isMediaPath,
  isObj,
  isStr,
  onSharedEvent,
  parseTimeParamSeconds,
  runWhenDomReady,
  clearTimer,
  setBounded,
} from './dom-helpers.js';
import {
  SHIELD_MAX_TRACKED_VIDEOS,
  SHIELD_MODES,
  SHIELD_PRESERVE_STATUSES,
  analyzePlayerResponse,
  cleanPlayerResponseObject,
  extractVideoIdFromPayload,
  isMobileYoutubeHost,
  isPlayerApiUrl,
  isShieldExcludedHref,
  patchPlaybackPayload,
  restoreCaptionTracksInResponse,
} from './player-shield/payload.js';
import { installShieldIframeGuard } from './player-shield/iframe-guard.js';
import { createShieldDomRecovery, psCreateStallWatchdog } from './player-shield/dom-recovery.js';
import { createBootErrorGuard } from './player-shield/error-screen.js';
import { installShieldRequestHooks } from './player-shield/request-hooks.js';

export * from './player-shield/payload.js';

const PS_NOOP = () => {};
const PS_NOOP_RECOVERY = {
  reload: PS_NOOP,
  scrubUa: PS_NOOP,
  maskErr: PS_NOOP,
  showErr: PS_NOOP,
  keepErrHidden: PS_NOOP,
  verifyResume: PS_NOOP,
  clearResume: PS_NOOP,
  attachObs: PS_NOOP,
  detachObs: PS_NOOP,
  checkErr: PS_NOOP,
  armErrRetry: PS_NOOP,
  clearErrRetry: PS_NOOP,
  scanSnack: PS_NOOP,
  dispose: PS_NOOP,
};
const PS_NOOP_WATCHDOG = { clearStall: PS_NOOP, onSeek: PS_NOOP, armWait: PS_NOOP, rearmPending: PS_NOOP };
const psShieldedResponses = new WeakSet();

export function installPlayerShield(ctx) {
  const { win, doc, config, stats, natives } = ctx;
  const videoModes = new Map();
  const patchedObjects = new WeakSet();
  const handledInitialPlayerResps = new WeakSet();
  const playerObjStates = new WeakMap();
  const captionNudgedVids = new Set();

  function getPlayerObjState(obj) {
    let st = playerObjStates.get(obj);
    if (!st) {
      st = { cleaned: false, captions: false };
      playerObjStates.set(obj, st);
    }
    return st;
  }

  let premiumDetected = false;
  let premiumChecked = false;
  let visibilityOverridden = false;
  let origVisibilityDesc = null;
  let hasSpaNavigated = false;

  try {
    const docProto = win.Document?.prototype;
    if (docProto) origVisibilityDesc = Object.getOwnPropertyDescriptor(docProto, 'visibilityState') || null;
  } catch {
    origVisibilityDesc = null;
  }

  function isPremiumUser() {
    if (premiumDetected) return true;
    if (premiumChecked) return false;
    try {
      const logo = win.ytInitialData?.topbar?.desktopTopbarRenderer?.logo;
      const iconType = logo?.topbarLogoRenderer?.iconImage?.iconType;
      const masthead = doc?.getElementById?.('masthead');
      const mastheadLogoType = masthead?.getAttribute?.('logo-type');
      if (iconType === 'YOUTUBE_PREMIUM_LOGO' || mastheadLogoType === 'YOUTUBE_PREMIUM_LOGO') {
        premiumDetected = premiumChecked = true;
        return true;
      }
      if (logo || mastheadLogoType || masthead || doc?.readyState === 'complete') premiumChecked = true;
    } catch {}
    return false;
  }

  let cachedHref = null;
  let cachedHrefState = { href: '', excluded: false, mobile: false, watch: false, rco: false, videoId: null, startSeconds: 0 };

  function getHrefState() {
    const href = win.location?.href || '';
    if (href === cachedHref) return cachedHrefState;
    cachedHref = href;
    const excluded = isShieldExcludedHref(href);
    const mobile = isMobileYoutubeHost(href);
    const watch = href.includes('/watch');
    const rco = !mobile && href.includes('rco=1');
    let videoId = null;
    let startSeconds = 0;
    const qIdx = href.indexOf('?');
    if (qIdx !== -1) {
      const hIdx = href.indexOf('#', qIdx);
      const search = hIdx !== -1 ? href.slice(qIdx, hIdx) : href.slice(qIdx);
      const fastV = extractQueryParamFast(search, 'v');
      const fastT = extractQueryParamFast(search, 't');
      if (fastV !== undefined) {
        videoId = fastV;
        if (fastT) startSeconds = parseTimeParamSeconds(fastT) || 0;
      } else {
        try {
          const u = new URL(href, win.location?.origin || 'https://www.youtube.com');
          videoId = u.searchParams.get('v');
          const rawT = u.searchParams.get('t');
          if (rawT) startSeconds = parseTimeParamSeconds(rawT) || 0;
        } catch {
          videoId = extractCurrentVideoId(href, win.location?.origin);
        }
      }
    }
    cachedHrefState = { href, excluded, mobile, watch, rco, videoId, startSeconds };
    return cachedHrefState;
  }

  const isEnabled = () => Boolean(config.enabled && config.proactiveAdShield);
  const isActiveForCurrentPage = () => isEnabled() && !getHrefState().excluded && !isPremiumUser();

  function setVisibilityVisible(shouldOverride) {
    if (!doc) return;
    if (shouldOverride && !visibilityOverridden) {
      try {
        Object.defineProperty(doc, 'visibilityState', { get: () => 'visible', configurable: true });
        visibilityOverridden = true;
      } catch {}
    } else if (!shouldOverride && visibilityOverridden) {
      try {
        if (origVisibilityDesc) Object.defineProperty(doc, 'visibilityState', origVisibilityDesc);
        else delete doc.visibilityState;
      } catch {}
      visibilityOverridden = false;
    }
  }

  function getOrCreateVideoState(videoId) {
    const key = videoId || '__default__';
    let st = videoModes.get(key);
    if (!st) {
      st = { idx: 0, lastPatchedIdx: -1, lastReloadIdx: -1, retries: 0, lastReloadTs: 0, resumeAt: 0, patchedOnce: false, exhausted: false };
      setBounded(videoModes, key, st, SHIELD_MAX_TRACKED_VIDEOS);
    }
    return st;
  }

  function markVideoExhausted(videoId) {
    if (!videoId) return;
    const st = getOrCreateVideoState(videoId);
    st.idx = SHIELD_MODES.length - 1;
    st.exhausted = true;
  }

  function getModeForVideoKey(key) {
    const st = key ? videoModes.get(key) : null;
    return st ? SHIELD_MODES[Math.min(st.idx, SHIELD_MODES.length - 1)] : SHIELD_MODES[0];
  }

  function getCurrentMode(videoId) {
    if (!isEnabled()) return null;
    const hs = getHrefState();
    if (hs.excluded) return 'excluded';
    if (isPremiumUser()) return 'premium';
    if (hs.mobile) return 'mobile_lact';
    return getModeForVideoKey(videoId !== undefined ? (videoId || '__default__') : getCurrentWatchParams().videoId);
  }

  function isExhausted(videoId) {
    const targetId = videoId || getCurrentWatchParams().videoId;
    return Boolean(targetId && videoModes.get(targetId)?.exhausted);
  }

  function getCurrentWatchParams() {
    const hs = getHrefState();
    let videoId = hs.videoId;
    let startSeconds = hs.startSeconds;
    const player = doc?.getElementById?.('movie_player') || null;
    if (!videoId) {
      try {
        videoId = player?.getPlayerResponse?.()?.videoDetails?.videoId || player?.getVideoData?.()?.video_id || null;
      } catch {
        videoId = null;
      }
    }
    if (!startSeconds && player) {
      try {
        const cfgStart = player.getPlayerResponse?.()?.playerConfig?.playbackStartConfig?.startSeconds;
        if (typeof cfgStart === 'number' && cfgStart > 0) startSeconds = Math.floor(cfgStart);
      } catch {}
    }
    return { player, videoId, startSeconds };
  }

  let watchdog = PS_NOOP_WATCHDOG;
  let recovery = PS_NOOP_RECOVERY;
  let domRecoveryAttached = false;
  let pendingWaitingVideo = null;
  let pendingErrorRecovery = false;
  let navGen = 0;
  let maskedNavGen = -1;
  let pendingNavErrReset = false;
  const SPA_NAV_DEFER_MAX_MS = typeof ctx.spaNavDeferMs === 'number' && ctx.spaNavDeferMs > 0 ? ctx.spaNavDeferMs : 2500;
  let spaNavInFlight = false;
  let spaNavDeferTimer = null;
  function clearSpaNavDeferTimer() {
    spaNavDeferTimer = clearTimer(natives, spaNavDeferTimer);
  }
  function deferNavReload() {
    if (!spaNavInFlight || spaNavDeferTimer !== null) return;
    if (!isFn(natives?.setTimeout)) {
      spaNavInFlight = false;
      return;
    }
    const startGen = navGen;
    spaNavDeferTimer = natives.setTimeout(() => {
      spaNavDeferTimer = null;
      if (navGen !== startGen) return;
      spaNavInFlight = false;
      if (isActiveForCurrentPage() && getHrefState().watch) recovery.checkErr();
    }, SPA_NAV_DEFER_MAX_MS);
  }
  function markCurrentNavMasked() {
    maskedNavGen = navGen;
    pendingNavErrReset = false;
  }
  function flushPendingNavErrReset() {
    if (!pendingNavErrReset) return;
    pendingNavErrReset = false;
    if (maskedNavGen !== navGen) recovery.showErr();
  }
  const sharedEnv = {
    isOn: isEnabled,
    isActive: isActiveForCurrentPage,
    hasSpaNav: () => hasSpaNavigated,
    href: getHrefState,
    watch: getCurrentWatchParams,
    vidState: getOrCreateVideoState,
    exhaust: markVideoExhausted,
    setVis: setVisibilityVisible,
    clearStall: () => watchdog.clearStall(),
    reload: (...args) => recovery.reload(...args),
    hasPendingError: () => Boolean(pendingErrorRecovery),
    clearPendingError: () => { pendingErrorRecovery = false; },
    markMasked: markCurrentNavMasked,
    isSpaNavInFlight: () => spaNavInFlight,
    deferNavReload,
  };
  if (typeof createShieldDomRecovery === 'function') {
    recovery = createShieldDomRecovery(ctx, sharedEnv);
    if (typeof psCreateStallWatchdog === 'function') watchdog = psCreateStallWatchdog(ctx, sharedEnv);
    domRecoveryAttached = true;
  } else if (typeof createBootErrorGuard === 'function') {
    recovery = createBootErrorGuard(ctx, sharedEnv);
    if (doc && isActiveForCurrentPage() && getHrefState().watch) recovery.attachObs();
  }

  function maybePatchObject(obj, options) {
    if (!isObj(obj) || patchedObjects.has(obj)) return obj;
    const isSpeculative = Boolean(options?.speculative);
    if (isSpeculative) {
      if (!isEnabled() || isPremiumUser()) return obj;
      const href = win.location?.href || '';
      if (href.includes('/embed/') || href.includes('youtube.com/tv') || href.includes('/live_chat')) return obj;
    } else if (!isActiveForCurrentPage()) {
      return obj;
    }

    const hs = getHrefState();
    const isMobile = hs.mobile;
    const vid = extractVideoIdFromPayload(obj);
    if (
      (vid && ctx.isShortsNavActive?.(vid)) ||
      (!isSpeculative && !vid && ctx.isShortsNavActive?.(null) && !ctx.isWatchNavActive?.())
    ) {
      return obj;
    }

    if (vid && !isMobile) {
      const curPlayer = doc?.getElementById?.('movie_player');
      try {
        const curPr = curPlayer?.getPlayerResponse?.();
        if (curPr?.videoDetails?.videoId === vid && SHIELD_PRESERVE_STATUSES.has(curPr?.playabilityStatus?.status)) {
          markVideoExhausted(vid);
          setVisibilityVisible(false);
          return obj;
        }
      } catch {}
    }

    const mode = isMobile
      ? 'mobile_lact'
      : isSpeculative
        ? getModeForVideoKey(vid || '__default__')
        : getCurrentMode(vid || '__default__');
    const res = patchPlaybackPayload(obj, mode, { isMobile, racyCheckOk: hs.rco });
    if (!res.modified) return obj;

    patchedObjects.add(res.payload);
    stats.playerShieldPatched += 1;

    if (!isMobile && res.videoId) {
      if (!isSpeculative) {
        const st = getOrCreateVideoState(res.videoId);
        st.patchedOnce = true;
        st.lastPatchedIdx = st.idx;
      }
      if (mode !== 'none') recovery.scrubUa();
    }
    if (!isMobile && !isSpeculative && mode !== 'none') setVisibilityVisible(true);
    return res.payload;
  }

  let deferredErrCheckTimer = null;
  function clearDeferredErrCheck() {
    deferredErrCheckTimer = clearTimer(natives, deferredErrCheckTimer);
  }
  function scheduleDeferredErrCheck() {
    if (!isFn(natives?.setTimeout)) return;
    if (domRecoveryAttached && !pendingErrorRecovery) return;
    clearDeferredErrCheck();
    deferredErrCheckTimer = natives.setTimeout(() => {
      deferredErrCheckTimer = null;
      recovery.checkErr();
    }, 150);
  }

  function resetActiveShieldUi() {
    pendingErrorRecovery = false;
    pendingNavErrReset = false;
    maskedNavGen = -1;
    clearDeferredErrCheck();
    recovery.clearErrRetry();
    setVisibilityVisible(false);
    recovery.showErr();
  }

  function handleParsedResponse(obj) {
    if (!isObj(obj)) return obj;
    const objSt = getPlayerObjState(obj);
    if (objSt.cleaned) return obj;
    if (!isActiveForCurrentPage()) {
      if (config.enabled && !objSt.captions) {
        objSt.captions = true;
        try { restoreCaptionTracksInResponse(obj); } catch {}
      }
      return obj;
    }
    objSt.cleaned = true;
    const isWatchPage = getHrefState().watch || Boolean(ctx.isWatchNavActive?.());
    let watchVid;
    const getWatchVid = () => (watchVid === undefined ? (watchVid = getCurrentWatchParams().videoId) : watchVid);
    const vid = analyzePlayerResponse(obj).videoId || getWatchVid();
    if (vid && ctx.isShortsNavActive?.(vid)) {
      if (config.enabled && !objSt.captions) {
        objSt.captions = true;
        try { restoreCaptionTracksInResponse(obj); } catch {}
      }
      return obj;
    }
    const mode = getCurrentMode(vid || '__default__');

    const res = cleanPlayerResponseObject(obj, mode, isWatchPage);
    const targetVid = res.videoId || vid;
    const isActiveWatchTarget = () => {
      const curWatchVid = getWatchVid();
      return !targetVid || !curWatchVid || targetVid === curWatchVid;
    };
    if (res.preserve && targetVid) {
      markVideoExhausted(targetVid);
      if (isWatchPage && isActiveWatchTarget()) resetActiveShieldUi();
    } else if (res.unplayable && targetVid) {
      const st = getOrCreateVideoState(targetVid);
      if (st.idx >= SHIELD_MODES.length - 1) {
        st.exhausted = true;
        if (isWatchPage && isActiveWatchTarget()) resetActiveShieldUi();
      } else {
        if (isWatchPage && isActiveWatchTarget()) {
          if (st.patchedOnce && st.idx === st.lastPatchedIdx) {
            st.idx += 1;
          }
          markCurrentNavMasked();
          recovery.maskErr?.();
          if (!domRecoveryAttached) {
            pendingErrorRecovery = true;
            recovery.armErrRetry();
            ctx.onShieldError?.();
          }
          scheduleDeferredErrCheck();
        }
      }
    }
    return obj;
  }

  ctx.onPlayerResponseParsed = handleParsedResponse;

  // 1. Thin direct wrappers: JSON.stringify, JSON.parse, TextEncoder.encode, Request
  const { patchJsonStringBody, patchRequestBody } = installShieldRequestHooks(ctx, {
    isActiveForCurrentPage,
    maybePatchObject,
    handleParsedResponse,
  });

  const isPlayerEp = (urlStr, endpoint) =>
    endpoint !== null ? endpoint === 'player' || endpoint === 'get_watch' : isPlayerApiUrl(urlStr);

  // 2. Hooks reused directly by iframe-guard.js, net-pipeline.js, telemetry-silencer.js, and watch-turbo.js
  function handleOutboundFetch(input, init, urlStr, endpoint = null) {
    if (!isPlayerEp(urlStr, endpoint) || !isActiveForCurrentPage()) return null;
    if (init && init.body != null) {
      const nextBody = patchRequestBody(init.body);
      if (nextBody !== init.body) return { input, init: { ...init, body: nextBody } };
    }
    return null;
  }

  function markShieldedResponse(res) {
    psShieldedResponses.add(res);
    // Keep non-enumerable marker for callers/tests inspecting wrapped responses
    try {
      Object.defineProperty(res, '__ytHyperOptShielded', { value: true, configurable: true });
    } catch {
      try { res.__ytHyperOptShielded = true; } catch {}
    }
  }

  function makeShieldResponseJsonImpl(origJson) {
    return function hyperShieldResponseJson() {
      return origJson().then((data) => handleParsedResponse(data));
    };
  }

  function wrapShieldResponse(res) {
    if (!res || psShieldedResponses.has(res) || !config.enabled || getHrefState().excluded) return res;
    if (!isFn(res.json)) return res;
    const origJson = res.json.bind(res);
    const origClone = isFn(res.clone) ? res.clone.bind(res) : null;
    const jsonImpl = makeShieldResponseJsonImpl(origJson);
    markShieldedResponse(res);
    try { res.json = jsonImpl; } catch {}
    if (origClone) {
      const cloneImpl = function hyperShieldResponseClone() {
        const cloned = origClone();
        if (!cloned || psShieldedResponses.has(cloned) || !isFn(cloned.json)) return cloned;
        markShieldedResponse(cloned);
        try { cloned.json = makeShieldResponseJsonImpl(cloned.json.bind(cloned)); } catch {}
        if (isFn(cloned.clone)) {
          try { cloned.clone = cloneImpl; } catch {}
        }
        return cloned;
      };
      try { res.clone = cloneImpl; } catch {}
    }
    return res;
  }

  function handleFetchResponse(urlStr, promise, endpoint = null) {
    if (!isFn(promise?.then) || !isPlayerEp(urlStr, endpoint) || !config.enabled) return promise;
    return promise.then((res) => wrapShieldResponse(res));
  }

  function attachXhrJsonResponseHook(xhr, xhrProto = null) {
    if (!xhr || xhr.__ytHyperOptXhrRespHooked) return;
    const nativeRespGet = Object.getOwnPropertyDescriptor(xhrProto || win.XMLHttpRequest?.prototype, 'response')?.get;
    if (!isFn(nativeRespGet)) return;
    try {
      Object.defineProperty(xhr, '__ytHyperOptXhrRespHooked', { value: true, configurable: true });
    } catch {
      try { xhr.__ytHyperOptXhrRespHooked = true; } catch {}
    }
    try {
      Object.defineProperty(xhr, 'response', {
        configurable: true,
        get() {
          const val = nativeRespGet.call(this);
          if (this.readyState === 4 && this.responseType === 'json' && isObj(val)) {
            try { handleParsedResponse(val); } catch {}
          }
          return val;
        },
      });
    } catch {}
  }

  function handleXhrSend(urlStr, body, xhr = null, xhrProto = null) {
    if (!isPlayerApiUrl(urlStr) || !config.enabled) return body;
    if (xhr) attachXhrJsonResponseHook(xhr, xhrProto);
    if (!isActiveForCurrentPage() || body == null) return body;
    if (Array.isArray(body) && isStr(body[0])) {
      const next = patchJsonStringBody(body[0]);
      if (next !== body[0]) {
        const clone = body.slice();
        clone[0] = next;
        return clone;
      }
      return body;
    }
    return patchRequestBody(body);
  }

  function handleEmptyTimedtext(urlStr) {
    if (!config.enabled) return false;
    const urlVid = isStr(urlStr) ? extractQueryParamFast(urlStr, 'v') : null;
    const player = doc?.getElementById?.('movie_player');
    const pr = isFn(player?.getPlayerResponse) ? player.getPlayerResponse() : null;
    const vid = urlVid || getCurrentWatchParams().videoId || pr?.videoDetails?.videoId || '__cur__';
    let restored = false;
    let prRestored = false;
    try {
      if ((!urlVid || win.ytInitialPlayerResponse?.videoDetails?.videoId === urlVid) && restoreCaptionTracksInResponse(win.ytInitialPlayerResponse)) {
        restored = true;
      }
    } catch {}
    try {
      if ((!urlVid || !pr?.videoDetails?.videoId || pr.videoDetails.videoId === urlVid) && restoreCaptionTracksInResponse(pr)) {
        restored = true;
        prRestored = true;
      }
    } catch {}
    if (restored && prRestored && isFn(player?.setOption) && !captionNudgedVids.has(vid)) {
      if (captionNudgedVids.size >= 32) {
        const oldest = captionNudgedVids.values().next().value;
        if (oldest !== undefined) captionNudgedVids.delete(oldest);
      }
      captionNudgedVids.add(vid);
      try { player.setOption('captions', 'reload', true); } catch {}
    }
    return restored;
  }

  ctx.onEmptyTimedtext = handleEmptyTimedtext;

  // Same-realm about:blank iframe guard (preserves BotGuard / WebPO realm integrity; deferred to document_idle in bundle)
  let iframeGuardAttached = false;
  const iframeGuardHooks = {
    isActiveForCurrentPage,
    handleParsedResponse,
    patchJsonStringBody,
    patchRequestBody,
    handleOutboundFetch,
    handleFetchResponse,
    handleXhrSend,
  };
  if (typeof installShieldIframeGuard === 'function') {
    installShieldIframeGuard(win, config, iframeGuardHooks);
    iframeGuardAttached = true;
  }

  // 3. Lifecycle hooks
  function handleInitialPlayerResp(val) {
    if (!isObj(val) || handledInitialPlayerResps.has(val)) return;
    if (isActiveForCurrentPage()) {
      handledInitialPlayerResps.add(val);
      handleParsedResponse(val);
    } else if (config.enabled) {
      const objSt = getPlayerObjState(val);
      if (!objSt.captions) {
        objSt.captions = true;
        try { restoreCaptionTracksInResponse(val); } catch {}
      }
    }
  }

  if (!ctx.unifiedInitialPrHook && isMediaPath(win.location?.pathname || '') && win.ytInitialPlayerResponse === undefined) {
    hookWindowObjectProp(win, 'ytInitialPlayerResponse', handleInitialPlayerResp, { onExisting: false });
  }

  function onDomReady() {
    handleInitialPlayerResp(win.ytInitialPlayerResponse);
    recovery.scrubUa();
    recovery.attachObs();
    recovery.checkErr();
  }

  if (doc) {
    if (doc.readyState === 'loading') runWhenDomReady(ctx, onDomReady);
    else onDomReady(); // 'interactive' or 'complete' (late injection): still clean the initial response & check errors

    const onPlaybackStopped = (ev) => {
      if (ev?.target?.tagName !== 'VIDEO') return;
      if (pendingWaitingVideo === ev.target) pendingWaitingVideo = null;
      watchdog.clearStall();
    };
    const onPlaybackResumed = (ev) => {
      if (ev?.target?.tagName !== 'VIDEO') return;
      if (pendingWaitingVideo === ev.target) pendingWaitingVideo = null;
      pendingErrorRecovery = false;
      watchdog.clearStall();
      recovery.clearErrRetry();
      if (!isActiveForCurrentPage()) return;
      recovery.keepErrHidden();
      recovery.verifyResume(ev.target);
    };
    for (const ev of ['playing', 'canplay']) {
      onSharedEvent(doc, ev, onPlaybackResumed, { passive: true, capture: true });
    }
    for (const ev of ['pause', 'ended']) {
      onSharedEvent(doc, ev, onPlaybackStopped, { passive: true, capture: true });
    }
    onSharedEvent(
      doc,
      'seeking',
      (ev) => {
        if (!isActiveForCurrentPage() || ev?.target?.tagName !== 'VIDEO') return;
        if (pendingWaitingVideo === ev.target) pendingWaitingVideo = null;
        watchdog.onSeek(ev.target);
      },
      { passive: true, capture: true }
    );
    onSharedEvent(doc, 'visibilitychange', () => watchdog.rearmPending(), { passive: true });
    onSharedEvent(win, 'load', () => watchdog.rearmPending(), { passive: true });
    onSharedEvent(
      doc,
      'waiting',
      (ev) => {
        if (!isActiveForCurrentPage() || ev?.target?.tagName !== 'VIDEO') return;
        if (!domRecoveryAttached) {
          pendingWaitingVideo = ev.target;
          ctx.onShieldWaiting?.(ev.target);
          return;
        }
        recovery.attachObs();
        const snack = doc.querySelector?.('snackbar-container') || doc.querySelector?.('yt-snackbar-container');
        if (snack) recovery.scanSnack(snack);
        watchdog.armWait(ev.target);
      },
      { passive: true, capture: true }
    );
  }

  onSharedEvent(win, 'yt-navigate-start', () => {
    hasSpaNavigated = true;
    navGen += 1;
    spaNavInFlight = true;
    clearSpaNavDeferTimer();
    pendingNavErrReset = true;
    pendingWaitingVideo = null;
    pendingErrorRecovery = false;
    watchdog.clearStall();
    clearDeferredErrCheck();
    recovery.clearErrRetry();
    recovery.clearResume();
    recovery.scrubUa();
  }, { passive: true });

  function armLiveBufferingVideo() {
    if (!doc || !isActiveForCurrentPage() || !getHrefState().watch) return;
    const mp = doc.getElementById?.('movie_player');
    const liveVideo = mp?.querySelector?.('video');
    if (!liveVideo || liveVideo.ended || liveVideo.readyState >= 3) return;
    const pso = mp?.getPlayerStateObject?.();
    const wantsPlay =
      !liveVideo.paused || Boolean(pso && !pso.isPaused && pso.isBuffering && (pso.isOrWillBePlaying || pso.isUnstarted));
    if (!wantsPlay || !pso?.isBuffering) return;
    if (!domRecoveryAttached) {
      pendingWaitingVideo = liveVideo;
      ctx.onShieldWaiting?.(liveVideo);
    } else {
      watchdog.armWait(liveVideo);
    }
  }

  onSharedEvent(win, 'yt-navigate-finish', () => {
    hasSpaNavigated = true;
    spaNavInFlight = false;
    clearSpaNavDeferTimer();
    pendingWaitingVideo = null;
    watchdog.clearStall();
    const hs = getHrefState();
    if (!isActiveForCurrentPage()) {
      setVisibilityVisible(false);
      if (!isEnabled() || isPremiumUser() || !hs.href.includes('/shorts/')) {
        pendingNavErrReset = false;
        maskedNavGen = -1;
        recovery.showErr();
      }
      return;
    }
    if (hs.watch) flushPendingNavErrReset();
    recovery.scrubUa();
    recovery.attachObs();
    recovery.checkErr();
    armLiveBufferingVideo();
  }, { passive: true });

  onSharedEvent(win, 'yt-page-data-updated', () => {
    if (!isActiveForCurrentPage()) return;
    if (getHrefState().watch) flushPendingNavErrReset();
    recovery.attachObs();
    recovery.checkErr();
    armLiveBufferingVideo();
  }, { passive: true });

  function updateConfig() {
    if (!isEnabled()) {
      pendingWaitingVideo = null;
      pendingNavErrReset = false;
      maskedNavGen = -1;
      spaNavInFlight = false;
      clearSpaNavDeferTimer();
      watchdog.clearStall();
      recovery.clearResume();
      setVisibilityVisible(false);
      recovery.detachObs();
      recovery.showErr();
    } else {
      recovery.attachObs();
    }
  }

  function markPrefetchClaimed(videoId) {
    if (!videoId || !isActiveForCurrentPage() || getHrefState().mobile) return;
    const st = getOrCreateVideoState(videoId);
    st.patchedOnce = true;
    st.lastPatchedIdx = st.idx;
    if (getCurrentMode(videoId) !== 'none') {
      recovery.scrubUa();
      setVisibilityVisible(true);
    }
  }

  function attachDomRecovery(factory, watchdogFactory) {
    if (domRecoveryAttached || !isFn(factory)) return;
    recovery.dispose?.();
    recovery = factory(ctx, sharedEnv);
    if (isFn(watchdogFactory)) watchdog = watchdogFactory(ctx, sharedEnv);
    domRecoveryAttached = true;
    if (doc && doc.readyState !== 'loading' && isActiveForCurrentPage()) {
      recovery.scrubUa();
      recovery.attachObs();
      recovery.checkErr();
      watchdog.rearmPending();
    }
    const hadPendingError = pendingErrorRecovery;
    pendingErrorRecovery = false;
    if (hadPendingError && isActiveForCurrentPage()) {
      recovery.armErrRetry();
    }
    const queuedWaiting = pendingWaitingVideo;
    pendingWaitingVideo = null;
    if (queuedWaiting && queuedWaiting.isConnected !== false && isActiveForCurrentPage()) {
      const snack = doc?.querySelector?.('snackbar-container') || doc?.querySelector?.('yt-snackbar-container');
      if (snack) recovery.scanSnack(snack);
      watchdog.armWait(queuedWaiting);
    } else {
      armLiveBufferingVideo();
    }
  }

  function attachIframeGuard(factory) {
    if (iframeGuardAttached || !isFn(factory)) return;
    factory(win, config, iframeGuardHooks);
    iframeGuardAttached = true;
  }

  return {
    patchPayload: maybePatchObject,
    markPrefetchClaimed,
    handleOutboundFetch,
    handleFetchResponse,
    handleXhrSend,
    handleInitialPlayerResp,
    handleEmptyTimedtext,
    getMode: getCurrentMode,
    isExhausted,
    scanSnackbars: (...args) => recovery.scanSnack(...args),
    checkPlayerErrorState: (...args) => recovery.checkErr(...args),
    attachDomRecovery,
    attachIframeGuard,
    hasPendingWaiting: () => Boolean(pendingWaitingVideo),
    hasPendingError: () => Boolean(pendingErrorRecovery),
    updateConfig,
  };
}
