import test from 'node:test';
import assert from 'node:assert/strict';
import { installPolymerOptimizer, installDeferredFullscreen } from '../src/core/polymer-optimizer.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

test('polymer-optimizer neutralizes tp-yt-paper-ripple while leaving other elements intact', () => {
  const win = {
    customElements: {
      define() {},
    },
  };
  const config = { ...DEFAULT_CONFIG };
  const stats = createStats();

  installPolymerOptimizer({ win, config, stats });

  let rippleRan = 0;
  class PaperRipple {
    uiDownAction() { rippleRan += 1; }
    animate() { rippleRan += 1; }
  }
  let otherRan = 0;
  class OtherEl {
    animate() { otherRan += 1; }
  }

  win.customElements.define('tp-yt-paper-ripple', PaperRipple);
  win.customElements.define('ytd-video-renderer', OtherEl);

  const r = new PaperRipple();
  r.uiDownAction();
  r.animate();
  assert.equal(rippleRan, 0);
  assert.equal(stats.ripplesNeutralized, 2);

  const o = new OtherEl();
  o.animate();
  assert.equal(otherRan, 1);

  config.disableRipples = false;
  r.uiDownAction();
  assert.equal(rippleRan, 1);
});

test('polymer-optimizer snaps Shorts wheel ticks and scrollend instantly without stopping halfway', async () => {
  const registry = new Map();
  const win = {
    customElements: {
      get: (n) => registry.get(n),
      define(n, c) { registry.set(n, c); },
    },
    getComputedStyle: (el) => ({ overflowY: el._overflowY || 'visible' }),
  };
  const config = { ...DEFAULT_CONFIG };
  const stats = createStats();
  installPolymerOptimizer({ win, config, stats });

  const scrollCalls = [];
  const listeners = new Map();
  const scroller = {
    scrollTop: 16,
    getBoundingClientRect: () => ({ top: 0, height: 960 }),
    scrollTo: ({ top, behavior }) => {
      scrollCalls.push({ top, behavior });
      scroller.scrollTop = top;
    },
    addEventListener: (type, fn) => listeners.set(type, fn),
  };

  const slide0 = {
    getBoundingClientRect: () => ({ top: 16 - scroller.scrollTop, height: 928 }),
  };
  const slide1 = {
    getBoundingClientRect: () => ({ top: 944 - scroller.scrollTop, height: 928 }),
  };
  const slideMap = new Map([
    [0, slide0],
    [1, slide1],
  ]);

  class YtdShorts {
    created() {
      this.index = 0;
      this.shortsContainer = scroller;
    }
    attached() {}
    getActiveReelVideo(idx) {
      return slideMap.get(idx) || null;
    }
    querySelectorAll(sel) {
      return sel === '.reel-video-in-sequence-new' ? [slide0, slide1] : [];
    }
  }
  win.customElements.define('ytd-shorts', YtdShorts);

  const el = new YtdShorts();
  el.created();
  el.attached();

  const onWheel = listeners.get('wheel');
  const onScrollEnd = listeners.get('scrollend');
  assert.equal(typeof onWheel, 'function');
  assert.equal(typeof onScrollEnd, 'function');

  // 1. Discrete mouse wheel down -> instant jump to slide 1 centered (top = 928)
  let prevented = 0;
  onWheel({ deltaY: 100, deltaX: 0, deltaMode: 0, target: scroller, preventDefault: () => { prevented += 1; } });
  assert.equal(prevented, 1);
  assert.deepEqual(scrollCalls, [{ top: 928, behavior: 'instant' }]);

  // 2. Residual tick during 180ms cooldown -> prevented without second jump
  onWheel({ deltaY: 100, deltaX: 0, deltaMode: 0, target: scroller, preventDefault: () => { prevented += 1; } });
  assert.equal(prevented, 2);
  assert.equal(scrollCalls.length, 1);

  await new Promise((r) => setTimeout(r, 200));

  // 3. Small trackpad deltas accumulate to >= 40px before jumping
  el.index = 0;
  scroller.scrollTop = 16;
  onWheel({ deltaY: 15, deltaX: 0, deltaMode: 0, target: scroller, preventDefault: () => { prevented += 1; } });
  onWheel({ deltaY: 15, deltaX: 0, deltaMode: 0, target: scroller, preventDefault: () => { prevented += 1; } });
  assert.equal(scrollCalls.length, 1);
  onWheel({ deltaY: 15, deltaX: 0, deltaMode: 0, target: scroller, preventDefault: () => { prevented += 1; } });
  assert.equal(scrollCalls.length, 2);
  assert.deepEqual(scrollCalls[1], { top: 928, behavior: 'instant' });

  // 4. Excluded selectors, nested scrollable, ctrlKey, horizontal, sequence end, disabled
  let ignoredPrevented = 0;
  const mkEv = (overrides) => ({
    deltaY: 100,
    deltaX: 0,
    deltaMode: 0,
    target: scroller,
    preventDefault: () => { ignoredPrevented += 1; },
    ...overrides,
  });
  onWheel(mkEv({ target: { nodeType: 1, closest: (s) => (s.includes('#anchored-panel') ? {} : null) } }));
  onWheel(mkEv({ target: { nodeType: 1, closest: () => null, scrollHeight: 400, clientHeight: 200, _overflowY: 'auto', parentElement: scroller } }));
  onWheel(mkEv({ ctrlKey: true }));
  onWheel(mkEv({ deltaX: 120, deltaY: 20 }));
  await new Promise((r) => setTimeout(r, 200));
  el.index = 1;
  onWheel(mkEv({})); // sequence end (no slide 2) -> native
  config.disableHeavyTransitions = false;
  el.index = 0;
  onWheel(mkEv({}));
  assert.equal(ignoredPrevented, 0);

  // 5. scrollend halfway between slide 0 and slide 1 snaps to nearest slide, no-op when aligned
  config.disableHeavyTransitions = true;
  scroller.scrollTop = 650; // closer to slide 1 (944) than slide 0 (16)
  onScrollEnd();
  assert.equal(scrollCalls.length, 3);
  assert.deepEqual(scrollCalls[2], { top: 928, behavior: 'instant' });
  onScrollEnd(); // already aligned (<= 4px)
  assert.equal(scrollCalls.length, 3);
});

