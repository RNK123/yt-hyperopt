import { SEEK_KEYS, SEEK_KEY_CODES, attachFullscreenListeners, clearTimer, extractCurrentVideoId, isEditableTarget, isFn, isStr, onSharedEvent, runWhenDomReady } from '../dom-helpers.js';
import {
  SEARCH_FORM_SELECTOR,
  WT_CARD_ACTION_BLOCK_SELECTOR,
  WT_VIDEO_CARD_SELECTOR,
  getBrowseCacheKey,
  parseOriginUrl,
  wtIsHomeOrSubsPath,
  wtIsWatchOrLivePath,
} from './constants.js';
import {
  extractBrowseTargetFromAnchor,
  extractBrowseTargetFromInteractive,
  extractShortsTargetFromAnchor,
  extractWatchTargetFromAnchor,
} from './extractors.js';
import {
  hasLinkedCommentParam,
  isSameOriginWatchUrl,
  wtClosestAnchor,
  wtExtractPreviewWatchTarget,
} from './body-utils.js';
import { canUseSplitWatch } from './split-watch.js';

const CARD_FALLBACK_SELECTOR = `${WT_VIDEO_CARD_SELECTOR}, ytd-reel-item-renderer, ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2`;
const AUTOPLAY_PREFETCH_LEAD_SECS = 18;
const AUTOPLAY_MIN_DURATION_SECS = 15;
const AUTOPLAY_CHECK_INTERVAL_MS = 2000;

function isSeedlessShortsHref(href, origin) {
  const u = parseOriginUrl(href, origin || 'https://www.youtube.com');
  return Boolean(u && (u.pathname === '/shorts' || u.pathname === '/shorts/'));
}

function closestCardAnchor(target, skipDirect = false) {
  if (!skipDirect) {
    const direct = wtClosestAnchor(target, true);
    if (direct) return direct;
  }
  const el = target && target.nodeType === 3 ? target.parentElement : target;
  if (!el || !isFn(el.closest)) return null;
  if (el.closest(WT_CARD_ACTION_BLOCK_SELECTOR)) return null;
  const card = el.closest(CARD_FALLBACK_SELECTOR);
  if (card && isFn(card.querySelector)) {
    return card.querySelector('a[href*="/watch?v="], a[href*="/shorts/"]');
  }
  return null;
}

function shouldPrefetchGetWatch(win, rt) {
  return Boolean(rt.isStream() || (!rt.isMob?.() && canUseSplitWatch(win, rt)));
}

function isPrimaryUnmodifiedClick(ev) {
  return (
    (ev.button === undefined || ev.button === 0) &&
    !ev.ctrlKey &&
    !ev.metaKey &&
    !ev.shiftKey &&
    !ev.altKey
  );
}

