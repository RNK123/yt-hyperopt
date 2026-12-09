import { SEEK_KEYS, SEEK_KEY_CODES, attachFullscreenListeners, clearTimer, isFn, isStr, onSharedEvent, runWhenDomReady } from '../dom-helpers.js';
import {
  SEARCH_FORM_SELECTOR,
  STATIONARY_HOVER_GUARD_MS,
  getBrowseCacheKey,
  parseOriginUrl,
} from './constants.js';
import {
  extractBrowseTargetFromAnchor,
  extractBrowseTargetFromInteractive,
  extractShortsTargetFromAnchor,
  extractWatchTargetFromAnchor,
} from './extractors.js';
import {
  hasLinkedCommentParam,
  isFastClickEligible,
  isSameOriginWatchUrl,
} from './body-utils.js';

const HOVER_CARD_SELECTOR =
  'yt-lockup-view-model, ytd-compact-video-renderer, ytd-rich-item-renderer, ytd-video-renderer, ytd-grid-video-renderer, ytd-playlist-panel-video-renderer, ytd-reel-item-renderer, ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2';
const HOVER_ACTION_BLOCK_SELECTOR =
  'button, yt-icon-button, ytd-menu-renderer, ytd-thumbnail-overlay-toggle-button-renderer, [role="button"]';

function isSeedlessShortsHref(href, origin) {
  const u = parseOriginUrl(href, origin || 'https://www.youtube.com');
  return Boolean(u && (u.pathname === '/shorts' || u.pathname === '/shorts/'));
}

function closestAnchor(target) {
  const el = target && target.nodeType === 3 ? target.parentElement : target;
  if (!el || !isFn(el.closest)) return null;
  const direct = el.closest('a[href]');
  if (direct) return direct;
  const preview = el.closest('ytd-video-preview');
  if (preview && isFn(preview.querySelector)) {
    return preview.querySelector('a#media-container-link[href]') || preview.querySelector('a[href]');
  }
  const logoHost = el.closest('ytd-topbar-logo-renderer');
  if (logoHost && isFn(logoHost.querySelector)) {
    return logoHost.querySelector('a#logo[href], a[href="/"]');
  }
  const guideHost = el.closest('ytd-guide-entry-renderer, ytd-mini-guide-entry-renderer');
  if (guideHost && isFn(guideHost.querySelector)) {
    return guideHost.querySelector('a#endpoint[href], a[href]');
  }
  return null;
}

