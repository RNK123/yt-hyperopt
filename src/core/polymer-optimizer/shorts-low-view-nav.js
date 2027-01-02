import { isFn, isStr, unwrapTextNode } from '../dom-helpers.js';
import { getShortsSyncService } from './shorts-snap-constants.js';

const SLV_DOM_SUBSCRIBED_SELECTOR =
  'ytd-subscribe-button-renderer[subscribed], yt-subscribe-button-view-model[subscribed], subscribe-button-view-model[subscribed]';

export function slvExtractVideoIdFromPath(pathname) {
  if (!isStr(pathname) || !pathname.startsWith('/shorts/')) return null;
  const rest = pathname.slice(8);
  const slashIdx = rest.indexOf('/');
  const vid = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  return vid && vid.length >= 6 && vid.length <= 20 ? vid : null;
}

export function slvGetShortsSequenceLists(shortsEl) {
  if (!shortsEl) return [];
  return [
    shortsEl.__data?.shortsProcessedSequence,
    shortsEl.__data?.shortsSequence,
    shortsEl.shortsProcessedSequence,
    shortsEl.shortsSequence,
  ];
}

export function slvFindSequenceIndexForVideo(shortsEl, videoId) {
  if (!shortsEl || !videoId) return null;
  const lists = slvGetShortsSequenceLists(shortsEl);
  for (let s = 0; s < lists.length; s++) {
    const list = lists[s];
    if (!Array.isArray(list)) continue;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      const rwe = e?.command?.reelWatchEndpoint || e?.reelWatchEndpoint;
      const eVid = rwe?.videoId || e?.videoId;
      if (eVid === videoId) return i;
    }
  }
  return null;
}

export function slvGetSlideForIndex(shortsEl, idx, syncSvc = null) {
  if (!shortsEl || !Number.isInteger(idx) || idx < 0) return null;
  if (syncSvc) return syncSvc.getSlideForIndex(shortsEl, idx);
  if (isFn(shortsEl.getActiveReelVideo)) {
    const candidate = shortsEl.getActiveReelVideo(idx);
    if (candidate && (shortsEl.cowCarousel || !candidate.id || candidate.id === String(idx))) {
      return candidate;
    }
  }
  return (
    shortsEl.querySelector?.(`.reel-video-in-sequence-new[id="${idx}"]`) ||
    shortsEl.querySelector?.(`ytd-reel-video-renderer[id="${idx}"], ytd-reel-video-renderer-cow[id="${idx}"]`) ||
    null
  );
}

export function slvGetCurrentShortsIndex(shortsEl, doc) {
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

export function slvGetSlideVideoId(slide) {
  if (!slide) return null;
  const rvr = slide.querySelector?.('ytd-reel-video-renderer, ytd-reel-video-renderer-cow') || slide;
  const d = rvr?.data || rvr?.__data?.data || null;
  if (!d || typeof d !== 'object') return null;
  const vid =
    d.reelWatchEndpoint?.videoId ||
    d.command?.reelWatchEndpoint?.videoId ||
    d.videoDetails?.videoId ||
    d.playerResponse?.videoDetails?.videoId ||
    d.currentVideoEndpoint?.reelWatchEndpoint?.videoId ||
    null;
  return isStr(vid) && vid.length >= 6 && vid.length <= 20 ? vid : null;
}

export function slvGetVisibleSlideIndex(shortsEl, scroller, doc, syncSvc = null) {
  if (!shortsEl || shortsEl.cowCarousel || !scroller || !isFn(scroller.getBoundingClientRect)) return null;
  const domIdx = slvGetCurrentShortsIndex(shortsEl, doc);
  if (syncSvc) {
    const nearest = syncSvc.findNearestSlide(shortsEl, scroller, domIdx);
    const rawId = nearest?.slide?.id;
    if (isStr(rawId) && /^\d+$/.test(rawId) && nearest.sr && nearest.sr.height > 0 && nearest.tr && nearest.tr.height > 0) {
      const dist = Math.abs(nearest.tr.top + nearest.tr.height / 2 - (nearest.sr.top + nearest.sr.height / 2));
      if (dist < nearest.sr.height * 0.55) return Number(rawId);
    }
    return null;
  }
  const sr = scroller.getBoundingClientRect();
  if (!sr || sr.height <= 0) return null;
  const mid = sr.top + sr.height / 2;
  let bestIdx = null;
  let bestDist = Infinity;
  const consider = (el) => {
    if (!el || !isFn(el.getBoundingClientRect)) return;
    const rawId = el.id;
    if (!isStr(rawId) || !/^\d+$/.test(rawId)) return;
    const tr = el.getBoundingClientRect();
    if (!tr || tr.height <= 0) return;
    const dist = Math.abs(tr.top + tr.height / 2 - mid);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = Number(rawId);
    }
  };
  if (domIdx !== null) {
    for (let d = -2; d <= 2; d++) {
      const idx = domIdx + d;
      if (idx >= 0) consider(slvGetSlideForIndex(shortsEl, idx));
    }
  }
  if (bestIdx === null && isFn(shortsEl.querySelectorAll)) {
    const slides = shortsEl.querySelectorAll('.reel-video-in-sequence-new');
    for (let i = 0; i < slides.length && i < 12; i++) consider(slides[i]);
  }
  return bestIdx !== null && bestDist < sr.height * 0.55 ? bestIdx : null;
}

