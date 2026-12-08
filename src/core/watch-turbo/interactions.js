import {
  SEEK_KEY_CODES,
  SEEK_KEYS,
  attachFullscreenListeners,
  onSharedEvent,
  runWhenDomReady,
} from '../dom-helpers.js';
import {
  SEARCH_FORM_SELECTOR,
  STATIONARY_HOVER_GUARD_MS,
  getBrowseCacheKey,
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
  if (!href || typeof href !== 'string') return false;
  try {
    const u = new URL(href, origin || 'https://www.youtube.com');
    return (!origin || u.origin === origin) && (u.pathname === '/shorts' || u.pathname === '/shorts/');
  } catch {
    return false;
  }
}

function closestAnchor(target) {
  if (!target || typeof target.closest !== 'function') return null;
  const direct = target.closest('a[href]');
  if (direct) return direct;
  const preview = target.closest('ytd-video-preview');
  if (preview && typeof preview.querySelector === 'function') {
    return preview.querySelector('a#media-container-link[href]') || preview.querySelector('a[href]');
  }
  const logoHost = target.closest('ytd-topbar-logo-renderer');
  if (logoHost && typeof logoHost.querySelector === 'function') {
    return logoHost.querySelector('a#logo[href], a[href="/"]');
  }
  return null;
}