test('polymer-optimizer snaps cowCarousel Shorts on wheel without treating ytd-shorts-carousel as nested scroller', () => {
  const registry = new Map();
  const win = {
    customElements: {
      get: (n) => registry.get(n),
      define(n, c) { registry.set(n, c); },
    },
    getComputedStyle: () => ({ overflowY: 'auto' }),
  };
  installPolymerOptimizer({ win, config: { ...DEFAULT_CONFIG }, stats: createStats() });

  const listeners = new Map();
  const carouselCalls = [];
  const scroller = { addEventListener: (t, fn) => listeners.set(t, fn) };
  class YtdShorts {
    created() {
      this.index = 0;
      this.cowCarousel = true;
      this.shortsContainer = scroller;
      this.carouselScrollToIndex = (idx, beh) => carouselCalls.push({ idx, beh });
    }
    attached() {}
    getShortAtIndex(idx) { return idx >= 0 && idx <= 2 ? { id: idx } : null; }
  }
  win.customElements.define('ytd-shorts', YtdShorts);

  const el = new YtdShorts();
  el.created();
  el.attached();

  const carouselEl = {
    nodeType: 1,
    tagName: 'YTD-SHORTS-CAROUSEL',
    scrollHeight: 2000,
    clientHeight: 900,
    closest: () => null,
    parentElement: scroller,
  };
  let prevented = 0;
  listeners.get('wheel')({
    deltaY: 100,
    deltaX: 0,
    deltaMode: 0,
    target: carouselEl,
    preventDefault: () => { prevented += 1; },
  });
  assert.equal(prevented, 1);
  assert.deepEqual(carouselCalls, [{ idx: 1, beh: 'instant' }]);
});

