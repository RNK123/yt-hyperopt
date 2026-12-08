import { findActiveOrPrimaryVideo, onSharedEvent, parseNavigableSameOriginUrl } from './dom-helpers.js';

export function installSpaHeapGuard(ctx, reclaimer) {
  const { win, doc, config, stats, natives } = ctx;

  let lastNavAt = 0;
  let navCleanupTimer = null;
  let cachedDomCount = 0;
  let cachedDomAt = 0;
  let lastNavPathname = win.location?.pathname || '';
  let shortsSwipeNavs = 0;

  function sampleDomCount() {
    if (doc && typeof doc.getElementsByTagName === 'function') {
      cachedDomCount = doc.getElementsByTagName('*').length;
      cachedDomAt = Date.now();
    }
  }

  function onNavFinish() {
    const now = Date.now();
    if (now - lastNavAt < 50) return;
    lastNavAt = now;
    stats.spaNavCount += 1;
    const curPath = win.location?.pathname || '';
    if (lastNavPathname.startsWith('/shorts/') && curPath.startsWith('/shorts/')) {
      shortsSwipeNavs += 1;
    }
    lastNavPathname = curPath;
    if (navCleanupTimer !== null) {
      natives.clearTimeout?.call(win, navCleanupTimer);
    }
    const runIdleCleanup = () => {
      if (typeof reclaimer?.onNavigate === 'function') {
        reclaimer.onNavigate();
      }
      sampleDomCount();
    };
    const scheduleIdleCleanup = () => {
      if (typeof natives.requestIdleCallback === 'function') {
        natives.requestIdleCallback(runIdleCleanup, { timeout: 1000 });
      } else {
        runIdleCleanup();
      }
    };
    const runCleanup = () => {
      navCleanupTimer = null;
      if (win.location?.pathname === '/watch') {
        const activeVideo = doc?.querySelector?.('#movie_player video');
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
    if (navCleanupTimer !== null) {
      natives.clearTimeout?.call(win, navCleanupTimer);
      navCleanupTimer = null;
    }
  }

  onSharedEvent(win, 'yt-navigate-start', cancelPendingNavCleanup, { passive: true });
  onSharedEvent(win, 'yt-navigate-finish', onNavFinish, { passive: true });

  function hasActiveUnsavedQueue(url) {
    if (doc.querySelector('ytd-miniplayer[active]')) return true;
    if (url.searchParams.get('list')?.startsWith('TLPQ')) return true;
    const search = win.location?.search;
    if (typeof search === 'string' && search.includes('list=TLPQ')) return true;
    if (typeof win.location?.href === 'string' && win.location.href.includes('list=TLPQ')) {
      try {
        if (new URL(win.location.href).searchParams.get('list')?.startsWith('TLPQ')) return true;
      } catch {
        // Ignore malformed location
      }
    }
    return false;
  }

  if (typeof natives.requestIdleCallback === 'function') {
    natives.requestIdleCallback(sampleDomCount, { timeout: 2000 });
  }

  function isThresholdReached() {
    const effectiveSpaNavs = Math.max(0, stats.spaNavCount - shortsSwipeNavs);
    if (config.spaNavResetThreshold > 0 && effectiveSpaNavs >= config.spaNavResetThreshold) {
      return true;
    }
    if (config.domNodeResetThreshold > 0) {
      const now = Date.now();
      if (cachedDomAt === 0) {
        sampleDomCount();
      } else if (now - cachedDomAt > 30000) {
        cachedDomAt = now;
        if (typeof natives.requestIdleCallback === 'function') {
          natives.requestIdleCallback(sampleDomCount, { timeout: 1000 });
        } else {
          natives.setTimeout.call(win, sampleDomCount, 0);
        }
      }
      if (cachedDomCount >= config.domNodeResetThreshold) return true;
    }
    if (
      config.jsHeapResetMB > 0 &&
      win.performance?.memory?.usedJSHeapSize >= config.jsHeapResetMB * 1048576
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
      if (!isThresholdReached()) return;

      const targetUrl = parseNavigableSameOriginUrl(anchor, win);
      if (!targetUrl || hasActiveUnsavedQueue(targetUrl)) return;

      ev.preventDefault();
      ev.stopImmediatePropagation?.();
      stats.hardResetsTriggered += 1;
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
    win.location.replace(url.href);
  }

  return {
    hardReloadPreservingTime,
    isResetArmed() {
      return Boolean(config.enabled && config.smartSpaHeapReset && isThresholdReached());
    },
  };
}
