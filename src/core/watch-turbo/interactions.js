import { SEEK_KEYS, SEEK_KEY_CODES, attachFullscreenListeners, clearTimer, isFn, isStr, onSharedEvent, runWhenDomReady } from '../dom-helpers.js';
import {
  SEARCH_FORM_SELECTOR,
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
  isSameOriginWatchUrl,
} from './body-utils.js';

const CARD_FALLBACK_SELECTOR =
  'yt-lockup-view-model, ytd-compact-video-renderer, ytd-rich-item-renderer, ytd-video-renderer, ytd-grid-video-renderer, ytd-playlist-panel-video-renderer, ytd-reel-item-renderer, ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2';
const CARD_ACTION_BLOCK_SELECTOR =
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

function closestCardAnchor(target) {
  const direct = closestAnchor(target);
  if (direct) return direct;
  if (!target || !isFn(target.closest)) return null;
  if (target.closest(CARD_ACTION_BLOCK_SELECTOR)) return null;
  const card = target.closest(CARD_FALLBACK_SELECTOR);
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

export function attachWatchTurboInteractions(ctx, rt, pf, boost) {
  const { win, doc, config, natives } = ctx;
  if (!doc || !isFn(doc.addEventListener)) return;

  let lastPointerDownAnchor = null;
  let lastPointerDownVid = null;

  onSharedEvent(doc, 'seeking', () => {
    if (config.enabled) rt.seekBoost(1500);
  }, { passive: true, capture: true });

  onSharedEvent(doc, 'seeked', () => {
    rt.seekUntil = 0;
  }, { passive: true, capture: true });

  onSharedEvent(doc, 'playing', (ev) => {
    const target = ev?.target;
    if (!target || target.tagName !== 'VIDEO') return;
    if (target.closest?.('#inline-preview-player')) return;
    const p = win.location?.pathname || '';
    if (p === '/watch' || p.startsWith('/live/')) {
      boost.markNavPlaying?.(true);
      rt.onPredictiveVideoPlaying?.();
    } else if (p.startsWith('/shorts/')) {
      if (target.closest?.('#movie_player')) return;
      boost.markNavPlaying?.();
      rt.onShortsPlaying?.();
    }
  }, { passive: true, capture: true });

  const prefetchAnchorTarget = (anchor, eagerWatch) => {
    const origin = win.location?.origin;
    const watchTarget = extractWatchTargetFromAnchor(anchor, origin);
    if (watchTarget && config.warpWatchPrefetch) {
      if (eagerWatch) ctx.onWarmPlayerAssets?.();
      if (rt.isStream()) pf.getWatch(watchTarget);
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
    const curPath = win.location?.pathname || '';
    const isSelfRefresh =
      (browseKey === 'FEwhat_to_watch' && (curPath === '/' || curPath === '')) ||
      (browseKey === 'FEsubscriptions' && curPath === '/feed/subscriptions');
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
      const directAnchor = closestAnchor(ev.target);
      const anchor = directAnchor || (isPrimaryUnmodifiedClick(ev) ? closestCardAnchor(ev.target) : null);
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
      const staysInTab =
        (!anchor.target || anchor.target === '_self') && !anchor.hasAttribute?.('download');
      if (!isPrimaryUnmodifiedClick(ev) || !staysInTab) return;

      lastPointerDownAnchor = anchor;
      const target = extractWatchTargetFromAnchor(anchor, win.location?.origin);
      const sbVid = target?.videoId || rt.navVid(anchor.href);
      lastPointerDownVid = target?.videoId || sbVid || null;
      if (target) {
        rt.onPredictivePointerDown?.(anchor, target);
        beginMediaNav(anchor.href, target.videoId, { withBoost: true });
        rt.navW = { target, ts: Date.now(), confirmed: false };
        if (config.warpWatchPrefetch) {
          if (rt.isStream()) pf.getWatch(target, { urgent: true });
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
      if (rt.navW && !rt.navW.confirmed) rt.navW = null;
    },
    { passive: true, capture: true }
  );

  doc.addEventListener(
    'pointerup',
    (ev) => {
      if (!lastPointerDownAnchor) return;
      const upAnchor = closestAnchor(ev.target) || closestCardAnchor(ev.target);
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
    () => {
      if (rt.navW && !rt.navW.confirmed && Date.now() - rt.navW.ts < 2000) {
        rt.navW.confirmed = true;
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
            rt.onPredictivePointerDown?.(anchor, watchTarget);
            beginMediaNav(anchor.href, watchTarget.videoId);
            rt.navW = { target: watchTarget, ts: Date.now(), confirmed: true };
            ctx.onWatchTargetHint?.(watchTarget.videoId);
            if (rt.isStream()) pf.getWatch(watchTarget, { urgent: true });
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
