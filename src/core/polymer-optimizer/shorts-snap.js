import { isFn, isObj, isStr, onSharedEvent } from '../dom-helpers.js';

const SHORTS_CINEMATIC_METHODS = ['initCinematicController', 'moveCinematicsToVideo'];
const SHORTS_WHEEL_EXCLUDE_SELECTOR =
  'ytd-engagement-panel-section-list-renderer, #anchored-panel, #shorts-panel-container, ytd-comments, tp-yt-paper-dialog, ytd-popup-container, .ytp-popup, [role="dialog"], [role="menu"], input, textarea, select';
const SHORTS_WHEEL_COOLDOWN_MS = 180;
const SHORTS_WHEEL_PIXEL_THRESHOLD = 40;
const SHORTS_WHEEL_ACCUM_RESET_MS = 150;
const SHORTS_SNAP_EPSILON_PX = 4;
const SHORTS_SCROLLABLE_CACHE_MS = 200;
const POLYMER_OVERLAY_TAGS = ['tp-yt-iron-dropdown', 'tp-yt-paper-dialog'];

function ssUnwrapEl(n) {
  return n && n.nodeType === 3 ? n.parentElement : n;
}

export function installDeferredShortsSnap(ctx) {
  if (!ctx || ctx.__ythoShortsSnapInstalled) return;
  const { win, doc, config } = ctx;
  if (!win?.customElements || !isFn(win.customElements.define)) return;
  ctx.__ythoShortsSnapInstalled = true;

  const boundShortsScrollers = new WeakSet();
  const initPath = win.location?.pathname;
  let shortsNavGen = 0;

  const isInFsPolishWindow = () => (ctx.fsPolishUntil || 0) > 0 && Date.now() < ctx.fsPolishUntil;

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
      const rem = (ctx.fsPolishUntil || 0) - Date.now();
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

    scheduleTimer(runAfterWindow, Math.max(0, (ctx.fsPolishUntil || 0) - Date.now()));
  }

  onSharedEvent(win, 'yt-navigate-start', () => {
    shortsNavGen += 1;
  }, { passive: true });

  function ssMarkPatched(proto) {
    if (!proto || proto.__ytHyperOptPatched) return false;
    try { Object.defineProperty(proto, '__ytHyperOptPatched', { value: true, configurable: true }); } catch {}
    return true;
  }

  function ssWrapMethod(target, method, buildWrapper) {
    if (!isObj(target)) return;
    const orig = target[method];
    if (!isFn(orig) || orig.__ytHyperOptWrapped) return;
    const wrapped = buildWrapper(orig);
    try { Object.defineProperty(wrapped, '__ytHyperOptWrapped', { value: true }); } catch {}
    try { target[method] = wrapped; } catch {}
  }

  function ssPatchPolymerTarget(ctor, applyToTarget) {
    const proto = ctor?.prototype;
    if (!ssMarkPatched(proto)) return;
    if (isObj(ctor.generatedFrom)) applyToTarget(ctor.generatedFrom);
    applyToTarget(proto);
    if (isFn(proto._registered)) {
      ssWrapMethod(proto, '_registered', (origRegistered) => function hyperAfterRegistered() {
        const res = origRegistered.apply(this, arguments);
        applyToTarget(proto);
        return res;
      });
    }
  }

  function wrapShortsScrollThrottle(instance) {
    ssWrapMethod(instance?.scrollToVideoThrottle, 'fire', (origFire) => function hyperInstantShortsScroll(index, behavior) {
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
    let el = ssUnwrapEl(node);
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

        const rawTarget = ssUnwrapEl(ev.target);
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
        if (Date.now() < (ctx.fsTransitionUntil || 0) || shortsEl.shouldUpdateItemHeight) return;
        const nearest = findNearestShortsSlide(shortsEl, scroller);
        if (nearest) snapScrollerToSlide(scroller, nearest, true);
      },
      { passive: true }
    );
  }

  function applyShortsMethods(target) {
    for (let i = 0; i < SHORTS_CINEMATIC_METHODS.length; i++) {
      ssWrapMethod(target, SHORTS_CINEMATIC_METHODS[i], (orig) => function hyperShortsNoAmbient() {
        if (config.enabled && config.disableAmbientMode) {
          return undefined;
        }
        return orig.apply(this, arguments);
      });
    }
    ssWrapMethod(target, 'created', (origCreated) => function hyperShortsCreated() {
      const res = origCreated.apply(this, arguments);
      wrapShortsScrollThrottle(this);
      return res;
    });
    ssWrapMethod(target, 'attached', (origAttached) => function hyperShortsAttached() {
      const res = origAttached.apply(this, arguments);
      attachShortsWheelSnap(this);
      return res;
    });
  }

  function rewriteSmoothScrollMethod(ctor, method) {
    const proto = ctor?.prototype;
    if (!ssMarkPatched(proto)) return;
    ssWrapMethod(proto, method, (orig) => function hyperInstantScroll(arg) {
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
    ssWrapMethod(target, 'refit', (orig) => function hyperOverlayRefit() {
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

  const ce = win.customElements;
  const hasWhenDefined = isFn(ce.whenDefined);
  const isInitialShorts = isStr(initPath) && initPath.startsWith('/shorts/');
  const patchShortsCtor = (ctor) => {
    ssPatchPolymerTarget(ctor, applyShortsMethods);
    if (doc && doc.readyState !== 'loading' && isFn(doc.querySelector)) {
      const mounted = doc.querySelector('ytd-shorts');
      if (mounted) {
        wrapShortsScrollThrottle(mounted);
        attachShortsWheelSnap(mounted);
      }
    }
  };

  const shortsEntries = [
    ['ytd-shorts', patchShortsCtor, isInitialShorts],
    ['ytd-reel-video-renderer', (ctor) => rewriteSmoothScrollMethod(ctor, 'scrollIntoView'), isInitialShorts],
    ['ytd-shorts-carousel', (ctor) => rewriteSmoothScrollMethod(ctor, 'scrollTo'), isInitialShorts],
  ];
  for (let i = 0; i < POLYMER_OVERLAY_TAGS.length; i++) {
    shortsEntries.push([POLYMER_OVERLAY_TAGS[i], (ctor) => ssPatchPolymerTarget(ctor, applyOverlayMethods), false]);
  }

  // Share installPolymerOptimizer's single self-unwrapping customElements hook when available
  // so we never stack a second ce.define wrapper when ce.whenDefined is absent.
  if (isFn(ctx.__ythoRegPolyTag)) {
    for (let i = 0; i < shortsEntries.length; i++) {
      ctx.__ythoRegPolyTag(shortsEntries[i][0], shortsEntries[i][1], shortsEntries[i][2]);
    }
    if (isFn(ce.get) && doc?.readyState !== 'loading' && isInitialShorts) {
      const mountedShorts = doc?.querySelector?.('ytd-shorts');
      if (mountedShorts) {
        wrapShortsScrollThrottle(mountedShorts);
        attachShortsWheelSnap(mountedShorts);
      }
    }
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
    if (doc?.readyState !== 'loading' && isInitialShorts) {
      const mountedShorts = doc?.querySelector?.('ytd-shorts');
      if (mountedShorts) {
        wrapShortsScrollThrottle(mountedShorts);
        attachShortsWheelSnap(mountedShorts);
      }
    }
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
