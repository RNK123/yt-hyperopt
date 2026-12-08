export function createIdleSchedulerBoost(ctx) {
  const { win, config, stats, natives } = ctx;
  const initPath = win.location?.pathname || '';
  let boostUntil = initPath === '/watch' || initPath.startsWith('/shorts/') ? Date.now() + 2500 : 0;
  const IDLE_SYNTH_BASE = 2_000_000_000;
  let nextIdleId = IDLE_SYNTH_BASE;
  const idleQueue = [];
  let idleQueueHead = 0;
  const idleMap = new Map();
  let sliceScheduled = false;
  let idleWrapped = false;
  let flushTrigger = null;
  let navVideoReady = true;
  let navStartedAt = 0;

  function activateBoost(ms = 2500) {
    const until = Date.now() + ms;
    if (until > boostUntil) boostUntil = until;
  }

  function markNavStart() {
    navVideoReady = false;
    navStartedAt = Date.now();
  }

  function markNavPlaying() {
    navVideoReady = true;
  }

  function isVideoLoading() {
    if (navVideoReady) return false;
    if (navStartedAt === 0) {
      const p = ctx.win?.location?.pathname || '';
      if (p === '/watch' || p.startsWith('/shorts/') || p.startsWith('/live/')) {
        if (ctx.doc?.readyState && ctx.doc.readyState !== 'complete') return true;
        const v = ctx.doc?.querySelector?.('#movie_player video, #shorts-player video');
        if (v && !v.paused && v.readyState < 3) return true;
      }
      return false;
    }
    if (Date.now() - navStartedAt >= 1800) {
      navVideoReady = true;
      return false;
    }
    const activeVideo = ctx.doc?.querySelector?.('#movie_player video, #shorts-player video');
    return Boolean(activeVideo);
  }

  function flushIdleSlice() {
    sliceScheduled = true;
    const sliceStart = Date.now();
    while (idleQueueHead < idleQueue.length && Date.now() - sliceStart < 10) {
      const id = idleQueue[idleQueueHead++];
      const cb = idleMap.get(id);
      if (!cb) continue;
      idleMap.delete(id);
      try {
        cb({
          didTimeout: false,
          timeRemaining: () => Math.max(0, 10 - (Date.now() - sliceStart)),
        });
      } catch (err) {
        if (typeof win.reportError === 'function') win.reportError(err);
        else win.console?.error?.('[YT-HyperOpt idle]', err);
      }
    }
    if (idleQueueHead < idleQueue.length) {
      flushTrigger();
    } else {
      idleQueue.length = 0;
      idleQueueHead = 0;
      sliceScheduled = false;
    }
  }

  function ensureIdleWrapper() {
    if (idleWrapped || !config.boostIdleCallbacks || typeof natives.requestIdleCallback !== 'function') {
      return;
    }
    idleWrapped = true;

    if (typeof win.MessageChannel === 'function') {
      const ch = new win.MessageChannel();
      ch.port1.onmessage = flushIdleSlice;
      flushTrigger = () => ch.port2.postMessage(null);
    } else {
      flushTrigger = () => natives.setTimeout.call(win, flushIdleSlice, 0);
    }

    win.requestIdleCallback = function hyperRequestIdleCallback(cb, opts) {
      if (
        config.enabled &&
        config.boostIdleCallbacks &&
        config.warpHydrationBoost &&
        typeof cb === 'function' &&
        Date.now() < boostUntil
      ) {
        const id = nextIdleId++;
        idleMap.set(id, cb);
        idleQueue.push(id);
        stats.idleBoosted += 1;
        if (!sliceScheduled) {
          sliceScheduled = true;
          flushTrigger();
        }
        return id;
      }
      return natives.requestIdleCallback.call(win, cb, opts);
    };

    win.cancelIdleCallback = function hyperCancelIdleCallback(id) {
      if (typeof id === 'number' && id >= IDLE_SYNTH_BASE) {
        idleMap.delete(id);
        return;
      }
      if (typeof natives.cancelIdleCallback === 'function') {
        return natives.cancelIdleCallback.call(win, id);
      }
    };
  }

  function tryWrapYtScheduler() {
    const inst = win.yt?.scheduler?.instance;
    if (!inst || inst.__ytHyperOptWrapped) return;
    try {
      Object.defineProperty(inst, '__ytHyperOptWrapped', { value: true, configurable: true });
    } catch {
      return;
    }

    // NOTE: setPriorityThreshold is intentionally left native — YouTube's player calls
    // setPriorityThreshold(4) during video startup to keep secondary UI off the main thread.
    if (typeof inst.addJob === 'function') {
      const origAddJob = inst.addJob;
      inst.addJob = function hyperAddJob(fn, priority, delayMs) {
        // Accelerate only YouTube's 1000ms QUZ comments job on /watch; leave priority 0 DEFERRED_DETACH in idle
        if (
          config.enabled &&
          config.warpHydrationBoost &&
          priority === 0 &&
          delayMs === 1000 &&
          Date.now() < boostUntil &&
          win.location?.pathname === '/watch'
        ) {
          const activeVideo = ctx.doc?.querySelector?.('#movie_player video, #shorts-player video');
          const videoReady =
            !isVideoLoading() && (!activeVideo || activeVideo.readyState >= 2 || activeVideo.paused);
          if (videoReady) {
            stats.schedulerJobsPromoted += 1;
            return origAddJob.call(this, fn, 3, 30);
          }
        }
        return origAddJob.apply(this, arguments);
      };
    }
  }

  return {
    boost: activateBoost,
    ensure: ensureIdleWrapper,
    wrapYt: tryWrapYtScheduler,
    markNavStart,
    markNavPlaying,
    isVideoLoading,
  };
}
