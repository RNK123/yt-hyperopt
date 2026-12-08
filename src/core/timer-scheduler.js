import { attachFullscreenListeners, onSharedEvent, SEEK_KEY_CODES, SEEK_KEYS } from './dom-helpers.js';

export function installTimerScheduler(ctx) {
  const { win, doc, config, stats, natives } = ctx;

  const nativeSetTimeout = natives.setTimeout;
  const nativeClearTimeout = natives.clearTimeout;
  const nativeSetInterval = natives.setInterval;
  const nativeClearInterval = natives.clearInterval;
  const nativeRAF = natives.requestAnimationFrame;
  const nativeCancelRAF = natives.cancelAnimationFrame;

  const SYNTH_BASE = 1_000_000_000;
  let nextSynthId = SYNTH_BASE;

  const pendingTimeouts = new Map(); // synthId -> { fn, args }
  const rafQueue = []; // array of synthId
  let rafScheduled = false;
  let rafGen = 0;
  let rafHandle = null;
  let rafFallbackTimer = null;

  function monoNow() {
    try {
      if (win?.performance && typeof win.performance.now === 'function') {
        return win.performance.now();
      }
    } catch {
      // Fall back to Date.now()
    }
    return Date.now();
  }

  let burstWindowStart = 0;
  let burstCount = 0;

  const intervals = new Map(); // synthId -> { fn, args, requestedDelay, nativeId, bucketed, nextRun, throttled }
  let masterTickerId = null;
  let masterTickerIntervalMs = 250;

  function safeInvoke(fn, args) {
    try {
      fn.apply(win, args);
    } catch (err) {
      ctx.recordDiagEvent?.('timer-scheduler', 'callback_error', String(err?.message || err));
      if (typeof win.reportError === 'function') {
        win.reportError(err);
      } else if (win.console && typeof win.console.error === 'function') {
        win.console.error('[YT-HyperOpt timer]', err);
      }
    }
  }

  function flushRafQueue() {
    rafGen += 1;
    rafScheduled = false;
    if (rafHandle !== null && typeof nativeCancelRAF === 'function') {
      try {
        nativeCancelRAF.call(win, rafHandle);
      } catch {
        // Ignore cancelAnimationFrame errors
      }
    }
    rafHandle = null;
    if (rafFallbackTimer !== null) {
      nativeClearTimeout(rafFallbackTimer);
      rafFallbackTimer = null;
    }
    if (rafQueue.length === 0) return;

    const batch = rafQueue.splice(0, rafQueue.length);
    for (let i = 0; i < batch.length; i++) {
      const id = batch[i];
      const entry = pendingTimeouts.get(id);
      if (!entry) continue;
      pendingTimeouts.delete(id);
      safeInvoke(entry.fn, entry.args);
    }
  }

  function scheduleRafFlush() {
    if (rafScheduled) return;
    rafScheduled = true;
    const gen = rafGen;
    if (typeof nativeRAF === 'function') {
      rafHandle = nativeRAF(() => {
        if (gen !== rafGen) return;
        rafHandle = null;
        flushRafQueue();
      });
    }
    rafFallbackTimer = nativeSetTimeout(() => {
      if (gen !== rafGen) return;
      flushRafQueue();
    }, 40);
  }

  let fastLaneUntil = Date.now() + 3000;
  let timeoutWrapped = false;

  function enterFastLane(durationMs = 1500) {
    const until = Date.now() + durationMs;
    if (until > fastLaneUntil) fastLaneUntil = until;
  }

  onSharedEvent(win, 'yt-navigate-start', () => enterFastLane(1500), { passive: true });
  onSharedEvent(win, 'yt-navigate-finish', () => enterFastLane(1500), { passive: true });

  onSharedEvent(doc, 'seeking', () => {
    if (config.enabled) enterFastLane(1500);
  }, { capture: true, passive: true });

  onSharedEvent(doc, 'seeked', () => {
    if (config.enabled) enterFastLane(250);
  }, { capture: true, passive: true });

  attachFullscreenListeners(doc, config, enterFastLane, enterFastLane, {
    pointerSelector: '.ytp-progress-bar-container, .ytp-progress-bar',
    keyMatch: (ev) => SEEK_KEY_CODES.has(ev.code) || SEEK_KEYS.has(ev.key),
  });

  function clearAnySynth(id, nativeClear) {
    const numId =
      typeof id === 'number'
        ? id
        : typeof id === 'string' && id.trim() !== ''
          ? Number(id)
          : NaN;
    if (Number.isInteger(numId) && numId >= SYNTH_BASE) {
      pendingTimeouts.delete(numId);
      const entry = intervals.get(numId);
      if (entry) {
        const wasBucketed = entry.bucketed;
        if (entry.nativeId !== null) {
          nativeClearInterval.call(win, entry.nativeId);
        }
        intervals.delete(numId);
        if (wasBucketed) updateBucketedCount();
      }
      return;
    }
    return nativeClear.call(win, id);
  }

  win.clearTimeout = function hyperClearTimeout(id) {
    return clearAnySynth(id, nativeClearTimeout);
  };

  const EMPTY_ARGS = [];

  function ensureTimeoutWrapper() {
    if (timeoutWrapped || !config.coalesceVisibleTimeouts) return;
    timeoutWrapped = true;

    win.setTimeout = function hyperSetTimeout(fn, delay = 0) {
      if (
        !config.enabled ||
        !config.timerScheduler ||
        !config.coalesceVisibleTimeouts ||
        typeof fn !== 'function' ||
        doc.hidden ||
        Date.now() < fastLaneUntil
      ) {
        return arguments.length <= 2
          ? nativeSetTimeout.call(win, fn, delay)
          : nativeSetTimeout.apply(win, arguments);
      }

      const ms = Number(delay) || 0;

      let shouldCoalesce = false;
      if (ms >= 4 && ms <= 32) {
        shouldCoalesce = true;
      } else if (ms >= 0 && ms < 4) {
        const now = Date.now();
        if (now - burstWindowStart > 4) {
          burstWindowStart = now;
          burstCount = 0;
        }
        burstCount += 1;
        if (burstCount > 8) {
          shouldCoalesce = true;
        }
      }

      if (!shouldCoalesce) {
        return arguments.length <= 2
          ? nativeSetTimeout.call(win, fn, ms)
          : nativeSetTimeout.apply(win, arguments);
      }

      const args = arguments.length > 2 ? Array.prototype.slice.call(arguments, 2) : EMPTY_ARGS;
      const synthId = nextSynthId++;
      pendingTimeouts.set(synthId, { fn, args });
      rafQueue.push(synthId);
      stats.timersCoalesced += 1;
      scheduleRafFlush();
      return synthId;
    };
  }

  ensureTimeoutWrapper();

  function effectiveIntervalDelay(entry) {
    const hidden = Boolean(doc.hidden);
    const shouldThrottle =
      config.enabled &&
      config.timerScheduler &&
      hidden &&
      entry.requestedDelay < config.backgroundIntervalFloorMs;

    if (shouldThrottle && !entry.throttled) {
      stats.backgroundTimersThrottled += 1;
    }
    entry.throttled = shouldThrottle;
    return shouldThrottle
      ? Math.max(entry.requestedDelay, config.backgroundIntervalFloorMs)
      : entry.requestedDelay;
  }

  function updateBucketedCount() {
    let count = 0;
    for (const entry of intervals.values()) {
      if (entry.bucketed) count += 1;
    }
    stats.bucketedIntervalsActive = count;
    if (count === 0 && masterTickerId !== null) {
      nativeClearInterval.call(win, masterTickerId);
      masterTickerId = null;
    } else if (count > 0 && masterTickerId !== null) {
      ensureMasterTicker();
    }
  }

  function runMasterTick() {
    const now = monoNow();
    for (const entry of intervals.values()) {
      if (!entry.bucketed) continue;
      if (now + 4 >= entry.nextRun) {
        const delay = effectiveIntervalDelay(entry);
        entry.nextRun = now + delay;
        safeInvoke(entry.fn, entry.args);
      }
    }
  }

  function getDesiredTickerMs() {
    const floor = Math.max(250, Number(config.backgroundIntervalFloorMs) || 250);
    let minDelay = Infinity;
    for (const entry of intervals.values()) {
      if (!entry.bucketed) continue;
      const d = Math.max(entry.requestedDelay, floor);
      if (d < minDelay) minDelay = d;
    }
    if (minDelay === Infinity) {
      return doc.hidden && config.enabled && config.timerScheduler ? floor : 250;
    }
    return Math.max(floor, minDelay);
  }

  function ensureMasterTicker() {
    const desired = getDesiredTickerMs();
    if (masterTickerId !== null && masterTickerIntervalMs === desired) return;
    if (masterTickerId !== null) {
      nativeClearInterval.call(win, masterTickerId);
    }
    masterTickerIntervalMs = desired;
    masterTickerId = nativeSetInterval.call(win, runMasterTick, desired);
  }

  function isBucketEligible(entry) {
    return (
      config.enabled &&
      config.timerScheduler &&
      Boolean(doc.hidden) &&
      entry.requestedDelay <= 5000
    );
  }

  function startIntervalEntry(entry, deferTickerSync = false) {
    if (isBucketEligible(entry)) {
      entry.bucketed = true;
      entry.nativeId = null;
      entry.nextRun = monoNow() + effectiveIntervalDelay(entry);
      if (!deferTickerSync) {
        ensureMasterTicker();
        updateBucketedCount();
      }
      return;
    }

    entry.bucketed = false;
    const delay = effectiveIntervalDelay(entry);
    entry.activeDelay = delay;
    entry.nativeId = nativeSetInterval.call(win, () => {
      safeInvoke(entry.fn, entry.args);
    }, delay);
  }

  win.setInterval = function hyperSetInterval(fn, delay = 0) {
    if (!config.enabled || !config.timerScheduler || typeof fn !== 'function') {
      return nativeSetInterval.apply(win, arguments);
    }

    const args = arguments.length > 2 ? Array.prototype.slice.call(arguments, 2) : EMPTY_ARGS;
    const synthId = nextSynthId++;
    const entry = {
      fn,
      args,
      requestedDelay: Math.max(0, Number(delay) || 0),
      activeDelay: null,
      nativeId: null,
      bucketed: false,
      nextRun: 0,
      throttled: false,
    };
    intervals.set(synthId, entry);
    startIntervalEntry(entry);
    return synthId;
  };

  win.clearInterval = function hyperClearInterval(id) {
    return clearAnySynth(id, nativeClearInterval);
  };

  function rebalanceIntervals() {
    const now = monoNow();
    let hasBucketed = false;
    for (const entry of intervals.values()) {
      const stillBucketEligible = isBucketEligible(entry);

      if (entry.bucketed && stillBucketEligible) {
        entry.nextRun = now + effectiveIntervalDelay(entry);
        hasBucketed = true;
      } else if (!entry.bucketed && !stillBucketEligible && entry.nativeId !== null) {
        const desiredDelay = effectiveIntervalDelay(entry);
        if (entry.activeDelay !== desiredDelay) {
          nativeClearInterval.call(win, entry.nativeId);
          startIntervalEntry(entry, true);
        }
      } else {
        if (entry.nativeId !== null) {
          nativeClearInterval.call(win, entry.nativeId);
        }
        entry.bucketed = false;
        entry.activeDelay = null;
        startIntervalEntry(entry, true);
        if (entry.bucketed) hasBucketed = true;
      }
    }
    updateBucketedCount();
    if (hasBucketed) {
      ensureMasterTicker();
    } else if (masterTickerId !== null) {
      nativeClearInterval.call(win, masterTickerId);
      masterTickerId = null;
      masterTickerIntervalMs = 0;
    }
  }

  onSharedEvent(doc, 'visibilitychange', () => {
    if (!doc.hidden && rafQueue.length > 0) {
      flushRafQueue();
    }
    rebalanceIntervals();
  }, { passive: true });

  return {
    enterFastLane,
    updateConfig() {
      ensureTimeoutWrapper();
      rebalanceIntervals();
    },
  };
}