test('polymer-optimizer skips Shorts scrollend snap during fullscreen transitions and recognizes Shorts fullscreen button', () => {
  const registry = new Map();
  const docListeners = new Map();
  const doc = {
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
  };
  const win = {
    customElements: {
      define(name, ctor) { registry.set(name, ctor); },
      get(name) { return registry.get(name); },
    },
  };

  const ctx = { win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats() };
  installPolymerOptimizer(ctx);
  installDeferredFullscreen(ctx);

  const scrollerListeners = new Map();
  const scrollToCalls = [];
  const scroller = {
    scrollTop: 16,
    addEventListener: (t, fn) => scrollerListeners.set(t, fn),
    getBoundingClientRect: () => ({ top: 0, height: 900 }),
    scrollTo: (opts) => {
      scrollToCalls.push(opts);
      scroller.scrollTop = opts.top;
    },
  };
  const slide0 = { id: '0', getBoundingClientRect: () => ({ top: 100, height: 900 }) };

  class YtdShorts {
    created() {
      this.index = 0;
      this.shouldUpdateItemHeight = false;
      this.shortsContainer = scroller;
    }
    attached() {}
    querySelectorAll() { return [slide0]; }
  }
  win.customElements.define('ytd-shorts', YtdShorts);

  const el = new YtdShorts();
  el.created();
  el.attached();

  // Clicking the Shorts fullscreen button (#fullscreen-button-shape) activates the fullscreen transition guard
  for (const fn of docListeners.get('pointerdown') || []) {
    fn({
      target: {
        closest: (sel) => (sel.includes('#fullscreen-button-shape') ? { id: 'fullscreen-button-shape' } : null),
      },
    });
  }
  scrollerListeners.get('scrollend')();
  assert.equal(scrollToCalls.length, 0, 'scrollend must not fight ytd-shorts scrollTop during fullscreen intent');

  // Also skips when ytd-shorts itself flags shouldUpdateItemHeight during fullscreen resize
  el.shouldUpdateItemHeight = true;
  for (const fn of docListeners.get('fullscreenchange') || []) fn();
  scrollerListeners.get('scrollend')();
  assert.equal(scrollToCalls.length, 0, 'scrollend must not fight ytd-shorts during fullscreenchange');
});

