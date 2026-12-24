import { isFn, isShortsPath, isStr, onSharedEvent } from '../dom-helpers.js';
import { extractShortsPlayerMeta } from '../payload-trimmer/low-view-filter.js';

const MAX_CONSECUTIVE_AUTO_SKIPS = 8;
const SKIP_DEDUP_MS = 400;
const RETRY_DELAY_MS = 250;
const MAX_RETRY_ATTEMPTS = 6;
const EXEMPT_SESSION_PATH_RE = /^\/(?:@|channel\/|c\/|user\/|playlist\b)/;
const EXEMPT_ENTRY_PATH_RE = /^\/(?:feed\/(?:subscriptions|history|library|you)\b|results\b)/;

function extractShortsVideoIdFromPath(pathname) {
  if (!isStr(pathname) || !pathname.startsWith('/shorts/')) return null;
  const rest = pathname.slice(8);
  const slashIdx = rest.indexOf('/');
  const vid = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  return vid && vid.length >= 6 && vid.length <= 20 ? vid : null;
}

function getCurrentShortsIndex(shortsEl, doc) {
  const rawIdx = Number(shortsEl?.index);
  if (Number.isInteger(rawIdx) && rawIdx >= 0) return rawIdx;
  const activeReel =
    shortsEl?.querySelector?.('ytd-reel-video-renderer[is-active], ytd-reel-video-renderer-cow[is-active]') ||
    doc?.querySelector?.('ytd-reel-video-renderer[is-active], ytd-reel-video-renderer-cow[is-active]');
  if (activeReel && isStr(activeReel.id) && /^\d+$/.test(activeReel.id)) {
    return Number(activeReel.id);
  }
  return null;
}

function isDomSubscribedOnActiveShort(doc) {
  const activeReel = doc?.querySelector?.('ytd-reel-video-renderer[is-active], ytd-reel-video-renderer-cow[is-active]');
  if (!activeReel || !isFn(activeReel.querySelector)) return false;
  return Boolean(
    activeReel.querySelector('ytd-subscribe-button-renderer[subscribed], yt-subscribe-button-view-model[subscribed]')
  );
}

function advanceShortsSlide(doc, win, dir) {
  const shortsEl = doc?.querySelector?.('ytd-shorts') || null;
  const curIdx = getCurrentShortsIndex(shortsEl, doc);
  const effDir = dir < 0 && curIdx !== null && curIdx > 0 ? -1 : 1;
  const targetIdx = curIdx !== null ? curIdx + effDir : null;

  if (shortsEl) {
    shortsEl.__ythoWheelJump = null;
    try { shortsEl.scrollToVideoThrottle?.stop?.(); } catch {}
  }

  if (shortsEl?.cowCarousel && isFn(shortsEl.carouselScrollToIndex) && targetIdx !== null) {
    if (!isFn(shortsEl.getShortAtIndex) || Boolean(shortsEl.getShortAtIndex(targetIdx))) {
      shortsEl.carouselScrollToIndex(targetIdx, 'instant');
      return true;
    }
  }

  if (shortsEl && targetIdx !== null) {
    const scroller =
      shortsEl.shortsContainer ||
      shortsEl.pageScrollElement ||
      shortsEl.querySelector?.('#shorts-container');
    let slide = null;
    if (isFn(shortsEl.getActiveReelVideo)) {
      const candidate = shortsEl.getActiveReelVideo(targetIdx);
      if (candidate && (shortsEl.cowCarousel || !candidate.id || candidate.id === String(targetIdx))) {
        slide = candidate;
      }
    }
    if (!slide) {
      slide = shortsEl.querySelector?.(`.reel-video-in-sequence-new[id="${targetIdx}"]`) || null;
    }
    if (slide) {
      if (scroller && isFn(scroller.getBoundingClientRect) && isFn(slide.getBoundingClientRect)) {
        const sr = scroller.getBoundingClientRect();
        const tr = slide.getBoundingClientRect();
        if (sr.height > 0 && tr.height > 0) {
          const snapAlign = isFn(win?.getComputedStyle) ? win.getComputedStyle(slide)?.scrollSnapAlign : '';
          const isStart = isStr(snapAlign) && snapAlign.trim().startsWith('start');
          const centerOffset = !isStart && tr.height < sr.height ? (sr.height - tr.height) / 2 : 0;
          const top = Math.max(0, Math.round((scroller.scrollTop || 0) + (tr.top - sr.top) - centerOffset));
          if (isFn(scroller.scrollTo)) {
            scroller.scrollTo({ top, behavior: 'instant' });
          } else {
            scroller.scrollTop = top;
          }
          return true;
        }
      }
      if (isFn(slide.scrollIntoView)) {
        slide.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
        return true;
      }
    }
  }

  if (effDir > 0 && isFn(shortsEl?.goToNext)) {
    shortsEl.goToNext();
    return true;
  }
  if (effDir < 0 && isFn(shortsEl?.goToPrevious)) {
    shortsEl.goToPrevious();
    return true;
  }

  const btnSel = effDir > 0 ? '#navigation-button-down button' : '#navigation-button-up button';
  const btn = doc?.querySelector?.(btnSel) || null;
  if (btn && !btn.disabled && btn.getAttribute?.('aria-disabled') !== 'true' && isFn(btn.click)) {
    btn.click();
    return true;
  }

  return false;
}