export function slvGetContainerForVideo(shortsEl, doc, videoId) {
  const seqIdx = videoId ? slvFindSequenceIndexForVideo(shortsEl, videoId) : null;
  if (seqIdx !== null) {
    const seqSlide = slvGetSlideForIndex(shortsEl, seqIdx);
    if (seqSlide && isFn(seqSlide.querySelector)) return seqSlide;
  }
  const curIdx = slvGetCurrentShortsIndex(shortsEl, doc);
  if (curIdx !== null) {
    if (seqIdx !== null && curIdx !== seqIdx) return null;
    const curSlide = slvGetSlideForIndex(shortsEl, curIdx);
    if (curSlide && isFn(curSlide.querySelector)) {
      const slideVid = slvGetSlideVideoId(curSlide);
      if (!videoId || !slideVid || slideVid === videoId) return curSlide;
    }
  }
  const activeReel =
    shortsEl?.querySelector?.('ytd-reel-video-renderer[is-active], ytd-reel-video-renderer-cow[is-active]') ||
    doc?.querySelector?.('ytd-reel-video-renderer[is-active], ytd-reel-video-renderer-cow[is-active]') ||
    null;
  if (activeReel) {
    const slideVid = slvGetSlideVideoId(activeReel);
    if (!videoId || !slideVid || slideVid === videoId) return activeReel;
  }
  return null;
}

function slvIsSubscribedElement(el) {
  if (!el) return false;
  const attr = el.getAttribute?.('subscribed');
  return attr !== 'false' && el.subscribed !== false;
}

export function slvIsDomSubscribedOnActiveShort(doc, videoId = null) {
  const shortsEl = doc?.querySelector?.('ytd-shorts') || null;
  const activeReel = slvGetContainerForVideo(shortsEl, doc, videoId);
  if (!activeReel) return false;
  if (isFn(activeReel.querySelectorAll)) {
    const nodes = activeReel.querySelectorAll(SLV_DOM_SUBSCRIBED_SELECTOR);
    for (let i = 0; i < nodes.length; i++) {
      if (slvIsSubscribedElement(nodes[i])) return true;
    }
    return false;
  }
  return isFn(activeReel.querySelector)
    ? slvIsSubscribedElement(activeReel.querySelector(SLV_DOM_SUBSCRIBED_SELECTOR))
    : false;
}

export function slvIsEditableTarget(raw) {
  const t = unwrapTextNode(raw);
  if (!t) return false;
  const tag = t.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (t.isContentEditable) return true;
  return Boolean(isFn(t.closest) && t.closest('[contenteditable="true"], [contenteditable=""], input, textarea, select'));
}

