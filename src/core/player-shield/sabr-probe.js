import { clearTimer, isFn } from '../dom-helpers.js';
import {
  SHIELD_COLD_PROBE_TIMEOUT_MS,
  SHIELD_MAX_SABR_CHECKS,
  SHIELD_PLAYER_POLL_FAST_MS,
  SHIELD_PLAYER_POLL_FAST_WINDOW_MS,
  SHIELD_PLAYER_POLL_MS,
  SHIELD_PLAYER_WAIT_TIMEOUT_MS,
  SHIELD_POST_PATCH_SEEK_STALL_MS,
  SHIELD_SEEK_STALL_MS,
  SHIELD_STALL_PATCHED_MS,
  SHIELD_STALL_UNPATCHED_MS,
  hasOwn,
  isPreservedPlayerResponse,
  readBackoffResult,
} from './constants.js';
import { hasSabrBackoff, isMobileYoutubeHost, isShieldExcludedHref } from './payload.js';
import { isPlayerBufferingEmpty, isPlayerStalledAtStart } from './dom-recovery.js';

export function createShieldSabrProbe(ctx, env, videoModes) {
  const { win, doc, natives } = ctx;
  let sabrProbeActive = false;
  let sabrBackoffDetected = false;
  let coldLoadActive = false;
  let coldReloadScheduled = false;
  let coldReloadDone = false;
  let coldPollTimer = null;
  let stallTimer = null;
  let restoreFnCall = null;
  let pendingColdTimer = null;
  let detachColdMediaListeners = null;

  function clearStallTimer() {
    stallTimer = clearTimer(natives, stallTimer);
  }

  function cancelColdReload() {
    coldReloadScheduled = false;
    coldPollTimer = clearTimer(natives, coldPollTimer);
  }

  function stopSabrProbe() {
    sabrProbeActive = false;
    pendingColdTimer = clearTimer(natives, pendingColdTimer);
    if (detachColdMediaListeners) {
      const detach = detachColdMediaListeners;
      detachColdMediaListeners = null;
      detach();
    }
    if (restoreFnCall) {
      const fn = restoreFnCall;
      restoreFnCall = null;
      fn();
    }
  }

  function scheduleColdReload(reason) {
    if (coldReloadDone || coldReloadScheduled || !env.isActive()) return;
    coldReloadScheduled = true;
    const startedAt = Date.now();
    const deadline = startedAt + SHIELD_PLAYER_WAIT_TIMEOUT_MS;
    const tryRecover = () => {
      coldPollTimer = null;
      if (coldReloadDone || !coldReloadScheduled || !env.isActive()) return;
      if (!env.href().watch) {
        cancelColdReload();
        return;
      }
      const { player, videoId } = env.watch();
      if (!videoId) {
        cancelColdReload();
        return;
      }
      if (player && isFn(player.loadVideoById)) {
        const st = env.vidState(videoId);
        if (st.patchedOnce || st.exhausted) {
          cancelColdReload();
          return;
        }
        try {
          if (isPreservedPlayerResponse(player.getPlayerResponse?.())) {
            env.exhaust(videoId);
            cancelColdReload();
            return;
          }
        } catch {
          // Ignore
        }
        cancelColdReload();
        if (env.reload(videoId, false, reason)) {
          coldReloadDone = true;
        }
        return;
      }
      const now = Date.now();
      if (now < deadline) {
        const pollDelay =
          now - startedAt < SHIELD_PLAYER_POLL_FAST_WINDOW_MS
            ? SHIELD_PLAYER_POLL_FAST_MS
            : SHIELD_PLAYER_POLL_MS;
        coldPollTimer = natives.setTimeout(tryRecover, pollDelay);
      } else {
        cancelColdReload();
      }
    };
    tryRecover();
  }

  function armColdProbe() {
    // Function.prototype.call monkey-patching removed to eliminate global JS call
    // overhead during /watch cold load. Real stalls are detected via armWaitingStallWatchdog.
    const initialHref = win.location?.href || '';
    coldLoadActive = Boolean(
      initialHref.includes('/watch') &&
        !isShieldExcludedHref(initialHref) &&
        !isMobileYoutubeHost(initialHref) &&
        doc?.readyState !== 'complete'
    );
  }

  function armWaitingStallWatchdog(video) {
    if (!env.isActive() || stallTimer !== null) return;
    if (!env.href().watch || video.closest?.('#inline-preview-player')) return;
    const { player, videoId } = env.watch();
    if (!videoId) return;
    const st = env.vidState(videoId);
    if (st.exhausted) return;

    const isSeeking = Boolean(video.seeking);
    let delayMs;
    if (st.patchedOnce) {
      if (isSeeking) {
        delayMs = SHIELD_POST_PATCH_SEEK_STALL_MS;
      } else if (isPlayerStalledAtStart(player)) {
        delayMs = SHIELD_STALL_PATCHED_MS;
      } else {
        return; // Avoid arming a dead timer on an already-patched playing video
      }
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
        env.reload(videoId, curSt.patchedOnce && curSt.idx === curSt.lastPatchedIdx, 'stall');
        return;
      }
      if (!curSt.patchedOnce) {
        // Seek stall on an unpatched session: upgrade immediately to eAFgAQ at currentTime
        if (isPlayerBufferingEmpty(cur.player)) {
          env.reload(videoId, false, 'seek_stall');
        }
      } else if (isSeeking && video.seeking && isPlayerBufferingEmpty(cur.player)) {
        // Conservative post-patch seek-stall recovery (>= 4000ms)
        env.reload(videoId, curSt.idx === curSt.lastPatchedIdx, 'seek_stall');
      }
    }, delayMs);
  }

  function onDomReadyColdCheck() {
    const hs = env.href();
    if (!coldReloadDone && sabrBackoffDetected && env.isActive() && hs.watch && !hs.mobile) {
      scheduleColdReload('cold_backoff');
    }
  }

  function onNavigateStart() {
    coldLoadActive = false;
    stopSabrProbe();
    cancelColdReload();
    clearStallTimer();
  }

  function onNavigateFinish() {
    sabrBackoffDetected = false;
    clearStallTimer();
  }

  function onPlayerUpdated() {
    if (coldReloadScheduled && coldPollTimer !== null) {
      cancelColdReload();
      scheduleColdReload('cold_backoff');
      return;
    }
    if (
      coldLoadActive &&
      sabrBackoffDetected &&
      !coldReloadDone &&
      !coldReloadScheduled &&
      env.isActive()
    ) {
      const hs = env.href();
      if (!hs.watch || hs.mobile) return;
      const { videoId } = env.watch();
      if (!videoId) return;
      const st = videoModes.get(videoId);
      if (!st || (!st.patchedOnce && !st.exhausted)) {
        scheduleColdReload('cold_backoff');
      }
    }
  }

  return {
    stop: stopSabrProbe,
    cancelCold: cancelColdReload,
    clearStall: clearStallTimer,
    armCold: armColdProbe,
    armWait: armWaitingStallWatchdog,
    onDomCheck: onDomReadyColdCheck,
    onNavStart: onNavigateStart,
    onNavFinish: onNavigateFinish,
    onUpdated: onPlayerUpdated,
  };
}
