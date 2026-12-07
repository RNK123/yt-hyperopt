import test from 'node:test';
import assert from 'node:assert/strict';
import { installPolymerOptimizer } from '../src/core/polymer-optimizer.js';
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

  installPolymerOptimizer({ win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats() });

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
