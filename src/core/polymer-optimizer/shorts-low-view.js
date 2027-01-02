import { isFn, isShortsPath, isStr, onSharedEvent, unwrapTextNode } from '../dom-helpers.js';
import { extractShortsPlayerMeta } from '../payload-trimmer/low-view-filter.js';
import {
  slvAdvanceShortsSlide,
  slvExtractVideoIdFromPath,
  slvGetContainerForVideo,
  slvGetCurrentShortsIndex,
  slvGetShortsSequenceLists,
  slvGetSlideVideoId,
  slvGetVisibleSlideIndex,
  slvIsDomSubscribedOnActiveShort,
  slvIsEditableTarget,
  slvIsGlobalShortsGuideEntry,
  slvReconcileShortsTarget,
} from './shorts-low-view-nav.js';
import { getShortsSyncService } from './shorts-snap-constants.js';

const SLV_MAX_CONSECUTIVE_AUTO_SKIPS = 8;
const SLV_SKIP_DEDUP_MS = 400;
const SLV_RETRY_DELAY_MS = 200;
const SLV_POST_SKIP_VERIFY_DELAYS_MS = [180, 450, 900];
const SLV_PENDING_SKIP_TTL_MS = 2000;
const SLV_MAX_RETRY_ATTEMPTS = 16;
const SLV_GLOBAL_SHORTS_CLICK_TTL_MS = 2500;
const SLV_EXEMPT_SESSION_PATH_RE = /^\/(?:@|channel\/|c\/|user\/|playlist\b)/;
const SLV_EXEMPT_ENTRY_PATH_RE = /^\/(?:feed\/(?:subscriptions|history|library|you)\b|results\b)/;

