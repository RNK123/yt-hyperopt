import {
  clearTimer,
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
  setBounded,
} from './dom-helpers.js';
import {
  SHIELD_MAX_TRACKED_VIDEOS,
  SHIELD_MODES,
  SHIELD_POST_PATCH_SEEK_STALL_MS,
  SHIELD_PRESERVE_STATUSES,
  SHIELD_SEEK_STALL_MS,
  SHIELD_STALL_PATCHED_MS,
  SHIELD_STALL_UNPATCHED_MS,
  cleanPlayerResponseObject,
  extractVideoIdFromPayload,
  isMobileYoutubeHost,
  isPlayerApiUrl,
  isShieldExcludedHref,
  patchPlaybackPayload,
} from './player-shield/payload.js';
import { installShieldIframeGuard } from './player-shield/iframe-guard.js';
import { createShieldDomRecovery, isPlayerBufferingEmpty, isPlayerStalledAtStart } from './player-shield/dom-recovery.js';
import { installShieldRequestHooks } from './player-shield/request-hooks.js';

export * from './player-shield/payload.js';

function psCreateStallWatchdog(ctx, env) {
  const { doc, natives } = ctx;
  let stallTimer = null;
  let pendingHiddenVideo = null;

  function clearStall() {
    pendingHiddenVideo = null;
    stallTimer = clearTimer(natives, stallTimer);
  }

  function isColdInitialBlocked(st, video) {
    if (env.hasSpaNav() || st.patchedOnce) return false;
    if (video.readyState >= 2) st.hadPlayback = true;
    if (doc?.hidden) {
      pendingHiddenVideo = video;
      return true;
    }
    if (doc?.readyState && doc.readyState !== 'complete') return true;
    if (!st.hadPlayback) return true;
    return false;
  }

  function armWait(video) {
    if (!env.isActive() || stallTimer !== null) return;
    if (!env.href().watch || video.closest?.('#inline-preview-player')) return;
    const { player, videoId } = env.watch();
    if (!videoId) return;
    const st = env.vidState(videoId);
    if (st.exhausted) return;

    const isSeeking = Boolean(video.seeking);
    if (!isSeeking && isColdInitialBlocked(st, video)) return;
    if (isSeeking && doc?.hidden) {
      pendingHiddenVideo = video;
      return;
    }

    let delayMs;
    if (st.patchedOnce) {
      if (isSeeking) delayMs = SHIELD_POST_PATCH_SEEK_STALL_MS;
      else if (isPlayerStalledAtStart(player)) delayMs = SHIELD_STALL_PATCHED_MS;
      else return; // Avoid arming a dead timer on an already-patched playing video
    } else {
      delayMs = isSeeking ? SHIELD_SEEK_STALL_MS : SHIELD_STALL_UNPATCHED_MS;
    }

    stallTimer = natives.setTimeout(() => {
      stallTimer = null;
      if (!env.isActive()) return;
      const cur = env.watch();
      if (!cur.videoId || cur.videoId !== videoId || !cur.player) return;
      const curSt = env.vidState(videoId);
      if (isPlayerStalledAtStart(cur.player)) {
        if (isColdInitialBlocked(curSt, video)) return;
        env.reload(videoId, curSt.patchedOnce && curSt.idx === curSt.lastPatchedIdx, 'stall');
        return;
      }
      if (!curSt.patchedOnce) {
        if (isPlayerBufferingEmpty(cur.player)) {
          if (!isSeeking && isColdInitialBlocked(curSt, video)) return;
          env.reload(videoId, false, 'seek_stall');
        }
      } else if (isSeeking && video.seeking && isPlayerBufferingEmpty(cur.player)) {
        env.reload(videoId, curSt.idx === curSt.lastPatchedIdx, 'seek_stall');
      }
    }, delayMs);
  }

  function onVisibilityChange() {
    if (doc?.hidden || !pendingHiddenVideo) return;
    const video = pendingHiddenVideo;
    pendingHiddenVideo = null;
    if (video.isConnected === false || !env.isActive()) return;
    armWait(video);
  }

  return { clearStall, armWait, onVisibilityChange };
}

