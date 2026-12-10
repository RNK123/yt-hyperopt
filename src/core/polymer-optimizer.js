import { PLAYER_EXCLUDE_SELECTOR, attachFullscreenListeners, bumpDeadline, isDocumentFullscreen, isFn, isMediaPath, isObj, isStr, onSharedEvent } from './dom-helpers.js';
import { registerWatchUiPatches } from './polymer-optimizer/watch-ui.js';

function poUnwrapEl(n) {
  return n && n.nodeType === 3 ? n.parentElement : n;
}

function dom2PoSetImgAttr(img, prop, attr, val) {
  img[prop] = val;
  if (isFn(img.getAttribute)) {
    if (img.getAttribute(attr) !== val) img.setAttribute?.(attr, val);
  } else {
    img.setAttribute?.(attr, val);
  }
}

const RIPPLE_METHODS = [
  'uiDownAction',
  'downAction',
  'simulateRipple',
  'animate',
  'addRipple',
];

const SHORTS_CINEMATIC_METHODS = [
  'initCinematicController',
  'moveCinematicsToVideo',
];

const THUMB_IMAGE_METHODS = [
  'render',
  'connectedCallback',
  'attached',
  'onDataChanged',
  'updateImage_',
  'loadImage',
  'onComponentDataChanged',
];

const THUMB_SECONDARY_SELECTOR =
  '#secondary, ytd-watch-next-secondary-results-renderer, ytd-comments, #comments';

const SHORTS_WHEEL_EXCLUDE_SELECTOR =
  'ytd-engagement-panel-section-list-renderer, #anchored-panel, #shorts-panel-container, ytd-comments, tp-yt-paper-dialog, ytd-popup-container, .ytp-popup, [role="dialog"], [role="menu"], input, textarea, select';
const SHORTS_DBLCLICK_PLAYER_SELECTOR =
  '#shorts-player, .html5-video-player, #player-container, .ytdReelVideoRendererPlayerContainer';
const SHORTS_DBLCLICK_EXCLUDE_SELECTOR =
  'button, a, input, textarea, select, label, [role="button"]:not(#player-container):not(.ytdReelVideoRendererPlayerContainer):not(#shorts-player), [role="slider"], [role="menuitem"], [contenteditable="true"], ' +
  'ytd-shorts-player-controls, desktop-shorts-player-controls, .ytdShortsPlayerControlsHost, volume-controls, ' +
  '.ytp-chrome-top, .ytp-chrome-bottom, .ytp-popup, .ytp-settings-menu, .ytp-suggested-action, ' +
  '#actions, reel-action-bar-view-model, #yt-hyperopt-fb-shorts-wrap, ' +
  '#metapanel, yt-reel-metapanel-view-model, yt-reel-channel-bar-view-model, yt-shorts-video-title-view-model, ' +
  '#progress-bar, yt-progress-bar, .ytPlayerProgressBarHost, tp-yt-paper-slider, ' +
  'ytd-engagement-panel-section-list-renderer, #anchored-panel, #shorts-panel-container, .navigation-container, .navigation-button, ' +
  'tp-yt-iron-dropdown, tp-yt-paper-dialog, yt-sheet-view-model, yt-dialog-view-model';
const SHORTS_FS_BTN_SELECTOR =
  '.ytdShortsPlayerControlsFullscreenButtonShape button, #fullscreen-button-shape button, button#fullscreen-button-shape';
const SHORTS_WHEEL_COOLDOWN_MS = 180;
const SHORTS_WHEEL_PIXEL_THRESHOLD = 40;
const SHORTS_WHEEL_ACCUM_RESET_MS = 150;
const SHORTS_SNAP_EPSILON_PX = 4;

const SHORTS_SCROLLABLE_CACHE_MS = 200;
const FS_POLISH_WINDOW_MS = 250;
const POLYMER_OVERLAY_TAGS = [
  'tp-yt-iron-dropdown',
  'tp-yt-paper-dialog',
];

