import { isFn, isMediaPath, isShortsPath, onSharedEvent } from '../dom-helpers.js';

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
  let watchUiWindowUntil = 0;
  let shortsUiWindowUntil = isShortsPath(initPath) ? Date.now() + 3500 : 0;
  let watchUiPaintedAt = 0;
  let schedThreshold = 0;
  let syntheticJobSeq = -900_000_000;
  const microIds = [];
  const microFns = [];
  let microFlushScheduled = false;
  let microFlushPromotedCount = 0;
  const uiHighIds = [];
  const uiHighFns = [];
  let uiHighHead = 0;
  const uiSliceIds = [];
  const uiSliceFns = [];
  let uiSliceHead = 0;
  let uiSliceScheduled = false;
  let uiSliceScrollTimer = null;
  let uiSlicePort1 = null;
  let uiSlicePort2 = null;
  let scrollActiveUntil = 0;
  let nativeAddJobRef = null;
  let nativeSchedInst = null;
  const rehomedJobIds = new Map();
  const cancelledJobIds = new Set();
  const SCROLL_PAUSE_MS = 220;
  const MAX_PROMOTED_MICRO_JOBS_PER_FLUSH = 96;
  const MAX_UI_SLICE_JOBS = 256;
  const UI_SLICE_BUDGET_MS = 4;

  const enqueueMicrotask =
    typeof win.queueMicrotask === 'function'
      ? (fn) => win.queueMicrotask(fn)
      : typeof globalThis.queueMicrotask === 'function'
        ? (fn) => globalThis.queueMicrotask(fn)
        : (fn) => Promise.resolve().then(fn);

  const nowMs = () => (isFn(win?.performance?.now) ? win.performance.now() : Date.now());

  function hasPendingUiSliceJobs() {
    return uiHighHead < uiHighFns.length || uiSliceHead < uiSliceFns.length;
  }

  function clearUiSliceJobs() {
    uiHighIds.length = 0;
    uiHighFns.length = 0;
    uiHighHead = 0;
    uiSliceIds.length = 0;
    uiSliceFns.length = 0;
    uiSliceHead = 0;
    uiSliceScheduled = false;
    if (uiSliceScrollTimer !== null) {
      try { (ctx.natives?.clearTimeout || win?.clearTimeout || clearTimeout)(uiSliceScrollTimer); } catch {}
      uiSliceScrollTimer = null;
    }
    if (microIds.length === 0) cancelledJobIds.clear();
  }

  // Hand uncancelled watch-UI slice jobs back to YouTube's native scheduler on nav start
  // instead of silently dropping them (Polymer wraps updates in `()=>{y();f.scheduledJobs.delete(p)}`,
  // so dropping without YouTube's cancelJob/cancelAllJobs can wedge reused elements like ytd-comments).
  function rehomeUiSliceJobs() {
    if (isFn(nativeAddJobRef) && nativeSchedInst && hasPendingUiSliceJobs()) {
      const rehomeQueue = (ids, fns, head, prio) => {
        for (let i = head; i < fns.length; i++) {
          const cb = fns[i];
          const synId = ids[i];
          fns[i] = null;
          ids[i] = 0;
          if (!cb) continue;
          if (synId < 0 && cancelledJobIds.delete(synId)) continue;
          try {
            const wrapped = () => {
              rehomedJobIds.delete(synId);
              cb();
            };
            const natId = nativeAddJobRef.call(nativeSchedInst, wrapped, prio, 0);
            if (synId < 0 && natId !== undefined && natId !== null) {
              if (rehomedJobIds.size >= 256) {
                rehomedJobIds.delete(rehomedJobIds.keys().next().value);
              }
              rehomedJobIds.set(synId, natId);
            }
          } catch {}
        }
      };
      rehomeQueue(uiHighIds, uiHighFns, uiHighHead, 3);
      rehomeQueue(uiSliceIds, uiSliceFns, uiSliceHead, 1);
    }
    clearUiSliceJobs();
  }

  function scheduleUiSliceFlush() {
    if (uiSliceScheduled || !hasPendingUiSliceJobs()) return;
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
    if (!hasPendingUiSliceJobs()) {
      clearUiSliceJobs();
      return;
    }
    if (watchUiPaintedAt > 0 && scrollActiveUntil > 0) {
      const scrollRem = scrollActiveUntil - Date.now();
      if (scrollRem > 0) {
        const st = ctx.natives?.setTimeout || win?.setTimeout;
        if (isFn(st)) {
          uiSliceScheduled = true;
          uiSliceScrollTimer = st(() => {
            uiSliceScrollTimer = null;
            uiSliceScheduled = false;
            if (hasPendingUiSliceJobs()) flushUiSliceJobs();
          }, Math.min(SCROLL_PAUSE_MS, scrollRem));
          return;
        }
      } else {
        scrollActiveUntil = 0;
      }
    }
    const startMs = nowMs();
    let ran = 0;
    try {
      while (hasPendingUiSliceJobs()) {
        let cb = null;
        let id = 0;
        if (uiHighHead < uiHighFns.length) {
          const idx = uiHighHead++;
          id = uiHighIds[idx];
          cb = uiHighFns[idx];
          uiHighFns[idx] = null;
          uiHighIds[idx] = 0;
        } else {
          const idx = uiSliceHead++;
          id = uiSliceIds[idx];
          cb = uiSliceFns[idx];
          uiSliceFns[idx] = null;
          uiSliceIds[idx] = 0;
        }
        if (!cb || (id < 0 && cancelledJobIds.delete(id))) continue;
        try {
          cb();
        } catch (err) {
          win.yt?.logging?.errors?.log?.(err);
        }
        ran += 1;
        if (hasPendingUiSliceJobs() && ran >= 1 && nowMs() - startMs >= UI_SLICE_BUDGET_MS) {
          break;
        }
      }
    } finally {
      if (uiHighHead >= uiHighFns.length) {
        uiHighIds.length = 0;
        uiHighFns.length = 0;
        uiHighHead = 0;
      }
      if (uiSliceHead >= uiSliceFns.length) {
        uiSliceIds.length = 0;
        uiSliceFns.length = 0;
        uiSliceHead = 0;
      }
      if (!hasPendingUiSliceJobs() && microIds.length === 0 && cancelledJobIds.size > 0) {
        cancelledJobIds.clear();
      }
      if (hasPendingUiSliceJobs()) {
        scheduleUiSliceFlush();
      }
    }
  }

  function flushMicroJobs() {
    watchPageDataUpdateDepth += 1;
    const startMs = nowMs();
    let spilled = false;
    try {
      let i = 0;
      while (i < microFns.length) {
        const cb = microFns[i];
        const id = microIds[i];
        microFns[i] = null;
        microIds[i] = 0;
        i++;
        if (!cb || (id < 0 && cancelledJobIds.delete(id))) continue;
        try {
          cb();
        } catch (err) {
          win.yt?.logging?.errors?.log?.(err);
        }
        if (i < microFns.length && nowMs() - startMs >= UI_SLICE_BUDGET_MS) {
          const remCount = microFns.length - i;
          const base = uiHighFns.length;
          uiHighIds.length = base + remCount;
          uiHighFns.length = base + remCount;
          let writeIdx = base;
          for (let j = i; j < microFns.length; j++) {
            const remCb = microFns[j];
            const remId = microIds[j];
            microFns[j] = null;
            microIds[j] = 0;
            if (!remCb || (remId < 0 && cancelledJobIds.delete(remId))) continue;
            uiHighIds[writeIdx] = remId;
            uiHighFns[writeIdx] = remCb;
            writeIdx++;
            spilled = true;
          }
          uiHighIds.length = writeIdx;
          uiHighFns.length = writeIdx;
          break;
        }
      }
    } finally {
      watchPageDataUpdateDepth -= 1;
      microFlushScheduled = false;
      microFlushPromotedCount = 0;
      microIds.length = 0;
      microFns.length = 0;
      if (!spilled && !hasPendingUiSliceJobs() && cancelledJobIds.size > 0) {
        cancelledJobIds.clear();
      }
      if (spilled) scheduleUiSliceFlush();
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
      onSharedEvent(win, 'yt-navigate-start', () => {
        cachedActiveVideo = null;
        disarmColdFeedBoost();
      }, { passive: true });
    }
  }

  const isWatchOrLivePath = () => {
    const p = win.location?.pathname || '';
    return p === '/watch' || p.startsWith('/live/');
  };

  const isCurrentShortsPath = () => isShortsPath(win.location?.pathname || '');

  function openWatchUiWindow(ms = 900) {
    if (!config.enabled || (!config.instantWatchPaint && !config.warpHydrationBoost)) return;
    if (!isWatchOrLivePath()) return;
    const until = Date.now() + ms;
    if (until > watchUiWindowUntil) watchUiWindowUntil = until;
  }

  function isWatchUiWindowActive() {
    if (watchUiWindowUntil === 0 || schedThreshold >= 4) return false;
    if (!isWatchOrLivePath()) {
      watchUiWindowUntil = 0;
      return false;
    }
    if (Date.now() >= watchUiWindowUntil) {
      watchUiWindowUntil = 0;
      return false;
    }
    return true;
  }

  function openShortsUiWindow(ms = 2500) {
    if (!config.enabled || (!config.instantWatchPaint && !config.warpHydrationBoost)) return;
    if (!isCurrentShortsPath() && !ctx.isShortsNavActive?.()) return;
    const until = Date.now() + ms;
    if (until > shortsUiWindowUntil) shortsUiWindowUntil = until;
  }

  function isShortsUiWindowActive() {
    if (shortsUiWindowUntil === 0) return false;
    if (!isCurrentShortsPath() && !ctx.isShortsNavActive?.()) {
      shortsUiWindowUntil = 0;
      return false;
    }
    if (Date.now() >= shortsUiWindowUntil) {
      shortsUiWindowUntil = 0;
      return false;
    }
    return true;
  }

  if (isFn(win?.addEventListener)) {
    onSharedEvent(win, 'yt-page-data-fetched', () => {
      if (isWatchOrLivePath()) openWatchUiWindow(450);
      else if (isCurrentShortsPath() || ctx.isShortsNavActive?.()) openShortsUiWindow(2500);
    }, { passive: true });
    onSharedEvent(win, 'yt-page-data-updated', () => {
      cachedActiveVideo = null;
      if (isWatchOrLivePath()) {
        watchUiPaintedAt = Date.now();
        const cap = watchUiPaintedAt + 150;
        if (watchUiWindowUntil > cap) watchUiWindowUntil = cap;
        else if (watchUiWindowUntil === 0) openWatchUiWindow(150);
      } else if (isCurrentShortsPath()) {
        const now = Date.now();
        const cap = now + 600;
        if (shortsUiWindowUntil > cap) shortsUiWindowUntil = cap;
        else if (shortsUiWindowUntil === 0) openShortsUiWindow(600);
      }
    }, { passive: true });
    const onWatchScrollActivity = () => {
      if (isWatchOrLivePath()) scrollActiveUntil = Date.now() + SCROLL_PAUSE_MS;
    };
    onSharedEvent(win, 'scroll', onWatchScrollActivity, { passive: true });
    onSharedEvent(win, 'wheel', onWatchScrollActivity, { passive: true });
  }

  function markNavStart() {
    disarmColdFeedBoost();
    rehomeUiSliceJobs();
    navVideoReady = false;
    navStartedAt = Date.now();
    watchUiWindowUntil = 0;
    shortsUiWindowUntil = (isCurrentShortsPath() || ctx.isShortsNavActive?.()) ? navStartedAt + 2500 : 0;
    watchUiPaintedAt = 0;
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
        if (p === '/watch' || p.startsWith('/live')) activateBoost(2500);
        if (isShortsPath(p)) openShortsUiWindow(1200);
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

  let lastFsExitUntil = 0;
  let fsExitPromotedCount = 0;

  function markWrappedFn(fn) {
    try {
      Object.defineProperty(fn, '__ytHyperOptWrapped', { value: true, configurable: true });
    } catch {
      try { fn.__ytHyperOptWrapped = true; } catch {}
    }
    return fn;
  }

  function installSchedulerMethodWrap(inst, prop, buildWrapper) {
    const cur = inst[prop];
    if (isFn(cur)) {
      if (cur.__ytHyperOptWrapped) return true;
      const wrapped = markWrappedFn(buildWrapper(cur));
      try {
        Object.defineProperty(inst, prop, { value: wrapped, writable: true, configurable: true, enumerable: true });
      } catch {
        try { inst[prop] = wrapped; } catch { return false; }
      }
      if (prop === 'addJob') {
        try { Object.defineProperty(inst, '__ytHyperOptWrapped', { value: true, configurable: true }); } catch {}
      }
      return true;
    }
    const desc = Object.getOwnPropertyDescriptor(inst, prop);
    if (desc && (!desc.configurable || desc.set?.__ytHyperOptSchedTrap)) return false;
    const trapSet = function (val) {
      const next = isFn(val) && !val.__ytHyperOptWrapped ? markWrappedFn(buildWrapper(val)) : val;
      try {
        Object.defineProperty(this, prop, { value: next, writable: true, configurable: true, enumerable: true });
      } catch {
        try { this[prop] = next; } catch {}
      }
      if (prop === 'addJob' && next?.__ytHyperOptWrapped) {
        try { Object.defineProperty(this, '__ytHyperOptWrapped', { value: true, configurable: true }); } catch {}
      }
    };
    trapSet.__ytHyperOptSchedTrap = true;
    try {
      Object.defineProperty(inst, prop, {
        configurable: true,
        enumerable: true,
        get() { return undefined; },
        set: trapSet,
      });
    } catch {}
    return false;
  }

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
    if (!inst || typeof inst !== 'object') return;
    if (
      inst.addJob?.__ytHyperOptWrapped &&
      (!isFn(inst.addLowPriorityJob) || inst.addLowPriorityJob.__ytHyperOptWrapped) &&
      (!isFn(inst.cancelJob) || inst.cancelJob.__ytHyperOptWrapped) &&
      (!isFn(inst.cancelAllJobs) || inst.cancelAllJobs.__ytHyperOptWrapped) &&
      (!isFn(inst.setPriorityThreshold) || inst.setPriorityThreshold.__ytHyperOptWrapped) &&
      (!isFn(inst.clearPriorityThreshold) || inst.clearPriorityThreshold.__ytHyperOptWrapped)
    ) {
      return;
    }

    rehomedJobIds.clear();
    cancelledJobIds.clear();

    // Passively track YouTube's native priority threshold so post-play watch UI slices
    // NEVER preempt the video player while setPriorityThreshold(4) is active.
    installSchedulerMethodWrap(inst, 'setPriorityThreshold', (origSet) => function hyperObserveSetThreshold(prio) {
      if (typeof prio === 'number') schedThreshold = prio;
      return origSet.apply(this, arguments);
    });
    installSchedulerMethodWrap(inst, 'enablePriorityThreshold', (origEnable) => function hyperObserveEnableThreshold(prio) {
      if (typeof prio === 'number' && schedThreshold > prio) schedThreshold = prio;
      return origEnable.apply(this, arguments);
    });
    installSchedulerMethodWrap(inst, 'clearPriorityThreshold', (origClear) => function hyperObserveClearThreshold() {
      schedThreshold = 0;
      return origClear.apply(this, arguments);
    });

    // NOTE: setPriorityThreshold is intentionally left native — YouTube's player calls
    // setPriorityThreshold(4) during video startup to keep secondary UI off the main thread.
    // YouTube's scheduler.js initializes yt.scheduler.instance = {} before populating addJob/cancelJob/etc.,
    // so install one-shot self-replacing setter traps when methods are not yet attached.
    installSchedulerMethodWrap(inst, 'addJob', (origAddJob) => {
      nativeAddJobRef = origAddJob;
      nativeSchedInst = inst;
      return function hyperAddJob(fn, priority, delayMs) {
      if (
        boostUntil === 0 &&
        !(ctx.fsExitUntil > 0) &&
        watchPageDataUpdateDepth === 0 &&
        watchUiUpdateDepth === 0 &&
        watchUiWindowUntil === 0 &&
        shortsUiWindowUntil === 0 &&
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
      // - SPA watch/page routing (ytd-page-manager) via microtask.
      // - Cold feed boot, cold /watch page-data routing (avoiding microtask concatenation onto
      //   cold-boot Long Tasks), surrounding watch UI (sync hooks + post-video-ready window when
      //   schedThreshold < 4), and Shorts UI overlay stamping execute in cooperative 4ms
      //   MessageChannel time-slices (0ms start delay, <=4ms max task slice) so UI renders fast
      //   while paint (FCP/LCP) and media/MSE callbacks interleave seamlessly.
      const coldFeedActive = isColdFeedBoostActive();
      const isColdWatch = navStartedAt === 0 && isWatchOrLivePath();
      const coldWatchStartupGated = isColdWatch && schedThreshold >= 4;
      const immediatePromote = watchPageDataUpdateDepth > 0 && !isColdWatch;
      const coldWatchPagePromote = isColdWatch && watchPageDataUpdateDepth > 0 && !coldWatchStartupGated;
      const inWatchUiWindow = !immediatePromote && !coldWatchPagePromote && watchUiUpdateDepth === 0 && priority === 3 && isWatchUiWindowActive();
      const inShortsUiWindow = !immediatePromote && !coldWatchPagePromote && isShortsUiWindowActive();
      const uiSlicePromote = !immediatePromote && (coldFeedActive || coldWatchPagePromote || (watchUiUpdateDepth > 0 && !coldWatchStartupGated) || inWatchUiWindow || inShortsUiWindow);
      const promoteEligible = immediatePromote || uiSlicePromote;
      const delayEligible = inWatchUiWindow
        ? (delayMs === undefined || delayMs === 0)
        : (delayMs === undefined ||
          delayMs === 0 ||
          (promoteEligible && typeof delayMs === 'number' && delayMs > 0 && delayMs <= 16));
      if (
        promoteEligible &&
        (priority === 1 || priority === 2 || priority === 3) &&
        delayEligible &&
        config.enabled &&
        (config.instantWatchPaint || config.warpHydrationBoost) &&
        isFn(fn)
      ) {
        if (uiSlicePromote) {
          const pendingUiCount = (uiHighFns.length - uiHighHead) + (uiSliceFns.length - uiSliceHead);
          if (pendingUiCount < MAX_UI_SLICE_JOBS) {
            const jobId = --syntheticJobSeq;
            if (priority === 3 || coldWatchPagePromote) {
              uiHighIds.push(jobId);
              uiHighFns.push(fn);
            } else {
              uiSliceIds.push(jobId);
              uiSliceFns.push(fn);
            }
            stats.schedulerJobsPromoted += 1;
            scheduleUiSliceFlush();
            return jobId;
          }
          return arguments.length <= 3
            ? origAddJob.call(this, fn, priority, delayMs)
            : origAddJob.apply(this, arguments);
        }
        if (microFlushPromotedCount < MAX_PROMOTED_MICRO_JOBS_PER_FLUSH) {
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
          if (scrollActiveUntil > 0 && Date.now() < scrollActiveUntil) {
            return origAddJob.call(this, fn, priority, delayMs);
          }
          const activeVideo = getActiveVideo();
          if (navStartedAt === 0 && (!activeVideo || activeVideo.readyState < 3 || activeVideo.paused)) {
            return origAddJob.call(this, fn, priority, delayMs);
          }
          let videoReady = !isVideoLoading();
          if (videoReady) {
            videoReady = Boolean(activeVideo && activeVideo.readyState >= 2);
          }
          const rs = ctx.doc?.readyState;
          const coldPreUi = navStartedAt === 0 && watchUiPaintedAt === 0 && (rs === 'loading' || rs === 'interactive');
          if (coldPreUi && !videoReady) {
            return origAddJob.call(this, fn, priority, delayMs);
          }
          stats.schedulerJobsPromoted += 1;
          // Player holds priority < 4 via setPriorityThreshold(4) during startup, so priority 3 never stalls playback.
          return origAddJob.call(this, fn, 3, coldPreUi ? 240 : (videoReady ? 30 : 180));
        }
      }
      return arguments.length <= 3
        ? origAddJob.call(this, fn, priority, delayMs)
        : origAddJob.apply(this, arguments);
      };
    });

    installSchedulerMethodWrap(inst, 'addLowPriorityJob', (origAddLow) => function hyperAddLowPriorityJob(fn, delayMs) {
      if (canPromoteFsExitJob(fn, delayMs)) {
        if (isFn(inst.addJob)) return inst.addJob.call(this, fn, 3, 0);
        return origAddLow.call(this, fn, 0);
      }
      return arguments.length <= 2
        ? origAddLow.call(this, fn, delayMs)
        : origAddLow.apply(this, arguments);
    });

    installSchedulerMethodWrap(inst, 'cancelJob', (origCancelJob) => function hyperCancelJob(jobId) {
      if (jobId < 0) {
        if (rehomedJobIds.has(jobId)) {
          const natId = rehomedJobIds.get(jobId);
          rehomedJobIds.delete(jobId);
          return origCancelJob.call(this, natId);
        }
        if (jobId >= syntheticJobSeq && jobId < -900_000_000) {
          if (microIds.length > 0 || hasPendingUiSliceJobs()) {
            cancelledJobIds.add(jobId);
            return;
          }
        }
      }
      return arguments.length === 1 ? origCancelJob.call(this, jobId) : origCancelJob.apply(this, arguments);
    });

    installSchedulerMethodWrap(inst, 'cancelAllJobs', (origCancelAll) => function hyperCancelAllJobs() {
      microIds.length = 0;
      microFns.length = 0;
      microFlushPromotedCount = 0;
      rehomedJobIds.clear();
      cancelledJobIds.clear();
      clearUiSliceJobs();
      return origCancelAll.apply(this, arguments);
    });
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