export function installPlayerShield(ctx) {
  const { win, doc, config, stats } = ctx;
  const videoModes = new Map();
  const patchedObjects = new WeakSet();
  const handledInitialPlayerResps = new WeakSet();
  const cleanedPlayerObjs = new WeakSet();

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
      const mastheadLogoType = doc?.getElementById?.('masthead')?.getAttribute?.('logo-type');
      if (iconType === 'YOUTUBE_PREMIUM_LOGO' || mastheadLogoType === 'YOUTUBE_PREMIUM_LOGO') {
        premiumDetected = premiumChecked = true;
        return true;
      }
      if (logo || mastheadLogoType) premiumChecked = true;
    } catch {}
    return false;
  }

  let cachedHref = null;
  let cachedHrefState = { excluded: false, mobile: false, watch: false, rco: false, videoId: null, startSeconds: 0 };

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
      if (fastV !== undefined && fastT !== undefined) {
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
    cachedHrefState = { excluded, mobile, watch, rco, videoId, startSeconds };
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
      st = { idx: 0, lastPatchedIdx: -1, retries: 0, lastReloadTs: 0, patchedOnce: false, hadPlayback: false, exhausted: false };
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
    if (videoId !== undefined) return getModeForVideoKey(videoId || '__default__');
    if (!isEnabled()) return null;
    const hs = getHrefState();
    if (hs.excluded) return 'excluded';
    if (isPremiumUser()) return 'premium';
    if (hs.mobile) return 'mobile_lact';
    return getModeForVideoKey(getCurrentWatchParams().videoId);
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

  let watchdog = null;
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
    reload: null,
  };
  const recovery = createShieldDomRecovery(ctx, sharedEnv);
  sharedEnv.reload = recovery.reload;
  watchdog = psCreateStallWatchdog(ctx, sharedEnv);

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

    const mode = isMobile ? 'mobile_lact' : getCurrentMode(vid || '__default__');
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

  function extractVideoIdFromParsedResponse(obj) {
    if (!isObj(obj)) return null;
    if (isStr(obj.videoDetails?.videoId)) return obj.videoDetails.videoId;
    if (isStr(obj.playerResponse?.videoDetails?.videoId)) return obj.playerResponse.videoDetails.videoId;
    if (Array.isArray(obj)) {
      const lim = Math.min(obj.length, 8);
      for (let i = 0; i < lim; i++) {
        const id = obj[i]?.playerResponse?.videoDetails?.videoId;
        if (isStr(id) && id) return id;
      }
    }
    return null;
  }

  function resetActiveShieldUi() {
    setVisibilityVisible(false);
    recovery.showErr();
  }

  function handleParsedResponse(obj) {
    if (!isObj(obj) || cleanedPlayerObjs.has(obj) || !isActiveForCurrentPage()) return obj;
    cleanedPlayerObjs.add(obj);
    const isWatchPage = getHrefState().watch || Boolean(ctx.isWatchNavActive?.());
    const vid = extractVideoIdFromParsedResponse(obj) || getCurrentWatchParams().videoId;
    if (vid && ctx.isShortsNavActive?.(vid)) return obj;
    const mode = getCurrentMode(vid || '__default__');

    const res = cleanPlayerResponseObject(obj, mode, isWatchPage);
    const targetVid = res.videoId || vid;
    const curWatchVid = getCurrentWatchParams().videoId;
    const isActiveWatchTarget = !targetVid || !curWatchVid || targetVid === curWatchVid;
    if (res.preserve && targetVid) {
      markVideoExhausted(targetVid);
      if (isActiveWatchTarget) resetActiveShieldUi();
    } else if (res.unplayable && targetVid) {
      const st = getOrCreateVideoState(targetVid);
      if (st.idx >= SHIELD_MODES.length - 1) {
        st.exhausted = true;
        if (isActiveWatchTarget) resetActiveShieldUi();
      } else if (st.patchedOnce && st.idx === st.lastPatchedIdx) {
        st.idx += 1;
      }
    }
    return obj;
  }

  // 1. Thin direct wrappers: JSON.stringify, JSON.parse, TextEncoder.encode, Request
  const { patchJsonStringBody, patchRequestBody } = installShieldRequestHooks(ctx, {
    isActiveForCurrentPage,
    maybePatchObject,
    handleParsedResponse,
    patchedObjects,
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

  function handleFetchResponse(urlStr, promise, endpoint = null) {
    if (!isFn(promise?.then) || !isPlayerEp(urlStr, endpoint) || !isActiveForCurrentPage()) return promise;
    return promise.then((res) => {
      if (!res || !isFn(res.json) || res.__ytHyperOptShielded) return res;
      const origJson = res.json.bind(res);
      try {
        Object.defineProperty(res, '__ytHyperOptShielded', { value: true });
        res.json = function hyperShieldResponseJson() {
          return origJson().then((data) => handleParsedResponse(data));
        };
      } catch {}
      return res;
    });
  }

  function handleXhrSend(urlStr, body) {
    if (!isPlayerApiUrl(urlStr) || !isActiveForCurrentPage()) return body;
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

  // Same-realm about:blank iframe guard (preserves BotGuard / WebPO realm integrity)
  installShieldIframeGuard(win, config, {
    isActiveForCurrentPage,
    maybePatchObject,
    handleParsedResponse,
    patchedObjects,
    patchJsonStringBody,
    patchRequestBody,
    handleOutboundFetch,
    handleFetchResponse,
    handleXhrSend,
    onPoTokenCaptured: (sid) => ctx.onPoTokenCaptured?.(sid),
  });

  // 3. Lifecycle hooks
  function handleInitialPlayerResp(val) {
    if (isObj(val) && !handledInitialPlayerResps.has(val) && isActiveForCurrentPage()) {
      handledInitialPlayerResps.add(val);
      handleParsedResponse(val);
    }
  }

  if (isMediaPath(win.location?.pathname || '') && win.ytInitialPlayerResponse === undefined) {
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

    const onPlaybackResumed = (ev) => {
      if (ev?.target?.tagName !== 'VIDEO') return;
      if (ev.type === 'playing' || ev.type === 'canplay') {
        const vid = getCurrentWatchParams().videoId;
        if (vid) getOrCreateVideoState(vid).hadPlayback = true;
      }
      watchdog.clearStall();
      recovery.showErr();
    };
    for (const ev of ['playing', 'canplay', 'pause', 'ended']) {
      onSharedEvent(doc, ev, onPlaybackResumed, { passive: true, capture: true });
    }
    onSharedEvent(doc, 'visibilitychange', () => watchdog.onVisibilityChange(), { passive: true });
    onSharedEvent(
      doc,
      'waiting',
      (ev) => {
        if (!isActiveForCurrentPage() || ev?.target?.tagName !== 'VIDEO') return;
        recovery.attachObs();
        const snack = doc.querySelector?.('snackbar-container');
        if (snack) recovery.scanSnack(snack);
        watchdog.armWait(ev.target);
      },
      { passive: true, capture: true }
    );
  }

  onSharedEvent(win, 'yt-navigate-start', () => {
    hasSpaNavigated = true;
    watchdog.clearStall();
    recovery.scrubUa();
    recovery.showErr();
  }, { passive: true });

  onSharedEvent(win, 'yt-navigate-finish', () => {
    hasSpaNavigated = true;
    watchdog.clearStall();
    if (!isActiveForCurrentPage()) { setVisibilityVisible(false); return; }
    recovery.scrubUa();
    recovery.attachObs();
    recovery.checkErr();
  }, { passive: true });

  onSharedEvent(win, 'yt-page-data-updated', () => {
    if (isActiveForCurrentPage()) recovery.checkErr();
  }, { passive: true });

  function updateConfig() {
    if (!isEnabled()) {
      watchdog.clearStall();
      setVisibilityVisible(false);
      recovery.detachObs();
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

  return {
    patchPayload: maybePatchObject,
    markPrefetchClaimed,
    handleOutboundFetch,
    handleFetchResponse,
    handleXhrSend,
    getMode: getCurrentMode,
    isExhausted,
    scanSnackbars: recovery.scanSnack,
    checkPlayerErrorState: recovery.checkErr,
    updateConfig,
  };
}
