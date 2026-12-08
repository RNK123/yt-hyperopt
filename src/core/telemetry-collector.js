const TELEMETRY_FLUSH_INTERVAL_MS = 60_000;
const TELEMETRY_MAX_PENDING_SAMPLES = 30;
const TELEMETRY_MAX_PENDING_EVENTS = 20;
const TELEMETRY_MAX_NAV_MS = 30_000;
const TELEMETRY_MAX_COLD_LOAD_MS = 60_000;

const TELEMETRY_DELTA_KEYS = Object.freeze([
  'ytcfgFlagsPatched',
  'timersCoalesced',
  'backgroundTimersThrottled',
  'dampenedResizeLoops',
  'ripplesNeutralized',
  'preconnectsInjected',
  'apiCacheHits',
  'apiDeduplicated',
  'speculativePrefetches',
  'imagesOffloaded',
  'imagesRestored',
  'liveChatPruned',
  'previewPlayersCleaned',
  'telemetrySilenced',
  'mseTrimsPerformed',
  'mseSecondsFreed',
  'spaNavCount',
  'hardResetsTriggered',
  'watchNextPrefetched',
  'watchNextHits',
  'getWatchPrefetched',
  'getWatchHits',
  'getWatchCacheHits',
  'getWatchSplitFastPaths',
  'getWatchMisses',
  'playerPreloads',
  'browsePrefetched',
  'browseHits',
  'fastNavClicks',
  'commentsPrefetched',
  'commentsHits',
  'imagesPrewarmed',
  'idleBoosted',
  'payloadItemsTrimmed',
  'sponsorsSkipped',
  'sponsorSecondsSaved',
  'schedulerJobsPromoted',
  'playerShieldPatched',
  'playerShieldRecoveries',
  'playerShieldToastsHidden',
]);

function telemetryNow(win) {
  try {
    if (win?.performance && typeof win.performance.now === 'function') {
      return win.performance.now();
    }
  } catch {
    // Ignore performance.now failure
  }
  return Date.now();
}

