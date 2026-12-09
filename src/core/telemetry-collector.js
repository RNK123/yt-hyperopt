import { isFn, isStr, monoNow } from './dom-helpers.js';

const TELEMETRY_FLUSH_INTERVAL_MS = 60_000;
const TELEMETRY_DOM_SAMPLE_INTERVAL_MS = 180_000;
const TELEMETRY_MAX_PENDING_SAMPLES = 30;
const TELEMETRY_MAX_PENDING_EVENTS = 20;
const TELEMETRY_MAX_NAV_MS = 30_000;
const TELEMETRY_MAX_COLD_LOAD_MS = 60_000;
const NON_DELTA_STAT_KEYS = new Set([
  'startedAt',
  'bucketedIntervalsActive',
  'currentlyOffloadedImages',
  'fbEnabled',
  'fbBrightnessPct',
]);

function telemetryClassifyPath(pathname) {
  if (!isStr(pathname)) return 'other';
  if (pathname === '/watch' || pathname.startsWith('/watch?')) return 'watch';
  if (pathname.startsWith('/shorts/')) return 'shorts';
  if (pathname === '/' || pathname === '') return 'home';
  return 'other';
}

function telemetryPushBounded(arr, value, maxLen) {
  if (!Number.isFinite(value) || value < 0) return;
  if (arr.length >= maxLen) {
    arr.shift();
  }
  arr.push(Math.round(value));
}