test('polymer-optimizer toggles Shorts fullscreen on left double-click on player surface only', () => {
  const registry = new Map();
  const docListeners = new Map();
  let reqFsCalls = 0;
  let exitFsCalls = 0;
  const doc = {
    fullscreenElement: null,
    documentElement: {
      requestFullscreen() {
        reqFsCalls += 1;
        doc.fullscreenElement = doc.documentElement;
        return Promise.resolve();
      },
    },
    exitFullscreen() {
      exitFsCalls += 1;
      doc.fullscreenElement = null;
      return Promise.resolve();
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
  };
  const win = {
    customElements: {
      define(name, ctor) { registry.set(name, ctor); },
      get(name) { return registry.get(name); },
    },
  };
  const config = { ...DEFAULT_CONFIG };
  const ctx = { win, doc, config, stats: createStats() };
  installPolymerOptimizer(ctx);
  installDeferredFullscreen(ctx);

  let slideFsClicks = 0;
  let fallbackFsClicks = 0;
  const activeSlide = {
    querySelector: (sel) =>
      sel.includes('.ytdShortsPlayerControlsFullscreenButtonShape button')
        ? { click() { slideFsClicks += 1; }, getAttribute: () => 'false' }
        : null,
  };
  const shortsEl = {
    querySelector: (sel) =>
      sel.includes('.ytdShortsPlayerControlsFullscreenButtonShape button')
        ? { click() { fallbackFsClicks += 1; }, getAttribute: () => 'false' }
        : null,
  };

  const fireDblClick = (ev) => {
    for (const fn of docListeners.get('dblclick') || []) fn(ev);
  };

  const makeTarget = ({ inShorts = true, inPlayer = true, inSlide = true, excluded = false } = {}) => ({
    closest(sel) {
      if (sel === 'ytd-shorts') return inShorts ? shortsEl : null;
      if (sel.includes('ytd-reel-video-renderer')) return inSlide ? activeSlide : null;
      if (sel.includes('ytd-shorts-player-controls')) return excluded ? { tagName: 'BUTTON' } : null;
      if (sel.includes('#shorts-player')) return inPlayer ? { id: 'shorts-player' } : null;
      return null;
    },
  });

  // 1. Left double-click on active Short player clicks active slide's fullscreen button
  let prevented = false;
  fireDblClick({ button: 0, target: makeTarget(), preventDefault() { prevented = true; } });
  assert.equal(slideFsClicks, 1);
  assert.equal(fallbackFsClicks, 0);
  assert.equal(prevented, true);

  // 2. Non-left button (right/middle) and modified clicks are ignored
  fireDblClick({ button: 2, target: makeTarget(), preventDefault() {} });
  fireDblClick({ button: 1, target: makeTarget(), preventDefault() {} });
  fireDblClick({ button: 0, ctrlKey: true, target: makeTarget(), preventDefault() {} });
  fireDblClick({ button: 0, shiftKey: true, target: makeTarget(), preventDefault() {} });
  assert.equal(slideFsClicks, 1);

  // 3. Double-clicks on buttons/controls/actions/metapanel or outside ytd-shorts (e.g. /watch) are ignored
  fireDblClick({ button: 0, target: makeTarget({ excluded: true }), preventDefault() {} });
  fireDblClick({ button: 0, target: makeTarget({ inShorts: false }), preventDefault() {} });
  fireDblClick({ button: 0, target: makeTarget({ inPlayer: false }), preventDefault() {} });
  assert.equal(slideFsClicks, 1);

  // 3b. Ensure cow-layout #player-container[role="button"] is not excluded by [role="button"] selector
  let sawPlayerContainerNotRole = false;
  fireDblClick({
    button: 0,
    target: {
      closest(sel) {
        if (sel === 'ytd-shorts') return shortsEl;
        if (sel.includes('ytd-reel-video-renderer')) return activeSlide;
        if (sel.includes('#shorts-player') && !sel.includes('ytd-shorts-player-controls')) return { id: 'shorts-player' };
        if (sel.includes('[role="button"]:not(#player-container)')) sawPlayerContainerNotRole = true;
        return null;
      },
    },
    preventDefault() {},
  });
  assert.equal(sawPlayerContainerNotRole, true);
  assert.equal(slideFsClicks, 2);

  // 4. Master switch disabled ignores double-click
  config.enabled = false;
  fireDblClick({ button: 0, target: makeTarget(), preventDefault() {} });
  assert.equal(slideFsClicks, 2);
  config.enabled = true;

  // 5. Fallback to Fullscreen API when no Shorts fullscreen button is mounted yet
  const shortsNoBtn = { querySelector: () => null };
  const noBtnTarget = {
    closest(sel) {
      if (sel === 'ytd-shorts') return shortsNoBtn;
      if (sel.includes('ytd-shorts-player-controls')) return null;
      if (sel.includes('#shorts-player')) return { id: 'shorts-player' };
      return null;
    },
  };
  fireDblClick({ button: 0, target: noBtnTarget, preventDefault() {} });
  assert.equal(reqFsCalls, 1);
  assert.equal(exitFsCalls, 0);

  // 6. Second double-click while fullscreen exits fullscreen via fallback
  fireDblClick({ button: 0, target: noBtnTarget, preventDefault() {} });
  assert.equal(exitFsCalls, 1);
});
