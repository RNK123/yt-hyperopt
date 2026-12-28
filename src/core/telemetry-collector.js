import { dispatchJsonEvent, isDocumentFullscreen, isFn, isMediaPath, isShortsPath, isStr, monoNow } from './dom-helpers.js';

const TELEMETRY_FLUSH_INTERVAL_MS = 180_000, TELEMETRY_VISIBILITY_FLUSH_THRESHOLD = 10, TELEMETRY_DOM_SAMPLE_INTERVAL_MS = 180_000;
const TELEMETRY_MAX_PENDING_SAMPLES = 30, TELEMETRY_MAX_PENDING_EVENTS = 20;
const TELEMETRY_MAX_NAV_MS = 30_000, TELEMETRY_MAX_COLD_LOAD_MS = 60_000, TELEMETRY_MAX_COLD_PLAY_MS = 20_000;
const TELEMETRY_COLD_PLAY_INTERACTION_GRACE_MS = 2_500, TELEMETRY_MAX_FS_MS = 5_000, TELEMETRY_FS_INTENT_WINDOW_MS = 1_500;
const TELEMETRY_MAX_SHORTS_COMMENT_MS = 10_000, TELEMETRY_MAX_SEEK_MS = 15_000, TELEMETRY_MAX_REBUFFER_MS = 30_000;
const TELEMETRY_MIN_REBUFFER_MS = 150, TELEMETRY_MAX_INTERACTION_MS = 10_000;
const TELEMETRY_EVENT_TIMING_THRESHOLD_MS = 40, TELEMETRY_SLOW_INTERACTION_MS = 100;
const NON_DELTA_STAT_KEYS = new Set(['startedAt', 'bucketedIntervalsActive', 'currentlyOffloadedImages', 'fbEnabled', 'fbBrightnessPct']);

function telemetryClassifyPath(pathname) {
  if (!isStr(pathname)) return 'other';
  if (pathname === '/watch' || pathname.startsWith('/watch?')) return 'watch';
  if (pathname.startsWith('/shorts/')) return 'shorts';
  return pathname === '/' || pathname === '' ? 'home' : 'other';
}

function telemetryPushBounded(arr, value, maxLen) {
  if (!Number.isFinite(value) || value < 0) return;
  if (arr.length >= maxLen) arr.shift();
  arr.push(Math.round(value));
}

