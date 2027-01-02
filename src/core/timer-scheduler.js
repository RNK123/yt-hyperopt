import { isFn, isStr, monoNow, onSharedEvent } from './dom-helpers.js';

export function installTimerScheduler(ctx) {
  const { win, doc, config, stats, natives } = ctx;

  const nativeClearTimeout = natives.clearTimeout;
  const nativeSetInterval = natives.setInterval;
  const nativeClearInterval = natives.clearInterval;

  const COLD_BOOT_GRACE_MS = 5000;
  const bootMonoMs = monoNow(win);
  const isColdBoot = doc.readyState === 'loading' || doc.readyState === 'interactive';
  let hasBeenVisible = !doc.hidden || !isColdBoot;
  let coldGraceExpired = hasBeenVisible;
  let coldGraceTimer = null;
  let cachedFloor = Math.max(250, Number(config.backgroundIntervalFloorMs) || 250);
  let cachedThrottleActive = false;

  function refreshThrottleCache() {
    cachedFloor = Math.max(250, Number(config.backgroundIntervalFloorMs) || 250);
    if (!config.enabled || !config.timerScheduler || !doc.hidden) {
      cachedThrottleActive = false;
    } else if (hasBeenVisible || coldGraceExpired) {
      cachedThrottleActive = true;
    } else if (monoNow(win) - bootMonoMs >= COLD_BOOT_GRACE_MS) {
      coldGraceExpired = true;
      cachedThrottleActive = true;
    } else {
      cachedThrottleActive = false;
    }
    return cachedThrottleActive;
  }
  refreshThrottleCache();

  const getFloor = () => cachedFloor;
  const getActiveBucketFloor = () => (isBackgroundThrottleActive() ? cachedFloor : 0);

  function isBackgroundThrottleActive() {
    if (!coldGraceExpired && doc.hidden && config.enabled && config.timerScheduler) {
      if (monoNow(win) - bootMonoMs >= COLD_BOOT_GRACE_MS) {
        coldGraceExpired = true;
        cachedThrottleActive = true;
      }
    }
    return cachedThrottleActive;
  }

  const SYNTH_BASE = 1_000_000_000;
  let nextSynthId = SYNTH_BASE;
  const EMPTY_ARGS = [];

  const intervals = new Map(); // synthId -> { fn, args, requestedDelay, activeDelay, nativeId, bucketed, nextRun, throttled }
  const bucketedIntervals = new Set();
  let masterTickerId = null;
  let masterTickerIntervalMs = 0;
  let bucketedCount = 0;
  let minDelayCount = 0;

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
        if (wasBucketed) {
          bucketedIntervals.delete(entry);
          bucketedCount = bucketedCount > 0 ? bucketedCount - 1 : 0;
          if (bucketedCount === 0) {
            minDelayCount = 0;
            syncMasterTicker(Infinity);
          } else {
            const floor = getActiveBucketFloor();
            const removedDelay = entry.requestedDelay > floor ? entry.requestedDelay : floor;
            if (removedDelay <= masterTickerIntervalMs) {
              minDelayCount = minDelayCount > 0 ? minDelayCount - 1 : 0;
              if (minDelayCount === 0) {
                syncMasterTicker(recomputeBucketedMinDelay());
              } else {
                stats.bucketedIntervalsActive = bucketedCount;
              }
            } else {
              stats.bucketedIntervalsActive = bucketedCount;
            }
          }
        }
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
    const floor = getFloor();
    const shouldThrottle =
      isBackgroundThrottleActive() &&
      entry.requestedDelay < floor;

    if (shouldThrottle && !entry.throttled) {
      stats.backgroundTimersThrottled += 1;
    }
    entry.throttled = shouldThrottle;
    return shouldThrottle
      ? Math.max(entry.requestedDelay, floor)
      : entry.requestedDelay;
  }

  function recomputeBucketedMinDelay() {
    const floor = getActiveBucketFloor();
    let minDelay = Infinity;
    let count = 0;
    for (const entry of bucketedIntervals) {
      const d = entry.requestedDelay > floor ? entry.requestedDelay : floor;
      if (d < minDelay) {
        minDelay = d;
        count = 1;
      } else if (d === minDelay) {
        count += 1;
      }
    }
    minDelayCount = count;
    return minDelay;
  }

  function syncMasterTicker(desiredMinDelay) {
    stats.bucketedIntervalsActive = bucketedCount;
    if (bucketedCount === 0) {
      if (masterTickerId !== null) {
        nativeClearInterval.call(win, masterTickerId);
        masterTickerId = null;
        masterTickerIntervalMs = 0;
      }
      return;
    }
    const floor = getActiveBucketFloor();
    const desired = Math.max(floor, desiredMinDelay);
    if (masterTickerId !== null && masterTickerIntervalMs === desired) return;
    if (masterTickerId !== null) {
      nativeClearInterval.call(win, masterTickerId);
    }
    masterTickerIntervalMs = desired;
    masterTickerId = nativeSetInterval.call(win, runMasterTick, desired);
  }

  function runMasterTick() {
    if (bucketedCount === 0) return;
    const now = monoNow(win);
    const canThrottle = isBackgroundThrottleActive();
    const floor = getFloor();
    const dueCutoff = now + 4;
    for (const entry of bucketedIntervals) {
      if (dueCutoff >= entry.nextRun) {
        const shouldThrottle = canThrottle && entry.requestedDelay < floor;
        if (shouldThrottle && !entry.throttled) {
          stats.backgroundTimersThrottled += 1;
        }
        entry.throttled = shouldThrottle;
        const delay = shouldThrottle ? (entry.requestedDelay > floor ? entry.requestedDelay : floor) : entry.requestedDelay;
        entry.nextRun = now + delay;
        safeInvoke(entry.fn, entry.args);
      }
    }
  }

  function isBucketEligible(entry) {
    if (!config.enabled || !config.timerScheduler) return false;
    if (isBackgroundThrottleActive()) {
      return entry.requestedDelay <= 5000;
    }
    return entry.requestedDelay >= 500 && entry.requestedDelay <= 5000;
  }

  function startIntervalEntry(entry, deferTickerSync = false) {
    if (isBucketEligible(entry)) {
      if (!entry.bucketed) {
        entry.bucketed = true;
        bucketedIntervals.add(entry);
        bucketedCount += 1;
      }
      entry.nativeId = null;
      entry.nextRun = monoNow(win) + effectiveIntervalDelay(entry);
      if (!deferTickerSync) {
        const floor = getActiveBucketFloor();
        const entryDelay = entry.requestedDelay > floor ? entry.requestedDelay : floor;
        if (masterTickerId === null || entryDelay < masterTickerIntervalMs) {
          minDelayCount = 1;
          syncMasterTicker(entryDelay);
        } else if (entryDelay === masterTickerIntervalMs) {
          minDelayCount += 1;
          stats.bucketedIntervalsActive = bucketedCount;
        } else {
          stats.bucketedIntervalsActive = bucketedCount;
        }
      }
      return;
    }

    if (entry.bucketed) {
      entry.bucketed = false;
      bucketedIntervals.delete(entry);
      bucketedCount = bucketedCount > 0 ? bucketedCount - 1 : 0;
    }
    const delay = effectiveIntervalDelay(entry);
    entry.activeDelay = delay;
    entry.nativeId =
      entry.args.length === 0 && isFn(entry.fn)
        ? nativeSetInterval.call(win, entry.fn, delay)
        : nativeSetInterval.call(win, () => {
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
    refreshThrottleCache();
    if (intervals.size === 0 && masterTickerId === null) return;
    const now = monoNow(win);
    const floor = getActiveBucketFloor();
    let nextBucketedCount = 0;
    let minDelay = Infinity;
    let nextMinCount = 0;
    for (const entry of intervals.values()) {
      const stillBucketEligible = isBucketEligible(entry);

      if (entry.bucketed && stillBucketEligible) {
        const delay = effectiveIntervalDelay(entry);
        const candidate = now + delay;
        const newlyThrottling = isBackgroundThrottleActive() && entry.requestedDelay < getFloor() && !entry.throttled;
        entry.nextRun = !newlyThrottling && entry.nextRun > now ? Math.min(entry.nextRun, candidate) : candidate;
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
        bucketedIntervals.delete(entry);
        entry.activeDelay = null;
        startIntervalEntry(entry, true);
      }
      if (entry.bucketed) {
        nextBucketedCount += 1;
        const d = entry.requestedDelay > floor ? entry.requestedDelay : floor;
        if (d < minDelay) {
          minDelay = d;
          nextMinCount = 1;
        } else if (d === minDelay) {
          nextMinCount += 1;
        }
      }
    }
    bucketedCount = nextBucketedCount;
    minDelayCount = nextMinCount;
    if (bucketedCount > 0 || masterTickerId !== null) syncMasterTicker(minDelay);
  }

  const unbindVisibility = onSharedEvent(doc, 'visibilitychange', () => {
    if (!doc.hidden) {
      hasBeenVisible = true;
      if (coldGraceTimer !== null) {
        nativeClearTimeout.call(win, coldGraceTimer);
        coldGraceTimer = null;
      }
    }
    rebalanceIntervals();
  }, { passive: true });

  if (!hasBeenVisible && isFn(natives.setTimeout)) {
    coldGraceTimer = natives.setTimeout.call(win, () => {
      coldGraceTimer = null;
      coldGraceExpired = true;
      refreshThrottleCache();
      if (doc.hidden && intervals.size > 0) rebalanceIntervals();
    }, COLD_BOOT_GRACE_MS);
  }

  return {
    updateConfig: rebalanceIntervals,
    dispose() {
      if (coldGraceTimer !== null) {
        nativeClearTimeout.call(win, coldGraceTimer);
        coldGraceTimer = null;
      }
      if (masterTickerId !== null) {
        nativeClearInterval.call(win, masterTickerId);
        masterTickerId = null;
        masterTickerIntervalMs = 0;
      }
      unbindVisibility();
    },
  };
}