function closestHoverAnchor(target) {
  const direct = closestAnchor(target);
  if (direct) return direct;
  if (!target || !isFn(target.closest)) return null;
  if (target.closest(HOVER_ACTION_BLOCK_SELECTOR)) return null;
  const card = target.closest(HOVER_CARD_SELECTOR);
  if (card && isFn(card.querySelector)) {
    return card.querySelector('a[href*="/watch?v="], a[href*="/shorts/"]');
  }
  return null;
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

function hasFinitePointerCoords(ev) {
  return Number.isFinite(ev.clientX) && Number.isFinite(ev.clientY);
}

export function attachWatchTurboInteractions(ctx, rt, com, pf, boost) {
  const { win, doc, config, stats, natives } = ctx;

  let lastFastClick = null;
  let lastPointerDownAnchor = null;
  let lastPointerDownVid = null;
  let hoverTimer = null;
  let hoverSecondaryTimer = null;
  let scrollSettleTimer = null;
  let viewportScrollTimer = null;
  let lastHoverHref = null;
  let lastPointerX = NaN;
  let lastPointerY = NaN;
  let stationaryGuardUntil = 0;

  function clearHoverTimers() {
    hoverTimer = clearTimer(natives, hoverTimer);
    hoverSecondaryTimer = clearTimer(natives, hoverSecondaryTimer);
    scrollSettleTimer = clearTimer(natives, scrollSettleTimer);
  }

  function armStationaryHoverGuard() {
    clearHoverTimers();
    lastHoverHref = null;
    stationaryGuardUntil = Date.now() + STATIONARY_HOVER_GUARD_MS;
  }

  function hasPointerMoved(x, y) {
    return (
      Number.isFinite(lastPointerX) &&
      Number.isFinite(lastPointerY) &&
      (Math.abs(x - lastPointerX) >= 1 || Math.abs(y - lastPointerY) >= 1)
    );
  }

  if (doc && isFn(doc.addEventListener)) {
    onSharedEvent(doc, 'seeking', () => {
      if (config.enabled) rt.seekBoost(1500);
    }, { passive: true, capture: true });

    onSharedEvent(doc, 'seeked', () => {
      rt.seekUntil = 0;
      com.flushIfReady();
    }, { passive: true, capture: true });

    onSharedEvent(doc, 'playing', (ev) => {
      const target = ev?.target;
      if (!target || target.tagName !== 'VIDEO') return;
      if (target.closest?.('#inline-preview-player')) return;
      const p = win.location?.pathname || '';
      if (p === '/watch' || p.startsWith('/live/')) {
        boost.markNavPlaying?.();
        com.onPlay();
        rt.onVideoPlaying?.();
      } else if (p.startsWith('/shorts/')) {
        if (target.closest?.('#movie_player')) return;
        boost.markNavPlaying?.();
        rt.onShortsPlaying?.();
      }
    }, { passive: true, capture: true });

    const handlePageDataEvent = (ev) => {
      const pd = ev?.detail?.pageData;
      if (pd?.response) {
        com.handlePageData(pd.response, pd.url || null, pd.endpoint?.watchEndpoint?.videoId || null);
      }
    };

    const prefetchAnchorTarget = (anchor, eagerWatch) => {
      const origin = win.location?.origin;
      const watchTarget = extractWatchTargetFromAnchor(anchor, origin);
      if (watchTarget && config.warpWatchPrefetch) {
        if (eagerWatch) ctx.onWarmPlayerAssets?.();
        if (rt.isStream()) pf.getWatch(watchTarget);
        else pf.next(watchTarget, { eager: eagerWatch });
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
      if (withBoost) clearHoverTimers();
      rt.pauseSidebar?.();
      boost.markNavStart?.();
      if (withBoost) {
        boost.boost(2500);
        boost.wrapYt();
      }
      ctx.onWarmPlayerAssets?.();
      ctx.onWarmMediaOrigin?.();
    };

    const activateBrowseNav = (browseTarget, anchorHref = null) => {
      const browseKey = getBrowseCacheKey(browseTarget.browseId, browseTarget.params);
      rt.clrNav(true);
      rt.navB = browseKey ? { key: browseKey, ts: Date.now() } : null;
      clearHoverTimers();
      rt.pauseSidebar?.();
      boost.markNavPlaying?.();
      if (config.warpBrowsePrefetch) {
        pf.browse(browseTarget, anchorHref, { urgent: true });
      }
    };

    onSharedEvent(win, 'yt-page-data-fetched', handlePageDataEvent, { passive: true });

    onSharedEvent(win, 'yt-page-data-updated', (ev) => {
      if (config.enabled) armStationaryHoverGuard();
      handlePageDataEvent(ev);
      const p = win.location?.pathname || '';
      if (p === '/watch' || p.startsWith('/live/')) {
        const activeVideo = doc?.querySelector?.('#movie_player video');
        if (activeVideo && activeVideo.readyState >= 3 && !activeVideo.paused) {
          rt.onVideoPlaying?.();
        }
      } else {
        rt.onRouteReady?.();
      }
    }, { passive: true });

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

    let interactiveAttached = false;
    const attachInteractiveListeners = () => {
      if (interactiveAttached) return;
      interactiveAttached = true;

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
            const anchor = closestAnchor(t);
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
          const anchor = closestAnchor(ev.target);
          if (!anchor || !anchor.href) return;
          prefetchAnchorTarget(anchor, true);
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
          const anchor = closestAnchor(t);
          if (anchor && anchor.href) {
            const watchTarget = extractWatchTargetFromAnchor(anchor, win.location?.origin);
            if (watchTarget && config.warpWatchPrefetch) {
              beginMediaNav(anchor.href, watchTarget.videoId);
              rt.navW = { target: watchTarget, ts: Date.now(), confirmed: true };
              ctx.onWatchTargetHint?.(watchTarget.videoId);
              if (rt.isStream()) pf.getWatch(watchTarget, { urgent: true });
              else pf.next(watchTarget, { eager: true, urgent: true });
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

      // Blind hover/scroll-settle speculative prefetching intentionally removed:
      // only confirmed user intent (pointerdown, touchstart, Enter, submit) triggers fetches.

      onSharedEvent(
        doc,
        'pointerdown',
        (ev) => {
          if (!config.enabled) return;
          if (ev.isTrusted === true && ev.pointerType !== 'touch' && hasFinitePointerCoords(ev)) {
            if (
              stationaryGuardUntil > 0 &&
              (Date.now() >= stationaryGuardUntil || hasPointerMoved(ev.clientX, ev.clientY))
            ) {
              stationaryGuardUntil = 0;
            }
            lastPointerX = ev.clientX;
            lastPointerY = ev.clientY;
          }
          const directAnchor = closestAnchor(ev.target);
          const anchor = directAnchor || (isPrimaryUnmodifiedClick(ev) ? closestHoverAnchor(ev.target) : null);
          if (!anchor) {
            if (
              ev.target?.closest?.(
                '.ytp-progress-bar-container, .ytp-progress-bar, .ytp-fullscreen-button, #fullscreen-button-shape, .ytdShortsPlayerControlsFullscreenButtonShape'
              )
            ) {
              rt.seekBoost(1500);
              return;
            }
            if (isPrimaryUnmodifiedClick(ev)) {
              const interactiveTarget = extractBrowseTargetFromInteractive(ev.target);
              if (interactiveTarget) {
                activateBrowseNav(interactiveTarget);
              }
            }
            return;
          }
          ctx.onAnchorDown?.(anchor);
          const staysInTab =
            (!anchor.target || anchor.target === '_self') && !anchor.hasAttribute?.('download');
          if (!isPrimaryUnmodifiedClick(ev) || !staysInTab) return;

          lastPointerDownAnchor = anchor;
          const target = extractWatchTargetFromAnchor(anchor, win.location?.origin);
          const sbVid = target?.videoId || rt.navVid(anchor.href);
          lastPointerDownVid = target?.videoId || sbVid || null;
          if (target) {
            beginMediaNav(anchor.href, target.videoId, { withBoost: true });
            rt.navW = { target, ts: Date.now(), confirmed: false };
            if (config.warpWatchPrefetch) {
              if (rt.isStream()) pf.getWatch(target, { urgent: true });
              else pf.next(target, { eager: true, urgent: true });
            }
          } else if (isSameOriginWatchUrl(win, anchor.href) && hasLinkedCommentParam(win, anchor.href)) {
            rt.clrNav();
            rt.setPend(anchor.href, sbVid, 2500);
            clearHoverTimers();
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

          if (directAnchor && isFastClickEligible(win, config, ev, directAnchor)) {
            if (rt.navW) rt.navW.confirmed = true;
            lastFastClick = { anchor: directAnchor, ts: Date.now() };
            stats.fastNavClicks += 1;
            directAnchor.click();
          }
        },
        { passive: true, capture: true }
      );

      doc.addEventListener(
        'pointercancel',
        () => {
          lastPointerDownAnchor = null;
          lastPointerDownVid = null;
          if (rt.navW && !rt.navW.confirmed) rt.navW = null;
        },
        { passive: true, capture: true }
      );

      doc.addEventListener(
        'pointerup',
        (ev) => {
          if (!lastPointerDownAnchor) return;
          const upAnchor = closestAnchor(ev.target) || closestHoverAnchor(ev.target);
          const upVid = upAnchor?.href ? rt.navVid(upAnchor.href) : null;
          if (
            upAnchor !== lastPointerDownAnchor &&
            (!lastPointerDownVid || upVid !== lastPointerDownVid) &&
            rt.navW &&
            !rt.navW.confirmed
          ) {
            rt.navW = null;
          }
          lastPointerDownAnchor = null;
          lastPointerDownVid = null;
        },
        { passive: true, capture: true }
      );

      doc.addEventListener(
        'click',
        (ev) => {
          if (rt.navW && !rt.navW.confirmed && Date.now() - rt.navW.ts < 2000) {
            rt.navW.confirmed = true;
          }
          if (!lastFastClick || ev.isTrusted === false) return;
          if (Date.now() - lastFastClick.ts > 600) {
            lastFastClick = null;
            return;
          }
          const anchor = closestAnchor(ev.target);
          if (anchor && anchor === lastFastClick.anchor) {
            lastFastClick = null;
            ev.preventDefault();
            ev.stopImmediatePropagation();
          }
        },
        { passive: false, capture: true }
      );
    };

    runWhenDomReady(ctx, attachInteractiveListeners);
  }

  return {
    armGuard: armStationaryHoverGuard,
    resetHover() {
      clearHoverTimers();
      lastHoverHref = null;
    },
  };
}
