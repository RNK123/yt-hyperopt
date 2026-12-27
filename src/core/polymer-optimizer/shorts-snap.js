import { isFn, isShortsPath, isStr, onSharedEvent, unwrapTextNode } from '../dom-helpers.js';
import { poDeferAfterFsPolish, poMarkPatched, poPatchPolymerTarget, poWrapMethod } from './patch-utils.js';

const SHORTS_CINEMATIC_METHODS = ['initCinematicController', 'moveCinematicsToVideo'];
const SHORTS_WHEEL_EXCLUDE_SELECTOR =
  'ytd-engagement-panel-section-list-renderer, #anchored-panel, #shorts-panel-container, ytd-comments, ytd-macro-markers-list-renderer, tp-yt-paper-dialog, ytd-popup-container, yt-sheet-view-model, yt-dialog-view-model, .ytp-popup, [role="dialog"], [role="menu"], input, textarea, select';
const SHORTS_WHEEL_COOLDOWN_MS = 180;
const SHORTS_WHEEL_PIXEL_THRESHOLD = 40;
const SHORTS_WHEEL_ACCUM_RESET_MS = 150;
const SHORTS_SNAP_EPSILON_PX = 4;
const SHORTS_SCROLLABLE_CACHE_MS = 200;
const POLYMER_OVERLAY_TAGS = ['tp-yt-iron-dropdown', 'tp-yt-paper-dialog'];
const SHORTS_NON_SCROLLABLE_TAGS = new Set([
  'VIDEO',
  'SVG',
  'PATH',
  'IMG',
  'CANVAS',
  'BUTTON',
  'A',
  'SPAN',
  'YT-ICON',
  'YT-ICON-SHAPE',
  'YT-ICON-WRAPPER',
  'YT-TOUCH-FEEDBACK-SHAPE',
  'YT-ATTRIBUTED-STRING',
  'BUTTON-VIEW-MODEL',
  'LIKE-BUTTON-VIEW-MODEL',
  'TOGGLE-BUTTON-VIEW-MODEL',
  'PIVOT-BUTTON-VIEW-MODEL',
  'YT-DECORATED-AVATAR-VIEW-MODEL',
  'YT-AVATAR-SHAPE',
  'VOLUME-CONTROLS',
  'YTD-REEL-PLAYER-OVERLAY-RENDERER',
  'YTD-REEL-PLAYER-OVERLAY-RENDERER-COW',
  'YT-REEL-PLAYER-OVERLAY-VIEW-MODEL',
  'REEL-ACTION-BAR-VIEW-MODEL',
  'YT-REEL-METAPANEL-VIEW-MODEL',
  'YT-SHORTS-VIDEO-TITLE-VIEW-MODEL',
  'SHORTS-VIDEO-TITLE-VIEW-MODEL',
  'YTD-SHORTS-PLAYER-CONTROLS',
  'DESKTOP-SHORTS-PLAYER-CONTROLS',
  'REEL-PLAYER-HEADER-RENDERER',
  'YTD-REEL-PLAYER-HEADER-RENDERER',
  'YT-SHORTS-SUGGESTED-ACTION-VIEW-MODEL',
  'YTD-REEL-VIDEO-RENDERER',
  'YTD-REEL-VIDEO-RENDERER-COW',
  'YTD-SHORTS',
  'YTD-APP',
  'YTD-PAGE-MANAGER',
]);

