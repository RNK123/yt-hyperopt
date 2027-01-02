import { SEEK_KEYS, SEEK_KEY_CODES, attachFullscreenListeners, extractCurrentVideoId, isEditableTarget, isFn, isStr, onSharedEvent, runWhenDomReady } from '../dom-helpers.js';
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
  wtExtractPreviewWatchTargetFromWalk,
  wtResolveAnchorFromWalk,
  wtWalkAncestors,
} from './body-utils.js';
import { canUseSplitWatch } from './split-watch-framing.js';

const CARD_FALLBACK_SELECTOR = `${WT_VIDEO_CARD_SELECTOR}, ytd-reel-item-renderer, ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2`;
const SHORTS_HOVER_SCROLL_QUIET_MS = 260;

function isSeedlessShortsHref(href, origin) {
  const u = parseOriginUrl(href, origin || 'https://www.youtube.com');
  return Boolean(u && (u.pathname === '/shorts' || u.pathname === '/shorts/'));
}

function resolveCardAnchorFromWalk(walk) {
  if (!walk) return null;
  if (walk.cardActionBlocked) return null;
  let card = walk.card;
  if (!card && walk.usedFallback) {
    if (walk.el.closest(WT_CARD_ACTION_BLOCK_SELECTOR)) return null;
    card = walk.el.closest(CARD_FALLBACK_SELECTOR);
  }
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
  const { win, doc, config } = ctx;
  if (!doc || !isFn(doc.addEventListener)) return;

  let lastPointerDownAnchor = null;
  let lastPointerDownVid = null;
  let lastPointerDownCard = null;
  let lastNonNavDownTarget = null;
  let lastNonNavDownTs = 0;
  let shortsHoverTimer = null;
  let shortsHoverAnchor = null;
  let shortsHoverScrollQuietUntil = 0;
  let lastShortsHoverScrollY = typeof win.scrollY === 'number' ? win.scrollY : 0;

  const clearShortsHover = () => {
    if (shortsHoverTimer !== null) {
      try { (ctx.natives?.clearTimeout || clearTimeout)(shortsHoverTimer); } catch {}
      shortsHoverTimer = null;
    }
    shortsHoverAnchor = null;
  };

  const onShortsHoverScroll = () => {
    shortsHoverScrollQuietUntil = Date.now() + SHORTS_HOVER_SCROLL_QUIET_MS;
    if (typeof win.scrollY === 'number') lastShortsHoverScrollY = win.scrollY;
    clearShortsHover();
  };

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
    } else if (ev.type === 'playing' && (win.location?.pathname || '').startsWith('/shorts/')) {
      if (target.closest?.('#movie_player') && !target.closest?.('#shorts-player')) return;
      boost.markNavPlaying?.();
    }
  };
  onSharedEvent(doc, 'playing', onWatchVideoReady, { passive: true, capture: true });
  onSharedEvent(doc, 'loadeddata', onWatchVideoReady, { passive: true, capture: true });

  const beginMediaNav = (href, vid, { clearPending = false, withBoost = false, markStart = true } = {}) => {
    rt.clrNav(clearPending);
    if (clearPending && vid) rt.markShortId?.(vid);
    rt.setPend(href, vid, 2500);
    if (markStart) boost.markNavStart?.();
    if (withBoost) {
      boost.boost(2500);
      boost.wrapYt();
    }
    ctx.onWarmPlayerAssets?.();
  };

  const launchWatchNav = (href, target, confirmed, ts = Date.now()) => {
    rt.warmKnownGv?.();
    beginMediaNav(href, target.videoId, { withBoost: true, markStart: confirmed });
    rt.navW = { target, ts, confirmed };
    if (config.warpWatchPrefetch) {
      if (shouldPrefetchGetWatch(win, rt)) pf.getWatch(target, { urgent: true });
      else pf.next(target, { urgent: true });
    }
  };

  const activateBrowseNav = (browseTarget, anchorHref = null) => {
    const browseKey = getBrowseCacheKey(browseTarget.browseId, browseTarget.params);
    rt.clrNav(true);
    const isSelfRefresh = wtIsHomeOrSubsPath(browseKey, win.location?.pathname || '');
    rt.navB = browseKey ? { key: browseKey, ts: Date.now(), fromCrossRoute: !isSelfRefresh } : null;
    boost.boost?.(1500);
    boost.wrapYt?.();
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

  onSharedEvent(
    doc,
    'pointerdown',
    (ev) => {
      if (!config.enabled) return;
      const primaryUnmodified = isPrimaryUnmodifiedClick(ev);
      const walk = wtWalkAncestors(ev.target);
      const directAnchor = wtResolveAnchorFromWalk(walk, true);
      const anchor = directAnchor || (primaryUnmodified ? resolveCardAnchorFromWalk(walk) : null);
      if (!anchor) {
        const curPath = win.location?.pathname || '';
        const isPlayerControl =
          walk &&
          (walk.playerControl ||
            (walk.usedFallback &&
              walk.el.closest(
                '.ytp-progress-bar-container, .ytp-progress-bar, .ytp-fullscreen-button, #fullscreen-button-shape, .ytdShortsPlayerControlsFullscreenButtonShape, #ytho-shorts-fs-btn'
              )));
        if (
          (curPath === '/watch' || curPath.startsWith('/live/') || curPath.startsWith('/shorts/')) &&
          isPlayerControl
        ) {
          lastNonNavDownTarget = ev.target || null;
          lastNonNavDownTs = Date.now();
          rt.seekBoost(1500);
          return;
        }
        if (primaryUnmodified) {
          const previewTarget = wtExtractPreviewWatchTargetFromWalk(walk);
          if (previewTarget && previewTarget.videoId) {
            lastNonNavDownTarget = null;
            const origin = win.location?.origin || 'https://www.youtube.com';
            const href = `${origin}/watch?v=${previewTarget.videoId}`;
            lastPointerDownVid = previewTarget.videoId;
            launchWatchNav(href, previewTarget, false);
            return;
          }
          const interactiveTarget = extractBrowseTargetFromInteractive(ev.target);
          if (interactiveTarget) {
            lastNonNavDownTarget = null;
            activateBrowseNav(interactiveTarget);
            return;
          }
        }
        lastNonNavDownTarget = ev.target || null;
        lastNonNavDownTs = Date.now();
        return;
      }
      lastNonNavDownTarget = null;
      const staysInTab =
        (!anchor.target || anchor.target === '_self') && !anchor.hasAttribute?.('download');
      if (!primaryUnmodified || !staysInTab) return;

      lastPointerDownAnchor = anchor;
      lastPointerDownCard =
        walk?.card ||
        (walk?.usedFallback ? walk.el.closest(CARD_FALLBACK_SELECTOR) : null) ||
        (isFn(anchor.closest) ? anchor.closest(CARD_FALLBACK_SELECTOR) : null);
      const origin = win.location?.origin;
      const target = extractWatchTargetFromAnchor(anchor, origin);
      const sbVid = target?.videoId || rt.navVid(anchor.href);
      lastPointerDownVid = target?.videoId || sbVid || null;
      if (target) {
        launchWatchNav(anchor.href, target, false);
      } else if (isSameOriginWatchUrl(win, anchor.href) && hasLinkedCommentParam(win, anchor.href)) {
        rt.clrNav();
        rt.setPend(anchor.href, sbVid, 2500);
      } else {
        const shortsTarget = extractShortsTargetFromAnchor(anchor, win.location?.origin);
        if (shortsTarget) {
          clearShortsHover();
          beginMediaNav(anchor.href, shortsTarget.videoId, { clearPending: true, withBoost: true, markStart: false });
          rt.navS = {
            videoId: shortsTarget.videoId,
            sequenceParams: shortsTarget.sequenceParams || null,
            ts: Date.now(),
          };
          if (config.warpWatchPrefetch) pf.shorts(shortsTarget, null, { urgent: true });
        } else if (isSeedlessShortsHref(anchor.href, win.location?.origin)) {
          clearShortsHover();
          beginMediaNav(anchor.href, null, { clearPending: true, withBoost: true, markStart: false });
          rt.abortHover?.(null, { includeUrgent: true });
          if (config.warpWatchPrefetch) rt.pfShortsSeq?.({ urgent: true });
        } else {
          const browseTarget = extractBrowseTargetFromAnchor(anchor, win.location?.origin);
          if (browseTarget) activateBrowseNav(browseTarget, anchor.href);
        }
      }
    },
    { passive: true, capture: true }
  );

  doc.addEventListener(
    'pointercancel',
    () => {
      clearShortsHover();
      lastPointerDownAnchor = null;
      lastPointerDownVid = null;
      lastPointerDownCard = null;
      if (!rt.navW || !rt.navW.confirmed) {
        rt.navW = null;
        rt.setPend(null);
        rt.abortHover?.(null, { includeUrgent: true });
      }
    },
    { passive: true, capture: true }
  );

  doc.addEventListener(
    'pointerup',
    (ev) => {
      clearShortsHover();
      if (!lastPointerDownAnchor) return;
      const rawTarget = ev.target;
      if (
        rawTarget === lastPointerDownAnchor ||
        (rawTarget && isFn(lastPointerDownAnchor.contains) && lastPointerDownAnchor.contains(rawTarget))
      ) {
        lastPointerDownAnchor = null;
        lastPointerDownVid = null;
        lastPointerDownCard = null;
        return;
      }
      const walk = wtWalkAncestors(rawTarget);
      const upAnchor = wtResolveAnchorFromWalk(walk, true) || resolveCardAnchorFromWalk(walk);
      const upVid = upAnchor?.href ? rt.navVid(upAnchor.href) : null;
      const upEl = walk ? walk.el : null;
      const upCard = walk?.card || (walk?.usedFallback ? upEl.closest(CARD_FALLBACK_SELECTOR) : null);
      const sameCard = Boolean(
        lastPointerDownCard &&
          (upCard === lastPointerDownCard ||
            (upEl && isFn(lastPointerDownCard.contains) && lastPointerDownCard.contains(upEl)))
      );
      if (
        upAnchor !== lastPointerDownAnchor &&
        (!lastPointerDownVid || upVid !== lastPointerDownVid) &&
        !sameCard &&
        (!rt.navW || !rt.navW.confirmed)
      ) {
        rt.navW = null;
        rt.setPend(null);
        rt.abortHover?.(null, { includeUrgent: true });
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
        boost.markNavStart?.();
        return;
      }
      if (!isPrimaryUnmodifiedClick(ev)) return;
      if (lastNonNavDownTarget && ev.target === lastNonNavDownTarget && now - lastNonNavDownTs < 500) {
        lastNonNavDownTarget = null;
        return;
      }
      const walk = wtWalkAncestors(ev.target);
      const directAnchor = wtResolveAnchorFromWalk(walk, true);
      const anchor = directAnchor || resolveCardAnchorFromWalk(walk);
      if (anchor && ((anchor.target && anchor.target !== '_self') || anchor.hasAttribute?.('download'))) {
        return;
      }
      const origin = win.location?.origin;
      const target =
        (anchor ? extractWatchTargetFromAnchor(anchor, origin) : null) ||
        wtExtractPreviewWatchTargetFromWalk(walk);
      if (!target || !target.videoId) return;
      if (rt.navW && rt.navW.confirmed && rt.navW.target?.videoId === target.videoId && now - rt.navW.ts < 2000) {
        return;
      }
      const href = anchor?.href || `${origin || 'https://www.youtube.com'}/watch?v=${target.videoId}`;
      launchWatchNav(href, target, true, now);
    },
    { passive: true, capture: true }
  );

  let deferredInteractiveAttached = false;
  const attachDeferredInteractiveListeners = () => {
    if (deferredInteractiveAttached) return;
    deferredInteractiveAttached = true;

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
      if (['ArrowDown', 'ArrowUp', 'j', 'k', 'J', 'K'].includes(ev.key)) {
        if (ev.target?.tagName === 'INPUT' || ev.target?.tagName === 'TEXTAREA' || ev.target?.isContentEditable) return;
        if ((win.location?.pathname || '').startsWith('/shorts/')) {
          clearShortsHover();
          boost.boost(1500);
          if (config.warpWatchPrefetch) rt.pfShortsSeq?.({ lowPriority: true });
          return;
        }
      }
      if (ev.key === 'Enter') {
        const t = ev.target;
        if (t?.name === 'search_query' && isFn(t.closest) && t.closest(SEARCH_FORM_SELECTOR)) {
          if (config.warpBrowsePrefetch) pf.search(t.value);
          return;
        }
        const anchor = wtClosestAnchor(t, true);
        if (anchor && anchor.href) {
          const watchTarget = extractWatchTargetFromAnchor(anchor, win.location?.origin);
          if (watchTarget) {
            launchWatchNav(anchor.href, watchTarget, true);
            return;
          }
          const shortsTarget = extractShortsTargetFromAnchor(anchor, win.location?.origin);
          if (shortsTarget) {
            clearShortsHover();
            beginMediaNav(anchor.href, shortsTarget.videoId, { clearPending: true, withBoost: true, markStart: false });
            rt.navS = {
              videoId: shortsTarget.videoId,
              sequenceParams: shortsTarget.sequenceParams || null,
              ts: Date.now(),
              gen: rt.wGen,
            };
            if (config.warpWatchPrefetch) pf.shorts(shortsTarget, null, { urgent: true });
          } else if (isSeedlessShortsHref(anchor.href, win.location?.origin)) {
            clearShortsHover();
            beginMediaNav(anchor.href, null, { clearPending: true, withBoost: true, markStart: false });
            rt.abortHover?.(null, { includeUrgent: true });
            if (config.warpWatchPrefetch) rt.pfShortsSeq?.({ urgent: true });
          }
        }
      }
    }, { passive: true, capture: true });

    onSharedEvent(win, 'scroll', onShortsHoverScroll, { passive: true });
    onSharedEvent(win, 'wheel', onShortsHoverScroll, { passive: true });

    let pointerOverRafId = null;
    let pendingPointerTarget = null;
    const processPointerOver = () => {
      pointerOverRafId = null;
      const target = pendingPointerTarget;
      pendingPointerTarget = null;
      if (!target || !config.enabled || !config.warpWatchPrefetch) return;
      const now = Date.now();
      const curScrollY = typeof win.scrollY === 'number' ? win.scrollY : lastShortsHoverScrollY;
      if (curScrollY !== lastShortsHoverScrollY) {
        lastShortsHoverScrollY = curScrollY;
        shortsHoverScrollQuietUntil = now + SHORTS_HOVER_SCROLL_QUIET_MS;
        clearShortsHover();
        return;
      }
      if (now < shortsHoverScrollQuietUntil) return;
      const el = target && target.nodeType === 3 ? target.parentElement : target;
      let anchor = null;
      if (isFn(el?.closest)) {
        anchor = el.closest('a[href*="/shorts"]');
        if (!anchor && !el.closest('ytd-reel-item-renderer, ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2')) {
          const host = el.getRootNode?.()?.host;
          if (!host || (isFn(host.closest) && !host.closest('ytd-reel-item-renderer, ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2'))) {
            return;
          }
        }
      }
      if (!anchor || !anchor.href) {
        anchor = wtClosestAnchor(target, true);
        if (!anchor || !anchor.href) {
          const walk = wtWalkAncestors(target);
          anchor = wtResolveAnchorFromWalk(walk, true) || resolveCardAnchorFromWalk(walk);
        }
      }
      if (!anchor || !anchor.href) return;
      if (anchor === shortsHoverAnchor) return;
      const rawHref = anchor.href;
      if (!isStr(rawHref) || rawHref.indexOf('/shorts') === -1) return;
      const origin = win.location?.origin;
      const isSeedless = isSeedlessShortsHref(rawHref, origin);
      const shortsTarget = isSeedless ? null : extractShortsTargetFromAnchor(anchor, origin);
      if (!isSeedless && !shortsTarget) return;
      clearShortsHover();
      shortsHoverAnchor = anchor;
      const st = ctx.natives?.setTimeout || setTimeout;
      shortsHoverTimer = st(() => {
        shortsHoverTimer = null;
        if (!config.enabled || !config.warpWatchPrefetch) return;
        const curScrollY = typeof win.scrollY === 'number' ? win.scrollY : lastShortsHoverScrollY;
        if (Date.now() < shortsHoverScrollQuietUntil || curScrollY !== lastShortsHoverScrollY) {
          shortsHoverAnchor = null;
          return;
        }
        if (isSeedless) rt.pfShortsSeq?.({ lowPriority: true });
        else if (shortsTarget) pf.shorts(shortsTarget, null, { lowPriority: true });
      }, 100);
    };

    onSharedEvent(
      doc,
      'pointerover',
      (ev) => {
        if (!config.enabled || !config.warpWatchPrefetch || ev.pointerType === 'touch' || ev.buttons) return;
        pendingPointerTarget = ev.target;
        const raf = win.requestAnimationFrame;
        if (isFn(raf)) {
          if (pointerOverRafId === null) {
            pointerOverRafId = raf(processPointerOver);
          }
        } else {
          processPointerOver();
        }
      },
      { passive: true, capture: true }
    );

    onSharedEvent(
      doc,
      'pointerout',
      (ev) => {
        if (!shortsHoverAnchor) return;
        const rel = ev?.relatedTarget;
        if (rel && isFn(shortsHoverAnchor.contains) && shortsHoverAnchor.contains(rel)) return;
        clearShortsHover();
      },
      { passive: true, capture: true }
    );

    onSharedEvent(win, 'yt-navigate-start', () => {
      clearShortsHover();
      if (typeof win.scrollY === 'number') lastShortsHoverScrollY = win.scrollY;
    }, { passive: true });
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
  if (!doc || !isFn(doc.addEventListener)) return;

  onSharedEvent(
    doc,
    'keydown',
    (ev) => {
      if (!config.enabled || !config.warpWatchPrefetch) return;
      if (!ev.shiftKey || ev.ctrlKey || ev.altKey || ev.metaKey || ev.isComposing) return;
      if (ev.code !== 'KeyN' && ev.key !== 'N' && ev.key !== 'n') return;
      if (isEditableTarget(ev.target)) return;
      if (win.location?.pathname !== '/watch') return;
      const target = findNextWatchTarget(win, doc);
      if (!target || !target.videoId) return;
      if (shouldPrefetchGetWatch(win, rt)) pf.getWatch(target, { urgent: true });
      else pf.next(target, { urgent: true });
    },
    { passive: true, capture: true }
  );
}