export function installTelemetryCollector(ctx) {
  const { win, doc, stats, natives } = ctx;
  const noop = {
    recordEvent() {},
    flush() {
      return false;
    },
    getSessionMetrics() {
      return null;
    },
    destroy() {},
  };

  if (!win || !doc || win !== win.top) {
    return noop;
  }

  let sessionSent = false;
  let coldLoadCaptured = false;
  let coldLoadFcpCaptured = false;
  let coldLoadFinishCaptured = false;
  let coldLoadInvalidated = Boolean(doc.hidden);
  let activeNavStartMs = null;
  let activeNavInvalidated = false;
  let activeNavFinishRecorded = false;
  let activeNavPlayRecorded = false;
  let pendingLongTasks = 0;
  let pendingMaxLongTaskMs = 0;
  let pendingIdleFlushId = null;
  let domSampleIdleId = null;
  let lastDomNodes = null;
  let lastDomSampleAt = 0;
  let flushTimerId = null;
  let longTaskObserver = null;
  let paintObserver = null;
  let destroyed = false;

  const pendingTimings = {
    coldLoadFcpMs: [],
    coldLoadToFinishMs: [],
    coldLoadToPlayingMs: [],
    spaNavToFinishMs: [],
    spaNavToWatchPlayingMs: [],
    spaNavToShortsPlayingMs: [],
  };

  const sessionSummary = {
    coldLoadFcpMs: null,
    coldLoadToFinishMs: null,
    coldLoadToPlayingMs: null,
    lastSpaNavFinishMs: null,
    lastSpaNavPlayingMs: null,
    longTasks: 0,
    maxLongTaskMs: 0,
    flushesSent: 0,
  };

  const pendingEvents = [];
  const deltaKeys = Object.keys(stats || {}).filter((k) => !NON_DELTA_STAT_KEYS.has(k));
  const lastFlushedCounters = Object.create(null);
  for (let i = 0; i < deltaKeys.length; i += 1) {
    const key = deltaKeys[i];
    lastFlushedCounters[key] = Number(stats[key]) || 0;
  }

  function recordEvent(mod, code, msg) {
    if (destroyed) return;
    if (pendingEvents.length >= TELEMETRY_MAX_PENDING_EVENTS) {
      pendingEvents.shift();
    }
    pendingEvents.push({
      ts: Date.now(),
      mod: isStr(mod) ? mod.slice(0, 32) : 'core',
      code: isStr(code) ? code.slice(0, 48) : 'event',
      msg: isStr(msg) ? msg.slice(0, 120) : '',
    });
  }

  function onNavigateStart() {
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
        const nowMs = monoNow(win);
        if (nowMs >= 0 && nowMs <= TELEMETRY_MAX_COLD_LOAD_MS) {
          telemetryPushBounded(pendingTimings.coldLoadToFinishMs, nowMs, TELEMETRY_MAX_PENDING_SAMPLES);
          sessionSummary.coldLoadToFinishMs = Math.round(nowMs);
        }
      }
      return;
    }
    if (activeNavInvalidated || activeNavFinishRecorded) return;
    activeNavFinishRecorded = true;
    const elapsed = monoNow(win) - activeNavStartMs;
    if (elapsed >= 0 && elapsed <= TELEMETRY_MAX_NAV_MS) {
      telemetryPushBounded(pendingTimings.spaNavToFinishMs, elapsed, TELEMETRY_MAX_PENDING_SAMPLES);
      sessionSummary.lastSpaNavFinishMs = Math.round(elapsed);
    }
  }

  function onMediaPlaying(ev) {
    const target = ev?.target;
    if (!target || target.tagName !== 'VIDEO') return;
    if (isFn(target.closest) && target.closest('#inline-preview-player')) return;
    const nowMs = monoNow(win);
    const kind = telemetryClassifyPath(win.location?.pathname || '');
    if (isFn(target.closest)) {
      if (kind === 'shorts' && target.closest('#movie_player')) return;
      if (kind === 'watch' && target.closest('#shorts-player')) return;
    }

    if (activeNavStartMs !== null && !activeNavPlayRecorded) {
      if (activeNavInvalidated) {
        activeNavPlayRecorded = true;
        return;
      }
      if (kind !== 'watch' && kind !== 'shorts') return;
      activeNavPlayRecorded = true;
      const elapsed = nowMs - activeNavStartMs;
      if (elapsed >= 0 && elapsed <= TELEMETRY_MAX_NAV_MS) {
        const bucket =
          kind === 'shorts'
            ? pendingTimings.spaNavToShortsPlayingMs
            : pendingTimings.spaNavToWatchPlayingMs;
        telemetryPushBounded(bucket, elapsed, TELEMETRY_MAX_PENDING_SAMPLES);
        sessionSummary.lastSpaNavPlayingMs = Math.round(elapsed);
      }
      return;
    }

    if (!coldLoadCaptured && !coldLoadInvalidated && (kind === 'watch' || kind === 'shorts')) {
      coldLoadCaptured = true;
      if (nowMs >= 0 && nowMs <= TELEMETRY_MAX_COLD_LOAD_MS) {
        telemetryPushBounded(pendingTimings.coldLoadToPlayingMs, nowMs, TELEMETRY_MAX_PENDING_SAMPLES);
        sessionSummary.coldLoadToPlayingMs = Math.round(nowMs);
      }
    }
  }

  function buildAndDrainBatch() {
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

    if (deltas.playerShieldRecoveries > 0) {
      recordEvent('player-shield', 'recovery', `count=${deltas.playerShieldRecoveries}`);
    }
    if (deltas.hardResetsTriggered > 0) {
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

    if (pendingLongTasks > 0) {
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
      deltas,
      timings: hasTimings ? timings : null,
      resources: {
        jsHeapMB,
        domNodes,
        longTasks: pendingLongTasks,
        maxLongTaskMs: Math.round(pendingMaxLongTaskMs),
      },
      events,
    };

    sessionSent = true;
    pendingLongTasks = 0;
    pendingMaxLongTaskMs = 0;
    return batch;
  }

  function flushNow() {
    if (destroyed) return false;
    const batch = buildAndDrainBatch();
    if (!batch) return false;

    try {
      if (isFn(win.CustomEvent) && isFn(win.dispatchEvent)) {
        win.dispatchEvent(
          new win.CustomEvent('yt-hyperopt:telemetry-flush', {
            detail: JSON.stringify(batch),
          })
        );
        sessionSummary.flushesSent += 1;
        return true;
      }
    } catch {
      // Ignore dispatch failures in restricted sandboxes
    }
    return false;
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
          const list = doc.querySelectorAll?.('*') || doc.getElementsByTagName?.('*');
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

  function onVisibilityChange() {
    if (doc.hidden) {
      coldLoadInvalidated = true;
      activeNavInvalidated = true;
      flushNow();
    }
  }

  function onPageHide() {
    flushNow();
  }

  function isExtensionErrorSource(filename, stack, msg) {
    const hay = `${filename || ''}\n${stack || ''}\n${msg || ''}`;
    return /(?:chrome-extension:\/\/|moz-extension:\/\/|yt-hyperopt|\[YT-HyperOpt)/i.test(hay);
  }

  function onRuntimeError(ev) {
    const err = ev?.error;
    const msg = String(ev?.message || err?.message || err || '');
    const filename = String(ev?.filename || '');
    const stack = String(err?.stack || '');
    if (!isExtensionErrorSource(filename, stack, msg)) return;
    recordEvent('runtime', 'error', msg || filename);
  }

  function onUnhandledRejection(ev) {
    const reason = ev?.reason;
    const msg = String(reason?.message || reason || '');
    const stack = String(reason?.stack || '');
    if (!isExtensionErrorSource('', stack, msg)) return;
    recordEvent('runtime', 'unhandledrejection', msg);
  }

  const listeners = [
    [win, 'yt-navigate-start', onNavigateStart, { passive: true }],
    [win, 'yt-navigate-finish', onNavigateFinish, { passive: true }],
    [win, 'pagehide', onPageHide, { passive: true }],
    [win, 'error', onRuntimeError, { passive: true }],
    [win, 'unhandledrejection', onUnhandledRejection, { passive: true }],
    [doc, 'playing', onMediaPlaying, { capture: true, passive: true }],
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

  longTaskObserver = attachPerfObserver('longtask', { entryTypes: ['longtask'] }, (entries) => {
    for (let i = 0; i < entries.length; i += 1) {
      const dur = entries[i]?.duration;
      if (Number.isFinite(dur) && dur > 0) {
        pendingLongTasks += 1;
        sessionSummary.longTasks += 1;
        if (dur > pendingMaxLongTaskMs) pendingMaxLongTaskMs = dur;
        if (dur > sessionSummary.maxLongTaskMs) sessionSummary.maxLongTaskMs = Math.round(dur);
      }
    }
  });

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
        if (e.startTime <= TELEMETRY_MAX_COLD_LOAD_MS) {
          telemetryPushBounded(pendingTimings.coldLoadFcpMs, e.startTime, TELEMETRY_MAX_PENDING_SAMPLES);
          sessionSummary.coldLoadFcpMs = Math.round(e.startTime);
        }
        try { obs.disconnect(); } catch {}
        paintObserver = null;
        break;
      }
    }
  });

  if (isFn(natives?.setInterval)) {
    flushTimerId = natives.setInterval(scheduleIdleFlush, TELEMETRY_FLUSH_INTERVAL_MS);
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (flushTimerId !== null && isFn(natives?.clearInterval)) {
      natives.clearInterval(flushTimerId);
      flushTimerId = null;
    }
    if (pendingIdleFlushId !== null && isFn(natives?.cancelIdleCallback)) {
      natives.cancelIdleCallback(pendingIdleFlushId);
      pendingIdleFlushId = null;
    }
    if (domSampleIdleId !== null && isFn(natives?.cancelIdleCallback)) {
      natives.cancelIdleCallback(domSampleIdleId);
      domSampleIdleId = null;
    }
    if (longTaskObserver) {
      try {
        longTaskObserver.disconnect();
      } catch {
        // Ignore disconnect error
      }
      longTaskObserver = null;
    }
    if (paintObserver) {
      try {
        paintObserver.disconnect();
      } catch {
        // Ignore disconnect error
      }
      paintObserver = null;
    }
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