export function installDeferredShortsSnap(ctx) {
  if (!ctx || ctx.__ythoShortsSnapInstalled) return;
  const { win, doc, config } = ctx;
  if (!win?.customElements || !isFn(win.customElements.define)) return;
  ctx.__ythoShortsSnapInstalled = true;

  const boundShortsScrollers = new WeakSet();
  const scrollerSnapAlignStart = new WeakMap();
  const scrollerSlideMetrics = new WeakMap();
  const scrollableNodeCache = new WeakMap();
  const navResetCallbacks = new Set();
  const initPath = win.location?.pathname;
  let shortsNavGen = 0;
  let shortsResizeGen = 0;

  onSharedEvent(win, 'resize', () => {
    shortsResizeGen += 1;
  }, { passive: true });

  const getFsPolishUntil = () => ctx.fsPolishUntil || 0;
  const isInFsPolishWindow = () => getFsPolishUntil() > 0 && Date.now() < getFsPolishUntil();

  onSharedEvent(win, 'yt-navigate-start', () => {
    shortsNavGen += 1;
    for (const entry of navResetCallbacks) {
      if (entry.scroller?.isConnected === false) {
        navResetCallbacks.delete(entry);
        continue;
      }
      entry.reset();
    }
  }, { passive: true });

  function wrapShortsScrollThrottle(instance) {
    poWrapMethod(instance?.scrollToVideoThrottle, 'fire', (origFire) => function hyperInstantShortsScroll(index, behavior) {
      if (config.enabled && config.disableHeavyTransitions) {
        const jump = instance.__ythoWheelJump;
        if (
          jump &&
          behavior === undefined &&
          index === jump.fromIndex &&
          instance.index === jump.fromIndex &&
          index !== jump.targetIndex &&
          Date.now() - jump.at < 600
        ) {
          try { this?.stop?.(); } catch {}
          return undefined;
        }
        if (behavior === undefined || behavior === 'smooth') {
          return origFire.call(this, index, 'instant');
        }
      }
      return origFire.apply(this, arguments);
    });
  }

  function hasScrollableAncestor(node, boundary, now = Date.now()) {
    let el = unwrapTextNode(node);
    if (!el || el.tagName === 'VIDEO' || el.id === 'shorts-player') return false;
    const cachedStart = scrollableNodeCache.get(el);
    if (cachedStart && cachedStart.gen === shortsNavGen && now - cachedStart.at < SHORTS_SCROLLABLE_CACHE_MS) {
      return cachedStart.result;
    }
    if (isFn(el.closest) && el.closest('#shorts-player, video, .player-wrapper, .reel-video-in-sequence-new')) {
      scrollableNodeCache.set(el, { result: false, at: now, gen: shortsNavGen });
      return false;
    }
    const visited = [];
    let result = false;
    for (; el && el !== boundary; el = el.parentElement) {
      const cached = scrollableNodeCache.get(el);
      if (cached && cached.gen === shortsNavGen && now - cached.at < SHORTS_SCROLLABLE_CACHE_MS) {
        result = cached.result;
        break;
      }
      const tag = el.tagName;
      if (
        tag === 'YTD-SHORTS-CAROUSEL' ||
        el.id === 'shorts-player' ||
        el.classList?.contains?.('reel-video-in-sequence-new')
      ) {
        visited.push(el);
        result = false;
        break;
      }
      visited.push(el);
      if (SHORTS_NON_SCROLLABLE_TAGS.has(tag)) {
        continue;
      }
      const cls = el.classList;
      if (
        cls?.contains?.('reel-player-overlay-renderer') ||
        cls?.contains?.('player-wrapper') ||
        cls?.contains?.('shorts-container')
      ) {
        continue;
      }
      if ((el.scrollHeight || 0) > (el.clientHeight || 0) + 1) {
        const inlineOy = el.style?.overflowY;
        const oy = inlineOy || win.getComputedStyle?.(el)?.overflowY;
        if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
          result = true;
          break;
        }
      }
    }
    const entry = { result, at: now, gen: shortsNavGen };
    for (let i = 0; i < visited.length; i++) {
      scrollableNodeCache.set(visited[i], entry);
    }
    return result;
  }

  function getShortsSlideEl(shortsEl, index) {
    if (isFn(shortsEl?.getActiveReelVideo)) {
      const active = shortsEl.getActiveReelVideo(index);
      if (active && (shortsEl.cowCarousel || !active.id || active.id === String(index))) {
        return active;
      }
    }
    return shortsEl?.querySelector?.(`.reel-video-in-sequence-new[id="${index}"]`) || null;
  }

  function isStartAlignedSlide(scroller, slideEl) {
    if (!slideEl) return false;
    const cached = scrollerSnapAlignStart.get(slideEl);
    if (cached !== undefined) return cached;
    const raw = isFn(win.getComputedStyle) ? win.getComputedStyle(slideEl)?.scrollSnapAlign : '';
    if (!isStr(raw)) return false;
    const trimmed = raw.trim();
    if (!trimmed) return false;
    const isStart = trimmed.startsWith('start');
    scrollerSnapAlignStart.set(slideEl, isStart);
    return isStart;
  }

  function computeSnapTop(scroller, slideEl, preSr = null, preTr = null) {
    const sr = preSr || (isFn(scroller?.getBoundingClientRect) ? scroller.getBoundingClientRect() : null);
    const tr = preTr || (isFn(slideEl?.getBoundingClientRect) ? slideEl.getBoundingClientRect() : null);
    if (sr && tr && sr.height > 0) {
      const centerOffset =
        !isStartAlignedSlide(scroller, slideEl) && tr.height > 0 && tr.height < sr.height
          ? (sr.height - tr.height) / 2
          : 0;
      return Math.max(0, Math.round((scroller.scrollTop || 0) + (tr.top - sr.top) - centerOffset));
    }
    return null;
  }

  function scrollScrollerInstant(scroller, top) {
    if (isFn(scroller.scrollTo)) {
      scroller.scrollTo({ top, behavior: 'instant' });
    } else {
      scroller.scrollTop = top;
    }
  }

  function snapScrollerToSlide(scroller, slideEl, onlyIfMisaligned = false, preSr = null, preTr = null) {
    if (!scroller || !slideEl) return false;
    const nextTop = computeSnapTop(scroller, slideEl, preSr, preTr);
    if (nextTop !== null) {
      if (onlyIfMisaligned && Math.abs(nextTop - (scroller.scrollTop || 0)) <= SHORTS_SNAP_EPSILON_PX) {
        return false;
      }
      scrollScrollerInstant(scroller, nextTop);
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
    const cachedMetrics = scrollerSlideMetrics.get(scroller);
    if (cachedMetrics && cachedMetrics.gen === shortsResizeGen && cachedMetrics.step > 0) {
      const estIdx = Math.max(0, Math.round((scroller.scrollTop || 0) / cachedMetrics.step));
      const estSlide = getShortsSlideEl(shortsEl, estIdx);
      if (estSlide && isFn(estSlide.getBoundingClientRect)) {
        const sr = scroller.getBoundingClientRect();
        if (sr.height > 0) {
          const tr = estSlide.getBoundingClientRect();
          if (tr.height > 0 && Math.abs(tr.top + tr.height / 2 - (sr.top + sr.height / 2)) < sr.height * 0.45) {
            scrollerSlideMetrics.set(scroller, { gen: shortsResizeGen, srHeight: sr.height, step: tr.height });
            return { slide: estSlide, sr, tr };
          }
        }
      }
    }
    const sr = scroller.getBoundingClientRect();
    if (sr.height <= 0) return null;
    const mid = sr.top + sr.height / 2;
    let best = null;
    let bestRect = null;
    let bestDist = Infinity;

    const consider = (el) => {
      if (!el || !isFn(el.getBoundingClientRect)) return;
      const tr = el.getBoundingClientRect();
      if (tr.height <= 0) return;
      const dist = Math.abs(tr.top + tr.height / 2 - mid);
      if (dist < bestDist) {
        bestDist = dist;
        best = el;
        bestRect = tr;
      }
    };

    const rawIdx = Number(shortsEl?.index);
    if (Number.isInteger(rawIdx) && rawIdx >= 0) {
      const curSlide = getShortsSlideEl(shortsEl, rawIdx);
      if (curSlide) {
        consider(curSlide);
        if (best && bestDist < sr.height * 0.45) {
          scrollerSlideMetrics.set(scroller, { gen: shortsResizeGen, srHeight: sr.height, step: bestRect.height });
          return { slide: best, sr, tr: bestRect };
        }
        const prev = curSlide.previousElementSibling;
        if (prev?.classList?.contains?.('reel-video-in-sequence-new')) consider(prev);
        const next = curSlide.nextElementSibling;
        if (next?.classList?.contains?.('reel-video-in-sequence-new')) consider(next);
        if (best && bestDist < sr.height * 0.55) {
          return { slide: best, sr, tr: bestRect };
        }
      }
    }

    const slides = shortsEl?.querySelectorAll?.('.reel-video-in-sequence-new');
    if (!slides || slides.length === 0) return best ? { slide: best, sr, tr: bestRect } : null;
    const scanRange = (lo, hi) => {
      for (let i = lo; i <= hi; i++) consider(slides[i]);
    };
    if (Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < slides.length) {
      scanRange(Math.max(0, rawIdx - 2), Math.min(slides.length - 1, rawIdx + 2));
      return best ? { slide: best, sr, tr: bestRect } : null;
    }
    scanRange(0, Math.min(slides.length - 1, 8));
    return best ? { slide: best, sr, tr: bestRect } : null;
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
    let lastProgrammaticSnapAt = 0;
    let pendingFromIndex = null;
    let pendingTargetIndex = null;
    let pendingTargetTop = null;
    let pendingTargetAt = 0;
    let pendingNavGen = -1;
    let wheelAccum = 0;
    let lastDeltaAt = 0;

    navResetCallbacks.add({
      scroller,
      reset: () => {
        pendingFromIndex = null;
        pendingTargetIndex = null;
        pendingTargetTop = null;
        wheelAccum = 0;
      },
    });

    scroller.addEventListener(
      'wheel',
      (ev) => {
        if (!config.enabled || !config.disableHeavyTransitions) return;
        if (!ev || ev.defaultPrevented || ev.ctrlKey || ev.metaKey || ev.altKey || ev.shiftKey) return;
        const dy = Number(ev.deltaY) || 0;
        const dx = Number(ev.deltaX) || 0;
        if (dy === 0 || Math.abs(dx) > Math.abs(dy)) return;

        const rawTarget = unwrapTextNode(ev.target);
        if (rawTarget && isFn(rawTarget.closest) && rawTarget.closest(SHORTS_WHEEL_EXCLUDE_SELECTOR)) {
          return;
        }
        const now = Date.now();
        if (rawTarget && hasScrollableAncestor(rawTarget, scroller, now)) return;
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
        const rawIndex = Number.isFinite(shortsEl.index) ? shortsEl.index : 0;
        const usePending =
          pendingTargetIndex !== null &&
          pendingNavGen === shortsNavGen &&
          now - pendingTargetAt < 500 &&
          rawIndex === pendingFromIndex &&
          (pendingTargetTop === null || Math.abs((scroller.scrollTop || 0) - pendingTargetTop) <= 40);
        const baseIndex = usePending ? pendingTargetIndex : rawIndex;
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
          pendingFromIndex = rawIndex;
          pendingTargetIndex = nextIndex;
          pendingTargetTop = null;
          pendingTargetAt = now;
          pendingNavGen = shortsNavGen;
          shortsEl.__ythoWheelJump = { fromIndex: rawIndex, targetIndex: nextIndex, at: now };
          try { shortsEl.scrollToVideoThrottle?.stop?.(); } catch {}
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
        lastProgrammaticSnapAt = now;
        if (shortsEl.shouldUpdateItemHeight) {
          try {
            if (isFn(shortsEl.updateItemHeight)) shortsEl.updateItemHeight();
            shortsEl.shouldUpdateItemHeight = false;
          } catch {}
        }
        try { shortsEl.scrollToVideoThrottle?.stop?.(); } catch {}
        const targetTop = computeSnapTop(scroller, targetSlide);
        pendingFromIndex = rawIndex;
        pendingTargetIndex = nextIndex;
        pendingTargetTop = targetTop;
        pendingTargetAt = now;
        pendingNavGen = shortsNavGen;
        shortsEl.__ythoWheelJump = { fromIndex: rawIndex, targetIndex: nextIndex, at: now };
        if (targetTop !== null) {
          scrollScrollerInstant(scroller, targetTop);
        } else {
          snapScrollerToSlide(scroller, targetSlide, false);
        }
      },
      { passive: false }
    );

    scroller.addEventListener(
      'scrollend',
      () => {
        if (!config.enabled || !config.disableHeavyTransitions || shortsEl.cowCarousel) return;
        if (Date.now() - lastProgrammaticSnapAt < 120) return;
        if (Date.now() < (ctx.fsTransitionUntil || 0) || shortsEl.shouldUpdateItemHeight) return;
        const nearest = findNearestShortsSlide(shortsEl, scroller);
        if (nearest) snapScrollerToSlide(scroller, nearest.slide, true, nearest.sr, nearest.tr);
      },
      { passive: true }
    );
  }

  function applyShortsMethods(target) {
    for (let i = 0; i < SHORTS_CINEMATIC_METHODS.length; i++) {
      poWrapMethod(target, SHORTS_CINEMATIC_METHODS[i], (orig) => function hyperShortsNoAmbient() {
        if (config.enabled && config.disableAmbientMode) {
          return undefined;
        }
        return orig.apply(this, arguments);
      });
    }
    poWrapMethod(target, 'created', (origCreated) => function hyperShortsCreated() {
      const res = origCreated.apply(this, arguments);
      wrapShortsScrollThrottle(this);
      return res;
    });
    poWrapMethod(target, 'attached', (origAttached) => function hyperShortsAttached() {
      const res = origAttached.apply(this, arguments);
      attachShortsWheelSnap(this);
      return res;
    });
  }

  function rewriteSmoothScrollMethod(ctor, method) {
    const proto = ctor?.prototype;
    if (!poMarkPatched(proto)) return;
    poWrapMethod(proto, method, (orig) => function hyperInstantScroll(arg) {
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
    poWrapMethod(target, 'refit', (orig) => function hyperOverlayRefit() {
      if (!config.enabled || !config.disableHeavyTransitions) {
        return orig.apply(this, arguments);
      }
      if (!this || this.opened === false) {
        return undefined;
      }
      if (isInFsPolishWindow()) {
        const self = this;
        const args = Array.from(arguments);
        poDeferAfterFsPolish(win, getFsPolishUntil, self, '__ythoFsRefit', () => {
          if (self.opened !== false) orig.apply(self, args);
        });
        return undefined;
      }
      return orig.apply(this, arguments);
    });
  }

  const ce = win.customElements;
  const hasWhenDefined = isFn(ce.whenDefined);
  const isShortsNow = () => isShortsPath(win.location?.pathname);
  const isInitialShorts = isShortsPath(initPath) || isShortsNow();
  const bindMountedShorts = () => {
    if (!doc || doc.readyState === 'loading' || !isFn(doc.querySelector)) return;
    const mounted = doc.querySelector('ytd-shorts');
    if (mounted) {
      wrapShortsScrollThrottle(mounted);
      attachShortsWheelSnap(mounted);
    }
  };
  const patchShortsCtor = (ctor) => {
    poPatchPolymerTarget(ctor, applyShortsMethods);
    bindMountedShorts();
  };

  const shortsEntries = [
    ['ytd-shorts', patchShortsCtor, isInitialShorts],
    ['ytd-reel-video-renderer', (ctor) => rewriteSmoothScrollMethod(ctor, 'scrollIntoView'), isInitialShorts],
    ['ytd-shorts-carousel', (ctor) => rewriteSmoothScrollMethod(ctor, 'scrollTo'), isInitialShorts],
  ];
  for (let i = 0; i < POLYMER_OVERLAY_TAGS.length; i++) {
    shortsEntries.push([POLYMER_OVERLAY_TAGS[i], (ctor) => poPatchPolymerTarget(ctor, applyOverlayMethods), false]);
  }

  // Share installPolymerOptimizer's single self-unwrapping customElements hook when available
  // so we never stack a second ce.define wrapper when ce.whenDefined is absent.
  if (isFn(ctx.__ythoRegPolyTag)) {
    for (let i = 0; i < shortsEntries.length; i++) {
      ctx.__ythoRegPolyTag(shortsEntries[i][0], shortsEntries[i][1], shortsEntries[i][2]);
    }
    if (isFn(ce.get) && (isInitialShorts || isShortsNow())) bindMountedShorts();
    return;
  }

  const tagPatches = new Map();
  for (let i = 0; i < shortsEntries.length; i++) {
    tagPatches.set(shortsEntries[i][0], shortsEntries[i][1]);
  }

  if (isFn(ce.get)) {
    for (const [tag, patch] of tagPatches) {
      const existing = ce.get(tag);
      if (existing) {
        patch(existing);
        tagPatches.delete(tag);
      }
    }
    if (isInitialShorts || isShortsNow()) bindMountedShorts();
  }

  if (tagPatches.size === 0) return;

  if (hasWhenDefined) {
    for (const [tag, patch] of tagPatches) {
      try {
        ce.whenDefined(tag).then(() => {
          const ctor = ce.get?.(tag);
          if (ctor) patch(ctor);
        }, () => {});
      } catch {}
    }
    tagPatches.clear();
    return;
  }

  // Standalone fallback when called without installPolymerOptimizer and without ce.whenDefined
  const rawDefine = ce.define;
  const nativeDefine =
    isFn(rawDefine.bind)
      ? rawDefine.bind(ce)
      : (n, c, o) => (o !== undefined ? rawDefine.call(ce, n, c, o) : rawDefine.call(ce, n, c));
  const hadOwnDefine = Object.prototype.hasOwnProperty.call(ce, 'define');

  function maybeRestoreDefine() {
    if (tagPatches.size > 0 || ce.define !== hyperShortsDefine) return;
    try {
      if (hadOwnDefine) {
        ce.define = rawDefine;
      } else {
        delete ce.define;
        if (ce.define !== rawDefine) ce.define = rawDefine;
      }
    } catch {}
  }

  function hyperShortsDefine(name, ctor, options) {
    const patch = tagPatches.get(name);
    if (patch !== undefined) {
      patch(ctor);
      tagPatches.delete(name);
      maybeRestoreDefine();
    }
    return options !== undefined ? nativeDefine(name, ctor, options) : nativeDefine(name, ctor);
  }

  ce.define = hyperShortsDefine;
}
