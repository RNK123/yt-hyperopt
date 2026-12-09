import { isFn, isMediaPath } from '../dom-helpers.js';

export function createIdleSchedulerBoost(ctx) {
  const { win, config, stats } = ctx;
  const initPath = win.location?.pathname || '';
  let boostUntil = initPath === '/watch' || initPath.startsWith('/shorts/') ? Date.now() + 2500 : 0;
  const getActiveVideo = () => ctx.doc?.querySelector?.('#movie_player video, #shorts-player video');
  let navVideoReady = !isMediaPath(initPath);
  let navStartedAt = 0;
  let watchPageDataUpdateDepth = 0;
  let syntheticJobSeq = -900_000_000;
  const pendingMicroJobs = new Map();

  const enqueueMicrotask =
    typeof win.queueMicrotask === 'function'
      ? (fn) => win.queueMicrotask(fn)
      : typeof globalThis.queueMicrotask === 'function'
        ? (fn) => globalThis.queueMicrotask(fn)
        : (fn) => Promise.resolve().then(fn);

  function activateBoost(ms = 2500) {
    const until = Date.now() + ms;
    if (until > boostUntil) boostUntil = until;
  }

  function markNavStart() {
    navVideoReady = false;
    navStartedAt = Date.now();
  }

  function markNavPlaying(fromVideoPlaying = false) {
    navVideoReady = true;
    if (
      fromVideoPlaying &&
      config.enabled &&
      (config.warpHydrationBoost || config.instantWatchPaint)
    ) {
      const p = win.location?.pathname || '';
      if (p === '/watch' || p.startsWith('/live/')) {
        try {
          win.yt?.scheduler?.instance?.clearPriorityThreshold?.();
        } catch {
          // Ignore scheduler clear errors
        }
      }
    }
  }

  function runWithWatchPageDataUpdate(fn) {
    watchPageDataUpdateDepth += 1;
    try {
      return fn();
    } finally {
      watchPageDataUpdateDepth -= 1;
    }
  }

  function isVideoLoading() {
    if (navVideoReady) return false;
    if (navStartedAt === 0) {
      if (isMediaPath(ctx.win?.location?.pathname || '')) {
        if (ctx.doc?.readyState && ctx.doc.readyState !== 'complete') return true;
        const v = getActiveVideo();
        if (v && !v.paused && v.readyState < 3) return true;
      }
      return false;
    }
    if (Date.now() - navStartedAt >= 1800) {
      navVideoReady = true;
      return false;
    }
    return Boolean(getActiveVideo());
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
    if (isFn(inst.addJob)) {
      const origAddJob = inst.addJob;
      inst.addJob = function hyperAddJob(fn, priority, delayMs) {
        // Bypass priority-2 freeze for ytd-page-manager.updatePageData on /watch via cancelable microtask
        if (
          watchPageDataUpdateDepth > 0 &&
          config.enabled &&
          (config.instantWatchPaint || config.warpHydrationBoost) &&
          priority === 2 &&
          delayMs === undefined &&
          isFn(fn)
        ) {
          const jobId = --syntheticJobSeq;
          pendingMicroJobs.set(jobId, fn);
          stats.schedulerJobsPromoted += 1;
          enqueueMicrotask(() => {
            const cb = pendingMicroJobs.get(jobId);
            if (!cb) return;
            pendingMicroJobs.delete(jobId);
            try {
              cb();
            } catch (err) {
              win.yt?.logging?.errors?.log?.(err);
            }
          });
          return jobId;
        }
        // Accelerate only YouTube's 1000ms QUZ comments job on /watch; leave priority 0 DEFERRED_DETACH in idle
        if (
          config.enabled &&
          config.warpHydrationBoost &&
          priority === 0 &&
          delayMs === 1000 &&
          Date.now() < boostUntil &&
          win.location?.pathname === '/watch'
        ) {
          const activeVideo = getActiveVideo();
          const videoReady =
            !isVideoLoading() && (!activeVideo || activeVideo.readyState >= 2 || activeVideo.paused);
          stats.schedulerJobsPromoted += 1;
          // Player holds priority < 4 via setPriorityThreshold(4) during startup, so priority 3 never stalls playback.
          return origAddJob.call(this, fn, 3, videoReady ? 30 : 180);
        }
        return origAddJob.apply(this, arguments);
      };
    }

    if (isFn(inst.cancelJob)) {
      const origCancelJob = inst.cancelJob;
      inst.cancelJob = function hyperCancelJob(jobId) {
        if (pendingMicroJobs.delete(jobId)) return;
        return origCancelJob.apply(this, arguments);
      };
    }

    if (isFn(inst.cancelAllJobs)) {
      const origCancelAll = inst.cancelAllJobs;
      inst.cancelAllJobs = function hyperCancelAllJobs() {
        pendingMicroJobs.clear();
        return origCancelAll.apply(this, arguments);
      };
    }
  }

  return {
    boost: activateBoost,
    wrapYt: tryWrapYtScheduler,
    markNavStart,
    markNavPlaying,
    isVideoLoading,
    runWithWatchPageDataUpdate,
  };
}