export function installTelemetryCollector(ctx) {
  const { win, doc, stats, natives } = ctx;
  if (!win || !doc || win !== win.top) {
    return { recordEvent() {}, flush: () => false, getSessionMetrics: () => null, destroy() {} };
  }

  let sessionSent = false;
  let coldLoadCaptured = false;
  let coldLoadFcpCaptured = false;
  let coldLoadLcpFinalized = false;
  let lastLcpMs = null;
  let coldLoadFinishCaptured = false;
  let coldLoadInvalidated = Boolean(doc.hidden);
  let coldLoadPlayInvalidated = false;
  let activeNavStartMs = null;
  let activeNavInvalidated = false;
  let activeNavFinishRecorded = false;
  let activeNavPlayRecorded = false;
  let pendingLongTasks = 0;
  let pendingMaxLongTaskMs = 0;
  let pendingSlowInteractions = 0;
  let pendingMaxInteractionMs = 0;
  let lastInteractionId = 0;
  let lastInteractionDur = 0;
  let lastInteractionCountedSlow = false;
  let pendingRebuffers = 0;
  let pendingTotalFrames = 0;
  let pendingDroppedFrames = 0;
  let lastTrackedVideo = null;
  const videoStates = new WeakMap();
  let pendingIdleFlushId = null;
  let domSampleIdleId = null;
  let lastDomNodes = null;
  let lastDomSampleAt = 0;
  let flushTimerId = null;
  let longTaskObserver = null;
  let paintObserver = null;
  let lcpObserver = null;
  let eventTimingObserver = null;
  let lastFsIntentAt = null;
  let fsRafId = null;
  let destroyed = false;

  const pendingTimings = {
    coldLoadFcpMs: [],
    coldLoadLcpMs: [],
    coldLoadToFinishMs: [],
    coldLoadToPlayingMs: [],
    spaNavToFinishMs: [],
    spaNavToWatchPlayingMs: [],
    spaNavToShortsPlayingMs: [],
    fullscreenEnterMs: [],
    fullscreenExitMs: [],
    shortsCommentOpenMs: [],
    seekMs: [],
    rebufferMs: [],
    interactionMs: [],
  };

  const sessionSummary = {
    coldLoadFcpMs: null,
    coldLoadLcpMs: null,
    coldLoadToFinishMs: null,
    coldLoadToPlayingMs: null,
    lastSpaNavFinishMs: null,
    lastSpaNavPlayingMs: null,
    lastFullscreenEnterMs: null,
    lastFullscreenExitMs: null,
    lastShortsCommentOpenMs: null,
    lastSeekMs: null,
    lastRebufferMs: null,
    longTasks: 0,
    maxLongTaskMs: 0,
    slowInteractions: 0,
    maxInteractionMs: 0,
    rebuffers: 0,
    totalVideoFrames: 0,
    droppedVideoFrames: 0,
    flushesSent: 0,
  };

  const pendingEvents = [];
  const deltaKeys = Object.keys(stats || {}).filter((k) => !NON_DELTA_STAT_KEYS.has(k));
  // Baseline is 0, not the current value: stats is created per page at document_start, but the
  // collector is installed lazily at DOMContentLoaded, so counters incremented before that
  // (ytcfg flags, preconnects, early telemetry silencing...) must still be reported.
  const lastFlushedCounters = Object.create(null);
  for (let i = 0; i < deltaKeys.length; i += 1) {
    lastFlushedCounters[deltaKeys[i]] = 0;
  }

  function recordEvent(mod, code, msg, ts) {
    if (destroyed) return;
    if (pendingEvents.length >= TELEMETRY_MAX_PENDING_EVENTS) {
      pendingEvents.shift();
    }
    pendingEvents.push({
      ts: (typeof ts === 'number' && ts > 0) ? ts : Date.now(),
      mod: isStr(mod) ? mod.slice(0, 32) : 'core',
      code: isStr(code) ? code.slice(0, 48) : 'event',
      msg: isStr(msg) ? msg.slice(0, 120) : '',
    });
  }

  function tcRecordTiming(bucket, summaryKey, val, maxMs) {
    if (val >= 0 && val <= maxMs) {
      telemetryPushBounded(bucket, val, TELEMETRY_MAX_PENDING_SAMPLES);
      sessionSummary[summaryKey] = Math.round(val);
    }
  }

  // Hydrate cold-load timings captured at boot before this lazy collector was installed.
  const bootCold = ctx.__ythoColdTiming;
  if (bootCold && !coldLoadInvalidated) {
    if (bootCold.finishMs !== null && !coldLoadFinishCaptured) {
      coldLoadFinishCaptured = true;
      tcRecordTiming(pendingTimings.coldLoadToFinishMs, 'coldLoadToFinishMs', bootCold.finishMs, TELEMETRY_MAX_COLD_LOAD_MS);
    }
    if (bootCold.playMs !== null && !coldLoadCaptured && !coldLoadPlayInvalidated) {
      coldLoadCaptured = true;
      tcRecordTiming(pendingTimings.coldLoadToPlayingMs, 'coldLoadToPlayingMs', bootCold.playMs, TELEMETRY_MAX_COLD_PLAY_MS);
    }
  }

  function finalizeColdLcp() {
    if (coldLoadLcpFinalized) return;
    coldLoadLcpFinalized = true;
    if (lcpObserver) {
      try { lcpObserver.disconnect(); } catch {}
      lcpObserver = null;
    }
    if (!coldLoadInvalidated && lastLcpMs !== null) {
      tcRecordTiming(pendingTimings.coldLoadLcpMs, 'coldLoadLcpMs', lastLcpMs, TELEMETRY_MAX_COLD_LOAD_MS);
    }
  }

  function getVideoState(video) {
    let st = videoStates.get(video);
    if (!st) {
      st = {
        seekStartMs: null,
        rebufferStartMs: null,
        seeking: false,
        hasPlayed: false,
        lastTotalFrames: 0,
        lastDroppedFrames: 0,
      };
      videoStates.set(video, st);
    }
    return st;
  }

  let lastCheckedVideo = null;
  let lastCheckedPath = '';
  let lastCheckedMain = false;

  function isMainVideoTarget(target) {
    if (!target || target.tagName !== 'VIDEO') return false;
    const path = win.location?.pathname || '';
    if (target === lastCheckedVideo && path === lastCheckedPath) return lastCheckedMain;
    let ok = true;
    if (isFn(target.closest)) {
      if (target.closest('#inline-preview-player')) ok = false;
      else {
        const kind = telemetryClassifyPath(path);
        if (kind === 'shorts' && target.closest('#movie_player')) ok = false;
        else if (kind === 'watch' && target.closest('#shorts-player')) ok = false;
      }
    }
    lastCheckedVideo = target;
    lastCheckedPath = path;
    lastCheckedMain = ok;
    return ok;
  }

  function sampleVideoQuality(video) {
    if (!video || !isFn(video.getVideoPlaybackQuality)) return;
    try {
      const q = video.getVideoPlaybackQuality();
      const total = Number(q?.totalVideoFrames);
      const dropped = Number(q?.droppedVideoFrames);
      if (!Number.isFinite(total) || total < 0 || !Number.isFinite(dropped) || dropped < 0) return;
      const st = getVideoState(video);
      if (total < st.lastTotalFrames || dropped < st.lastDroppedFrames) {
        st.lastTotalFrames = 0;
        st.lastDroppedFrames = 0;
      }
      const dTotal = Math.round(total - st.lastTotalFrames);
      const dDropped = Math.round(dropped - st.lastDroppedFrames);
      st.lastTotalFrames = total;
      st.lastDroppedFrames = dropped;
      if (dTotal > 0) {
        pendingTotalFrames += dTotal;
        sessionSummary.totalVideoFrames += dTotal;
      }
      if (dDropped > 0) {
        pendingDroppedFrames += dDropped;
        sessionSummary.droppedVideoFrames += dDropped;
      }
    } catch {}
  }

  function onNavigateStart() {
    finalizeColdLcp();
    sampleVideoQuality(lastTrackedVideo);
    if (lastTrackedVideo) {
      const st = getVideoState(lastTrackedVideo);
      st.seekStartMs = null;
      st.rebufferStartMs = null;
      st.seeking = false;
      if (lastTrackedVideo.isConnected === false) {
        lastTrackedVideo = null;
      }
    }
    lastCheckedVideo = null;
    lastCheckedPath = '';
    cancelShortsCommentProbe();
    if (cachedMoviePlayer && cachedMoviePlayer.isConnected === false) {
      cachedMoviePlayer = null;
    }
    activeNavStartMs = monoNow(win);
    activeNavInvalidated = Boolean(doc.hidden);
    activeNavFinishRecorded = false;
    activeNavPlayRecorded = false;
    coldLoadInvalidated = true;
  }

  function onNavigateFinish() {
    if (activeNavStartMs === null) {
      if (!coldLoadFinishCaptured && !coldLoadInvalidated) {
        coldLoadFinishCaptured = true;
        tcRecordTiming(pendingTimings.coldLoadToFinishMs, 'coldLoadToFinishMs', monoNow(win), TELEMETRY_MAX_COLD_LOAD_MS);
      }
      return;
    }
    if (activeNavInvalidated || activeNavFinishRecorded) return;
    activeNavFinishRecorded = true;
    tcRecordTiming(pendingTimings.spaNavToFinishMs, 'lastSpaNavFinishMs', monoNow(win) - activeNavStartMs, TELEMETRY_MAX_NAV_MS);
  }

  function onMediaPlaying(ev) {
    const target = ev?.target;
    if (!isMainVideoTarget(target)) return;
    const nowMs = monoNow(win);
    lastTrackedVideo = target;
    const st = getVideoState(target);
    st.hasPlayed = true;
    st.seeking = false;
    if (st.rebufferStartMs !== null) {
      const rebufDur = nowMs - st.rebufferStartMs;
      st.rebufferStartMs = null;
      if (!doc.hidden && rebufDur >= TELEMETRY_MIN_REBUFFER_MS && rebufDur <= TELEMETRY_MAX_REBUFFER_MS) {
        tcRecordTiming(pendingTimings.rebufferMs, 'lastRebufferMs', rebufDur, TELEMETRY_MAX_REBUFFER_MS);
        pendingRebuffers += 1;
        sessionSummary.rebuffers += 1;
      }
    }
    const kind = telemetryClassifyPath(win.location?.pathname || '');

    if (activeNavStartMs !== null && !activeNavPlayRecorded) {
      if (activeNavInvalidated) {
        activeNavPlayRecorded = true;
        return;
      }
      if (kind !== 'watch' && kind !== 'shorts') return;
      activeNavPlayRecorded = true;
      const bucket = kind === 'shorts' ? pendingTimings.spaNavToShortsPlayingMs : pendingTimings.spaNavToWatchPlayingMs;
      tcRecordTiming(bucket, 'lastSpaNavPlayingMs', nowMs - activeNavStartMs, TELEMETRY_MAX_NAV_MS);
      return;
    }

    if (!coldLoadCaptured && !coldLoadInvalidated && !coldLoadPlayInvalidated && (kind === 'watch' || kind === 'shorts')) {
      coldLoadCaptured = true;
      tcRecordTiming(pendingTimings.coldLoadToPlayingMs, 'coldLoadToPlayingMs', nowMs, TELEMETRY_MAX_COLD_PLAY_MS);
    }
  }

  function onMediaSeeking(ev) {
    const target = ev?.target;
    if (!isMainVideoTarget(target)) return;
    lastTrackedVideo = target;
    const st = getVideoState(target);
    st.seeking = true;
    st.rebufferStartMs = null;
    st.seekStartMs = doc.hidden ? null : monoNow(win);
  }

  function onMediaSeeked(ev) {
    const target = ev?.target;
    if (!isMainVideoTarget(target)) return;
    const st = getVideoState(target);
    const startMs = st.seekStartMs;
    st.seekStartMs = null;
    st.seeking = false;
    if (startMs !== null && !doc.hidden) {
      tcRecordTiming(pendingTimings.seekMs, 'lastSeekMs', monoNow(win) - startMs, TELEMETRY_MAX_SEEK_MS);
    }
  }

  function onMediaWaiting(ev) {
    const target = ev?.target;
    if (!isMainVideoTarget(target)) return;
    const st = getVideoState(target);
    if (!st.hasPlayed || st.seeking || target.paused || target.ended || doc.hidden) return;
    if (st.rebufferStartMs === null) {
      st.rebufferStartMs = monoNow(win);
    }
  }

  function onMediaPauseOrEnded(ev) {
    const target = ev?.target;
    if (!isMainVideoTarget(target)) return;
    const st = getVideoState(target);
    if (!coldLoadCaptured && ev?.type === 'pause' && !st.hasPlayed) {
      coldLoadPlayInvalidated = true;
    }
    st.rebufferStartMs = null;
    st.seekStartMs = null;
    st.seeking = false;
    sampleVideoQuality(target);
  }

  function cancelPendingFsRaf() {
    if (fsRafId === null) return;
    const cancelRaf = isFn(natives?.cancelAnimationFrame)
      ? natives.cancelAnimationFrame
      : isFn(win.cancelAnimationFrame)
        ? (id) => win.cancelAnimationFrame(id)
        : null;
    if (cancelRaf) {
      try { cancelRaf(fsRafId); } catch {}
    }
    fsRafId = null;
  }

  let cachedMoviePlayer = null;
  function getCachedMoviePlayer() {
    if (cachedMoviePlayer && cachedMoviePlayer.isConnected !== false) return cachedMoviePlayer;
    cachedMoviePlayer = doc?.getElementById?.('movie_player') || null;
    return cachedMoviePlayer;
  }

  let shortsCommentStartAt = null, shortsCommentTimer = null, shortsCommentObserver = null;
  function cancelShortsCommentProbe() {
    shortsCommentStartAt = null;
    if (shortsCommentTimer !== null) { try { (natives?.clearTimeout || win.clearTimeout || clearTimeout)(shortsCommentTimer); } catch {} shortsCommentTimer = null; }
    if (shortsCommentObserver) { try { shortsCommentObserver.disconnect(); } catch {} shortsCommentObserver = null; }
  }
  function startShortsCommentProbe(target) {
    if (destroyed || doc.hidden || !isFn(target?.closest)) return;
    const btn = target.closest('#comments-button, #comment-button, button[aria-label*="comment" i], button[aria-label*="commentaire" i]');
    const shortsEl = btn && btn.closest('ytd-shorts');
    if (!shortsEl || (isFn(shortsEl.hasAttribute) && shortsEl.hasAttribute('is-watch-while-mode'))) return;
    cancelShortsCommentProbe();
    const startAt = (shortsCommentStartAt = monoNow(win));
    const root = (isFn(shortsEl.querySelector) && shortsEl.querySelector('#anchored-panel')) || shortsEl;
    const checkVisible = () => {
      if (destroyed || shortsCommentStartAt !== startAt) return;
      const panel = root.id === 'anchored-panel' ? root : (isFn(shortsEl.querySelector) && shortsEl.querySelector('#anchored-panel'));
      if (!panel || !isFn(panel.querySelector)) return;
      const open = (isFn(shortsEl.hasAttribute) && shortsEl.hasAttribute('is-watch-while-mode')) || (isFn(panel.getAttribute) && panel.getAttribute('visibility') === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED');
      if (!open || !panel.querySelector('ytd-comment-thread-renderer, ytd-comment-view-model')) return;
      tcRecordTiming(pendingTimings.shortsCommentOpenMs, 'lastShortsCommentOpenMs', monoNow(win) - startAt, TELEMETRY_MAX_SHORTS_COMMENT_MS);
      cancelShortsCommentProbe();
    };
    try {
      if (isFn(win.MutationObserver)) {
        shortsCommentObserver = new win.MutationObserver(checkVisible);
        shortsCommentObserver.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['visibility', 'is-watch-while-mode'] });
        if (root !== shortsEl) shortsCommentObserver.observe(shortsEl, { attributes: true, attributeFilter: ['is-watch-while-mode'] });
      }
    } catch { shortsCommentObserver = null; }
    const setTo = natives?.setTimeout || win.setTimeout || setTimeout;
    if (isFn(setTo)) shortsCommentTimer = setTo(cancelShortsCommentProbe, TELEMETRY_MAX_SHORTS_COMMENT_MS);
  }

  function onFsPointerIntent(ev) {
    if (!ev?.isTrusted) return;
    if (!coldLoadLcpFinalized) finalizeColdLcp();
    const pathname = win.location?.pathname;
    if (isStr(pathname) && isShortsPath(pathname) && ev.target) {
      startShortsCommentProbe(ev.target);
    }
    if (isStr(pathname) && !isMediaPath(pathname) && !isDocumentFullscreen(doc)) return;
    const target = ev.target;
    if (!target) return;
    const mp = getCachedMoviePlayer();
    if (mp && isFn(mp.contains)) {
      if (!mp.contains(target)) return;
    } else if (!isFn(target.closest) || !target.closest('#movie_player')) {
      return;
    }
    const now = monoNow(win);
    if (!coldLoadCaptured && !coldLoadPlayInvalidated && now > TELEMETRY_COLD_PLAY_INTERACTION_GRACE_MS) {
      coldLoadPlayInvalidated = true;
    }
    lastFsIntentAt = now;
  }

  function onFsKeyIntent(ev) {
    if (!ev?.isTrusted) return;
    if (!coldLoadLcpFinalized) finalizeColdLcp();
    const key = ev.key;
    if (key !== 'f' && key !== 'F' && key !== 'Escape' && key !== ' ' && key !== 'k' && key !== 'K') return;
    const isFsKey = key === 'f' || key === 'F' || key === 'Escape';
    const isPlayKey = !isFsKey;
    const now = monoNow(win);
    if (!coldLoadCaptured && !coldLoadPlayInvalidated && isPlayKey && now > TELEMETRY_COLD_PLAY_INTERACTION_GRACE_MS) {
      coldLoadPlayInvalidated = true;
    }
    if (isFsKey) {
      lastFsIntentAt = now;
    }
  }

  function onFullscreenChange() {
    if (destroyed || doc.hidden) return;
    cancelPendingFsRaf();
    const fsChangeAt = monoNow(win);
    const entering = isDocumentFullscreen(doc);
    const intentDelta = lastFsIntentAt !== null ? fsChangeAt - lastFsIntentAt : -1;
    const t0 = intentDelta >= 0 && intentDelta <= TELEMETRY_FS_INTENT_WINDOW_MS ? lastFsIntentAt : fsChangeAt;
    lastFsIntentAt = null;
    const bucket = entering ? pendingTimings.fullscreenEnterMs : pendingTimings.fullscreenExitMs;
    const summaryKey = entering ? 'lastFullscreenEnterMs' : 'lastFullscreenExitMs';
    const raf = isFn(natives?.requestAnimationFrame)
      ? natives.requestAnimationFrame
      : isFn(win.requestAnimationFrame)
        ? (fn) => win.requestAnimationFrame(fn)
        : null;
    if (!raf) {
      if (fsChangeAt > t0) tcRecordTiming(bucket, summaryKey, fsChangeAt - t0, TELEMETRY_MAX_FS_MS);
      return;
    }
    fsRafId = raf(() => {
      if (destroyed || doc.hidden) {
        fsRafId = null;
        return;
      }
      fsRafId = raf(() => {
        fsRafId = null;
        if (destroyed || doc.hidden) return;
        tcRecordTiming(bucket, summaryKey, monoNow(win) - t0, TELEMETRY_MAX_FS_MS);
      });
    });
  }

  function buildAndDrainBatch() {
    if (lastLcpMs !== null && !coldLoadLcpFinalized) {
      finalizeColdLcp();
    }
    sampleVideoQuality(lastTrackedVideo);
    const deltas = Object.create(null);
    let hasData = !sessionSent;

    for (let i = 0; i < deltaKeys.length; i += 1) {
      const key = deltaKeys[i];
      const current = Number(stats?.[key]) || 0;
      const prev = lastFlushedCounters[key] || 0;
      const diff = current - prev;
      if (diff > 0) {
        deltas[key] = diff;
        lastFlushedCounters[key] = current;
        hasData = true;
      } else if (current < prev) {
        lastFlushedCounters[key] = current;
      }
    }

    if (deltas.playerShieldRecoveries > 0 && !pendingEvents.some((e) => e.mod === 'player-shield' && e.code === 'recovery')) {
      recordEvent('player-shield', 'recovery', `count=${deltas.playerShieldRecoveries}`);
    }
    if (deltas.hardResetsTriggered > 0 && !pendingEvents.some((e) => e.mod === 'spa-heap-guard' && e.code === 'hard_reset')) {
      recordEvent('spa-heap-guard', 'hard_reset', `count=${deltas.hardResetsTriggered}`);
    }

    const timings = {};
    let hasTimings = false;
    const timingKeys = Object.keys(pendingTimings);
    for (let i = 0; i < timingKeys.length; i += 1) {
      const k = timingKeys[i];
      if (pendingTimings[k].length > 0) {
        timings[k] = pendingTimings[k].splice(0, pendingTimings[k].length);
        hasTimings = true;
        hasData = true;
      }
    }

    let events = null;
    if (pendingEvents.length > 0) {
      events = pendingEvents.splice(0, pendingEvents.length);
      hasData = true;
    }

    if (pendingLongTasks > 0 || pendingSlowInteractions > 0 || pendingRebuffers > 0 || pendingTotalFrames > 0 || pendingDroppedFrames > 0) {
      hasData = true;
    }

    if (!hasData) {
      return null;
    }

    let jsHeapMB = null;
    try {
      const usedHeap = win.performance?.memory?.usedJSHeapSize;
      if (Number.isFinite(usedHeap) && usedHeap > 0) {
        jsHeapMB = Math.round(usedHeap / 1048576);
      }
    } catch {
      jsHeapMB = null;
    }

    let domNodes = null;
    try {
      const cached = ctx.getCachedDomCount?.();
      if (Number.isFinite(cached) && cached > 0) {
        domNodes = cached;
        lastDomNodes = cached;
        lastDomSampleAt = Date.now();
      } else {
        domNodes = lastDomNodes;
        scheduleIdleDomSample();
      }
    } catch {
      domNodes = lastDomNodes;
    }

    const batch = {
      ts: Date.now(),
      newSession: !sessionSent,
      capabilities: {
        longTask: Boolean(longTaskObserver),
        memory: jsHeapMB !== null,
      },
      deltas,
      timings: hasTimings ? timings : null,
      resources: {
        jsHeapMB,
        domNodes,
        longTasks: pendingLongTasks,
        maxLongTaskMs: Math.round(pendingMaxLongTaskMs),
        slowInteractions: pendingSlowInteractions,
        maxInteractionMs: Math.round(pendingMaxInteractionMs),
        rebuffers: pendingRebuffers,
        totalVideoFrames: pendingTotalFrames,
        droppedVideoFrames: pendingDroppedFrames,
      },
      events,
    };

    sessionSent = true;
    pendingLongTasks = 0;
    pendingMaxLongTaskMs = 0;
    pendingSlowInteractions = 0;
    pendingMaxInteractionMs = 0;
    pendingRebuffers = 0;
    pendingTotalFrames = 0;
    pendingDroppedFrames = 0;
    return batch;
  }

  function flushNow() {
    if (destroyed) return false;
    const batch = buildAndDrainBatch();
    if (!batch || !dispatchJsonEvent(win, 'yt-hyperopt:telemetry-flush', batch)) return false;
    sessionSummary.flushesSent += 1;
    return true;
  }

  function scheduleIdleDomSample() {
    if (destroyed || doc.hidden || domSampleIdleId !== null) return;
    if (isFn(ctx.getCachedDomCount)) return;
    const now = Date.now();
    if (lastDomSampleAt > 0 && now - lastDomSampleAt < TELEMETRY_DOM_SAMPLE_INTERVAL_MS) return;
    if (!isFn(natives?.requestIdleCallback)) return;
    domSampleIdleId = natives.requestIdleCallback(
      () => {
        domSampleIdleId = null;
        if (destroyed || doc.hidden) return;
        try {
          const list = isFn(doc?.getElementsByTagName)
            ? doc.getElementsByTagName('*')
            : (isFn(doc?.querySelectorAll) ? doc.querySelectorAll('*') : null);
          if (list && Number.isFinite(list.length)) {
            lastDomNodes = list.length;
            lastDomSampleAt = Date.now();
          }
        } catch {
          // Ignore sampling errors
        }
      },
      { timeout: 2000 }
    );
  }

  function scheduleIdleFlush() {
    if (destroyed || doc.hidden) return;
    if (natives?.requestIdleCallback) {
      if (pendingIdleFlushId !== null) return;
      pendingIdleFlushId = natives.requestIdleCallback(
        () => {
          pendingIdleFlushId = null;
          flushNow();
        },
        { timeout: 2000 }
      );
    } else {
      flushNow();
    }
  }

  function startFlushTimer() {
    if (destroyed || doc.hidden || flushTimerId !== null || !isFn(natives?.setInterval)) return;
    flushTimerId = natives.setInterval(scheduleIdleFlush, TELEMETRY_FLUSH_INTERVAL_MS);
  }

  function stopFlushTimer() {
    if (flushTimerId !== null && isFn(natives?.clearInterval)) {
      natives.clearInterval(flushTimerId);
    }
    flushTimerId = null;
  }

  const TIMING_KEYS = Object.keys(pendingTimings);

  function shouldFlushOnVisibilityHide() {
    if (
      pendingEvents.length > 0 ||
      pendingRebuffers > 0 ||
      pendingLongTasks > 0 ||
      pendingSlowInteractions > 0
    ) {
      return true;
    }
    if (
      (Number(stats?.playerShieldRecoveries) || 0) > (lastFlushedCounters.playerShieldRecoveries || 0) ||
      (Number(stats?.hardResetsTriggered) || 0) > (lastFlushedCounters.hardResetsTriggered || 0)
    ) {
      return true;
    }
    let dirtyCount = 0;
    for (let i = 0; i < deltaKeys.length; i += 1) {
      const key = deltaKeys[i];
      const diff = (Number(stats?.[key]) || 0) - (lastFlushedCounters[key] || 0);
      if (diff > 0) {
        dirtyCount += diff;
        if (dirtyCount >= TELEMETRY_VISIBILITY_FLUSH_THRESHOLD) return true;
      }
    }
    for (let i = 0; i < TIMING_KEYS.length; i += 1) {
      dirtyCount += pendingTimings[TIMING_KEYS[i]].length;
      if (dirtyCount >= TELEMETRY_VISIBILITY_FLUSH_THRESHOLD) return true;
    }
    return false;
  }

  function onVisibilityChange() {
    if (doc.hidden) {
      finalizeColdLcp();
      coldLoadInvalidated = true;
      activeNavInvalidated = true;
      stopFlushTimer();
      if (shouldFlushOnVisibilityHide()) {
        flushNow();
      }
    } else {
      startFlushTimer();
    }
  }

  function onPageHide() {
    finalizeColdLcp();
    flushNow();
  }

  const extErrorRe = /(?:chrome-extension:\/\/|moz-extension:\/\/|yt-hyperopt|\[YT-HyperOpt)/i;
  function reportExtensionError(code, filename, stack, msg) {
    if (!extErrorRe.test(filename) && !extErrorRe.test(msg) && !extErrorRe.test(stack)) return;
    recordEvent('runtime', code, msg || filename);
  }

  function onRuntimeError(ev) {
    const err = ev?.error;
    reportExtensionError('error', String(ev?.filename || ''), String(err?.stack || ''), String(ev?.message || err?.message || err || ''));
  }

  function onUnhandledRejection(ev) {
    const reason = ev?.reason;
    reportExtensionError('unhandledrejection', '', String(reason?.stack || ''), String(reason?.message || reason || ''));
  }

  const listeners = [
    [win, 'yt-navigate-start', onNavigateStart, { passive: true }],
    [win, 'yt-navigate-finish', onNavigateFinish, { passive: true }],
    [win, 'pagehide', onPageHide, { passive: true }],
    [win, 'error', onRuntimeError, { passive: true }],
    [win, 'unhandledrejection', onUnhandledRejection, { passive: true }],
    [doc, 'playing', onMediaPlaying, { capture: true, passive: true }],
    [doc, 'seeking', onMediaSeeking, { capture: true, passive: true }],
    [doc, 'seeked', onMediaSeeked, { capture: true, passive: true }],
    [doc, 'waiting', onMediaWaiting, { capture: true, passive: true }],
    [doc, 'pause', onMediaPauseOrEnded, { capture: true, passive: true }],
    [doc, 'ended', onMediaPauseOrEnded, { capture: true, passive: true }],
    [doc, 'click', onFsPointerIntent, { capture: true, passive: true }],
    [doc, 'keydown', onFsKeyIntent, { capture: true, passive: true }],
    [doc, 'fullscreenchange', onFullscreenChange, { passive: true }],
    [doc, 'visibilitychange', onVisibilityChange, { passive: true }],
  ];
  for (const [target, ev, fn, opts] of listeners) {
    try { target.addEventListener?.(ev, fn, opts); } catch {}
  }

  function attachPerfObserver(type, opts, onEntries) {
    try {
      if (!isFn(win.PerformanceObserver)) return null;
      const supported = win.PerformanceObserver.supportedEntryTypes;
      if (Array.isArray(supported) && !supported.includes(type)) return null;
      const obs = new win.PerformanceObserver((list) => {
        const entries = list?.getEntries?.();
        if (entries) onEntries(entries, obs);
      });
      obs.observe(opts);
      return obs;
    } catch {
      return null;
    }
  }

  const onLongTaskEntries = (entries) => {
    for (let i = 0; i < entries.length; i += 1) {
      const dur = entries[i]?.duration;
      if (Number.isFinite(dur) && dur > 0) {
        pendingLongTasks += 1;
        sessionSummary.longTasks += 1;
        if (dur > pendingMaxLongTaskMs) pendingMaxLongTaskMs = dur;
        if (dur > sessionSummary.maxLongTaskMs) sessionSummary.maxLongTaskMs = Math.round(dur);
      }
    }
  };
  longTaskObserver =
    attachPerfObserver('longtask', { type: 'longtask', buffered: true }, onLongTaskEntries) ||
    attachPerfObserver('longtask', { entryTypes: ['longtask'] }, onLongTaskEntries);

  paintObserver = attachPerfObserver('paint', { type: 'paint', buffered: true }, (entries, obs) => {
    if (coldLoadFcpCaptured || coldLoadInvalidated) {
      try { obs.disconnect(); } catch {}
      paintObserver = null;
      return;
    }
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i];
      if (e?.name === 'first-contentful-paint' && Number.isFinite(e.startTime) && e.startTime >= 0) {
        coldLoadFcpCaptured = true;
        tcRecordTiming(pendingTimings.coldLoadFcpMs, 'coldLoadFcpMs', e.startTime, TELEMETRY_MAX_COLD_LOAD_MS);
        try { obs.disconnect(); } catch {}
        paintObserver = null;
        break;
      }
    }
  });

  lcpObserver = attachPerfObserver('largest-contentful-paint', { type: 'largest-contentful-paint', buffered: true }, (entries, obs) => {
    if (coldLoadLcpFinalized || coldLoadInvalidated) {
      try { obs.disconnect(); } catch {}
      lcpObserver = null;
      return;
    }
    for (let i = 0; i < entries.length; i += 1) {
      const t = entries[i]?.startTime;
      if (Number.isFinite(t) && t >= 0 && t <= TELEMETRY_MAX_COLD_LOAD_MS) {
        lastLcpMs = t;
      }
    }
  });

  function attachEventTimingObserver() {
    if (destroyed || eventTimingObserver) return;
    eventTimingObserver = attachPerfObserver(
      'event',
      { type: 'event', durationThreshold: TELEMETRY_EVENT_TIMING_THRESHOLD_MS, buffered: true },
      (entries) => {
        for (let i = 0; i < entries.length; i += 1) {
          const e = entries[i];
          const iid = Number(e?.interactionId) || 0;
          if (iid <= 0) continue;
          const dur = Number(e?.duration);
          if (!Number.isFinite(dur) || dur < TELEMETRY_EVENT_TIMING_THRESHOLD_MS || dur > TELEMETRY_MAX_INTERACTION_MS) continue;
          const rounded = Math.round(dur);
          if (iid === lastInteractionId) {
            if (rounded > lastInteractionDur) {
              lastInteractionDur = rounded;
              const arr = pendingTimings.interactionMs;
              if (arr.length > 0) arr[arr.length - 1] = rounded;
              if (!lastInteractionCountedSlow && rounded >= TELEMETRY_SLOW_INTERACTION_MS) {
                lastInteractionCountedSlow = true;
                pendingSlowInteractions += 1;
                sessionSummary.slowInteractions += 1;
              }
            }
          } else {
            lastInteractionId = iid;
            lastInteractionDur = rounded;
            lastInteractionCountedSlow = rounded >= TELEMETRY_SLOW_INTERACTION_MS;
            telemetryPushBounded(pendingTimings.interactionMs, rounded, TELEMETRY_MAX_PENDING_SAMPLES);
            if (lastInteractionCountedSlow) {
              pendingSlowInteractions += 1;
              sessionSummary.slowInteractions += 1;
            }
          }
          if (rounded > pendingMaxInteractionMs) pendingMaxInteractionMs = rounded;
          if (rounded > sessionSummary.maxInteractionMs) sessionSummary.maxInteractionMs = rounded;
        }
      }
    );
  }

  if (doc?.readyState === 'loading' && isFn(doc?.addEventListener)) {
    const onFirstTrigger = () => {
      attachEventTimingObserver();
    };
    addTrackedListener(doc, 'pointerdown', onFirstTrigger, { passive: true, capture: true, once: true });
    addTrackedListener(doc, 'keydown', onFirstTrigger, { passive: true, capture: true, once: true });
    addTrackedListener(doc, 'DOMContentLoaded', onFirstTrigger, { once: true });
  } else {
    attachEventTimingObserver();
  }

  startFlushTimer();

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    stopFlushTimer();
    cancelPendingFsRaf();
    cancelShortsCommentProbe();
    if (isFn(natives?.cancelIdleCallback)) {
      if (pendingIdleFlushId !== null) natives.cancelIdleCallback(pendingIdleFlushId);
      if (domSampleIdleId !== null) natives.cancelIdleCallback(domSampleIdleId);
    }
    pendingIdleFlushId = null;
    domSampleIdleId = null;
    for (const obs of [longTaskObserver, paintObserver, lcpObserver, eventTimingObserver]) {
      try { obs?.disconnect(); } catch {}
    }
    longTaskObserver = null;
    paintObserver = null;
    lcpObserver = null;
    eventTimingObserver = null;
    lastTrackedVideo = null;
    lastCheckedVideo = null;
    lastCheckedPath = '';
    for (const [target, ev, fn, opts] of listeners) {
      try { target.removeEventListener?.(ev, fn, opts?.capture ? { capture: true } : undefined); } catch {}
    }
  }

  return {
    recordEvent,
    flush: flushNow,
    getSessionMetrics() {
      return { ...sessionSummary };
    },
    destroy,
  };
}
