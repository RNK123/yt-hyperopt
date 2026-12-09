import { clearTimer } from '../dom-helpers.js';
import {
  SHIELD_POST_PATCH_SEEK_STALL_MS,
  SHIELD_SEEK_STALL_MS,
  SHIELD_STALL_PATCHED_MS,
  SHIELD_STALL_UNPATCHED_MS,
} from './constants.js';
import { isPlayerBufferingEmpty, isPlayerStalledAtStart } from './dom-recovery.js';

export function createShieldStallWatchdog(ctx, env) {
  const { natives } = ctx;
  let stallTimer = null;

  function clearStallTimer() {
    stallTimer = clearTimer(natives, stallTimer);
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

  return {
    clearStall: clearStallTimer,
    armWait: armWaitingStallWatchdog,
  };
}