export function installPolymerOptimizer(ctx) {
  const { win, doc, config, stats } = ctx;

  if (!win.customElements || !isFn(win.customElements.define)) {
    return;
  }

  const boundShortsScrollers = new WeakSet();
  let feedThumbCount = 0;
  let secondaryThumbCount = 0;
  let cachedIsMediaRoute = isMediaPath(win.location?.pathname || '');
  let fsTransitionUntil = 0;
  let fsPolishUntil = 0;
  let fsTransAttrUntil = 0;
  let fsTransAttrTimer = null;
  let shortsNavGen = 0;

  const pulseFsTransAttr = () => {
    if (!config.enabled || !config.disableHeavyTransitions) return;
    const root = doc?.documentElement;
    if (!root || !isFn(root.setAttribute)) return;
    root.setAttribute('data-ytho-fs-trans', '1');
    fsTransAttrUntil = bumpDeadline(fsTransAttrUntil, FS_POLISH_WINDOW_MS);
    if (fsTransAttrTimer !== null) return;
    const scheduleTimer = isFn(win.setTimeout) ? win.setTimeout.bind(win) : setTimeout;
    const checkClear = () => {
      fsTransAttrTimer = null;
      const rem = fsTransAttrUntil - Date.now();
      if (rem > 0) {
        fsTransAttrTimer = scheduleTimer(checkClear, rem);
        return;
      }
      root.removeAttribute?.('data-ytho-fs-trans');
    };
    fsTransAttrTimer = scheduleTimer(checkClear, FS_POLISH_WINDOW_MS);
  };

  const markFsTransition = (ms) => {
    fsTransitionUntil = bumpDeadline(fsTransitionUntil, ms);
    pulseFsTransAttr();
  };
  const onFsChange = (ms) => {
    markFsTransition(ms);
    fsPolishUntil = bumpDeadline(fsPolishUntil, FS_POLISH_WINDOW_MS);
  };
  attachFullscreenListeners(doc, config, onFsChange, markFsTransition);

  const isInFsPolishWindow = () => fsPolishUntil > 0 && Date.now() < fsPolishUntil;

  function deferAfterFsPolish(instance, slotKey, invoke) {
    let state = instance[slotKey];
    if (!state) {
      state = { pending: false, invoke: null };
      try {
        Object.defineProperty(instance, slotKey, { value: state, configurable: true, writable: true });
      } catch {
        instance[slotKey] = state;
      }
    }
    state.invoke = invoke;
    if (state.pending) return;
    state.pending = true;

    const scheduleTimer = isFn(win.setTimeout) ? win.setTimeout.bind(win) : setTimeout;
    const runAfterWindow = () => {
      const rem = fsPolishUntil - Date.now();
      if (rem > 0) {
        scheduleTimer(runAfterWindow, rem);
        return;
      }
      const raf = isFn(win.requestAnimationFrame)
        ? win.requestAnimationFrame.bind(win)
        : (cb) => scheduleTimer(cb, 0);
      raf(() => {
        state.pending = false;
        const fn = state.invoke;
        state.invoke = null;
        if (isFn(fn)) fn();
      });
    };

    scheduleTimer(runAfterWindow, Math.max(0, fsPolishUntil - Date.now()));
  }

  function toggleShortsFullscreen(shortsEl, rawTarget) {
    markFsTransition(1500);
    const slide =
      rawTarget.closest('ytd-reel-video-renderer, ytd-reel-video-renderer-cow, .reel-video-in-sequence-new') ||
      shortsEl.querySelector?.('ytd-reel-video-renderer[is-active], ytd-reel-video-renderer-cow[is-active], [is-active]');
    const fsBtn =
      slide?.querySelector?.(SHORTS_FS_BTN_SELECTOR) ||
      shortsEl.querySelector?.(SHORTS_FS_BTN_SELECTOR);
    if (fsBtn && isFn(fsBtn.click) && !fsBtn.disabled && fsBtn.getAttribute?.('aria-disabled') !== 'true') {
      fsBtn.click();
      return true;
    }
    try {
      const isFs = isDocumentFullscreen(doc);
      const fsTarget = isFs ? doc : (doc.documentElement || shortsEl);
      const fn = isFs
        ? (doc.exitFullscreen || doc.webkitExitFullscreen || doc.mozCancelFullScreen)
        : (fsTarget?.requestFullscreen || fsTarget?.webkitRequestFullscreen || fsTarget?.mozRequestFullScreen);
      if (isFn(fn)) {
        const p = fn.call(fsTarget);
        if (p && isFn(p.catch)) p.catch(() => {});
        return true;
      }
    } catch {
      // Ignore fullscreen request errors outside valid user activation
    }
    return false;
  }

  onSharedEvent(
    doc,
    'dblclick',
    (ev) => {
      if (!config.enabled || !ev || ev.defaultPrevented) return;
      if (ev.button !== 0 || ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey) return;
      const rawTarget = poUnwrapEl(ev.target);
      if (!rawTarget || !isFn(rawTarget.closest)) return;
      const shortsEl = rawTarget.closest('ytd-shorts');
      if (!shortsEl) return;
      if (!rawTarget.closest(SHORTS_DBLCLICK_PLAYER_SELECTOR)) return;
      if (rawTarget.closest(SHORTS_DBLCLICK_EXCLUDE_SELECTOR)) return;
      ev.preventDefault?.();
      toggleShortsFullscreen(shortsEl, rawTarget);
    },
    { capture: false, passive: false }
  );

  onSharedEvent(win, 'yt-navigate-start', () => {
    feedThumbCount = 0;
    secondaryThumbCount = 0;
    cachedIsMediaRoute = isMediaPath(win.location?.pathname || '');
    shortsNavGen += 1;
  }, { passive: true });
  onSharedEvent(win, 'yt-navigate-finish', () => {
    cachedIsMediaRoute = isMediaPath(win.location?.pathname || '');
  }, { passive: true });

  // Single-pass ancestor classification: 0 = feed, 1 = secondary, 2 = excluded (player)
  function classifyThumbContext(img, hostEl) {
    if (img.parentElement !== undefined || hostEl.parentElement !== undefined) {
      let el = img;
      let seenHost = el === hostEl;
      let sawPlayerWrapper = false;
      while (el) {
        if (el === hostEl) seenHost = true;
        const id = el.id;
        if (id) {
          if (id === 'movie_player' || id === 'shorts-player') return 2;
          if (id === 'secondary' || id === 'comments') return 1;
        }
        const tag = el.tagName;
        if (tag === 'YTD-WATCH-NEXT-SECONDARY-RESULTS-RENDERER' || tag === 'YTD-COMMENTS') {
          return 1;
        }
        if (
          tag === 'YTD-RICH-ITEM-RENDERER' ||
          tag === 'YTD-RICH-GRID-ROW' ||
          tag === 'YTD-RICH-GRID-RENDERER' ||
          tag === 'YTD-VIDEO-RENDERER' ||
          tag === 'YTD-WATCH-METADATA' ||
          tag === 'YTD-APP' ||
          tag === 'BODY' ||
          tag === 'HTML'
        ) {
          return 0;
        }
        if (
          sawPlayerWrapper &&
          (tag === 'YTD-REEL-VIDEO-RENDERER' || tag === 'YTD-REEL-VIDEO-RENDERER-COW')
        ) {
          return 2;
        }
        if (tag === 'DIV' || !tag) {
          const cls = el.className;
          if (isStr(cls) && cls.length > 0 && (cls.includes('player') || cls.includes('ytp-') || cls.includes('reel-video'))) {
            const cl = el.classList;
            if (cl) {
              if (
                cl.contains('html5-video-player') ||
                cl.contains('ytp-tooltip-bg') ||
                cl.contains('ytp-cued-thumbnail-overlay-image') ||
                cl.contains('reel-video-in-sequence-new')
              ) {
                return 2;
              }
              if (cl.contains('player-wrapper')) {
                sawPlayerWrapper = true;
              }
            }
          }
        }
        const next = el.parentElement;
        if (!next && !seenHost) {
          el = hostEl;
          seenHost = true;
          continue;
        }
        el = next;
      }
      return 0;
    }
    const excludeEl = isFn(img.closest) ? img : hostEl;
    if (isFn(excludeEl.closest) && excludeEl.closest(PLAYER_EXCLUDE_SELECTOR)) {
      return 2;
    }
    if (isFn(hostEl.closest) && hostEl.closest(THUMB_SECONDARY_SELECTOR)) {
      return 1;
    }
    return 0;
  }

  function applyThumbnailHints(hostEl, isAvatarHost = false) {
    if (!config.enabled || !hostEl) return false;
    if (hostEl.__ythoImgHinted) return true;
    if (hostEl.isConnected === false) return false;

    let img;
    if (hostEl.tagName === 'IMG') {
      img = hostEl;
    } else {
      img = hostEl.img || hostEl.__ythoImgEl || null;
      if (img && img.isConnected === false) {
        img = null;
        hostEl.__ythoImgEl = null;
      }
      if (!img) {
        const firstChild = hostEl.firstElementChild;
        if (firstChild && firstChild.tagName === 'IMG') {
          img = firstChild;
        } else {
          img = hostEl.querySelector?.('img') || null;
        }
        if (img) hostEl.__ythoImgEl = img;
      }
    }
    if (!img) return false;
    if (img.__ythoImgHinted) {
      hostEl.__ythoImgHinted = true;
      return true;
    }

    const ctxKind = classifyThumbContext(img, hostEl);
    img.__ythoImgHinted = true;
    hostEl.__ythoImgHinted = true;
    if (ctxKind === 2) return true;
    img.__ythoNonPlayer = true;

    if (!img.decoding || img.decoding === 'auto') {
      dom2PoSetImgAttr(img, 'decoding', 'decoding', 'async');
    }

    if (isAvatarHost) {
      if (ctxKind === 1 && !img.complete) {
        dom2PoSetImgAttr(img, 'fetchPriority', 'fetchpriority', 'low');
      }
    } else if (ctxKind === 1) {
      const idx = secondaryThumbCount++;
      if (idx >= 6) {
        if (!img.loading || img.loading === 'auto') {
          dom2PoSetImgAttr(img, 'loading', 'loading', 'lazy');
        }
        if (!img.complete) {
          dom2PoSetImgAttr(img, 'fetchPriority', 'fetchpriority', 'low');
        }
      }
    } else {
      const idx = feedThumbCount++;
      if (idx >= 8 && (!img.loading || img.loading === 'auto')) {
        dom2PoSetImgAttr(img, 'loading', 'loading', 'lazy');
      }
      if (idx < 4 && !cachedIsMediaRoute) {
        dom2PoSetImgAttr(img, 'fetchPriority', 'fetchpriority', 'high');
      } else if (idx >= 8 && !img.complete) {
        dom2PoSetImgAttr(img, 'fetchPriority', 'fetchpriority', 'low');
      }
    }
    ctx.onThumbnailImage?.(img);
    return true;
  }

  function buildImageMethodApplier(isAvatarHost) {
    return (target) => {
      for (let i = 0; i < THUMB_IMAGE_METHODS.length; i++) {
        wrapMethod(target, THUMB_IMAGE_METHODS[i], (orig) => function hyperThumbHint() {
          if (this && this.__ythoImgHinted) return orig.apply(this, arguments);
          const hinted = applyThumbnailHints(this, isAvatarHost);
          const res = orig.apply(this, arguments);
          if (!hinted) applyThumbnailHints(this, isAvatarHost);
          return res;
        });
      }
    };
  }
  const applyImageMethods = buildImageMethodApplier(false);
  const applyAvatarImageMethods = buildImageMethodApplier(true);

  function markPatched(proto) {
    if (!proto || proto.__ytHyperOptPatched) return false;
    try {
      Object.defineProperty(proto, '__ytHyperOptPatched', { value: true, configurable: true });
    } catch {
      // Ignore frozen prototype
    }
    return true;
  }

  function wrapMethod(target, method, buildWrapper) {
    if (!isObj(target)) return;
    const orig = target[method];
    if (!isFn(orig) || orig.__ytHyperOptWrapped) return;
    const wrapped = buildWrapper(orig);
    try {
      Object.defineProperty(wrapped, '__ytHyperOptWrapped', { value: true });
    } catch {
      // Ignore
    }
    try {
      target[method] = wrapped;
    } catch {
      // Ignore frozen prototype
    }
  }

  // Polymer.legacyOptimizations=true (watch.html) defers copying methods from ctor.generatedFrom onto ctor.prototype until _registered() runs on first instantiation.
  function patchPolymerTarget(ctor, applyToTarget) {
    const proto = ctor?.prototype;
    if (!markPatched(proto)) return;
    if (isObj(ctor.generatedFrom)) {
      applyToTarget(ctor.generatedFrom);
    }
    applyToTarget(proto);
    if (isFn(proto._registered)) {
      wrapMethod(proto, '_registered', (origRegistered) => function hyperAfterRegistered() {
        const res = origRegistered.apply(this, arguments);
        applyToTarget(proto);
        return res;
      });
    }
  }

  function applyRippleMethods(target) {
    for (let i = 0; i < RIPPLE_METHODS.length; i++) {
      wrapMethod(target, RIPPLE_METHODS[i], (orig) => function hyperRippleNoop() {
        if (config.enabled && config.disableRipples) {
          stats.ripplesNeutralized += 1;
          return undefined;
        }
        return orig.apply(this, arguments);
      });
    }
  }

  function wrapShortsScrollThrottle(instance) {
    wrapMethod(instance?.scrollToVideoThrottle, 'fire', (origFire) => function hyperInstantShortsScroll(index, behavior) {
      if (
        config.enabled &&
        config.disableHeavyTransitions &&
        (behavior === undefined || behavior === 'smooth')
      ) {
        return origFire.call(this, index, 'instant');
      }
      return origFire.apply(this, arguments);
    });
  }

  function hasScrollableAncestor(node, boundary) {
    let el = poUnwrapEl(node);
    if (el && isFn(el.closest) && el.closest('#shorts-player, video, .player-wrapper')) {
      return false;
    }
    for (; el && el !== boundary; el = el.parentElement) {
      const tag = el.tagName;
      if (tag === 'YTD-SHORTS-CAROUSEL') return false;
      if (
        tag === 'YTD-REEL-VIDEO-RENDERER' ||
        tag === 'YTD-REEL-VIDEO-RENDERER-COW' ||
        tag === 'YTD-SHORTS' ||
        tag === 'YTD-APP' ||
        tag === 'YTD-PAGE-MANAGER'
      ) {
        continue;
      }
      if ((el.scrollHeight || 0) > (el.clientHeight || 0) + 1) {
        const oy = win.getComputedStyle?.(el)?.overflowY;
        if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') return true;
      }
    }
    return false;
  }

  function getShortsSlideEl(shortsEl, index) {
    if (isFn(shortsEl?.getActiveReelVideo)) {
      const active = shortsEl.getActiveReelVideo(index);
      if (active) return active;
    }
    return shortsEl?.querySelector?.(`.reel-video-in-sequence-new[id="${index}"]`) || null;
  }

  function computeSnapTop(scroller, slideEl) {
    if (
      isFn(scroller?.getBoundingClientRect) &&
      isFn(slideEl?.getBoundingClientRect)
    ) {
      const sr = scroller.getBoundingClientRect();
      const tr = slideEl.getBoundingClientRect();
      if (sr.height > 0) {
        const centerOffset = tr.height > 0 && tr.height < sr.height ? (sr.height - tr.height) / 2 : 0;
        return Math.max(0, Math.round((scroller.scrollTop || 0) + (tr.top - sr.top) - centerOffset));
      }
    }
    return null;
  }

  function snapScrollerToSlide(scroller, slideEl, onlyIfMisaligned = false) {
    if (!scroller || !slideEl) return false;
    const nextTop = computeSnapTop(scroller, slideEl);
    if (nextTop !== null) {
      if (onlyIfMisaligned && Math.abs(nextTop - (scroller.scrollTop || 0)) <= SHORTS_SNAP_EPSILON_PX) {
        return false;
      }
      if (isFn(scroller.scrollTo)) {
        scroller.scrollTo({ top: nextTop, behavior: 'instant' });
      } else {
        scroller.scrollTop = nextTop;
      }
      return true;
    }
    if (!onlyIfMisaligned && isFn(slideEl.scrollIntoView)) {
      slideEl.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
      return true;
    }
    return false;
  }

  function findNearestShortsSlide(shortsEl, scroller) {
    if (!isFn(scroller?.getBoundingClientRect)) return null;
    const slides = shortsEl?.querySelectorAll?.('.reel-video-in-sequence-new');
    if (!slides || slides.length === 0) return null;
    const sr = scroller.getBoundingClientRect();
    if (sr.height <= 0) return null;
    const mid = sr.top + sr.height / 2;
    let best = null;
    let bestDist = Infinity;
    const scanRange = (lo, hi) => {
      for (let i = lo; i <= hi; i++) {
        const tr = slides[i].getBoundingClientRect();
        if (tr.height <= 0) continue;
        const dist = Math.abs(tr.top + tr.height / 2 - mid);
        if (dist < bestDist) {
          bestDist = dist;
          best = slides[i];
        }
      }
    };
    const rawIdx = Number(shortsEl?.index);
    if (slides.length > 5 && Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < slides.length) {
      scanRange(Math.max(0, rawIdx - 1), Math.min(slides.length - 1, rawIdx + 1));
      if (best && bestDist < sr.height * 0.6) return best;
    }
    scanRange(0, slides.length - 1);
    return best;
  }

  function attachShortsWheelSnap(shortsEl) {
    const scroller =
      shortsEl?.shortsContainer ||
      shortsEl?.pageScrollElement ||
      shortsEl?.querySelector?.('#shorts-container');
    if (!scroller || !isFn(scroller.addEventListener) || boundShortsScrollers.has(scroller)) {
      return;
    }
    boundShortsScrollers.add(scroller);

    let lastJumpAt = 0;
    let wheelAccum = 0;
    let lastDeltaAt = 0;
    let lastScrollableTarget = null;
    let lastScrollableAt = 0;
    let lastScrollableResult = false;
    let lastScrollableNavGen = -1;

    scroller.addEventListener(
      'wheel',
      (ev) => {
        if (!config.enabled || !config.disableHeavyTransitions) return;
        if (!ev || ev.defaultPrevented || ev.ctrlKey || ev.metaKey || ev.altKey || ev.shiftKey) return;
        const dy = Number(ev.deltaY) || 0;
        const dx = Number(ev.deltaX) || 0;
        if (dy === 0 || Math.abs(dx) > Math.abs(dy)) return;

        const rawTarget = poUnwrapEl(ev.target);
        if (rawTarget && isFn(rawTarget.closest) && rawTarget.closest(SHORTS_WHEEL_EXCLUDE_SELECTOR)) {
          return;
        }
        const now = Date.now();
        if (rawTarget) {
          let scrollable;
          if (
            rawTarget === lastScrollableTarget &&
            lastScrollableNavGen === shortsNavGen &&
            now - lastScrollableAt < SHORTS_SCROLLABLE_CACHE_MS
          ) {
            scrollable = lastScrollableResult;
          } else {
            scrollable = hasScrollableAncestor(rawTarget, scroller);
            lastScrollableTarget = rawTarget;
            lastScrollableAt = now;
            lastScrollableResult = scrollable;
            lastScrollableNavGen = shortsNavGen;
          }
          if (scrollable) return;
        }
        if (now - lastJumpAt < SHORTS_WHEEL_COOLDOWN_MS) {
          ev.preventDefault?.();
          return;
        }

        let effectiveDelta;
        if ((ev.deltaMode || 0) === 0 && Math.abs(dy) < SHORTS_WHEEL_PIXEL_THRESHOLD) {
          if (
            now - lastDeltaAt > SHORTS_WHEEL_ACCUM_RESET_MS ||
            (wheelAccum > 0 && dy < 0) ||
            (wheelAccum < 0 && dy > 0)
          ) {
            wheelAccum = 0;
          }
          wheelAccum += dy;
          lastDeltaAt = now;
          if (Math.abs(wheelAccum) < SHORTS_WHEEL_PIXEL_THRESHOLD) {
            ev.preventDefault?.();
            return;
          }
          effectiveDelta = wheelAccum;
          wheelAccum = 0;
        } else {
          wheelAccum = 0;
          lastDeltaAt = now;
          effectiveDelta = dy;
        }

        const dir = effectiveDelta > 0 ? 1 : -1;
        const baseIndex = Number.isFinite(shortsEl.index) ? shortsEl.index : 0;
        const nextIndex = baseIndex + dir;

        if (shortsEl.cowCarousel && isFn(shortsEl.carouselScrollToIndex)) {
          if (isFn(shortsEl.getShortAtIndex) && !shortsEl.getShortAtIndex(nextIndex)) {
            if (dir < 0) {
              ev.preventDefault?.();
              shortsEl.carouselScrollToIndex(baseIndex, 'instant');
            }
            return;
          }
          ev.preventDefault?.();
          lastJumpAt = now;
          shortsEl.carouselScrollToIndex(nextIndex, 'instant');
          return;
        }

        const targetSlide = getShortsSlideEl(shortsEl, nextIndex);
        if (!targetSlide) {
          if (dir < 0) {
            ev.preventDefault?.();
            const curSlide = getShortsSlideEl(shortsEl, baseIndex);
            if (curSlide) snapScrollerToSlide(scroller, curSlide, true);
          }
          return;
        }

        ev.preventDefault?.();
        lastJumpAt = now;
        snapScrollerToSlide(scroller, targetSlide, false);
      },
      { passive: false }
    );

    scroller.addEventListener(
      'scrollend',
      () => {
        if (!config.enabled || !config.disableHeavyTransitions || shortsEl.cowCarousel) return;
        if (Date.now() < fsTransitionUntil || shortsEl.shouldUpdateItemHeight) return;
        const nearest = findNearestShortsSlide(shortsEl, scroller);
        if (nearest) snapScrollerToSlide(scroller, nearest, true);
      },
      { passive: true }
    );
  }

  // Stop ytd-shorts from allocating YDZ/EEZ dual ambient <canvas> + 15fps blur loop AND force instant Shorts transitions on both <div class="reel-video-in-sequence-new"> and cowCarousel
  function applyShortsMethods(target) {
    for (let i = 0; i < SHORTS_CINEMATIC_METHODS.length; i++) {
      wrapMethod(target, SHORTS_CINEMATIC_METHODS[i], (orig) => function hyperShortsNoAmbient() {
        if (config.enabled && config.disableAmbientMode) {
          return undefined;
        }
        return orig.apply(this, arguments);
      });
    }
    wrapMethod(target, 'created', (origCreated) => function hyperShortsCreated() {
      const res = origCreated.apply(this, arguments);
      wrapShortsScrollThrottle(this);
      return res;
    });
    wrapMethod(target, 'attached', (origAttached) => function hyperShortsAttached() {
      const res = origAttached.apply(this, arguments);
      attachShortsWheelSnap(this);
      return res;
    });
  }

  function rewriteSmoothScrollMethod(ctor, method) {
    const proto = ctor?.prototype;
    if (!markPatched(proto)) return;
    wrapMethod(proto, method, (orig) => function hyperInstantScroll(arg) {
      if (
        config.enabled &&
        config.disableHeavyTransitions &&
        arg &&
        typeof arg === 'object' &&
        arg.behavior === 'smooth'
      ) {
        return orig.call(this, { ...arg, behavior: 'instant' });
      }
      return orig.apply(this, arguments);
    });
  }

  function applyOverlayMethods(target) {
    wrapMethod(target, 'refit', (orig) => function hyperOverlayRefit() {
      if (!config.enabled || !config.disableHeavyTransitions) {
        return orig.apply(this, arguments);
      }
      if (!this || this.opened === false) {
        return undefined;
      }
      if (isInFsPolishWindow()) {
        const self = this;
        const args = Array.from(arguments);
        deferAfterFsPolish(self, '__ythoFsRefit', () => {
          if (self.opened !== false) orig.apply(self, args);
        });
        return undefined;
      }
      return orig.apply(this, arguments);
    });
  }

  const initPath = win.location?.pathname;
  const isInitialShorts = isStr(initPath) && initPath.startsWith('/shorts/');
  const patchShortsCtor = (ctor) => {
    patchPolymerTarget(ctor, applyShortsMethods);
    if (doc && doc.readyState !== 'loading' && isFn(doc.querySelector)) {
      const mounted = doc.querySelector('ytd-shorts');
      if (mounted) {
        wrapShortsScrollThrottle(mounted);
        attachShortsWheelSnap(mounted);
      }
    }
  };

  const pendingTags = Object.create(null);
  pendingTags['tp-yt-paper-ripple'] = (ctor) => patchPolymerTarget(ctor, applyRippleMethods);
  pendingTags['yt-image'] = (ctor) => patchPolymerTarget(ctor, applyImageMethods);
  pendingTags['yt-thumbnail-view-model'] = (ctor) => patchPolymerTarget(ctor, applyImageMethods);

  const extraTagPatches = new Map();
  if (isInitialShorts) {
    pendingTags['ytd-shorts'] = patchShortsCtor;
    pendingTags['ytd-reel-video-renderer'] = (ctor) => rewriteSmoothScrollMethod(ctor, 'scrollIntoView');
    pendingTags['ytd-shorts-carousel'] = (ctor) => rewriteSmoothScrollMethod(ctor, 'scrollTo');
  } else {
    extraTagPatches.set('ytd-shorts', patchShortsCtor);
    extraTagPatches.set('ytd-reel-video-renderer', (ctor) => rewriteSmoothScrollMethod(ctor, 'scrollIntoView'));
    extraTagPatches.set('ytd-shorts-carousel', (ctor) => rewriteSmoothScrollMethod(ctor, 'scrollTo'));
  }
  for (const tag of ['yt-img-shadow', 'yt-avatar-shape', 'yt-decorated-avatar-view-model']) {
    extraTagPatches.set(tag, (ctor) => patchPolymerTarget(ctor, applyAvatarImageMethods));
  }
  for (let i = 0; i < POLYMER_OVERLAY_TAGS.length; i++) {
    extraTagPatches.set(POLYMER_OVERLAY_TAGS[i], (ctor) => patchPolymerTarget(ctor, applyOverlayMethods));
  }

  registerWatchUiPatches(ctx, pendingTags, {
    markPatched,
    wrapMethod,
    patchPolymerTarget,
    isInFsPolishWindow,
    deferAfterFsPolish,
    extraTagPatches,
  });
  let pendingCount = Object.keys(pendingTags).length;

  const ce = win.customElements;
  if (isFn(ce.get)) {
    const keys = Object.keys(pendingTags);
    for (let i = 0; i < keys.length; i++) {
      const tag = keys[i];
      const existing = ce.get(tag);
      if (existing) {
        pendingTags[tag](existing);
        delete pendingTags[tag];
        pendingCount -= 1;
      }
    }
    for (const [tag, patch] of extraTagPatches) {
      const existing = ce.get(tag);
      if (existing) {
        patch(existing);
        extraTagPatches.delete(tag);
      }
    }
    if (doc?.readyState !== 'loading' && win.location?.pathname?.startsWith('/shorts/')) {
      const mountedShorts = doc?.querySelector?.('ytd-shorts');
      if (mountedShorts) {
        wrapShortsScrollThrottle(mountedShorts);
        attachShortsWheelSnap(mountedShorts);
      }
    }
  }

  // Extra tags not yet defined when the define hook is removed are patched on
  // definition via whenDefined instead of keeping customElements.define hooked.
  function patchExtraTagsWhenDefined() {
    if (extraTagPatches.size === 0 || !isFn(ce.whenDefined)) return;
    for (const [tag, patch] of extraTagPatches) {
      try {
        ce.whenDefined(tag).then(() => {
          const ctor = ce.get?.(tag);
          if (ctor) patch(ctor);
        }, () => {});
      } catch {}
    }
    extraTagPatches.clear();
  }

  if (pendingCount === 0) patchExtraTagsWhenDefined();

  if (pendingCount > 0) {
    const rawDefine = ce.define;
    const nativeDefine =
      isFn(rawDefine.bind)
        ? rawDefine.bind(ce)
        : (n, c, o) => (o !== undefined ? rawDefine.call(ce, n, c, o) : rawDefine.call(ce, n, c));
    const hadOwnDefine = Object.prototype.hasOwnProperty.call(ce, 'define');

    function maybeRestoreDefine() {
      if (pendingCount > 0 || ce.define !== hyperDefine) return;
      try {
        if (hadOwnDefine) {
          ce.define = rawDefine;
        } else {
          delete ce.define;
          if (ce.define !== rawDefine) {
            ce.define = rawDefine;
          }
        }
      } catch {
        // Ignore read-only define property
      }
      patchExtraTagsWhenDefined();
    }

    function hyperDefine(name, ctor, options) {
      const patch = pendingTags[name];
      if (patch !== undefined) {
        patch(ctor);
        delete pendingTags[name];
        pendingCount -= 1;
        maybeRestoreDefine();
      } else if (extraTagPatches.has(name)) {
        const extraPatch = extraTagPatches.get(name);
        extraTagPatches.delete(name);
        extraPatch(ctor);
      }
      return options !== undefined ? nativeDefine(name, ctor, options) : nativeDefine(name, ctor);
    }

    ce.define = hyperDefine;
  }
}