export function attachWatchTurboInteractions(ctx, rt, pf, boost) {
  const { win, doc, config, natives } = ctx;
  if (!doc || !isFn(doc.addEventListener)) return;

  let lastPointerDownAnchor = null;
  let lastPointerDownVid = null;
  let lastPointerDownCard = null;

  onSharedEvent(doc, 'seeking', () => {
    if (config.enabled) rt.seekBoost(1500);
  }, { passive: true, capture: true });

  onSharedEvent(doc, 'seeked', () => {
    rt.seekUntil = 0;
  }, { passive: true, capture: true });

  const onWatchVideoReady = (ev) => {
    const target = ev?.target;
    if (!target || target.tagName !== 'VIDEO') return;
    if (target.closest?.('#inline-preview-player')) return;
    if (wtIsWatchOrLivePath(win)) {
      boost.markNavPlaying?.(true);
      rt.onPredictiveVideoPlaying?.();
    } else if (ev.type === 'playing' && (win.location?.pathname || '').startsWith('/shorts/')) {
      if (target.closest?.('#movie_player')) return;
      boost.markNavPlaying?.();
      rt.onShortsPlaying?.();
    }
  };
  onSharedEvent(doc, 'playing', onWatchVideoReady, { passive: true, capture: true });
  onSharedEvent(doc, 'loadeddata', onWatchVideoReady, { passive: true, capture: true });

  const prefetchAnchorTarget = (anchor, eagerWatch, allowSplit = true) => {
    const origin = win.location?.origin;
    const watchTarget = extractWatchTargetFromAnchor(anchor, origin);
    if (watchTarget && config.warpWatchPrefetch) {
      if (eagerWatch) ctx.onWarmPlayerAssets?.();
      if (allowSplit ? shouldPrefetchGetWatch(win, rt) : rt.isStream()) pf.getWatch(watchTarget);
      else pf.next(watchTarget);
      return true;
    }
    const shortsTarget = extractShortsTargetFromAnchor(anchor, origin);
    if (shortsTarget && config.warpWatchPrefetch) {
      if (eagerWatch) ctx.onWarmPlayerAssets?.();
      pf.shorts(shortsTarget);
      return true;
    }
    const browseTarget = extractBrowseTargetFromAnchor(anchor, origin);
    if (browseTarget && config.warpBrowsePrefetch) {
      pf.browse(browseTarget, anchor.href);
      return true;
    }
    return false;
  };

  const beginMediaNav = (href, vid, { clearPending = false, withBoost = false } = {}) => {
    rt.clrNav(clearPending);
    if (clearPending && vid) rt.markShortId?.(vid);
    rt.setPend(href, vid, 2500);
    boost.markNavStart?.();
    if (withBoost) {
      boost.boost(2500);
      boost.wrapYt();
    }
    ctx.onWarmPlayerAssets?.();
  };

  const activateBrowseNav = (browseTarget, anchorHref = null) => {
    const browseKey = getBrowseCacheKey(browseTarget.browseId, browseTarget.params);
    rt.onPredictiveBrowsePointerDown?.(browseKey);
    rt.clrNav(true);
    rt.navB = browseKey ? { key: browseKey, ts: Date.now() } : null;
    boost.markNavPlaying?.();
    const isSelfRefresh = wtIsHomeOrSubsPath(browseKey, win.location?.pathname || '');
    if (config.warpBrowsePrefetch && (isSelfRefresh || !rt.hasFreshExplicitBrowseCache?.(browseKey))) {
      pf.browse(browseTarget, anchorHref, { urgent: true });
    }
  };

  attachFullscreenListeners(
    doc,
    config,
    () => rt.seekBoost(600),
    () => rt.seekBoost(1500),
    {
      skipPointer: true,
      keyMatch: (ev) => SEEK_KEY_CODES.has(ev.code) || SEEK_KEYS.has(ev.key),
    }
  );

  // Keep pointer/click capture listeners immediate so early clicks during HTML stream still trigger urgent prefetch.
  onSharedEvent(
    doc,
    'pointerdown',
    (ev) => {
      if (!config.enabled) return;
      const directAnchor = wtClosestAnchor(ev.target, true);
      const anchor = directAnchor || (isPrimaryUnmodifiedClick(ev) ? closestCardAnchor(ev.target, true) : null);
      if (!anchor) {
        const curPath = win.location?.pathname || '';
        if (
          (curPath === '/watch' || curPath.startsWith('/live/') || curPath.startsWith('/shorts/')) &&
          ev.target?.closest?.(
            '.ytp-progress-bar-container, .ytp-progress-bar, .ytp-fullscreen-button, #fullscreen-button-shape, .ytdShortsPlayerControlsFullscreenButtonShape'
          )
        ) {
          rt.seekBoost(1500);
          return;
        }
        if (isPrimaryUnmodifiedClick(ev)) {
          const previewTarget = wtExtractPreviewWatchTarget(ev.target, rt.lastHoverW);
          if (previewTarget && previewTarget.videoId) {
            const origin = win.location?.origin || 'https://www.youtube.com';
            const href = `${origin}/watch?v=${previewTarget.videoId}`;
            lastPointerDownVid = previewTarget.videoId;
            rt.onPredictivePointerDown?.(null, previewTarget);
            rt.warmKnownGv?.();
            beginMediaNav(href, previewTarget.videoId, { withBoost: true });
            rt.navW = { target: previewTarget, ts: Date.now(), confirmed: false };
            if (config.warpWatchPrefetch) {
              if (shouldPrefetchGetWatch(win, rt)) {
                pf.getWatch(previewTarget, { urgent: true });
              } else {
                pf.next(previewTarget, { urgent: true });
              }
            }
            ctx.onWatchTargetHint?.(previewTarget.videoId);
            return;
          }
          const interactiveTarget = extractBrowseTargetFromInteractive(ev.target);
          if (interactiveTarget) {
            activateBrowseNav(interactiveTarget);
          }
        }
        return;
      }
      const staysInTab =
        (!anchor.target || anchor.target === '_self') && !anchor.hasAttribute?.('download');
      if (!isPrimaryUnmodifiedClick(ev) || !staysInTab) return;

      lastPointerDownAnchor = anchor;
      const downEl = ev.target && ev.target.nodeType === 3 ? ev.target.parentElement : ev.target;
      lastPointerDownCard =
        (downEl && isFn(downEl.closest) ? downEl.closest(CARD_FALLBACK_SELECTOR) : null) ||
        (isFn(anchor.closest) ? anchor.closest(CARD_FALLBACK_SELECTOR) : null);
      const origin = win.location?.origin;
      const target = extractWatchTargetFromAnchor(anchor, origin);
      const sbVid = target?.videoId || rt.navVid(anchor.href);
      lastPointerDownVid = target?.videoId || sbVid || null;
      if (target) {
        rt.onPredictivePointerDown?.(anchor, target);
        rt.warmKnownGv?.();
        beginMediaNav(anchor.href, target.videoId, { withBoost: true });
        rt.navW = { target, ts: Date.now(), confirmed: false };
        if (config.warpWatchPrefetch) {
          if (shouldPrefetchGetWatch(win, rt)) pf.getWatch(target, { urgent: true });
          else pf.next(target, { urgent: true });
        }
      } else if (isSameOriginWatchUrl(win, anchor.href) && hasLinkedCommentParam(win, anchor.href)) {
        rt.clrNav();
        rt.setPend(anchor.href, sbVid, 2500);
      } else {
        const shortsTarget = extractShortsTargetFromAnchor(anchor, win.location?.origin);
        if (shortsTarget) {
          beginMediaNav(anchor.href, shortsTarget.videoId, { clearPending: true, withBoost: true });
          rt.navS = { videoId: shortsTarget.videoId, ts: Date.now() };
          if (config.warpWatchPrefetch) pf.shorts(shortsTarget, null, { urgent: true });
        } else if (isSeedlessShortsHref(anchor.href, win.location?.origin)) {
          beginMediaNav(anchor.href, null, { clearPending: true, withBoost: true });
          rt.abortHover?.(null, { includeUrgent: true });
        } else {
          const browseTarget = extractBrowseTargetFromAnchor(anchor, win.location?.origin);
          if (browseTarget) activateBrowseNav(browseTarget, anchor.href);
        }
      }
      if (sbVid) ctx.onWatchTargetHint?.(sbVid);
    },
    { passive: true, capture: true }
  );

  doc.addEventListener(
    'pointercancel',
    () => {
      lastPointerDownAnchor = null;
      lastPointerDownVid = null;
      lastPointerDownCard = null;
      if (rt.navW && !rt.navW.confirmed) rt.navW = null;
    },
    { passive: true, capture: true }
  );

  doc.addEventListener(
    'pointerup',
    (ev) => {
      if (!lastPointerDownAnchor) return;
      const upAnchor = wtClosestAnchor(ev.target, true) || closestCardAnchor(ev.target, true);
      const upVid = upAnchor?.href ? rt.navVid(upAnchor.href) : null;
      const upEl = ev.target && ev.target.nodeType === 3 ? ev.target.parentElement : ev.target;
      const upCard = upEl && isFn(upEl.closest) ? upEl.closest(CARD_FALLBACK_SELECTOR) : null;
      const sameCard = Boolean(
        lastPointerDownCard &&
          (upCard === lastPointerDownCard ||
            (upEl && isFn(lastPointerDownCard.contains) && lastPointerDownCard.contains(upEl)))
      );
      if (
        upAnchor !== lastPointerDownAnchor &&
        (!lastPointerDownVid || upVid !== lastPointerDownVid) &&
        !sameCard &&
        rt.navW &&
        !rt.navW.confirmed
      ) {
        rt.navW = null;
      }
      lastPointerDownAnchor = null;
      lastPointerDownVid = null;
      lastPointerDownCard = null;
    },
    { passive: true, capture: true }
  );

  doc.addEventListener(
    'click',
    (ev) => {
      if (!config.enabled) return;
      const now = Date.now();
      if (rt.navW && !rt.navW.confirmed && now - rt.navW.ts < 2000) {
        rt.navW.confirmed = true;
        return;
      }
      if (!isPrimaryUnmodifiedClick(ev)) return;
      const directAnchor = wtClosestAnchor(ev.target, true);
      const anchor = directAnchor || closestCardAnchor(ev.target, true);
      if (anchor && ((anchor.target && anchor.target !== '_self') || anchor.hasAttribute?.('download'))) {
        return;
      }
      const origin = win.location?.origin;
      const target =
        (anchor ? extractWatchTargetFromAnchor(anchor, origin) : null) ||
        wtExtractPreviewWatchTarget(ev.target, rt.lastHoverW);
      if (!target || !target.videoId) return;
      if (rt.navW && rt.navW.confirmed && rt.navW.target?.videoId === target.videoId && now - rt.navW.ts < 2000) {
        return;
      }
      const href = anchor?.href || `${origin || 'https://www.youtube.com'}/watch?v=${target.videoId}`;
      rt.onPredictivePointerDown?.(anchor, target);
      rt.warmKnownGv?.();
      beginMediaNav(href, target.videoId, { withBoost: true });
      rt.navW = { target, ts: now, confirmed: true };
      ctx.onWatchTargetHint?.(target.videoId);
      if (config.warpWatchPrefetch) {
        if (shouldPrefetchGetWatch(win, rt)) {
          pf.getWatch(target, { urgent: true });
        } else {
          pf.next(target, { urgent: true });
        }
      }
    },
    { passive: true, capture: true }
  );

  let deferredInteractiveAttached = false;
  const attachDeferredInteractiveListeners = () => {
    if (deferredInteractiveAttached) return;
    deferredInteractiveAttached = true;

    let focusTimer = null;
    doc.addEventListener(
      'focusin',
      (ev) => {
        if (!config.enabled) return;
        const t = ev.target;
        if (!t || !isFn(t.matches)) return;
        let isFocusVisible = false;
        try {
          isFocusVisible = t.matches(':focus-visible');
        } catch {
          isFocusVisible = false;
        }
        if (!isFocusVisible) return;
        if (focusTimer !== null) natives.clearTimeout(focusTimer);
        focusTimer = natives.setTimeout(() => {
          focusTimer = null;
          const anchor = wtClosestAnchor(t, true);
          if (anchor && anchor.href && prefetchAnchorTarget(anchor, false)) return;
          if (config.warpBrowsePrefetch) {
            const interactiveTarget = extractBrowseTargetFromInteractive(t);
            if (interactiveTarget) pf.browse(interactiveTarget);
          }
        }, 120);
      },
      { passive: true, capture: true }
    );
    doc.addEventListener(
      'focusout',
      () => { focusTimer = clearTimer(natives, focusTimer); },
      { passive: true, capture: true }
    );

    doc.addEventListener(
      'touchstart',
      (ev) => {
        if (!config.enabled || ev.touches?.length !== 1) return;
        const anchor = wtClosestAnchor(ev.target, true);
        if (!anchor || !anchor.href) return;
        prefetchAnchorTarget(anchor, true, false);
      },
      { passive: true, capture: true }
    );

    doc.addEventListener(
      'submit',
      (ev) => {
        if (!config.enabled || !config.warpBrowsePrefetch) return;
        const form = ev.target?.closest?.(SEARCH_FORM_SELECTOR);
        if (!form) return;
        const inp = form.querySelector?.('input[name="search_query"]');
        if (inp && isStr(inp.value)) pf.search(inp.value);
      },
      { passive: true, capture: true }
    );

    onSharedEvent(doc, 'keydown', (ev) => {
      if (!config.enabled || ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey || ev.isComposing) return;
      if (ev.key === 'Enter') {
        const t = ev.target;
        if (t?.name === 'search_query' && isFn(t.closest) && t.closest(SEARCH_FORM_SELECTOR)) {
          pf.search(t.value);
          return;
        }
        const anchor = wtClosestAnchor(t, true);
        if (anchor && anchor.href) {
          const watchTarget = extractWatchTargetFromAnchor(anchor, win.location?.origin);
          if (watchTarget && config.warpWatchPrefetch) {
            rt.onPredictivePointerDown?.(anchor, watchTarget);
            rt.warmKnownGv?.();
            beginMediaNav(anchor.href, watchTarget.videoId);
            rt.navW = { target: watchTarget, ts: Date.now(), confirmed: true };
            ctx.onWatchTargetHint?.(watchTarget.videoId);
            if (shouldPrefetchGetWatch(win, rt)) pf.getWatch(watchTarget, { urgent: true });
            else pf.next(watchTarget, { urgent: true });
            return;
          }
          const shortsTarget = extractShortsTargetFromAnchor(anchor, win.location?.origin);
          if (shortsTarget && config.warpWatchPrefetch) {
            beginMediaNav(anchor.href, shortsTarget.videoId, { clearPending: true });
            rt.navS = { videoId: shortsTarget.videoId, ts: Date.now() };
            ctx.onWatchTargetHint?.(shortsTarget.videoId);
            pf.shorts(shortsTarget, null, { urgent: true });
          }
        }
      }
    }, { passive: true, capture: true });
  };

  runWhenDomReady(ctx, attachDeferredInteractiveListeners);
}