export function installDeferredShortsLowView(ctx) {
  if (!ctx) return null;
  if (ctx.__ythoShortsLowViewHandle) return ctx.__ythoShortsLowViewHandle;

  const { win, doc, config, natives } = ctx;
  const syncSvc = getShortsSyncService(win, ctx);
  const setTimer = natives?.setTimeout || win?.setTimeout?.bind(win) || setTimeout;
  const clearTimerFn = natives?.clearTimeout || win?.clearTimeout?.bind(win) || clearTimeout;

  let installedListeners = false;
  const listenerTeardowns = [];
  let wasOnShorts = isShortsPath(win.location?.pathname);
  let lastNonShortsPath = wasOnShorts ? null : (win.location?.pathname || '/');
  let sawGlobalShortsNav = false;
  let pendingShortsNav = false;
  let lastGlobalShortsClickAt = 0;
  let lastHandledNavStartEv = null;
  let exemptSession = false;
  let exemptEntryVideoId = null;
  let lastDir = 1;
  let consecutiveAutoSkips = 0;
  let lastSkipped = null;
  let pendingSkip = null;
  let retryTimer = null;
  let retryVid = null;
  let retryCount = 0;
  let verifyTimer = null;

  function cancelVerify() {
    if (verifyTimer !== null) {
      try { clearTimerFn(verifyTimer); } catch {}
      verifyTimer = null;
    }
  }

  function clearPendingSkip() {
    cancelVerify();
    pendingSkip = null;
  }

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
    clearPendingSkip();
    wasOnShorts = false;
    sawGlobalShortsNav = false;
    pendingShortsNav = false;
    lastGlobalShortsClickAt = 0;
    if (isStr(nonShortsPath)) lastNonShortsPath = nonShortsPath;
    exemptSession = false;
    exemptEntryVideoId = null;
    lastDir = 1;
    consecutiveAutoSkips = 0;
    lastSkipped = null;
  }

  function applySourceExemption(fromPath, entryVideoId) {
    const hasEntryVid = isStr(entryVideoId) && Boolean(entryVideoId);
    exemptSession = Boolean(hasEntryVid && isStr(fromPath) && SLV_EXEMPT_SESSION_PATH_RE.test(fromPath));
    exemptEntryVideoId =
      !exemptSession && hasEntryVid && isStr(fromPath) && SLV_EXEMPT_ENTRY_PATH_RE.test(fromPath)
        ? entryVideoId
        : null;
  }

  function getActiveVideoId() {
    return slvExtractVideoIdFromPath(win.location?.pathname);
  }

  function ingestCandidateMeta(obj, videoId, strictId = false) {
    if (!obj || typeof obj !== 'object') return null;
    const parsed = extractShortsPlayerMeta(obj);
    if (!parsed) return null;
    if (parsed.videoId && parsed.videoId !== videoId) {
      if (isFn(ctx.onShortsMetaParsed)) {
        try { ctx.onShortsMetaParsed(obj); } catch {}
      }
      return null;
    }
    if (strictId && !parsed.videoId) return null;
    if (isFn(ctx.onShortsMetaParsed)) {
      ctx.onShortsMetaParsed(obj, videoId);
      const updated = ctx.shortsMetaCache?.get(videoId) || null;
      if (updated && updated.views !== null && updated.views !== undefined) return updated;
    }
    return parsed.views !== null && parsed.views !== undefined ? { ...parsed, videoId } : null;
  }

  function readMetaForVideo(videoId) {
    const cached = ctx.shortsMetaCache?.get(videoId) || null;
    if (cached && cached.views !== null && cached.views !== undefined) {
      return cached;
    }
    const shortsEl = doc?.querySelector?.('ytd-shorts') || null;
    const player =
      (isFn(shortsEl?.getPlayer) ? shortsEl.getPlayer() : null) ||
      doc?.getElementById?.('shorts-player') ||
      null;
    const pr = isFn(player?.getPlayerResponse) ? player.getPlayerResponse() : null;
    if (pr && pr.videoDetails?.videoId === videoId) {
      const fromPlayer = ingestCandidateMeta(pr, videoId);
      if (fromPlayer) return fromPlayer;
    }
    const seqLists = slvGetShortsSequenceLists(shortsEl);
    for (let s = 0; s < seqLists.length; s++) {
      const list = seqLists[s];
      if (!Array.isArray(list)) continue;
      for (let i = 0; i < list.length; i++) {
        const e = list[i];
        const rwe = e?.command?.reelWatchEndpoint || e?.reelWatchEndpoint;
        const eVid = rwe?.videoId || e?.videoId;
        if (eVid !== videoId) continue;
        const pf = rwe?.unserializedPrefetchData || e?.unserializedPrefetchData;
        if (pf && typeof pf === 'object') {
          const fromPfPr = ingestCandidateMeta(pf.playerResponse, videoId);
          if (fromPfPr) return fromPfPr;
          const fromPfRiw = ingestCandidateMeta(pf.reelItemWatchResponse, videoId);
          if (fromPfRiw) return fromPfRiw;
        }
      }
    }
    const activeReel = slvGetContainerForVideo(shortsEl, doc, videoId);
    if (activeReel) {
      const rvr = activeReel.querySelector?.('ytd-reel-video-renderer, ytd-reel-video-renderer-cow') || activeReel;
      const rvrData = rvr?.data || rvr?.__data?.data || null;
      if (rvrData) {
        const slideVid = slvGetSlideVideoId(activeReel);
        const fromRvr = ingestCandidateMeta(rvrData, videoId, !slideVid);
        if (fromRvr) return fromRvr;
      }
    }
    return ctx.shortsMetaCache?.get(videoId) || cached;
  }

  function scheduleRetry(videoId) {
    if (!isFn(setTimer)) return;
    if (retryVid === videoId && retryTimer !== null) return;
    if (retryVid !== videoId) {
      cancelRetry();
      retryVid = videoId;
      retryCount = 0;
    }
    if (retryCount >= SLV_MAX_RETRY_ATTEMPTS) return;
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
    }, SLV_RETRY_DELAY_MS);
  }

  function schedulePostSkipVerify(state, attempt = 0) {
    cancelVerify();
    if (!isFn(setTimer) || !state || attempt >= SLV_POST_SKIP_VERIFY_DELAYS_MS.length) {
      if (pendingSkip === state) pendingSkip = null;
      return;
    }
    const delay = SLV_POST_SKIP_VERIFY_DELAYS_MS[attempt];
    verifyTimer = setTimer(() => {
      verifyTimer = null;
      if (pendingSkip !== state) return;
      if (!config?.enabled || !config?.hideLowViewRecs || !isShortsPath(win.location?.pathname)) {
        clearPendingSkip();
        return;
      }
      const curVid = getActiveVideoId();
      if (curVid && curVid !== state.videoId) {
        clearPendingSkip();
        evaluateCurrent(curVid);
        return;
      }
      if (curVid !== state.videoId) {
        clearPendingSkip();
        return;
      }

      const shortsEl = doc?.querySelector?.('ytd-shorts') || null;
      const scroller =
        shortsEl?.shortsContainer ||
        shortsEl?.pageScrollElement ||
        shortsEl?.querySelector?.('#shorts-container') ||
        null;
      const curIdx = slvGetCurrentShortsIndex(shortsEl, doc);
      const curTop = scroller ? (scroller.scrollTop || 0) : null;
      const visibleIdx = slvGetVisibleSlideIndex(shortsEl, scroller, doc, syncSvc);
      const targetIdx = state.targetIdx;

      const indexAtTarget = targetIdx !== null && curIdx === targetIdx;
      const scrollerAtTarget =
        !shortsEl?.cowCarousel &&
        targetIdx !== null &&
        (visibleIdx === targetIdx ||
          (state.targetTop !== null &&
            curTop !== null &&
            Math.abs(curTop - state.targetTop) <= 16 &&
            state.prevTop !== null &&
            Math.abs(curTop - state.prevTop) > 8));

      if (indexAtTarget) {
        slvReconcileShortsTarget(shortsEl, targetIdx, doc, attempt >= 1, scroller);
      } else if (scrollerAtTarget) {
        slvReconcileShortsTarget(shortsEl, targetIdx, doc, attempt >= 1, scroller);
        ctx.notifyShortsAutoJump?.(shortsEl, {
          fromIdx: state.fromIdx,
          targetIdx,
          targetTop: curTop,
          now: Date.now(),
        });
        if (attempt >= 1 && slvGetCurrentShortsIndex(shortsEl, doc) !== targetIdx) {
          slvAdvanceShortsSlide(doc, win, ctx, state.dir, {
            videoId: state.videoId,
            preferControllerFallback: true,
            skipReconcileShortCircuit: true,
          });
        }
      } else {
        let retryRes = null;
        if (attempt === 0) {
          retryRes = slvAdvanceShortsSlide(doc, win, ctx, state.dir, {
            videoId: state.videoId,
            preferControllerFallback: false,
          });
        }
        if (!retryRes?.ok) {
          retryRes = slvAdvanceShortsSlide(doc, win, ctx, state.dir, {
            videoId: state.videoId,
            preferControllerFallback: true,
          });
        }
        if (retryRes?.ok) {
          if (retryRes.targetIdx !== null) state.targetIdx = retryRes.targetIdx;
          if (retryRes.targetTop !== null) state.targetTop = retryRes.targetTop;
          if (retryRes.effDir !== state.dir) {
            state.dir = retryRes.effDir;
            if (retryRes.effDir === 1) lastDir = 1;
          }
        }
      }

      if (attempt + 1 < SLV_POST_SKIP_VERIFY_DELAYS_MS.length) {
        schedulePostSkipVerify(state, attempt + 1);
      } else if (pendingSkip === state) {
        pendingSkip = null;
      }
    }, delay);
  }

  function evaluateCurrent(hintVideoId = null) {
    if (!config?.enabled || !config?.hideLowViewRecs) return false;
    const vid = getActiveVideoId();
    if (!vid) return false;
    if (hintVideoId && hintVideoId !== vid) return false;
    if (exemptSession) return false;
    if (exemptEntryVideoId && vid === exemptEntryVideoId) return false;

    const now = Date.now();
    if (pendingSkip && pendingSkip.videoId === vid) {
      if (now - pendingSkip.startedAt < SLV_PENDING_SKIP_TTL_MS) {
        return false;
      }
      clearPendingSkip();
    }

    const meta = readMetaForVideo(vid);
    if (!meta || meta.views === null || meta.views === undefined) {
      scheduleRetry(vid);
      return false;
    }
    if (meta.isLive === true || meta.isSubscribed === true || slvIsDomSubscribedOnActiveShort(doc, vid)) {
      consecutiveAutoSkips = 0;
      cancelRetry();
      clearPendingSkip();
      return false;
    }

    const minViews = Math.max(50, Number(config.minRecViews) || 500);
    if (meta.views >= minViews) {
      consecutiveAutoSkips = 0;
      cancelRetry();
      clearPendingSkip();
      return false;
    }

    if (consecutiveAutoSkips >= SLV_MAX_CONSECUTIVE_AUTO_SKIPS) {
      cancelRetry();
      clearPendingSkip();
      return false;
    }

    if (lastSkipped && lastSkipped.videoId === vid && now - lastSkipped.at < SLV_SKIP_DEDUP_MS) {
      return false;
    }

    const res = slvAdvanceShortsSlide(doc, win, ctx, lastDir, {
      videoId: vid,
      preferControllerFallback: false,
    });
    if (res.effDir !== lastDir && res.effDir === 1) {
      lastDir = 1;
    }

    if (res.ok) {
      if (res.method === 'already-at-target') {
        cancelRetry();
        return false;
      }
      consecutiveAutoSkips += 1;
      lastSkipped = { videoId: vid, at: now };
      if (ctx.stats) {
        ctx.stats.payloadItemsTrimmed = (ctx.stats.payloadItemsTrimmed || 0) + 1;
      }
      cancelRetry();
      const state = {
        videoId: vid,
        fromIdx: res.fromIdx,
        targetIdx: res.targetIdx,
        dir: res.effDir,
        prevTop: res.prevTop,
        targetTop: res.targetTop,
        startedAt: now,
      };
      pendingSkip = state;
      schedulePostSkipVerify(state, 0);
      return true;
    }

    scheduleRetry(vid);
    return false;
  }

  function handleNavigateStart(ev) {
    if (ev && ev === lastHandledNavStartEv) return;
    lastHandledNavStartEv = ev || null;
    const curPath = win.location?.pathname || '';
    const rwe = ev?.detail?.endpoint?.reelWatchEndpoint;
    const destUrl =
      ev?.detail?.url ||
      ev?.detail?.endpoint?.commandMetadata?.webCommandMetadata?.url ||
      '';
    const destVid =
      slvExtractVideoIdFromPath(destUrl) ||
      (isStr(rwe?.videoId) && rwe.videoId.length >= 6 && rwe.videoId.length <= 20 ? rwe.videoId : null);
    const isShortsDest = (isStr(destUrl) && destUrl.startsWith('/shorts')) || Boolean(rwe);
    const isGlobalGuideNav =
      (lastGlobalShortsClickAt > 0 && Date.now() - lastGlobalShortsClickAt < SLV_GLOBAL_SHORTS_CLICK_TTL_MS) ||
      rwe?.inputType === 'REEL_WATCH_INPUT_TYPE_SEEDLESS' ||
      (isShortsDest && !destVid);

    if (isShortsDest) {
      pendingShortsNav = true;
      if (isGlobalGuideNav) {
        sawGlobalShortsNav = true;
        exemptSession = false;
        exemptEntryVideoId = null;
        consecutiveAutoSkips = 0;
      } else if (!isShortsPath(curPath)) {
        lastNonShortsPath = curPath || '/';
        sawGlobalShortsNav = false;
        applySourceExemption(lastNonShortsPath, destVid);
      }
    } else if (isShortsPath(curPath) && isStr(destUrl) && !destUrl.startsWith('/shorts')) {
      resetSession(destUrl);
    } else {
      pendingShortsNav = false;
    }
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

    ctx.onShortsActiveIndexChanged = () => {
      if (!config?.enabled || !config?.hideLowViewRecs) return;
      if (!isShortsPath(win.location?.pathname)) return;
      const vid = getActiveVideoId();
      if (!vid) return;
      if (pendingSkip && pendingSkip.videoId !== vid) {
        clearPendingSkip();
      }
      if (!pendingSkip) {
        evaluateCurrent(vid);
      }
    };

    listenerTeardowns.push(onSharedEvent(win, 'yt-navigate-start', handleNavigateStart, { capture: true, passive: true }));

    const onRouteSync = () => {
      const curPath = win.location?.pathname || '';
      if (!isShortsPath(curPath)) {
        if (pendingShortsNav) return;
        resetSession(curPath || '/');
        return;
      }
      pendingShortsNav = false;
      const vid = slvExtractVideoIdFromPath(curPath);
      if (!wasOnShorts) {
        wasOnShorts = true;
        if (!sawGlobalShortsNav && !exemptSession && !exemptEntryVideoId) {
          applySourceExemption(lastNonShortsPath, vid);
        }
      } else if (exemptEntryVideoId && vid && vid !== exemptEntryVideoId) {
        exemptEntryVideoId = null;
      }
      if (retryVid && retryVid !== vid) cancelRetry();
      if (pendingSkip && vid && pendingSkip.videoId !== vid) clearPendingSkip();
      if (config?.enabled && config?.hideLowViewRecs) {
        evaluateCurrent(vid);
      }
    };

    listenerTeardowns.push(onSharedEvent(win, 'yt-navigate-finish', onRouteSync, { passive: true }));
    listenerTeardowns.push(onSharedEvent(win, 'yt-page-data-updated', onRouteSync, { passive: true }));
    listenerTeardowns.push(onSharedEvent(win, 'yt-shorts-active-video-changed', onRouteSync, { passive: true }));
    listenerTeardowns.push(onSharedEvent(win, 'popstate', onRouteSync, { passive: true }));

    if (doc && isFn(doc.addEventListener)) {
      const onVideoReady = (ev) => {
        if (!config?.enabled || !config?.hideLowViewRecs) return;
        if (ev?.target?.tagName !== 'VIDEO') return;
        if (!isShortsPath(win.location?.pathname)) return;
        evaluateCurrent();
      };
      const mediaEvents = ['loadedmetadata', 'loadeddata', 'canplay', 'playing'];
      for (let i = 0; i < mediaEvents.length; i++) {
        const type = mediaEvents[i];
        doc.addEventListener(type, onVideoReady, { capture: true, passive: true });
        listenerTeardowns.push(() => { try { doc.removeEventListener?.(type, onVideoReady, true); } catch {} });
      }
      const onGuideIntent = (ev) => {
        if (!config?.enabled || !config?.hideLowViewRecs) return;
        if (slvIsGlobalShortsGuideEntry(ev?.target)) {
          lastGlobalShortsClickAt = Date.now();
          sawGlobalShortsNav = true;
          exemptSession = false;
          exemptEntryVideoId = null;
          consecutiveAutoSkips = 0;
        } else if (lastGlobalShortsClickAt !== 0) {
          lastGlobalShortsClickAt = 0;
        }
      };
      doc.addEventListener('pointerdown', onGuideIntent, { capture: true, passive: true });
      doc.addEventListener('click', onGuideIntent, { capture: true, passive: true });
      listenerTeardowns.push(() => { try { doc.removeEventListener?.('pointerdown', onGuideIntent, true); } catch {} });
      listenerTeardowns.push(() => { try { doc.removeEventListener?.('click', onGuideIntent, true); } catch {} });
    }

    if (isFn(win?.addEventListener)) {
      const capOpts = { capture: true, passive: true };
      const onWinWheel = (ev) => {
        if (!config?.enabled || !config?.hideLowViewRecs || !isShortsPath(win.location?.pathname)) return;
        const dy = Number(ev?.deltaY) || 0;
        if (dy === 0) return;
        lastDir = dy > 0 ? 1 : -1;
        consecutiveAutoSkips = 0;
        clearPendingSkip();
      };
      const onWinKeydown = (ev) => {
        if (!config?.enabled || !config?.hideLowViewRecs || !isShortsPath(win.location?.pathname)) return;
        if (slvIsEditableTarget(ev?.target)) return;
        const k = ev?.key;
        if (k === 'ArrowDown' || k === 'PageDown' || k === 'j' || k === 'J') {
          lastDir = 1;
          consecutiveAutoSkips = 0;
          clearPendingSkip();
        } else if (k === 'ArrowUp' || k === 'PageUp' || k === 'k' || k === 'K') {
          lastDir = -1;
          consecutiveAutoSkips = 0;
          clearPendingSkip();
        }
      };
      const onWinClick = (ev) => {
        if (!config?.enabled || !config?.hideLowViewRecs || !isShortsPath(win.location?.pathname)) return;
        if (ev?.isTrusted === false) return;
        const t = unwrapTextNode(ev?.target);
        if (!t || !isFn(t.closest)) return;
        if (t.closest('#navigation-button-down')) {
          lastDir = 1;
          consecutiveAutoSkips = 0;
          clearPendingSkip();
        } else if (t.closest('#navigation-button-up')) {
          lastDir = -1;
          consecutiveAutoSkips = 0;
          clearPendingSkip();
        }
      };
      win.addEventListener('wheel', onWinWheel, capOpts);
      win.addEventListener('keydown', onWinKeydown, capOpts);
      win.addEventListener('click', onWinClick, capOpts);
      listenerTeardowns.push(() => { try { win.removeEventListener?.('wheel', onWinWheel, true); } catch {} });
      listenerTeardowns.push(() => { try { win.removeEventListener?.('keydown', onWinKeydown, true); } catch {} });
      listenerTeardowns.push(() => { try { win.removeEventListener?.('click', onWinClick, true); } catch {} });
    }
  }

  const handle = {
    evaluateCurrent,
    onNavigateStart: handleNavigateStart,
    updateConfig(changedKeys) {
      if (!changedKeys || changedKeys.has('enabled') || changedKeys.has('hideLowViewRecs') || changedKeys.has('minRecViews')) {
        if (!config?.enabled || !config?.hideLowViewRecs) {
          cancelRetry();
          clearPendingSkip();
          return;
        }
        ensureListeners();
        consecutiveAutoSkips = 0;
        lastSkipped = null;
        clearPendingSkip();
        if (isShortsPath(win.location?.pathname)) {
          evaluateCurrent();
        }
      }
    },
    destroy() {
      cancelRetry();
      clearPendingSkip();
      for (let i = 0; i < listenerTeardowns.length; i++) {
        try { listenerTeardowns[i]?.(); } catch {}
      }
      listenerTeardowns.length = 0;
      installedListeners = false;
      ctx.onShortsMetaUpdated = null;
      ctx.onShortsActiveIndexChanged = null;
      ctx.__ythoShortsLowViewHandle = null;
    },
  };

  ctx.__ythoShortsLowViewHandle = handle;
  if (config?.enabled && config?.hideLowViewRecs) {
    ensureListeners();
    if (wasOnShorts) evaluateCurrent();
  }
  return handle;
}