function closestHoverAnchor(target) {
  const direct = closestAnchor(target);
  if (direct) return direct;
  if (!target || typeof target.closest !== 'function') return null;
  if (target.closest(HOVER_ACTION_BLOCK_SELECTOR)) return null;
  const card = target.closest(HOVER_CARD_SELECTOR);
  if (card && typeof card.querySelector === 'function') {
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
    if (hoverTimer !== null) {
      natives.clearTimeout(hoverTimer);
      hoverTimer = null;
    }
    if (hoverSecondaryTimer !== null) {
      natives.clearTimeout(hoverSecondaryTimer);
      hoverSecondaryTimer = null;
    }
    if (scrollSettleTimer !== null) {
      natives.clearTimeout(scrollSettleTimer);
      scrollSettleTimer = null;
    }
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

  if (doc && typeof doc.addEventListener === 'function') {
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
      if (p === '/watch') {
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
        if (rt.isStream()) pf.getWatch(watchTarget);
        else pf.next(watchTarget, { eager: eagerWatch });
        return true;
      }
      const shortsTarget = extractShortsTargetFromAnchor(anchor, origin);
      if (shortsTarget && config.warpWatchPrefetch) {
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
      if (win.location?.pathname === '/watch') {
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
          if (!t || typeof t.matches !== 'function') return;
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
        () => {
          if (focusTimer !== null) {
            natives.clearTimeout(focusTimer);
            focusTimer = null;
          }
        },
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
          if (inp && typeof inp.value === 'string') pf.search(inp.value);
        },
        { passive: true, capture: true }
      );

      onSharedEvent(doc, 'keydown', (ev) => {
        if (!config.enabled || ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey || ev.isComposing) return;
        if (ev.key === 'Enter') {
          const t = ev.target;
          if (t?.name === 'search_query' && typeof t.closest === 'function' && t.closest(SEARCH_FORM_SELECTOR)) {
            pf.search(t.value);
            return;
          }
          const anchor = closestAnchor(t);
          if (anchor && anchor.href) {
            const watchTarget = extractWatchTargetFromAnchor(anchor, win.location?.origin);
            if (watchTarget && config.warpWatchPrefetch) {
              rt.clrNav();
              rt.navW = { target: watchTarget, ts: Date.now(), confirmed: true };
              rt.setPend(anchor.href, watchTarget.videoId, 2500);
              rt.pauseSidebar?.();
              boost.markNavStart?.();
              ctx.onWarmPlayerAssets?.();
              ctx.onWarmMediaOrigin?.();
              ctx.onWatchTargetHint?.(watchTarget.videoId);
              if (rt.isStream()) pf.getWatch(watchTarget, { urgent: true });
              else pf.next(watchTarget, { eager: true, urgent: true });
              return;
            }
            const shortsTarget = extractShortsTargetFromAnchor(anchor, win.location?.origin);
            if (shortsTarget && config.warpWatchPrefetch) {
              rt.clrNav(true);
              rt.markShortId?.(shortsTarget.videoId);
              rt.navS = { videoId: shortsTarget.videoId, ts: Date.now() };
              rt.setPend(anchor.href, shortsTarget.videoId, 2500);
              rt.pauseSidebar?.();
              boost.markNavStart?.();
              ctx.onWarmPlayerAssets?.();
              ctx.onWarmMediaOrigin?.();
              ctx.onWatchTargetHint?.(shortsTarget.videoId);
              pf.shorts(shortsTarget, null, { urgent: true });
            }
          }
        }
      }, { passive: true, capture: true });

      doc.addEventListener(
        'scroll',
        () => {
          if (!config.enabled) return;
          armStationaryHoverGuard();
          // After scroll settles (120ms), prefetch the card resting under a stationary cursor on ANY route
          if (
            Number.isFinite(lastPointerX) &&
            Number.isFinite(lastPointerY) &&
            typeof doc.elementFromPoint === 'function'
          ) {
            scrollSettleTimer = natives.setTimeout(() => {
              scrollSettleTimer = null;
              if (!config.enabled || doc.hidden === true) return;
              if (win.location?.pathname === '/watch' && rt.isVideoLoading?.()) return;
              stationaryGuardUntil = 0;
              try {
                const under = doc.elementFromPoint(lastPointerX, lastPointerY);
                if (under) scheduleHoverForTarget(under);
              } catch {
                // Ignore elementFromPoint edge cases
              }
            }, 120);
          }
          if (viewportScrollTimer !== null) {
            natives.clearTimeout(viewportScrollTimer);
          }
          viewportScrollTimer = natives.setTimeout(() => {
            viewportScrollTimer = null;
            if (!config.enabled || doc.hidden === true) return;
            rt.onScrollSettled?.();
          }, 300);
        },
        { passive: true, capture: true }
      );

      const scheduleHoverForTarget = (targetEl) => {
        const anchor = closestHoverAnchor(targetEl);
        if (!anchor || !anchor.href) {
          if (config.warpBrowsePrefetch) {
            const interactiveTarget = extractBrowseTargetFromInteractive(targetEl);
            if (interactiveTarget) {
              const key = getBrowseCacheKey(interactiveTarget.browseId, interactiveTarget.params);
              const hoverKey = key ? `interactive:${key}` : null;
              if (hoverKey && hoverKey === lastHoverHref) return;
              clearHoverTimers();
              lastHoverHref = hoverKey;
              hoverTimer = natives.setTimeout(() => {
                hoverTimer = null;
                pf.browse(interactiveTarget);
              }, 75);
              return;
            }
          }
          clearHoverTimers();
          lastHoverHref = null;
          return;
        }
        const target = extractWatchTargetFromAnchor(anchor, win.location?.origin);
        if (target && config.warpWatchPrefetch) {
          const watchHoverKey = `w:${target.videoId}:${target.playlistId || ''}:${target.playlistIndex ?? ''}`;
          if (watchHoverKey === lastHoverHref) return;
          clearHoverTimers();
          lastHoverHref = watchHoverKey;
          rt.pauseSidebar?.();
          ctx.onWarmPlayerAssets?.();
          ctx.onWarmMediaOrigin?.();
          const watchHoverDwellMs = win.location?.pathname === '/watch' ? 15 : 30;
          if (rt.isStream()) {
            hoverTimer = natives.setTimeout(() => {
              hoverTimer = null;
              pf.getWatch(target);
            }, watchHoverDwellMs);
            hoverSecondaryTimer = natives.setTimeout(() => {
              hoverSecondaryTimer = null;
              if (lastHoverHref === watchHoverKey) {
                rt.onHoverTarget?.(target);
              }
            }, 45);
          } else {
            hoverTimer = natives.setTimeout(() => {
              hoverTimer = null;
              pf.next(target, { eager: false });
            }, watchHoverDwellMs);
            hoverSecondaryTimer = natives.setTimeout(() => {
              hoverSecondaryTimer = null;
              if (lastHoverHref === watchHoverKey) {
                pf.next(target, { eager: true });
                ctx.onAnchorHover?.(anchor);
              }
            }, 140);
          }
          return;
        }

        const shortsTarget = extractShortsTargetFromAnchor(anchor, win.location?.origin);
        if (shortsTarget && config.warpWatchPrefetch) {
          const shortsHoverKey = `s:${shortsTarget.videoId}`;
          if (shortsHoverKey === lastHoverHref) return;
          clearHoverTimers();
          lastHoverHref = shortsHoverKey;
          rt.pauseSidebar?.();
          rt.markShortId?.(shortsTarget.videoId);
          ctx.onWarmPlayerAssets?.();
          ctx.onWarmMediaOrigin?.();
          hoverTimer = natives.setTimeout(() => {
            hoverTimer = null;
            pf.shorts(shortsTarget);
          }, 15);
          return;
        }
        if (isSeedlessShortsHref(anchor.href, win.location?.origin)) {
          if (anchor.href === lastHoverHref) return;
          clearHoverTimers();
          lastHoverHref = anchor.href;
          rt.pauseSidebar?.();
          ctx.onWarmPlayerAssets?.();
          ctx.onWarmMediaOrigin?.();
          return;
        }

        if (anchor.href === lastHoverHref) return;
        clearHoverTimers();
        lastHoverHref = anchor.href;

        const browseTarget = extractBrowseTargetFromAnchor(anchor, win.location?.origin);
        if (browseTarget && config.warpBrowsePrefetch) {
          const hoverHref = anchor.href;
          rt.pauseSidebar?.();
          if (browseTarget.browseId === 'FEwhat_to_watch') {
            pf.browse(browseTarget, hoverHref);
          } else {
            hoverTimer = natives.setTimeout(() => {
              hoverTimer = null;
              pf.browse(browseTarget, hoverHref);
            }, 60);
          }
        }

        if (config.speculativePrefetch) {
          hoverSecondaryTimer = natives.setTimeout(() => {
            hoverSecondaryTimer = null;
            if (lastHoverHref === anchor.href) {
              ctx.onAnchorHover?.(anchor);
            }
          }, 180);
        }
      };

      doc.addEventListener(
        'pointermove',
        (ev) => {
          if (ev.isTrusted !== true || ev.pointerType === 'touch') return;
          const x = ev.clientX;
          const y = ev.clientY;
          if (!Number.isFinite(x) || !Number.isFinite(y)) return;
          let unlocked = false;
          if (stationaryGuardUntil !== 0) {
            if (Date.now() >= stationaryGuardUntil || hasPointerMoved(x, y)) {
              stationaryGuardUntil = 0;
              unlocked = true;
            } else if (Number.isFinite(lastPointerX) && Number.isFinite(lastPointerY)) {
              return;
            }
          }
          lastPointerX = x;
          lastPointerY = y;
          // Re-arm hover immediately if pointer moved within the same thumbnail after scrolling
          if (unlocked && config.enabled && ev.target && !lastHoverHref) {
            scheduleHoverForTarget(ev.target);
          }
        },
        { passive: true, capture: true }
      );

      doc.addEventListener(
        'pointerover',
        (ev) => {
          if (!config.enabled) return;
          if (ev.isTrusted === true && ev.pointerType !== 'touch') {
            const hasCoords = hasFinitePointerCoords(ev);
            const x = ev.clientX;
            const y = ev.clientY;
            if (stationaryGuardUntil > 0) {
              if (Date.now() >= stationaryGuardUntil) {
                stationaryGuardUntil = 0;
                if (hasCoords) {
                  lastPointerX = x;
                  lastPointerY = y;
                }
              } else if (hasCoords && hasPointerMoved(x, y)) {
                stationaryGuardUntil = 0;
                lastPointerX = x;
                lastPointerY = y;
              } else {
                if (hasCoords && (!Number.isFinite(lastPointerX) || !Number.isFinite(lastPointerY))) {
                  lastPointerX = x;
                  lastPointerY = y;
                }
                clearHoverTimers();
                lastHoverHref = null;
                return;
              }
            } else if (hasCoords) {
              lastPointerX = x;
              lastPointerY = y;
            }
          }
          scheduleHoverForTarget(ev.target);
        },
        { passive: true, capture: true }
      );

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
            rt.clrNav();
            rt.navW = { target, ts: Date.now(), confirmed: false };
            rt.setPend(anchor.href, target.videoId, 2500);
            clearHoverTimers();
            rt.pauseSidebar?.();
            boost.markNavStart?.();
            boost.boost(2500);
            boost.wrapYt();
            ctx.onWarmPlayerAssets?.();
            ctx.onWarmMediaOrigin?.();
            if (config.warpWatchPrefetch) {
              if (rt.isStream()) {
                pf.getWatch(target, { urgent: true });
              } else {
                pf.next(target, { eager: true, urgent: true });
              }
            }
          } else if (isSameOriginWatchUrl(win, anchor.href) && hasLinkedCommentParam(win, anchor.href)) {
            rt.clrNav();
            rt.setPend(anchor.href, sbVid, 2500);
            clearHoverTimers();
          } else {
            const shortsTarget = extractShortsTargetFromAnchor(anchor, win.location?.origin);
            if (shortsTarget) {
              rt.clrNav(true);
              rt.markShortId?.(shortsTarget.videoId);
              rt.navS = { videoId: shortsTarget.videoId, ts: Date.now() };
              rt.setPend(anchor.href, shortsTarget.videoId, 2500);
              clearHoverTimers();
              rt.pauseSidebar?.();
              boost.markNavStart?.();
              boost.boost(2500);
              boost.wrapYt();
              ctx.onWarmPlayerAssets?.();
              ctx.onWarmMediaOrigin?.();
              if (config.warpWatchPrefetch) {
                pf.shorts(shortsTarget, null, { urgent: true });
              }
            } else if (isSeedlessShortsHref(anchor.href, win.location?.origin)) {
              rt.clrNav(true);
              rt.setPend(anchor.href, null, 2500);
              clearHoverTimers();
              rt.pauseSidebar?.();
              rt.abortHover?.(null, { includeUrgent: true });
              boost.markNavStart?.();
              boost.boost(2500);
              boost.wrapYt();
              ctx.onWarmPlayerAssets?.();
              ctx.onWarmMediaOrigin?.();
            } else {
              const browseTarget = extractBrowseTargetFromAnchor(anchor, win.location?.origin);
              if (browseTarget) {
                activateBrowseNav(browseTarget, anchor.href);
              }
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
