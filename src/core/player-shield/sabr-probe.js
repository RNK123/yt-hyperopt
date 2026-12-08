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
    if (stallTimer !== null) {
      natives.clearTimeout(stallTimer);
      stallTimer = null;
    }
  }

  function cancelColdReload() {
    coldReloadScheduled = false;
    if (coldPollTimer !== null) {
      natives.clearTimeout(coldPollTimer);
      coldPollTimer = null;
    }
  }

  function stopSabrProbe() {
    sabrProbeActive = false;
    if (pendingColdTimer !== null) {
      natives.clearTimeout(pendingColdTimer);
      pendingColdTimer = null;
    }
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
      if (player && typeof player.loadVideoById === 'function') {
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
    const initialHref = win.location?.href || '';
    coldLoadActive = Boolean(
      initialHref.includes('/watch') &&
        !isShieldExcludedHref(initialHref) &&
        !isMobileYoutubeHost(initialHref) &&
        doc?.readyState !== 'complete'
    );
    const initialVideoId = coldLoadActive ? env.watch().videoId : null;
    const initialState = initialVideoId ? videoModes.get(initialVideoId) : null;
    const shouldArmColdProbe =
      env.isOn() &&
      coldLoadActive &&
      !(initialState && initialState.patchedOnce) &&
      typeof win.Reflect?.apply === 'function' &&
      typeof win.Function?.prototype?.call === 'function';

    if (!shouldArmColdProbe) return;
    try {
      const fnProto = win.Function.prototype;
      const callDesc = Object.getOwnPropertyDescriptor(fnProto, 'call');
      if (!callDesc || callDesc.writable) {
        const nativeCall = fnProto.call;
        const reflectApply = win.Reflect.apply;
        const checkedSabrSnapshots = new WeakSet();
        const checkedSabrObjects = new WeakSet();
        let sabrSnapshotChecks = 0;
        let inSabrProbe = false;
        sabrProbeActive = true;

        const inspectSabrCandidate = (thisArg) => {
          inSabrProbe = true;
          try {
            const snap = thisArg.snapshot;
            const isSnapObj = snap !== null && typeof snap === 'object';
            if (isSnapObj) {
              if (checkedSabrSnapshots.has(snap)) return;
              checkedSabrSnapshots.add(snap);
            } else {
              if (checkedSabrObjects.has(thisArg)) return;
              checkedSabrObjects.add(thisArg);
            }
            sabrSnapshotChecks += 1;

            let check = readBackoffResult(thisArg);
            if (!check) {
              check = hasSabrBackoff(isSnapObj ? snap : thisArg, 4, 40);
            }
            if (check.hasBackoff) {
              sabrBackoffDetected = true;
              stopSabrProbe();
              natives.setTimeout(() => scheduleColdReload('cold_backoff'), 0);
              return;
            }
            if (check.found || sabrSnapshotChecks >= SHIELD_MAX_SABR_CHECKS) {
              stopSabrProbe();
              return;
            }
            const video = doc?.querySelector?.('video');
            if (video && video.readyState >= 2) {
              stopSabrProbe();
            }
          } catch {
            // Never allow probe errors to throw out of Function.prototype.call
          } finally {
            inSabrProbe = false;
          }
        };

        const hyperShieldFnCall = function hyperShieldFnCall(thisArg) {
          if (sabrProbeActive && !inSabrProbe && thisArg !== null && typeof thisArg === 'object') {
            try {
              if (
                hasOwn(thisArg, 'requestNumber') &&
                hasOwn(thisArg, 'snapshot') &&
                thisArg.requestNumber &&
                thisArg.snapshot
              ) {
                inspectSabrCandidate(thisArg);
              }
            } catch {
              // Ignore cross-origin WindowProxy / throwing Proxy getters
            }
          }
          return reflectApply(nativeCall, this, arguments);
        };
        restoreFnCall = () => {
          try {
            if (fnProto.call === hyperShieldFnCall) {
              fnProto.call = nativeCall;
            }
          } catch {
            // Ignore
          }
        };
        fnProto.call = hyperShieldFnCall;
        pendingColdTimer = natives.setTimeout(stopSabrProbe, SHIELD_COLD_PROBE_TIMEOUT_MS);
        if (doc && typeof doc.addEventListener === 'function' && typeof doc.removeEventListener === 'function') {
          const onEarlyMediaReady = (ev) => {
            const t = ev?.target;
            if (!t || t.tagName !== 'VIDEO' || t.closest?.('#inline-preview-player')) return;
            stopSabrProbe();
          };
          doc.addEventListener('loadedmetadata', onEarlyMediaReady, true);
          doc.addEventListener('loadeddata', onEarlyMediaReady, true);
          doc.addEventListener('playing', onEarlyMediaReady, true);
          detachColdMediaListeners = () => {
            doc.removeEventListener('loadedmetadata', onEarlyMediaReady, true);
            doc.removeEventListener('loadeddata', onEarlyMediaReady, true);
            doc.removeEventListener('playing', onEarlyMediaReady, true);
          };
        }
      }
    } catch {
      stopSabrProbe();
    }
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
      natives.clearTimeout(coldPollTimer);
      coldPollTimer = null;
      coldReloadScheduled = false;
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
    stopIfActive: () => {
      if (sabrProbeActive) stopSabrProbe();
    },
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