function telemetryClassifyPath(pathname) {
  if (typeof pathname !== 'string') return 'other';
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
  const lastFlushedCounters = Object.create(null);
  for (let i = 0; i < TELEMETRY_DELTA_KEYS.length; i += 1) {
    const key = TELEMETRY_DELTA_KEYS[i];
    lastFlushedCounters[key] = Number(stats?.[key]) || 0;
  }

  function recordEvent(mod, code, msg) {
    if (destroyed) return;
    if (pendingEvents.length >= TELEMETRY_MAX_PENDING_EVENTS) {
      pendingEvents.shift();
    }
    pendingEvents.push({
      ts: Date.now(),
      mod: typeof mod === 'string' ? mod.slice(0, 32) : 'core',
      code: typeof code === 'string' ? code.slice(0, 48) : 'event',
      msg: typeof msg === 'string' ? msg.slice(0, 120) : '',
    });
  }

  function onNavigateStart() {
    activeNavStartMs = telemetryNow(win);
    activeNavInvalidated = Boolean(doc.hidden);
    activeNavFinishRecorded = false;
    activeNavPlayRecorded = false;
    coldLoadInvalidated = true;
  }

  function onNavigateFinish() {
    if (activeNavStartMs === null) {
      if (!coldLoadFinishCaptured && !coldLoadInvalidated) {
        coldLoadFinishCaptured = true;
        const nowMs = telemetryNow(win);
        if (nowMs >= 0 && nowMs <= TELEMETRY_MAX_COLD_LOAD_MS) {
          telemetryPushBounded(pendingTimings.coldLoadToFinishMs, nowMs, TELEMETRY_MAX_PENDING_SAMPLES);
          sessionSummary.coldLoadToFinishMs = Math.round(nowMs);
        }
      }
      return;
    }
    if (activeNavInvalidated || activeNavFinishRecorded) return;
    activeNavFinishRecorded = true;
    const elapsed = telemetryNow(win) - activeNavStartMs;
    if (elapsed >= 0 && elapsed <= TELEMETRY_MAX_NAV_MS) {
      telemetryPushBounded(pendingTimings.spaNavToFinishMs, elapsed, TELEMETRY_MAX_PENDING_SAMPLES);
      sessionSummary.lastSpaNavFinishMs = Math.round(elapsed);
    }
  }

  function onMediaPlaying(ev) {
    const target = ev?.target;
    if (!target || target.tagName !== 'VIDEO') return;
    if (typeof target.closest === 'function' && target.closest('#inline-preview-player')) return;
    const nowMs = telemetryNow(win);
    const kind = telemetryClassifyPath(win.location?.pathname || '');
    if (typeof target.closest === 'function') {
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

    for (let i = 0; i < TELEMETRY_DELTA_KEYS.length; i += 1) {
      const key = TELEMETRY_DELTA_KEYS[i];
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
      const list = doc.querySelectorAll?.('*') || doc.getElementsByTagName?.('*');
      if (list && Number.isFinite(list.length)) {
        domNodes = list.length;
      }
    } catch {
      domNodes = null;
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
      if (typeof win.CustomEvent === 'function' && typeof win.dispatchEvent === 'function') {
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

  // Attach passive listeners
  try {
    win.addEventListener?.('yt-navigate-start', onNavigateStart, { passive: true });
    win.addEventListener?.('yt-navigate-finish', onNavigateFinish, { passive: true });
    win.addEventListener?.('pagehide', onPageHide, { passive: true });
    win.addEventListener?.('error', onRuntimeError, { passive: true });
    win.addEventListener?.('unhandledrejection', onUnhandledRejection, { passive: true });
    doc.addEventListener?.('playing', onMediaPlaying, { capture: true, passive: true });
    doc.addEventListener?.('visibilitychange', onVisibilityChange, { passive: true });
  } catch {
    // Ignore listener errors in minimal test environments
  }

  // Optional zero-allocation longtask observer
  try {
    if (typeof win.PerformanceObserver === 'function') {
      const supported = win.PerformanceObserver.supportedEntryTypes;
      if (!Array.isArray(supported) || supported.includes('longtask')) {
        longTaskObserver = new win.PerformanceObserver((list) => {
          const entries = list?.getEntries?.();
          if (!entries) return;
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
        longTaskObserver.observe({ entryTypes: ['longtask'] });
      }
    }
  } catch {
    longTaskObserver = null;
  }

  try {
    if (typeof win.PerformanceObserver === 'function') {
      const supported = win.PerformanceObserver.supportedEntryTypes;
      if (!Array.isArray(supported) || supported.includes('paint')) {
        paintObserver = new win.PerformanceObserver((list) => {
          if (coldLoadFcpCaptured || coldLoadInvalidated) {
          try {
            paintObserver.disconnect();
          } catch {}
          return;
        }
          const entries = list?.getEntries?.();
          if (!entries) return;
          for (let i = 0; i < entries.length; i += 1) {
            const e = entries[i];
            if (e?.name === 'first-contentful-paint' && Number.isFinite(e.startTime) && e.startTime >= 0) {
              coldLoadFcpCaptured = true;
              if (e.startTime <= TELEMETRY_MAX_COLD_LOAD_MS) {
                telemetryPushBounded(pendingTimings.coldLoadFcpMs, e.startTime, TELEMETRY_MAX_PENDING_SAMPLES);
                sessionSummary.coldLoadFcpMs = Math.round(e.startTime);
              }
              try {
                paintObserver?.disconnect();
              } catch {
                // Ignore
              }
              paintObserver = null;
              break;
            }
          }
        });
        paintObserver.observe({ type: 'paint', buffered: true });
      }
    }
  } catch {
    paintObserver = null;
  }

  if (typeof natives?.setInterval === 'function') {
    flushTimerId = natives.setInterval(scheduleIdleFlush, TELEMETRY_FLUSH_INTERVAL_MS);
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (flushTimerId !== null && typeof natives?.clearInterval === 'function') {
      natives.clearInterval(flushTimerId);
      flushTimerId = null;
    }
    if (pendingIdleFlushId !== null && typeof natives?.cancelIdleCallback === 'function') {
      natives.cancelIdleCallback(pendingIdleFlushId);
      pendingIdleFlushId = null;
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
    try {
      win.removeEventListener?.('yt-navigate-start', onNavigateStart);
      win.removeEventListener?.('yt-navigate-finish', onNavigateFinish);
      win.removeEventListener?.('pagehide', onPageHide);
      win.removeEventListener?.('error', onRuntimeError);
      win.removeEventListener?.('unhandledrejection', onUnhandledRejection);
      doc.removeEventListener?.('playing', onMediaPlaying, { capture: true });
      doc.removeEventListener?.('visibilitychange', onVisibilityChange);
    } catch {
      // Ignore cleanup errors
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
