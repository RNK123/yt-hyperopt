import { clearTimer, isFn, isStr } from '../dom-helpers.js';
import { psReadCurrentTime } from './error-screen.js';
import { SHIELD_POST_PATCH_EARLY_STALL_MS, SHIELD_POST_PATCH_SEEK_STALL_MS, SHIELD_SEEK_STALL_MS, SHIELD_STALL_PATCHED_MS, SHIELD_STALL_UNPATCHED_MS } from './payload.js';

export function isBufferHealthEmpty(st) {
  const raw = st?.buffer_health_seconds;
  if (!isStr(raw)) return false;
  if (raw === '0.00 s' || raw === '0,00 s') return true;
  const val = parseFloat(raw.replace(',', '.'));
  return Number.isFinite(val) && val >= 0 && val <= 0.1;
}
export function hasHealthyForwardBuffer(video) {
  if (!video || !video.buffered || video.buffered.length === 0) return false;
  try {
    const ct = Number(video.currentTime) || 0;
    const len = video.buffered.length;
    for (let i = 0; i < len; i++) {
      const start = video.buffered.start(i);
      const end = video.buffered.end(i);
      if (ct >= start - 0.25 && ct <= end) {
        return end - ct >= 0.25;
      }
    }
    return false;
  } catch {
    return true;
  }
}
function snapshotPlayerStats(player) {
  try {
    if (!player?.getPlayerStateObject?.()?.isBuffering) {
      return { buffering: false, emptyBuf: false, zeroRes: false };
    }
    const st = player.getStatsForNerds?.();
    return {
      buffering: true,
      emptyBuf: isBufferHealthEmpty(st),
      zeroRes: st?.resolution === '0x0',
    };
  } catch {
    return { buffering: false, emptyBuf: false, zeroRes: false };
  }
}
export function isPlayerBufferingEmpty(player, requireZeroRes = false) {
  const snap = snapshotPlayerStats(player);
  return snap.buffering && snap.emptyBuf && (!requireZeroRes || snap.zeroRes);
}
export function isPlayerStalledAtStart(player) {
  if (!player) return false;
  try {
    const v = player.querySelector?.('video');
    if (v && v.readyState >= 1 && hasHealthyForwardBuffer(v)) return false;
    return isPlayerBufferingEmpty(player, true);
  } catch {
    return false;
  }
}
export function isVideoActivelyPaused(video, player) {
  if (!video?.paused) return false;
  try {
    const pso = player?.getPlayerStateObject?.();
    if (pso && !pso.isPaused && pso.isBuffering && (pso.isOrWillBePlaying || pso.isUnstarted)) {
      return false;
    }
  } catch {}
  return true;
}
export function isPlayerEarlyStartStall(player, startSeconds = 0) {
  if (!player) return false;
  try {
    if (!isPlayerBufferingEmpty(player, false)) return false;
    const v = player.querySelector?.('video');
    if (isVideoActivelyPaused(v, player)) return false;
    if (v && v.readyState >= 2 && hasHealthyForwardBuffer(v)) return false;
    const rawCur = isFn(player.getCurrentTime) ? player.getCurrentTime() : v?.currentTime;
    const cur = Number.isFinite(rawCur) ? rawCur : 0;
    const baseStart = Number.isFinite(startSeconds) && startSeconds > 0 ? startSeconds : 0;
    return cur <= baseStart + 1.5;
  } catch {
    return false;
  }
}
export function psCreateStallWatchdog(ctx, env) {
  const { doc, natives } = ctx;
  let stallTimer = null;
  let pendingColdVideo = null;
  let seekSeq = 0;
  let gen = 0;
  function clearStall() {
    gen += 1;
    pendingColdVideo = null;
    stallTimer = clearTimer(natives, stallTimer);
  }
  function onSeek(video) {
    if (video && video.seeking === false) return;
    seekSeq += 1;
    if (stallTimer === null) return;
    clearStall();
    if (video && !video.paused && !video.ended && video.isConnected !== false) {
      armWait(video);
    }
  }
  function isColdInitialBlocked(st, video) {
    if (env.hasSpaNav() || st.patchedOnce) return false;
    if (doc?.hidden || (doc?.readyState && doc.readyState !== 'complete')) {
      pendingColdVideo = video;
      return true;
    }
    return false;
  }
  function armWait(video) {
    if (!env.isActive() || stallTimer !== null) return;
    if (!env.href().watch || video.ended || video.closest?.('#inline-preview-player')) return;
    const { player, videoId, startSeconds } = env.watch();
    if (!videoId || isVideoActivelyPaused(video, player)) return;
    const st = env.vidState(videoId);
    if (st.exhausted) return;
    const isSeeking = Boolean(video.seeking);
    if (!isSeeking && isColdInitialBlocked(st, video)) return;
    if (isSeeking && doc?.hidden) {
      pendingColdVideo = video;
      return;
    }
    let delayMs;
    let earlyStartStall = false;
    let earlyStartTime = 0;
    const armedGen = gen;
    const armedSeekSeq = seekSeq;
    const armedSeekTime = isSeeking ? psReadCurrentTime(player, video) : 0;
    if (st.patchedOnce) {
      if (isSeeking) delayMs = SHIELD_POST_PATCH_SEEK_STALL_MS;
      else if (isPlayerStalledAtStart(player)) delayMs = SHIELD_STALL_PATCHED_MS;
      else if (isPlayerEarlyStartStall(player, startSeconds)) {
        earlyStartStall = true;
        earlyStartTime = psReadCurrentTime(player, video);
        delayMs = SHIELD_POST_PATCH_EARLY_STALL_MS;
      } else return;
    } else {
      delayMs = isSeeking ? SHIELD_SEEK_STALL_MS : SHIELD_STALL_UNPATCHED_MS;
    }
    const myTimerId = natives.setTimeout(() => {
      if (stallTimer !== myTimerId || gen !== armedGen) return;
      stallTimer = null;
      if (!env.isActive() || video.ended) return;
      const cur = env.watch();
      if (!cur.videoId || cur.videoId !== videoId || !cur.player || isVideoActivelyPaused(video, cur.player)) return;
      const curSt = env.vidState(videoId);
      const snap = snapshotPlayerStats(cur.player);
      const v = cur.player.querySelector?.('video');
      const healthyBuf = (v && v.readyState >= 1 && hasHealthyForwardBuffer(v)) || hasHealthyForwardBuffer(video);
      if (!healthyBuf && snap.buffering && snap.emptyBuf && snap.zeroRes) {
        if (isColdInitialBlocked(curSt, video)) return;
        env.reload(videoId, curSt.patchedOnce && curSt.idx === curSt.lastPatchedIdx, 'stall');
        return;
      }
      if (healthyBuf) return;
      if (!curSt.patchedOnce) {
        if (snap.buffering && snap.emptyBuf) {
          if (isSeeking) {
            if (!video.seeking || seekSeq !== armedSeekSeq) return;
            const curNow = psReadCurrentTime(cur.player, video);
            if (Math.abs(curNow - armedSeekTime) >= 0.5) return;
            env.reload(videoId, false, 'seek_stall');
          } else {
            if (isColdInitialBlocked(curSt, video)) return;
            env.reload(videoId, false, 'stall');
          }
        }
      } else if (isSeeking && video.seeking && seekSeq === armedSeekSeq && snap.buffering && snap.emptyBuf) {
        const curNow = psReadCurrentTime(cur.player, video);
        if (Math.abs(curNow - armedSeekTime) < 0.5) {
          env.reload(videoId, curSt.idx === curSt.lastPatchedIdx, 'seek_stall');
        }
      } else if (earlyStartStall && snap.buffering && snap.emptyBuf && !(v && v.readyState >= 2 && healthyBuf)) {
        const curNow = psReadCurrentTime(cur.player, video);
        const baseStart = Number.isFinite(cur.startSeconds) && cur.startSeconds > 0 ? cur.startSeconds : 0;
        if (curNow <= baseStart + 1.5 && Math.abs(curNow - earlyStartTime) < 0.25) {
          env.reload(videoId, curSt.idx === curSt.lastPatchedIdx, 'early_stall');
        }
      }
    }, delayMs);
    stallTimer = myTimerId;
  }
  function rearmPending() {
    if (!pendingColdVideo || doc?.hidden || (doc?.readyState && doc.readyState !== 'complete')) return;
    const video = pendingColdVideo;
    pendingColdVideo = null;
    if (video.isConnected === false || !env.isActive()) return;
    armWait(video);
  }
  return { clearStall, onSeek, armWait, rearmPending };
}