function findNextPlaylistAnchor(doc) {
  for (let s = doc.querySelector?.('ytd-playlist-panel-video-renderer[selected]')?.nextElementSibling; s; s = s.nextElementSibling) {
    if (s.tagName === 'YTD-PLAYLIST-PANEL-VIDEO-RENDERER') {
      const a = s.querySelector?.('a[href*="/watch?v="]');
      if (a?.href) return a;
    }
  }
  return null;
}

function isAutoplayEnabled(win, doc) {
  if (win?.location?.search?.includes('list=') && findNextPlaylistAnchor(doc)) return true;
  const toggle = doc?.querySelector?.('.ytp-autonav-toggle-button');
  return Boolean(toggle && toggle.getAttribute?.('aria-checked') === 'true');
}

function findNextWatchTarget(win, doc, curVid = extractCurrentVideoId(win?.location?.href)) {
  if (!isFn(doc?.querySelector)) return null;
  const origin = win?.location?.origin || 'https://www.youtube.com';
  const tryAnchor = (a) => {
    const target = a && extractWatchTargetFromAnchor(a, origin);
    return target?.videoId && target.videoId !== curVid ? target : null;
  };
  return (
    (win?.location?.search?.includes('list=') && tryAnchor(findNextPlaylistAnchor(doc))) ||
    tryAnchor(doc.querySelector('.ytp-autonav-endscreen-link-container[href*="/watch?v="]')) ||
    tryAnchor(doc.querySelector('.ytp-next-button[href*="/watch?v="]')) ||
    null
  );
}

