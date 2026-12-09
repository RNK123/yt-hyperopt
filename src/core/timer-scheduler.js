import { isFn, isStr, monoNow, onSharedEvent } from './dom-helpers.js';

export function installTimerScheduler(ctx) {
  const { win, doc, config, stats, natives } = ctx;

  const nativeClearTimeout = natives.clearTimeout;
  const nativeSetInterval = natives.setInterval;
  const nativeClearInterval = natives.clearInterval;

  const SYNTH_BASE = 1_000_000_000;
  let nextSynthId = SYNTH_BASE;
  const EMPTY_ARGS = [];

  const intervals = new Map(); // synthId -> { fn, args, requestedDelay, activeDelay, nativeId, bucketed, nextRun, throttled }
  let masterTickerId = null;
  let masterTickerIntervalMs = 250;

  function safeInvoke(fn, args) {
    try {
      fn.apply(win, args);
    } catch (err) {
      ctx.recordDiagEvent?.('timer-scheduler', 'callback_error', String(err?.message || err));
      if (isFn(win.reportError)) {
        win.reportError(err);
      } else if (win.console && isFn(win.console.error)) {
        win.console.error('[YT-HyperOpt timer]', err);
      }
    }
  }

  function clearAnySynth(id, nativeClear) {
    const numId =
      typeof id === 'number'
        ? id
        : isStr(id) && id.trim() !== ''
          ? Number(id)
          : NaN;
    if (Number.isInteger(numId) && numId >= SYNTH_BASE) {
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
    if (typeof id === 'number' && id < SYNTH_BASE) {
      return nativeClearTimeout.call(win, id);
    }
    return clearAnySynth(id, nativeClearTimeout);
  };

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
      masterTickerIntervalMs = 0;
    } else if (count > 0) {
      ensureMasterTicker();
    }
  }

  function runMasterTick() {
    const now = monoNow(win);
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
      entry.nextRun = monoNow(win) + effectiveIntervalDelay(entry);
      if (!deferTickerSync) {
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
    if (!config.enabled || !config.timerScheduler || !isFn(fn)) {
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
    if (typeof id === 'number' && id < SYNTH_BASE) {
      return nativeClearInterval.call(win, id);
    }
    return clearAnySynth(id, nativeClearInterval);
  };

  function rebalanceIntervals() {
    if (intervals.size === 0 && masterTickerId === null) return;
    const now = monoNow(win);
    for (const entry of intervals.values()) {
      const stillBucketEligible = isBucketEligible(entry);

      if (entry.bucketed && stillBucketEligible) {
        entry.nextRun = now + effectiveIntervalDelay(entry);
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
      }
    }
    updateBucketedCount();
  }

  onSharedEvent(doc, 'visibilitychange', rebalanceIntervals, { passive: true });

  return {
    updateConfig: rebalanceIntervals,
  };
}