export function slvIsGlobalShortsGuideEntry(target) {
  const el = target?.nodeType === 3 ? target.parentElement : target;
  if (!el || !isFn(el.closest)) return false;
  const entry = el.closest('ytd-guide-entry-renderer, ytd-mini-guide-entry-renderer');
  if (!entry) return false;
  const a = entry.querySelector?.('a') || null;
  const href = a?.getAttribute?.('href') || '';
  const title = a?.getAttribute?.('title') || '';
  if (href === '/shorts' || href === '/shorts/' || title.toLowerCase() === 'shorts') return true;
  const d = entry.data || entry.__data?.data || null;
  if (d?.navigationEndpoint?.reelWatchEndpoint) return true;
  const iconType = d?.icon?.iconType || d?.activeIcon?.iconType || '';
  if (isStr(iconType) && iconType.includes('SHORTS')) return true;
  const txt = entry.textContent;
  return isStr(txt) && txt.trim().toLowerCase() === 'shorts';
}

export function slvReconcileShortsTarget(shortsEl, targetIdx, doc, allowForceResume = false, scroller = null) {
  if (!shortsEl || targetIdx === null || targetIdx < 0) return false;
  let acted = false;
  if (!shortsEl.cowCarousel) {
    if (isFn(shortsEl.onShortsContainerScroll)) {
      try { shortsEl.onShortsContainerScroll(); acted = true; } catch {}
    } else if (isFn(scroller?.dispatchEvent) && typeof Event === 'function') {
      try { scroller.dispatchEvent(new Event('scroll')); acted = true; } catch {}
    }
    if (Number(shortsEl.index) !== targetIdx) {
      if (isFn(shortsEl.loadVideo)) {
        try { shortsEl.loadVideo(targetIdx); acted = true; } catch {}
      } else if (isFn(shortsEl.scrollToVideoThrottle?.fire)) {
        try { shortsEl.scrollToVideoThrottle.fire(targetIdx, 'instant'); acted = true; } catch {}
      }
    }
  }
  const hasError = Boolean(
    shortsEl.hasError ||
    shortsEl.querySelector?.('.ytp-error, ytd-reel-player-error-renderer:not([hidden])')
  );
  if (hasError) return acted;
  const player =
    (isFn(shortsEl.getPlayer) ? shortsEl.getPlayer() : null) ||
    shortsEl.querySelector?.('#shorts-player') ||
    doc?.getElementById?.('shorts-player') ||
    null;
  const isAd = Boolean(
    player?.classList?.contains?.('ad-showing') ||
    shortsEl.querySelector?.('.ad-showing, .ytdShortsPlayerControlsIsAdsOverlay, #ads-overlay:not([hidden])')
  );
  if (isAd) return acted;
  const overlay =
    shortsEl.querySelector?.(
      '#experiment-overlay, ytd-reel-player-overlay-renderer-cow, ytd-reel-player-overlay-renderer'
    ) || null;
  const stuck =
    player?.style?.visibility === 'hidden' ||
    shortsEl.playerInPosition === false ||
    overlay?.style?.opacity === '0';
  if (stuck) {
    if (isFn(shortsEl.movePlayerToVideo)) {
      try { shortsEl.movePlayerToVideo(targetIdx); acted = true; } catch {}
    }
    if (isFn(shortsEl.unhideCurrentOverlay)) {
      try { shortsEl.unhideCurrentOverlay(); acted = true; } catch {}
    }
  }
  if (allowForceResume) {
    if (player?.style?.visibility === 'hidden') {
      try { player.style.visibility = 'visible'; acted = true; } catch {}
    }
    if (overlay?.style?.opacity === '0') {
      try { overlay.style.opacity = '1'; acted = true; } catch {}
    }
    const stickerLayer =
      shortsEl.querySelector?.('#sticker-layer') || doc?.getElementById?.('sticker-layer') || null;
    if (stickerLayer?.style?.opacity === '0') {
      try { stickerLayer.style.opacity = '1'; acted = true; } catch {}
    }
    const video =
      player?.querySelector?.('video') ||
      shortsEl.querySelector?.('#shorts-player video, video') ||
      null;
    if (video && video.readyState >= 2 && video.paused) {
      if (isFn(player?.playVideo)) {
        try { player.playVideo(); acted = true; } catch {}
      } else {
        try { video.play?.()?.catch?.(() => {}); acted = true; } catch {}
      }
    }
  }
  return acted;
}

