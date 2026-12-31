import { isFn, isShortsPath, isStr } from '../dom-helpers.js';

export const SHORTS_WATCHDOG_FAST_MS = 120;
const SHORTS_WATCHDOG_RECOVERY_MS = 420;
const SHORTS_SETTLE_MIN_MS = 100;
const SHORTS_PAUSE_INTENT_WINDOW_MS = 600;

function poParseShortsVisibleIdx(nearest) {
  const id = nearest?.slide?.id;
  if (!isStr(id) || id.trim().length === 0) return null;
  const n = Number(id);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function poGetShortsStuckState(shortsEl, doc) {
  const hasError = Boolean(
    shortsEl.hasError ||
    shortsEl.querySelector?.('.ytp-error, ytd-reel-player-error-renderer:not([hidden])')
  );
  if (hasError) return { hasError: true, isAd: false, stuck: false, player: null, overlay: null };
  const player =
    (isFn(shortsEl.getPlayer) ? shortsEl.getPlayer() : null) ||
    shortsEl.querySelector?.('#shorts-player') ||
    doc?.getElementById?.('shorts-player') ||
    null;
  const isAd = Boolean(
    player?.classList?.contains?.('ad-showing') ||
    shortsEl.querySelector?.('.ad-showing, .ytdShortsPlayerControlsIsAdsOverlay, #ads-overlay:not([hidden])')
  );
  if (isAd) return { hasError: false, isAd: true, stuck: false, player, overlay: null };
  const overlay =
    shortsEl.querySelector?.(
      '#experiment-overlay, ytd-reel-player-overlay-renderer-cow, ytd-reel-player-overlay-renderer'
    ) || null;
  const stuck =
    player?.style?.visibility === 'hidden' ||
    shortsEl.playerInPosition === false ||
    overlay?.style?.opacity === '0';
  return { hasError: false, isAd: false, stuck, player, overlay };
}

export function createShortsSelfHeal(opts) {
  const {
    win,
    doc,
    config,
    shortsEl,
    scroller,
    findNearestSlide,
    setTimer,
    clearTimer,
    resetPending,
    getFsTransitionUntil,
    onIndexChanged,
  } = opts;
  const getFsUntil = isFn(getFsTransitionUntil) ? getFsTransitionUntil : () => 0;

  let lastScrollActivityAt = Date.now();
  let lastPauseIntentAt = 0;
  let lastKnownIndex = Number.isFinite(shortsEl.index) ? shortsEl.index : null;
  let userPaused = false;
  let pendingAutoSkipResume = false;
  let healGen = 0;
  let fastTimer = null;
  let recoveryTimer = null;

  const clearHeal = () => {
    if (fastTimer !== null) { try { clearTimer(fastTimer); } catch {} fastTimer = null; }
    if (recoveryTimer !== null) { try { clearTimer(recoveryTimer); } catch {} recoveryTimer = null; }
  };

  const reconcileShortsIndex = () => {
    if (shortsEl.cowCarousel) return;
    const nearest = findNearestSlide(shortsEl, scroller);
    const visibleIdx = poParseShortsVisibleIdx(nearest);
    if (visibleIdx !== null && Number.isFinite(shortsEl.index) && shortsEl.index !== visibleIdx) {
      try { shortsEl.onShortsContainerScroll?.(); } catch {}
      if (shortsEl.index !== visibleIdx) {
        if (isFn(shortsEl.loadVideo)) {
          try { shortsEl.loadVideo(visibleIdx); } catch {}
        } else {
          try { shortsEl.scrollToVideoThrottle?.fire?.(visibleIdx, 'instant'); } catch {}
        }
      }
      syncIndexResetPause();
    }
  };

  const canRunHeal = (gen) => {
    if (gen !== healGen || !config.enabled || shortsEl.isConnected === false) return false;
    const path = win.location?.pathname;
    if (path && !isShortsPath(path)) return false;
    if (Date.now() < (getFsUntil() || 0)) return false;
    const docFs = doc?.fullscreenElement || doc?.webkitFullscreenElement || doc?.mozFullScreenElement;
    if (docFs) return false;
    return Date.now() - lastScrollActivityAt >= SHORTS_SETTLE_MIN_MS;
  };

  const fastCheck = (gen) => {
    if (!canRunHeal(gen)) return;
    reconcileShortsIndex();
    const st = poGetShortsStuckState(shortsEl, doc);
    if (!st.stuck) return;
    const idx = Number.isFinite(shortsEl.index) ? shortsEl.index : 0;
    try { shortsEl.movePlayerToVideo?.(idx); } catch {}
    try { shortsEl.unhideCurrentOverlay?.(); } catch {}
  };

  const recoveryCheck = (gen) => {
    if (!canRunHeal(gen)) return;
    reconcileShortsIndex();
    const st = poGetShortsStuckState(shortsEl, doc);
    const shouldResume = pendingAutoSkipResume;
    pendingAutoSkipResume = false;
    if (st.hasError || st.isAd) return;
    if (!st.stuck && !shouldResume) return;
    const idx = Number.isFinite(shortsEl.index) ? shortsEl.index : 0;
    if (st.stuck) {
      if (shortsEl.playerInPosition === false) {
        try { shortsEl.movePlayerToVideo?.(idx); } catch {}
      }
      if (st.player?.style?.visibility === 'hidden') {
        try { st.player.style.visibility = 'visible'; } catch {}
      }
      if (st.overlay?.style?.opacity === '0') {
        try { st.overlay.style.opacity = '1'; } catch {}
      }
      const stickerLayer =
        shortsEl.querySelector?.('#sticker-layer') || doc?.getElementById?.('sticker-layer') || null;
      if (stickerLayer?.style?.opacity === '0') {
        try { stickerLayer.style.opacity = '1'; } catch {}
      }
    }
    if (!userPaused) {
      const video =
        st.player?.querySelector?.('video') ||
        shortsEl.querySelector?.('#shorts-player video, video') ||
        null;
      if (video && video.readyState >= 2 && video.paused) {
        if (isFn(st.player?.playVideo)) {
          try { st.player.playVideo(); } catch {}
        } else {
          try { video.play?.()?.catch?.(() => {}); } catch {}
        }
      }
    }
  };

  const scheduleHeal = () => {
    clearHeal();
    healGen += 1;
    const gen = healGen;
    fastTimer = setTimer(() => {
      fastTimer = null;
      fastCheck(gen);
    }, SHORTS_WATCHDOG_FAST_MS);
    recoveryTimer = setTimer(() => {
      recoveryTimer = null;
      recoveryCheck(gen);
    }, SHORTS_WATCHDOG_RECOVERY_MS);
  };

  const reset = () => {
    resetPending();
    clearHeal();
    userPaused = false;
    pendingAutoSkipResume = false;
    lastPauseIntentAt = 0;
    lastKnownIndex = Number.isFinite(shortsEl.index) ? shortsEl.index : null;
    lastScrollActivityAt = Date.now();
  };

  const resetForFullscreenTransition = () => {
    clearHeal();
    lastPauseIntentAt = 0;
    pendingAutoSkipResume = false;
    userPaused = false;
  };

  const syncIndexResetPause = () => {
    const curIdx = Number.isFinite(shortsEl.index) ? shortsEl.index : null;
    if (curIdx !== null && curIdx !== lastKnownIndex) {
      lastKnownIndex = curIdx;
      userPaused = false;
      lastPauseIntentAt = 0;
      if (isFn(onIndexChanged)) {
        try { onIndexChanged(curIdx); } catch {}
      }
    }
  };

  const onNavActivity = () => {
    lastScrollActivityAt = Date.now();
    userPaused = false;
    lastPauseIntentAt = 0;
    scheduleHeal();
  };

  const onJumpCommitted = (now, nextIndex = null, jumpOpts = null) => {
    lastScrollActivityAt = now;
    userPaused = false;
    lastPauseIntentAt = 0;
    pendingAutoSkipResume = Boolean(jumpOpts?.autoSkip);
    if (nextIndex !== null) lastKnownIndex = nextIndex;
    scheduleHeal();
  };

  return {
    shortsEl,
    scroller,
    reset,
    resetPending,
    resetForFullscreenTransition,
    scheduleHeal,
    clearHeal,
    touch: (now = Date.now()) => { lastScrollActivityAt = now; },
    onNavActivity,
    onJumpCommitted,
    syncIndexResetPause,
    markPauseIntent: () => { lastPauseIntentAt = Date.now(); },
    hasRecentPauseIntent: (now = Date.now()) =>
      lastPauseIntentAt > 0 && now - lastPauseIntentAt < SHORTS_PAUSE_INTENT_WINDOW_MS,
    containsNode: (node) => {
      if (!node) return false;
      if (isFn(shortsEl.contains)) return Boolean(shortsEl.contains(node));
      return true;
    },
    setUserPaused: (v) => {
      userPaused = Boolean(v);
      if (userPaused) pendingAutoSkipResume = false;
    },
  };
}
