import { isFn, isMediaPath, onSharedEvent } from '../dom-helpers.js';

const COLD_FEED_POST_DCL_CAP_MS = 1000;

function isColdNonMediaBootPath(pathname) {
  return Boolean(
    pathname &&
    !isMediaPath(pathname) &&
    !pathname.startsWith('/redirect') &&
    !pathname.startsWith('/signin') &&
    !pathname.startsWith('/logout')
  );
}

export function createIdleSchedulerBoost(ctx) {
  const { win, config, stats } = ctx;
  const initPath = win.location?.pathname || '';
  const isColdFeedBoot = isColdNonMediaBootPath(initPath) && ctx.doc?.readyState === 'loading';
  let coldFeedBoostActive = isColdFeedBoot;
  let coldFeedBoostUntil = isColdFeedBoot ? Date.now() + 4000 : 0;
  let boostUntil =
    isMediaPath(initPath)
      ? Date.now() + 2500
      : coldFeedBoostUntil;
  let cachedActiveVideo = null;
  const getActiveVideo = () => {
    if (cachedActiveVideo && cachedActiveVideo.isConnected !== false) return cachedActiveVideo;
    cachedActiveVideo = ctx.doc?.querySelector?.('#movie_player video, #shorts-player video') || null;
    return cachedActiveVideo;
  };
  let navVideoReady = !isMediaPath(initPath);
  let navStartedAt = 0;
  let watchPageDataUpdateDepth = 0;
  let watchUiUpdateDepth = 0;
  let syntheticJobSeq = -900_000_000;
  const microIds = [];
  const microFns = [];
  let microFlushScheduled = false;
  let microFlushPromotedCount = 0;
  const uiSliceIds = [];
  const uiSliceFns = [];
  let uiSliceHead = 0;
  let uiSliceScheduled = false;
  let uiSlicePort1 = null;
  let uiSlicePort2 = null;
  const MAX_PROMOTED_MICRO_JOBS_PER_FLUSH = 96;
  const COLD_FEED_MAX_MICRO_JOBS_PER_FLUSH = 256;
  const MAX_UI_SLICE_JOBS = 128;
  const UI_SLICE_BUDGET_MS = 4;

  const enqueueMicrotask =
    typeof win.queueMicrotask === 'function'
      ? (fn) => win.queueMicrotask(fn)
      : typeof globalThis.queueMicrotask === 'function'
        ? (fn) => globalThis.queueMicrotask(fn)
        : (fn) => Promise.resolve().then(fn);

  const nowMs = () => (isFn(win?.performance?.now) ? win.performance.now() : Date.now());

  function clearUiSliceJobs() {
    uiSliceIds.length = 0;
    uiSliceFns.length = 0;
    uiSliceHead = 0;
    uiSliceScheduled = false;
  }

  function scheduleUiSliceFlush() {
    if (uiSliceScheduled || uiSliceHead >= uiSliceFns.length) return;
    uiSliceScheduled = true;
    if (!uiSlicePort2 && isFn(win?.MessageChannel)) {
      try {
        const mc = new win.MessageChannel();
        uiSlicePort1 = mc.port1;
        uiSlicePort2 = mc.port2;
        uiSlicePort1.onmessage = flushUiSliceJobs;
        uiSlicePort1.unref?.();
        uiSlicePort2.unref?.();
      } catch {
        uiSlicePort1 = null;
        uiSlicePort2 = null;
      }
    }
    if (uiSlicePort2) {
      try {
        uiSlicePort2.postMessage(0);
        return;
      } catch {}
    }
    const st = ctx.natives?.setTimeout || win?.setTimeout;
    if (isFn(st)) {
      st(flushUiSliceJobs, 0);
    } else {
      enqueueMicrotask(flushUiSliceJobs);
    }
  }

  function flushUiSliceJobs() {
    uiSliceScheduled = false;
    if (uiSliceHead >= uiSliceFns.length) {
      uiSliceIds.length = 0;
      uiSliceFns.length = 0;
      uiSliceHead = 0;
      return;
    }
    const startMs = nowMs();
    let ran = 0;
    watchUiUpdateDepth += 1;
    try {
      while (uiSliceHead < uiSliceFns.length) {
        const idx = uiSliceHead++;
        const cb = uiSliceFns[idx];
        uiSliceFns[idx] = null;
        uiSliceIds[idx] = 0;
        if (!cb) continue;
        try {
          cb();
        } catch (err) {
          win.yt?.logging?.errors?.log?.(err);
        }
        ran += 1;
        if (uiSliceHead < uiSliceFns.length && ran >= 1 && nowMs() - startMs >= UI_SLICE_BUDGET_MS) {
          break;
        }
      }
    } finally {
      watchUiUpdateDepth -= 1;
      if (uiSliceHead >= uiSliceFns.length) {
        uiSliceIds.length = 0;
        uiSliceFns.length = 0;
        uiSliceHead = 0;
      } else {
        scheduleUiSliceFlush();
      }
    }
  }

  function flushMicroJobs() {
    watchPageDataUpdateDepth += 1;
    try {
      let i = 0;
      while (i < microFns.length) {
        const cb = microFns[i];
        microFns[i] = null;
        microIds[i] = 0;
        i++;
        if (!cb) continue;
        try {
          cb();
        } catch (err) {
          win.yt?.logging?.errors?.log?.(err);
        }
      }
    } finally {
      watchPageDataUpdateDepth -= 1;
      microFlushScheduled = false;
      microFlushPromotedCount = 0;
      microIds.length = 0;
      microFns.length = 0;
    }
  }

  function activateBoost(ms = 2500) {
    const until = Date.now() + ms;
    if (until > boostUntil) boostUntil = until;
  }

  function disarmColdFeedBoost() {
    if (!coldFeedBoostActive && coldFeedBoostUntil === 0) return;
    coldFeedBoostActive = false;
    coldFeedBoostUntil = 0;
    if (!isMediaPath(win?.location?.pathname || '')) {
      boostUntil = 0;
    }
  }

  function isColdFeedBoostActive() {
    if (!coldFeedBoostActive) return false;
    if (Date.now() >= coldFeedBoostUntil) {
      disarmColdFeedBoost();
      return false;
    }
    return true;
  }

  if (isColdFeedBoot) {
    const clampAtDcl = () => {
      if (!coldFeedBoostActive) return;
      const cap = Date.now() + COLD_FEED_POST_DCL_CAP_MS;
      if (cap < coldFeedBoostUntil) coldFeedBoostUntil = cap;
      if (boostUntil > coldFeedBoostUntil && !isMediaPath(win?.location?.pathname || '')) {
        boostUntil = coldFeedBoostUntil;
      }
    };
    if (isFn(ctx.onDomReady)) {
      ctx.onDomReady(clampAtDcl);
    } else if (isFn(ctx.doc?.addEventListener)) {
      ctx.doc.addEventListener('DOMContentLoaded', clampAtDcl, { once: true });
    }
    if (isFn(win?.addEventListener)) {
      onSharedEvent(win, 'yt-navigate-start', disarmColdFeedBoost, { passive: true });
    }
  }

  function markNavStart() {
    disarmColdFeedBoost();
    clearUiSliceJobs();
    navVideoReady = false;
    navStartedAt = Date.now();
    cachedActiveVideo = null;
  }

  function markNavPlaying(fromVideoPlaying = false) {
    navVideoReady = true;
    if (
      fromVideoPlaying &&
      config.enabled &&
      (config.warpHydrationBoost || config.instantWatchPaint)
    ) {
      const p = win.location?.pathname || '';
      if (p === '/watch' || p.startsWith('/live') || p.startsWith('/shorts/') || navStartedAt > 0 || Boolean(ctx.isWatchNavActive?.())) {
        try {
          win.yt?.scheduler?.instance?.clearPriorityThreshold?.();
        } catch {
          // Ignore scheduler clear errors
        }
      }
    }
    if (fromVideoPlaying) {
      try {
        ctx.onWatchVideoReady?.();
      } catch {}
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

  function runWithWatchUiUpdate(fn) {
    watchUiUpdateDepth += 1;
    try {
      return fn();
    } finally {
      watchUiUpdateDepth -= 1;
    }
  }

  function isVideoLoading() {
    if (navVideoReady) return false;
    const path = ctx.win?.location?.pathname || '';
    if (navStartedAt === 0) {
      if (isMediaPath(path)) {
        if (ctx.doc?.readyState && ctx.doc.readyState !== 'complete') return true;
        const v = getActiveVideo();
        if (!v) return isFn(ctx.doc?.querySelector) && Date.now() < boostUntil;
        if (v.readyState < 2 || (!v.paused && v.readyState < 3)) return true;
      }
      return false;
    }
    if (Date.now() - navStartedAt >= 1800) {
      navVideoReady = true;
      return false;
    }
    const v = getActiveVideo();
    if (v) return true;
    return isMediaPath(path) || Boolean(ctx.isWatchNavActive?.()) || Boolean(ctx.isShortsNavActive?.());
  }

  let wrappedInst = null;
  let lastFsExitUntil = 0;
  let fsExitPromotedCount = 0;

  function canPromoteFsExitJob(fn, delayMs) {
    const fsExitUntil = ctx.fsExitUntil || 0;
    if (!(fsExitUntil > 0)) return false;
    if (fsExitUntil !== lastFsExitUntil) {
      lastFsExitUntil = fsExitUntil;
      fsExitPromotedCount = 0;
    }
    if (
      fsExitPromotedCount >= 2 ||
      typeof delayMs !== 'number' ||
      delayMs <= 0 ||
      delayMs > 250 ||
      !config.enabled ||
      !config.disableHeavyTransitions ||
      !isFn(fn) ||
      Date.now() >= fsExitUntil
    ) {
      return false;
    }
    fsExitPromotedCount += 1;
    stats.schedulerJobsPromoted += 1;
    return true;
  }

  function tryWrapYtScheduler() {
    const inst = win.yt?.scheduler?.instance;
    if (!inst || inst === wrappedInst || inst.__ytHyperOptWrapped) return;
    wrappedInst = inst;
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
        if (
          boostUntil === 0 &&
          !(ctx.fsExitUntil > 0) &&
          watchPageDataUpdateDepth === 0 &&
          watchUiUpdateDepth === 0 &&
          !(coldFeedBoostActive && Date.now() < coldFeedBoostUntil)
        ) {
          return arguments.length <= 3
            ? origAddJob.call(this, fn, priority, delayMs)
            : origAddJob.apply(this, arguments);
        }
        // Promote up to 2 delayed resize jobs (<=250ms) during fullscreen exit
        if (canPromoteFsExitJob(fn, delayMs)) {
          const nextPrio = typeof priority === 'number' && priority > 3 ? priority : 3;
          return origAddJob.call(this, fn, nextPrio, 0);
        }
        // Promote priority-1/2/3 jobs:
        // - Critical routing (ytd-page-manager) & cold Home hero stamp via microtask.
        // - Surrounding watch UI (watch-flexy/watch-grid/metadata/secondary) executes immediately
        //   in cooperative 4ms MessageChannel time-slices (0ms start delay, <=4ms max task slice)
        //   so watch UI renders at full speed while media/MSE callbacks interleave seamlessly.
        const coldFeedActive = isColdFeedBoostActive();
        const immediatePromote = watchPageDataUpdateDepth > 0 || coldFeedActive;
        const watchUiPromote = !immediatePromote && watchUiUpdateDepth > 0;
        const promoteEligible = immediatePromote || watchUiPromote;
        const maxMicroJobs = coldFeedActive ? COLD_FEED_MAX_MICRO_JOBS_PER_FLUSH : MAX_PROMOTED_MICRO_JOBS_PER_FLUSH;
        const delayEligible =
          delayMs === undefined ||
          delayMs === 0 ||
          (promoteEligible && typeof delayMs === 'number' && delayMs > 0 && delayMs <= 16);
        if (
          promoteEligible &&
          (priority === 1 || priority === 2 || priority === 3) &&
          delayEligible &&
          config.enabled &&
          (config.instantWatchPaint || config.warpHydrationBoost) &&
          isFn(fn)
        ) {
          if (watchUiPromote) {
            const pendingUiCount = uiSliceFns.length - uiSliceHead;
            if (pendingUiCount < MAX_UI_SLICE_JOBS) {
              const jobId = --syntheticJobSeq;
              uiSliceIds.push(jobId);
              uiSliceFns.push(fn);
              stats.schedulerJobsPromoted += 1;
              scheduleUiSliceFlush();
              return jobId;
            }
            return arguments.length <= 3
              ? origAddJob.call(this, fn, priority, delayMs)
              : origAddJob.apply(this, arguments);
          }
          if (microFlushPromotedCount < maxMicroJobs) {
            microFlushPromotedCount += 1;
            const jobId = --syntheticJobSeq;
            microIds.push(jobId);
            microFns.push(fn);
            stats.schedulerJobsPromoted += 1;
            if (!microFlushScheduled) {
              microFlushScheduled = true;
              enqueueMicrotask(flushMicroJobs);
            }
            return jobId;
          }
        }
        // Accelerate only YouTube's 1000ms QUZ comments job on /watch; leave priority 0 DEFERRED_DETACH in idle
        if (
          priority === 0 &&
          delayMs === 1000 &&
          config.enabled &&
          config.warpHydrationBoost &&
          boostUntil > 0 &&
          win.location?.pathname === '/watch'
        ) {
          if (Date.now() >= boostUntil) {
            boostUntil = 0;
          } else {
            const activeVideo = getActiveVideo();
            if (navStartedAt === 0 && (!activeVideo || activeVideo.readyState < 3 || activeVideo.paused)) {
              return origAddJob.call(this, fn, priority, delayMs);
            }
            let videoReady = !isVideoLoading();
            if (videoReady) {
              videoReady = Boolean(activeVideo && activeVideo.readyState >= 2);
            }
            stats.schedulerJobsPromoted += 1;
            // Player holds priority < 4 via setPriorityThreshold(4) during startup, so priority 3 never stalls playback.
            return origAddJob.call(this, fn, 3, videoReady ? 30 : 180);
          }
        }
        return arguments.length <= 3
          ? origAddJob.call(this, fn, priority, delayMs)
          : origAddJob.apply(this, arguments);
      };
    }

    if (isFn(inst.addLowPriorityJob)) {
      const origAddLow = inst.addLowPriorityJob;
      inst.addLowPriorityJob = function hyperAddLowPriorityJob(fn, delayMs) {
        if (canPromoteFsExitJob(fn, delayMs)) {
          if (isFn(inst.addJob)) return inst.addJob.call(this, fn, 3, 0);
          return origAddLow.call(this, fn, 0);
        }
        return arguments.length <= 2
          ? origAddLow.call(this, fn, delayMs)
          : origAddLow.apply(this, arguments);
      };
    }

    if (isFn(inst.cancelJob)) {
      const origCancelJob = inst.cancelJob;
      inst.cancelJob = function hyperCancelJob(jobId) {
        if (jobId < 0) {
          if (microIds.length > 0) {
            const idx = microIds.indexOf(jobId);
            if (idx !== -1) {
              microIds[idx] = 0;
              microFns[idx] = null;
              return;
            }
          }
          if (uiSliceHead < uiSliceIds.length) {
            const dIdx = uiSliceIds.indexOf(jobId, uiSliceHead);
            if (dIdx !== -1) {
              uiSliceIds[dIdx] = 0;
              uiSliceFns[dIdx] = null;
              return;
            }
          }
        }
        return arguments.length === 1 ? origCancelJob.call(this, jobId) : origCancelJob.apply(this, arguments);
      };
    }

    if (isFn(inst.cancelAllJobs)) {
      const origCancelAll = inst.cancelAllJobs;
      inst.cancelAllJobs = function hyperCancelAllJobs() {
        microIds.length = 0;
        microFns.length = 0;
        microFlushPromotedCount = 0;
        clearUiSliceJobs();
        return origCancelAll.apply(this, arguments);
      };
    }
  }

  const hookedContainers = new WeakSet();

  function hookNestedProp(obj, prop, onValue) {
    if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return;
    const existing = obj[prop];
    if (existing !== undefined && existing !== null) onValue(existing);
    const desc = Object.getOwnPropertyDescriptor(obj, prop);
    if (desc && (!desc.configurable || !('value' in desc))) return;
    let current = existing;
    try {
      Object.defineProperty(obj, prop, {
        configurable: true,
        enumerable: desc ? desc.enumerable : true,
        get() {
          return current;
        },
        set(val) {
          current = val;
          if (val !== undefined && val !== null) onValue(val);
        },
      });
    } catch {
      // Ignore non-configurable / frozen properties
    }
  }

  function hookSchedulerObj(schedObj) {
    if (!schedObj || (typeof schedObj !== 'object' && typeof schedObj !== 'function')) return;
    if (hookedContainers.has(schedObj)) {
      if (schedObj.instance) tryWrapYtScheduler();
      return;
    }
    hookedContainers.add(schedObj);
    hookNestedProp(schedObj, 'instance', () => {
      tryWrapYtScheduler();
    });
  }

  function hookYtObj(ytObj) {
    if (!ytObj || (typeof ytObj !== 'object' && typeof ytObj !== 'function')) return;
    if (hookedContainers.has(ytObj)) {
      if (ytObj.scheduler) hookSchedulerObj(ytObj.scheduler);
      return;
    }
    hookedContainers.add(ytObj);
    hookNestedProp(ytObj, 'scheduler', (schedVal) => {
      hookSchedulerObj(schedVal);
    });
  }

  if (win) {
    hookNestedProp(win, 'yt', (ytVal) => {
      hookYtObj(ytVal);
    });
  }
  ctx.wrapYtScheduler = tryWrapYtScheduler;
  ctx.isColdFeedBoostActive = isColdFeedBoostActive;
  ctx.disarmColdFeedBoost = disarmColdFeedBoost;
  ctx.isVideoLoading = isVideoLoading;
  ctx.runWithWatchUiUpdate = runWithWatchUiUpdate;

  return {
    boost: activateBoost,
    wrapYt: tryWrapYtScheduler,
    markNavStart,
    markNavPlaying,
    isVideoLoading,
    runWithWatchPageDataUpdate,
    runWithWatchUiUpdate,
    isColdFeedBoostActive,
    disarmColdFeedBoost,
  };
}