export function slvAdvanceShortsSlide(doc, win, ctx, dir, opts = null) {
  const videoId = opts?.videoId || null;
  const preferControllerFallback = Boolean(opts?.preferControllerFallback);
  const skipReconcileShortCircuit = Boolean(opts?.skipReconcileShortCircuit);
  const shortsEl = doc?.querySelector?.('ytd-shorts') || null;
  const seqIdx = videoId ? slvFindSequenceIndexForVideo(shortsEl, videoId) : null;
  const domIdx = slvGetCurrentShortsIndex(shortsEl, doc);
  const baseIdx = seqIdx !== null ? seqIdx : domIdx;
  const effDir = dir < 0 && baseIdx !== null && baseIdx > 0 ? -1 : 1;
  const targetIdx = baseIdx !== null ? baseIdx + effDir : null;
  const scroller =
    shortsEl?.shortsContainer ||
    shortsEl?.pageScrollElement ||
    shortsEl?.querySelector?.('#shorts-container') ||
    null;
  const prevTop = scroller ? (scroller.scrollTop || 0) : null;
  const syncSvc = getShortsSyncService(win, ctx);
  const now = Date.now();
  const makeResult = (ok, method, targetTop = null) => ({
    ok,
    method,
    fromIdx: baseIdx,
    targetIdx,
    prevTop,
    targetTop,
    effDir,
  });

  if (!preferControllerFallback && seqIdx !== null && domIdx !== null && targetIdx !== null && domIdx === targetIdx) {
    slvReconcileShortsTarget(shortsEl, targetIdx, doc, false, scroller);
    ctx?.notifyShortsAutoJump?.(shortsEl, { fromIdx: baseIdx, targetIdx, targetTop: prevTop, now });
    return makeResult(true, 'already-at-target', prevTop);
  }

  if (!preferControllerFallback && shortsEl?.cowCarousel && isFn(shortsEl.carouselScrollToIndex) && targetIdx !== null) {
    if (!isFn(shortsEl.getShortAtIndex) || Boolean(shortsEl.getShortAtIndex(targetIdx))) {
      try {
        shortsEl.carouselScrollToIndex(targetIdx, 'instant');
        ctx?.notifyShortsAutoJump?.(shortsEl, { fromIdx: baseIdx, targetIdx, targetTop: null, now });
        return makeResult(true, 'carousel', null);
      } catch {}
    }
  }

  if (!preferControllerFallback && shortsEl && targetIdx !== null) {
    const slide = slvGetSlideForIndex(shortsEl, targetIdx, syncSvc);
    if (slide) {
      if (scroller && isFn(scroller.getBoundingClientRect) && isFn(slide.getBoundingClientRect)) {
        if (
          shortsEl.shouldUpdateItemHeight ||
          (Number.isFinite(shortsEl.measuredContainerHeight) &&
            (scroller.clientHeight || 0) > 0 &&
            scroller.clientHeight !== shortsEl.measuredContainerHeight)
        ) {
          try { shortsEl.updateItemHeight?.(); } catch {}
          syncSvc.invalidateResize();
        }
        // Strictly separate all layout reads before issuing scrollTop/scrollTo write.
        const top = syncSvc.computeSnapTop(scroller, slide);
        if (top !== null) {
          if (Math.abs(top - (prevTop || 0)) > 8) {
            if (isFn(scroller.scrollTo)) {
              scroller.scrollTo({ top, behavior: 'instant' });
            } else {
              scroller.scrollTop = top;
            }
            syncSvc.invalidateFrame();
            ctx?.notifyShortsAutoJump?.(shortsEl, { fromIdx: baseIdx, targetIdx, targetTop: top, now });
            return makeResult(true, 'scroller', top);
          }
          slvReconcileShortsTarget(shortsEl, targetIdx, doc, false, scroller);
          ctx?.notifyShortsAutoJump?.(shortsEl, { fromIdx: baseIdx, targetIdx, targetTop: prevTop, now });
          return makeResult(true, 'reconcile', prevTop);
        }
      } else if (!scroller && isFn(slide.scrollIntoView)) {
        try {
          slide.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
          return makeResult(true, 'scrollIntoView', null);
        } catch {}
      }
    }
  }

  if (preferControllerFallback && !skipReconcileShortCircuit && shortsEl && !shortsEl.cowCarousel && targetIdx !== null) {
    const visibleIdx = slvGetVisibleSlideIndex(shortsEl, scroller, doc, syncSvc);
    if (visibleIdx === targetIdx) {
      slvReconcileShortsTarget(shortsEl, targetIdx, doc, true, scroller);
      ctx?.notifyShortsAutoJump?.(shortsEl, { fromIdx: baseIdx, targetIdx, targetTop: prevTop, now });
      return makeResult(true, 'reconcile', prevTop);
    }
  }

  const btnSel = effDir > 0 ? '#navigation-button-down button' : '#navigation-button-up button';
  const btn = doc?.querySelector?.(btnSel) || null;
  const btnDisabled = Boolean(
    btn && (btn.disabled || btn.getAttribute?.('aria-disabled') === 'true' || btn.hidden)
  );
  if (btn && btnDisabled) {
    return makeResult(false, 'button-disabled', null);
  }
  if (btn && !btnDisabled && isFn(btn.click)) {
    try {
      btn.click();
      ctx?.notifyShortsAutoJump?.(shortsEl, { fromIdx: baseIdx, targetIdx, targetTop: null, now });
      return makeResult(true, 'button', null);
    } catch {}
  }

  if (
    preferControllerFallback &&
    shortsEl &&
    !shortsEl.cowCarousel &&
    targetIdx !== null &&
    isFn(shortsEl.scrollToVideoThrottle?.fire) &&
    slvGetSlideForIndex(shortsEl, targetIdx)
  ) {
    try {
      shortsEl.scrollToVideoThrottle.fire(targetIdx, 'instant');
      ctx?.notifyShortsAutoJump?.(shortsEl, { fromIdx: baseIdx, targetIdx, targetTop: null, now });
      return makeResult(true, 'throttle', null);
    } catch {}
  }

  const controllerMethods =
    effDir > 0
      ? ['handleNextButtonClick', 'goToNext', 'goToNextVideo']
      : ['handlePrevButtonClick', 'goToPrevious', 'goToPreviousVideo'];
  for (let i = 0; i < controllerMethods.length; i++) {
    const method = controllerMethods[i];
    if (isFn(shortsEl?.[method])) {
      try {
        shortsEl[method]();
        ctx?.notifyShortsAutoJump?.(shortsEl, { fromIdx: baseIdx, targetIdx, targetTop: null, now });
        return makeResult(true, method, null);
      } catch {}
    }
  }

  if (preferControllerFallback && shortsEl?.cowCarousel && isFn(shortsEl.carouselScrollToIndex) && targetIdx !== null) {
    if (!isFn(shortsEl.getShortAtIndex) || Boolean(shortsEl.getShortAtIndex(targetIdx))) {
      try {
        shortsEl.carouselScrollToIndex(targetIdx, 'instant');
        ctx?.notifyShortsAutoJump?.(shortsEl, { fromIdx: baseIdx, targetIdx, targetTop: null, now });
        return makeResult(true, 'carousel-fallback', null);
      } catch {}
    }
  }

  return makeResult(false, 'none', null);
}