export function installDeferredShortsLowView(ctx) {
  if (!ctx) return null;
  if (ctx.__ythoShortsLowViewHandle) return ctx.__ythoShortsLowViewHandle;

  const { win, doc, config, natives } = ctx;
  const setTimer = natives?.setTimeout || win?.setTimeout?.bind(win) || setTimeout;
  const clearTimerFn = natives?.clearTimeout || win?.clearTimeout?.bind(win) || clearTimeout;

  let installedListeners = false;
  let wasOnShorts = isShortsPath(win.location?.pathname);
  let lastNonShortsPath = wasOnShorts ? null : (win.location?.pathname || '/');
  let exemptSession = false;
  let exemptEntryVideoId = null;
  let lastDir = 1;
  let consecutiveAutoSkips = 0;
  let lastSkipped = null;
  let retryTimer = null;
  let retryVid = null;
  let retryCount = 0;

  function cancelRetry() {
    if (retryTimer !== null) {
      try { clearTimerFn(retryTimer); } catch {}
      retryTimer = null;
    }
    retryVid = null;
    retryCount = 0;
  }

  function resetSession(nonShortsPath = null) {
    cancelRetry();
    wasOnShorts = false;
    if (isStr(nonShortsPath)) lastNonShortsPath = nonShortsPath;
    exemptSession = false;
    exemptEntryVideoId = null;
    lastDir = 1;
    consecutiveAutoSkips = 0;
    lastSkipped = null;
  }

  function applySourceExemption(fromPath, entryVideoId) {
    exemptSession = Boolean(isStr(fromPath) && EXEMPT_SESSION_PATH_RE.test(fromPath));
    exemptEntryVideoId =
      !exemptSession && isStr(fromPath) && EXEMPT_ENTRY_PATH_RE.test(fromPath) && isStr(entryVideoId)
        ? entryVideoId
        : null;
  }

  function getActiveVideoId() {
    return extractShortsVideoIdFromPath(win.location?.pathname);
  }

  function readMetaForVideo(videoId) {
    const cached = ctx.shortsMetaCache?.get(videoId) || null;
    if (cached && cached.views !== null && cached.views !== undefined) {
      return cached;
    }
    const player = doc?.getElementById?.('shorts-player');
    const pr = isFn(player?.getPlayerResponse) ? player.getPlayerResponse() : null;
    if (pr && pr.videoDetails?.videoId === videoId) {
      if (isFn(ctx.onShortsMetaParsed)) {
        ctx.onShortsMetaParsed(pr);
        return ctx.shortsMetaCache?.get(videoId) || extractShortsPlayerMeta(pr);
      }
      return extractShortsPlayerMeta(pr);
    }
    return cached;
  }

  function scheduleRetry(videoId) {
    if (!isFn(setTimer)) return;
    if (retryVid === videoId && retryTimer !== null) return;
    if (retryVid !== videoId) {
      cancelRetry();
      retryVid = videoId;
      retryCount = 0;
    }
    if (retryCount >= MAX_RETRY_ATTEMPTS) return;
    retryCount += 1;
    retryTimer = setTimer(() => {
      retryTimer = null;
      if (!config?.enabled || !config?.hideLowViewRecs) {
        cancelRetry();
        return;
      }
      if (getActiveVideoId() !== videoId) {
        cancelRetry();
        return;
      }
      evaluateCurrent(videoId);
    }, RETRY_DELAY_MS);
  }

  function evaluateCurrent(hintVideoId = null) {
    if (!config?.enabled || !config?.hideLowViewRecs) return false;
    const vid = getActiveVideoId();
    if (!vid) return false;
    if (hintVideoId && hintVideoId !== vid) return false;
    if (exemptSession) return false;
    if (exemptEntryVideoId && vid === exemptEntryVideoId) return false;

    const meta = readMetaForVideo(vid);
    if (!meta || meta.views === null || meta.views === undefined) return false;
    if (meta.isLive === true || meta.isSubscribed === true || isDomSubscribedOnActiveShort(doc)) {
      consecutiveAutoSkips = 0;
      cancelRetry();
      return false;
    }

    const minViews = Math.max(50, Number(config.minRecViews) || 500);
    if (meta.views >= minViews) {
      consecutiveAutoSkips = 0;
      cancelRetry();
      return false;
    }

    if (consecutiveAutoSkips >= MAX_CONSECUTIVE_AUTO_SKIPS) {
      cancelRetry();
      return false;
    }

    const now = Date.now();
    if (lastSkipped && lastSkipped.videoId === vid && now - lastSkipped.at < SKIP_DEDUP_MS) {
      return false;
    }

    if (advanceShortsSlide(doc, win, lastDir)) {
      consecutiveAutoSkips += 1;
      lastSkipped = { videoId: vid, at: now };
      if (ctx.stats) {
        ctx.stats.payloadItemsTrimmed = (ctx.stats.payloadItemsTrimmed || 0) + 1;
      }
      cancelRetry();
      return true;
    }

    scheduleRetry(vid);
    return false;
  }

  function ensureListeners() {
    if (installedListeners) return;
    installedListeners = true;

    ctx.onShortsMetaUpdated = (videoId) => {
      if (!config?.enabled || !config?.hideLowViewRecs) return;
      if (isShortsPath(win.location?.pathname) && videoId === getActiveVideoId()) {
        evaluateCurrent(videoId);
      }
    };

    onSharedEvent(
      win,
      'yt-navigate-start',
      (ev) => {
        const curPath = win.location?.pathname || '';
        const destUrl =
          ev?.detail?.url ||
          ev?.detail?.endpoint?.commandMetadata?.webCommandMetadata?.url ||
          '';
        if (!isShortsPath(curPath)) {
          lastNonShortsPath = curPath || '/';
          if (isStr(destUrl) && destUrl.startsWith('/shorts')) {
            applySourceExemption(lastNonShortsPath, extractShortsVideoIdFromPath(destUrl));
          }
        } else if (isStr(destUrl) && !destUrl.startsWith('/shorts')) {
          resetSession(destUrl);
        }
      },
      { passive: true }
    );

    const onRouteSync = () => {
      const curPath = win.location?.pathname || '';
      if (!isShortsPath(curPath)) {
        resetSession(curPath || '/');
        return;
      }
      const vid = extractShortsVideoIdFromPath(curPath);
      if (!wasOnShorts) {
        wasOnShorts = true;
        if (!exemptSession && !exemptEntryVideoId) {
          applySourceExemption(lastNonShortsPath, vid);
        }
      } else if (exemptEntryVideoId && vid && vid !== exemptEntryVideoId) {
        exemptEntryVideoId = null;
      }
      if (retryVid && retryVid !== vid) cancelRetry();
      if (config?.enabled && config?.hideLowViewRecs) {
        evaluateCurrent(vid);
      }
    };

    onSharedEvent(win, 'yt-navigate-finish', onRouteSync, { passive: true });
    onSharedEvent(win, 'yt-page-data-updated', onRouteSync, { passive: true });
    onSharedEvent(win, 'popstate', onRouteSync, { passive: true });

    if (doc && isFn(doc.addEventListener)) {
      doc.addEventListener(
        'loadedmetadata',
        (ev) => {
          if (!config?.enabled || !config?.hideLowViewRecs) return;
          if (ev?.target?.tagName !== 'VIDEO') return;
          if (!isShortsPath(win.location?.pathname)) return;
          evaluateCurrent();
        },
        { capture: true, passive: true }
      );
    }

    if (isFn(win?.addEventListener)) {
      const capOpts = { capture: true, passive: true };
      win.addEventListener(
        'wheel',
        (ev) => {
          if (!config?.enabled || !config?.hideLowViewRecs || !isShortsPath(win.location?.pathname)) return;
          const dy = Number(ev?.deltaY) || 0;
          if (dy === 0) return;
          lastDir = dy > 0 ? 1 : -1;
          consecutiveAutoSkips = 0;
        },
        capOpts
      );
      win.addEventListener(
        'keydown',
        (ev) => {
          if (!config?.enabled || !config?.hideLowViewRecs || !isShortsPath(win.location?.pathname)) return;
          const k = ev?.key;
          if (k === 'ArrowDown' || k === 'PageDown' || k === 'j' || k === 'J') {
            lastDir = 1;
            consecutiveAutoSkips = 0;
          } else if (k === 'ArrowUp' || k === 'PageUp' || k === 'k' || k === 'K') {
            lastDir = -1;
            consecutiveAutoSkips = 0;
          }
        },
        capOpts
      );
      win.addEventListener(
        'click',
        (ev) => {
          if (!config?.enabled || !config?.hideLowViewRecs || !isShortsPath(win.location?.pathname)) return;
          const t = ev?.target;
          if (!t || !isFn(t.closest)) return;
          if (t.closest('#navigation-button-down')) {
            lastDir = 1;
            consecutiveAutoSkips = 0;
          } else if (t.closest('#navigation-button-up')) {
            lastDir = -1;
            consecutiveAutoSkips = 0;
          }
        },
        capOpts
      );
    }
  }

  const handle = {
    evaluateCurrent,
    updateConfig(changedKeys) {
      if (!changedKeys || changedKeys.has('enabled') || changedKeys.has('hideLowViewRecs') || changedKeys.has('minRecViews')) {
        if (!config?.enabled || !config?.hideLowViewRecs) {
          cancelRetry();
          return;
        }
        ensureListeners();
        consecutiveAutoSkips = 0;
        lastSkipped = null;
        if (isShortsPath(win.location?.pathname)) {
          evaluateCurrent();
        }
      }
    },
  };

  ctx.__ythoShortsLowViewHandle = handle;
  if (config?.enabled && config?.hideLowViewRecs) {
    ensureListeners();
    if (wasOnShorts) evaluateCurrent();
  }
  return handle;
}