export function attachAutoplayPrefetch(ctx, rt, pf) {
  const { win, doc, config } = ctx;
  if (!doc || !isFn(doc.addEventListener)) {
    return { reset() {} };
  }

  let lastCheckAt = 0;
  let lastPrefetchedPair = '';

  function prefetchNextWatch({ urgent = false } = {}) {
    if (!config.enabled || !config.warpWatchPrefetch || win.location?.pathname !== '/watch') return false;
    if (!urgent && (doc.hidden === true || win.navigator?.connection?.saveData === true || !isAutoplayEnabled(win, doc))) {
      return false;
    }
    const curVid = extractCurrentVideoId(win.location?.href);
    const target = findNextWatchTarget(win, doc, curVid);
    if (!target || !target.videoId) return false;
    const pairKey = `${curVid || ''}>${target.videoId}:${target.playlistId || ''}:${target.playlistIndex ?? ''}`;
    if (!urgent && pairKey === lastPrefetchedPair) return false;
    lastPrefetchedPair = pairKey;
    ctx.onWatchTargetHint?.(target.videoId);
    if (shouldPrefetchGetWatch(win, rt)) pf.getWatch(target, { urgent });
    else pf.next(target, { urgent });
    return true;
  }

  onSharedEvent(
    doc,
    'timeupdate',
    (ev) => {
      if (!config.enabled || !config.warpWatchPrefetch || win.location?.pathname !== '/watch' || rt.isVideoLoading?.()) return;
      const now = Date.now();
      if (now - lastCheckAt < AUTOPLAY_CHECK_INTERVAL_MS) return;
      lastCheckAt = now;
      if (rt.isAuthStale?.()) rt.refreshAuth?.({ force: true });
      const video = ev?.target;
      if (!video || video.tagName !== 'VIDEO' || video.paused || video.ended || (typeof video.readyState === 'number' && video.readyState < 3)) {
        return;
      }
      if (video.closest?.('#inline-preview-player')) return;
      const dur = video.duration;
      const cur = video.currentTime;
      if (!Number.isFinite(dur) || !Number.isFinite(cur) || dur < AUTOPLAY_MIN_DURATION_SECS) return;
      const remaining = dur - cur;
      if (remaining > 0 && remaining <= AUTOPLAY_PREFETCH_LEAD_SECS) {
        prefetchNextWatch({ urgent: false });
      }
    },
    { passive: true, capture: true }
  );

  onSharedEvent(
    doc,
    'keydown',
    (ev) => {
      if (!config.enabled || !config.warpWatchPrefetch) return;
      if (!ev.shiftKey || ev.ctrlKey || ev.altKey || ev.metaKey || ev.isComposing) return;
      if (ev.code !== 'KeyN' && ev.key !== 'N' && ev.key !== 'n') return;
      if (isEditableTarget(ev.target)) return;
      prefetchNextWatch({ urgent: true });
    },
    { passive: true, capture: true }
  );

  return {
    reset() {
      lastCheckAt = 0;
      lastPrefetchedPair = '';
    },
  };
}
