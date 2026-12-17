import { clearTimer, findActiveOrPrimaryVideo, isFn, isStr, onSharedEvent, parseNavigableSameOriginUrl, scheduleIdle } from './dom-helpers.js';

export function installSpaHeapGuard(ctx, reclaimer) {
  const { win, doc, config, stats, natives } = ctx;

  let lastNavAt = 0;
  let navCleanupTimer = null;
  let cachedDomCount = 0;
  let cachedDomAt = 0;
  let domSampleScheduled = false;
  let lastNavPathname = win.location?.pathname || '';
  let shortsSwipeNavs = 0;

  function sampleDomCount() {
    const list = isFn(doc?.getElementsByTagName)
      ? doc.getElementsByTagName('*')
      : (isFn(doc?.querySelectorAll) ? doc.querySelectorAll('*') : null);
    if (list && Number.isFinite(list.length)) {
      cachedDomCount = list.length;
      cachedDomAt = Date.now();
    }
  }

  function scheduleDomSample(timeout = 1000) {
    if (domSampleScheduled) return;
    domSampleScheduled = true;
    scheduleIdle(
      natives,
      () => {
        domSampleScheduled = false;
        sampleDomCount();
      },
      timeout,
      0,
      win
    );
  }

  const DOM_SAMPLE_MIN_INTERVAL_MS = 30_000;
  const SOFT_RECLAIM_COOLDOWN_MS = 15_000;
  const HARD_RESET_COOLDOWN_MS = 5_000;
  let lastSoftReclaimAt = 0;
  let lastHardResetAt = 0;
  let softReclaimScheduled = false;

  function runSoftReclaim(force = false) {
    const now = Date.now();
    if (!force && now - lastSoftReclaimAt < SOFT_RECLAIM_COOLDOWN_MS) return false;
    lastSoftReclaimAt = now;
    if (isFn(reclaimer?.onNavigate)) reclaimer.onNavigate();
    if (isFn(ctx.onBeforeReset)) ctx.onBeforeReset();
    return true;
  }

  function scheduleSoftReclaim(timeout = 1000) {
    if (softReclaimScheduled || !config.enabled) return;
    if (Date.now() - lastSoftReclaimAt < SOFT_RECLAIM_COOLDOWN_MS) return;
    softReclaimScheduled = true;
    scheduleIdle(
      natives,
      () => {
        softReclaimScheduled = false;
        if (!config.enabled) return;
        if (runSoftReclaim()) scheduleDomSample(1000);
      },
      timeout,
      0,
      win
    );
  }

  function isMemoryElevated() {
    const usedHeapBytes = win.performance?.memory?.usedJSHeapSize || 0;
    const heapThresholdBytes = config.jsHeapResetMB > 0 ? config.jsHeapResetMB * 1048576 : 0;
    if (heapThresholdBytes > 0 && usedHeapBytes >= heapThresholdBytes * 0.7) return true;
    if (config.domNodeResetThreshold > 0 && cachedDomAt > 0 && cachedDomCount >= config.domNodeResetThreshold * 0.7) {
      return true;
    }
    return false;
  }

  function onNavFinish() {
    const now = Date.now();
    if (now - lastNavAt < 50) return;
    lastNavAt = now;
    stats.spaNavCount += 1;
    const curPath = win.location?.pathname || '';
    const isShortsSwipe = lastNavPathname.startsWith('/shorts/') && curPath.startsWith('/shorts/');
    if (isShortsSwipe) {
      shortsSwipeNavs += 1;
    }
    lastNavPathname = curPath;
    cancelPendingNavCleanup();
    if (!config.enabled) return;
    if (isShortsSwipe) {
      if (
        config.smartSpaHeapReset &&
        shortsSwipeNavs % 10 === 0 &&
        (cachedDomAt === 0 || Date.now() - cachedDomAt >= DOM_SAMPLE_MIN_INTERVAL_MS)
      ) {
        scheduleDomSample(1000);
      }
      return;
    }
    const runIdleCleanup = () => {
      if (!config.enabled) return;
      if (isFn(reclaimer?.onNavigate)) reclaimer.onNavigate();
      if (config.smartSpaHeapReset) {
        const nowTs = Date.now();
        if (cachedDomAt === 0 || nowTs - cachedDomAt >= DOM_SAMPLE_MIN_INTERVAL_MS) {
          sampleDomCount();
        }
        if (isMemoryElevated() && isFn(ctx.onBeforeReset)) {
          lastSoftReclaimAt = Date.now();
          ctx.onBeforeReset();
        }
      }
    };
    const scheduleIdleCleanup = () => scheduleIdle(natives, runIdleCleanup, 1000, null);
    const runCleanup = () => {
      navCleanupTimer = null;
      if (win.location?.pathname === '/watch') {
        const moviePlayer = doc?.getElementById?.('movie_player');
        const activeVideo = moviePlayer
          ? moviePlayer.querySelector?.('video')
          : doc?.querySelector?.('#movie_player video');
        if (activeVideo && activeVideo.readyState < 2 && !activeVideo.paused) {
          navCleanupTimer = natives.setTimeout.call(win, () => {
            navCleanupTimer = null;
            scheduleIdleCleanup();
          }, 1200);
          return;
        }
      }
      scheduleIdleCleanup();
    };
    navCleanupTimer = natives.setTimeout.call(win, runCleanup, 1800);
  }

  function cancelPendingNavCleanup() {
    navCleanupTimer = clearTimer(natives, navCleanupTimer, win);
  }

  onSharedEvent(win, 'yt-navigate-start', cancelPendingNavCleanup, { passive: true });
  onSharedEvent(win, 'yt-navigate-finish', onNavFinish, { passive: true });

  function hasUnsavedUserInput() {
    const active = doc?.activeElement;
    if (active) {
      const tag = active.tagName;
      if (active.isContentEditable || tag === 'TEXTAREA') {
        const text = (active.value !== undefined ? active.value : active.textContent) || '';
        if (isStr(text) && text.trim().length > 0) return true;
      }
    }
    const commentDraft = doc?.querySelector?.('ytd-comments #contenteditable-root');
    if (commentDraft && isStr(commentDraft.textContent) && commentDraft.textContent.trim().length > 0) {
      return true;
    }
    return false;
  }

  function hasActiveUnsavedQueue(url) {
    if (doc?.pictureInPictureElement) return true;
    if (doc?.querySelector?.('ytd-miniplayer[active]')) return true;
    if (hasUnsavedUserInput()) return true;
    if (url.searchParams.get('list')?.startsWith('TLPQ')) return true;
    const search = win.location?.search;
    if (isStr(search) && search.includes('list=TLPQ')) return true;
    if (isStr(win.location?.href) && win.location.href.includes('list=TLPQ')) {
      try {
        if (new URL(win.location.href).searchParams.get('list')?.startsWith('TLPQ')) return true;
      } catch {
        // Ignore malformed location
      }
    }
    return false;
  }

  if (isFn(natives.requestIdleCallback)) {
    const scheduleInitialDomSample = () => scheduleDomSample(2000);
    if (!doc || !doc.readyState || doc.readyState === 'complete' || !isFn(win.addEventListener)) {
      scheduleInitialDomSample();
    } else {
      win.addEventListener('load', scheduleInitialDomSample, { once: true, passive: true });
    }
  }

  function getResetTriggerReason() {
    const effectiveSpaNavs = Math.max(0, stats.spaNavCount - shortsSwipeNavs);
    const heapThresholdBytes = config.jsHeapResetMB > 0 ? config.jsHeapResetMB * 1048576 : 0;
    const usedHeapBytes = win.performance?.memory?.usedJSHeapSize || 0;
    if (heapThresholdBytes > 0) {
      if (usedHeapBytes >= heapThresholdBytes) {
        return `heap=${Math.round(usedHeapBytes / 1048576)}/${config.jsHeapResetMB}MB`;
      }
      if (usedHeapBytes >= heapThresholdBytes * 0.7) {
        scheduleSoftReclaim(1000);
      }
    }
    if (config.domNodeResetThreshold > 0) {
      const now = Date.now();
      if (cachedDomAt === 0) {
        // No sample yet: fall through to nav count check instead of blocking synchronously.
        scheduleDomSample(1000);
      } else {
        if (now - cachedDomAt >= DOM_SAMPLE_MIN_INTERVAL_MS) scheduleDomSample(1000);
        if (cachedDomCount >= config.domNodeResetThreshold) {
          return `dom=${cachedDomCount}/${config.domNodeResetThreshold}`;
        }
        if (cachedDomCount >= config.domNodeResetThreshold * 0.7) {
          scheduleSoftReclaim(1000);
        }
      }
    }
    if (config.spaNavResetThreshold > 0 && effectiveSpaNavs >= config.spaNavResetThreshold) {
      // Avoid unnecessary 3s full reloads when DOM and JS heap are both known to be healthy
      // unless the session has reached 2x the nav threshold.
      const domKnownHealthy =
        cachedDomAt > 0 &&
        config.domNodeResetThreshold > 0 &&
        cachedDomCount < config.domNodeResetThreshold * 0.85;
      const heapKnownHealthy = heapThresholdBytes === 0 || usedHeapBytes < heapThresholdBytes * 0.75;
      if (!domKnownHealthy || !heapKnownHealthy || effectiveSpaNavs >= config.spaNavResetThreshold * 2) {
        return `navs=${effectiveSpaNavs}/${config.spaNavResetThreshold},dom=${cachedDomCount}`;
      }
    }
    return null;
  }

  function isThresholdReached() {
    return getResetTriggerReason() !== null;
  }

  function isNearOrAtThreshold() {
    const heapThresholdBytes = config.jsHeapResetMB > 0 ? config.jsHeapResetMB * 1048576 : 0;
    const usedHeapBytes = win.performance?.memory?.usedJSHeapSize || 0;
    if (heapThresholdBytes > 0) {
      if (usedHeapBytes >= heapThresholdBytes) return true;
      if (usedHeapBytes >= heapThresholdBytes * 0.7) scheduleSoftReclaim(1000);
    }
    if (config.domNodeResetThreshold > 0) {
      if (cachedDomAt === 0) {
        scheduleDomSample(1000);
      } else {
        if (Date.now() - cachedDomAt >= DOM_SAMPLE_MIN_INTERVAL_MS) scheduleDomSample(1000);
        if (cachedDomCount >= config.domNodeResetThreshold) return true;
        if (cachedDomCount >= config.domNodeResetThreshold * 0.7) scheduleSoftReclaim(1000);
      }
    }
    if (
      config.spaNavResetThreshold > 0 &&
      Math.max(0, stats.spaNavCount - shortsSwipeNavs) >= config.spaNavResetThreshold
    ) {
      return true;
    }
    return false;
  }

  doc.addEventListener(
    'click',
    (ev) => {
      if (!config.enabled || !config.smartSpaHeapReset) return;
      if (ev.defaultPrevented || ev.button !== 0) return;
      if (ev.ctrlKey || ev.shiftKey || ev.altKey || ev.metaKey) return;

      const anchor = ev.target?.closest?.('a[href]');
      if (!anchor) return;
      if (!isNearOrAtThreshold()) return;

      const targetUrl = parseNavigableSameOriginUrl(anchor, win);
      if (!targetUrl || hasActiveUnsavedQueue(targetUrl)) return;
      const reason = getResetTriggerReason();
      if (!reason) return;
      const now = Date.now();
      if (now - lastHardResetAt < HARD_RESET_COOLDOWN_MS) {
        ev.preventDefault();
        ev.stopImmediatePropagation?.();
        return;
      }
      lastHardResetAt = now;

      ev.preventDefault();
      ev.stopImmediatePropagation?.();
      stats.hardResetsTriggered += 1;
      ctx.recordDiagEvent?.('spa-heap-guard', 'hard_reset', reason);
      win.location.assign(targetUrl.href);
    },
    true
  );

  function hardReloadPreservingTime() {
    const url = new URL(win.location.href);
    if (url.pathname === '/watch') {
      const video = findActiveOrPrimaryVideo(doc, win.location.href);
      if (video && Number.isFinite(video.currentTime) && video.currentTime > 2) {
        url.searchParams.set('t', `${Math.floor(video.currentTime)}s`);
      }
    }
    stats.hardResetsTriggered += 1;
    ctx.recordDiagEvent?.('spa-heap-guard', 'hard_reset', `manual,dom=${cachedDomCount},navs=${stats.spaNavCount}`);
    win.location.replace(url.href);
  }

  ctx.getCachedDomCount = (maxAgeMs = 180_000) => {
    if (cachedDomAt <= 0) {
      scheduleDomSample(2000);
      return null;
    }
    if (Date.now() - cachedDomAt >= maxAgeMs) {
      scheduleDomSample(2000);
    }
    return cachedDomCount;
  };

  return {
    hardReloadPreservingTime,
    isResetArmed() {
      return Boolean(config.enabled && config.smartSpaHeapReset && isThresholdReached());
    },
  };
}
