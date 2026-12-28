import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installPolymerOptimizer } from '../src/core/polymer-optimizer.js';
import { installDeferredShortsSnap } from '../src/core/polymer-optimizer/shorts-snap.js';
import { installDeferredFullscreen } from '../src/core/polymer-optimizer/fullscreen.js';
import { registerColdPagePatches } from '../src/core/polymer-optimizer/cold-pages.js';
import { poPatchPolymerTarget, poWrapMethod } from '../src/core/polymer-optimizer/patch-utils.js';
import { installDomWriteDedup } from '../src/core/dom-write-dedup.js';

function createEventHub() {
  const map = new Map();
  return {
    addEventListener(type, fn) {
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      map.get(type)?.delete(fn);
    },
    emit(type, ev = {}) {
      for (const fn of map.get(type) || []) fn(ev);
    },
  };
}

test('shorts-snap: non-destructive throttle, 50ms cadence, 24px threshold, scroll-padding-top, and preserved shouldUpdateItemHeight', async () => {
  const registry = new Map();
  const winHub = createEventHub();
  const docHub = createEventHub();
  const win = {
    location: { pathname: '/shorts/abc12345678' },
    customElements: {
      define(n, c) { registry.set(n, c); },
      get(n) { return registry.get(n); },
    },
    getComputedStyle: (el) => ({
      overflowY: 'visible',
      scrollSnapAlign: el?._snapAlign || '',
      scrollPaddingTop: el?._scrollPaddingTop || '0px',
    }),
    addEventListener: winHub.addEventListener,
    removeEventListener: winHub.removeEventListener,
  };
  const doc = {
    addEventListener: docHub.addEventListener,
    removeEventListener: docHub.removeEventListener,
  };
  const ctx = { win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats() };
  installDeferredShortsSnap(ctx);

  const scrollerHub = createEventHub();
  const scrollCalls = [];
  const scroller = {
    _scrollPaddingTop: '16px',
    scrollTop: 0,
    clientHeight: 800,
    isConnected: true,
    addEventListener: scrollerHub.addEventListener,
    getBoundingClientRect: () => ({ top: 0, height: 800 }),
    scrollTo(opts) {
      scrollCalls.push(opts);
      this.scrollTop = opts.top;
    },
  };
  const makeSlide = (id, offsetTop) => ({
    id: String(id),
    _snapAlign: 'start',
    classList: { contains: (c) => c === 'reel-video-in-sequence-new' },
    getBoundingClientRect: () => ({ top: offsetTop - scroller.scrollTop, height: 634 }),
  });
  const slides = [makeSlide(0, 0), makeSlide(1, 634), makeSlide(2, 1268)];

  let updateItemHeightCalls = 0;
  let throttleStops = 0;
  const throttleFires = [];

  class YtdShorts {
    created() {
      this.index = 0;
      this.isConnected = true;
      this.shouldUpdateItemHeight = true;
      this.measuredContainerHeight = 658;
      this.shortsContainer = scroller;
      this.scrollToVideoThrottle = {
        fire(idx, beh) { throttleFires.push({ idx, beh }); },
        stop() { throttleStops += 1; },
      };
    }
    attached() {}
    updateItemHeight() { updateItemHeightCalls += 1; this.measuredContainerHeight = scroller.clientHeight; }
    getActiveReelVideo(idx) { return slides[idx] || null; }
    querySelectorAll(sel) { return sel === '.reel-video-in-sequence-new' ? slides : []; }
  }
  win.customElements.define('ytd-shorts', YtdShorts);

  const el = new YtdShorts();
  el.created();
  el.attached();

  // 1. Wheel jump aligns to 634 - 16 (scroll-padding-top) = 618, calls updateItemHeight, keeps shouldUpdateItemHeight=true, NEVER calls .stop()
  scrollerHub.emit('wheel', { deltaY: 120, deltaX: 0, deltaMode: 0, target: scroller, preventDefault() {} });
  assert.equal(updateItemHeightCalls, 1);
  assert.equal(el.shouldUpdateItemHeight, true);
  assert.equal(throttleStops, 0);
  assert.deepEqual(scrollCalls, [{ top: 618, behavior: 'instant' }]);

  // 2. scrollToVideoThrottle.fire(0) is NEVER dropped or stopped — executes with 'instant'
  el.scrollToVideoThrottle.fire(0);
  assert.deepEqual(throttleFires, [{ idx: 0, beh: 'instant' }]);
  assert.equal(throttleStops, 0);

  // 3. Immediate tick (<50ms) absorbed; after 60ms, trackpad 24px threshold + direction reversal works
  scrollerHub.emit('wheel', { deltaY: 120, deltaX: 0, deltaMode: 0, target: scroller, preventDefault() {} });
  assert.equal(scrollCalls.length, 1);

  await new Promise((r) => setTimeout(r, 60));
  el.index = 1;
  scrollerHub.emit('wheel', { deltaY: 10, deltaX: 0, deltaMode: 0, target: scroller, preventDefault() {} });
  scrollerHub.emit('wheel', { deltaY: -10, deltaX: 0, deltaMode: 0, target: scroller, preventDefault() {} }); // reversal resets accum
  scrollerHub.emit('wheel', { deltaY: 10, deltaX: 0, deltaMode: 0, target: scroller, preventDefault() {} });
  assert.equal(scrollCalls.length, 1, 'direction reversal resets accum below 24px');
  scrollerHub.emit('wheel', { deltaY: 14, deltaX: 0, deltaMode: 0, target: scroller, preventDefault() {} }); // 10 + 14 = 24 >= 24
  assert.equal(scrollCalls.length, 2);
  assert.deepEqual(scrollCalls[1], { top: 1252, behavior: 'instant' });

  // Clean up watchdog timers on nav
  winHub.emit('yt-navigate-start');
});

test('shorts-snap: watchdog heals desynced index and stuck hidden player / 0-opacity overlay (120ms & 420ms) while respecting user pause & error screen', async () => {
  const registry = new Map();
  const winHub = createEventHub();
  const docHub = createEventHub();
  const win = {
    location: { pathname: '/shorts/stuck0001' },
    customElements: {
      define(n, c) { registry.set(n, c); },
      get(n) { return registry.get(n); },
    },
    getComputedStyle: () => ({ overflowY: 'visible', scrollSnapAlign: 'start', scrollPaddingTop: '0px' }),
    addEventListener: winHub.addEventListener,
    removeEventListener: winHub.removeEventListener,
  };
  const doc = {
    addEventListener: docHub.addEventListener,
    removeEventListener: docHub.removeEventListener,
  };
  const ctx = { win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives: { setTimeout, clearTimeout } };
  installDeferredShortsSnap(ctx);

  const scrollerHub = createEventHub();
  const scroller = {
    scrollTop: 0,
    isConnected: true,
    addEventListener: scrollerHub.addEventListener,
    getBoundingClientRect: () => ({ top: 0, height: 800 }),
    scrollTo(opts) { this.scrollTop = opts.top; },
  };
  const slides = [
    { id: '0', classList: { contains: () => true }, getBoundingClientRect: () => ({ top: 0 - scroller.scrollTop, height: 800 }) },
    { id: '1', classList: { contains: () => true }, getBoundingClientRect: () => ({ top: 800 - scroller.scrollTop, height: 800 }) },
  ];

  let playVideoCalls = 0;
  let loadVideoArg = null;
  let movePlayerCalls = 0;
  let unhideCalls = 0;
  const video = { readyState: 4, paused: true };
  const player = {
    style: { visibility: 'hidden' },
    querySelector: (sel) => (sel.includes('video') ? video : null),
    playVideo() { playVideoCalls += 1; },
  };
  const overlay = { style: { opacity: '0' } };

  class YtdShorts {
    created() {
      this.index = 0;
      this.isConnected = true;
      this.playerInPosition = false;
      this.hasError = false;
      this.shortsContainer = scroller;
    }
    attached() {}
    getPlayer() { return player; }
    loadVideo(idx) { loadVideoArg = idx; this.index = idx; }
    movePlayerToVideo() { movePlayerCalls += 1; }
    unhideCurrentOverlay() { unhideCalls += 1; }
    getActiveReelVideo(idx) { return slides[idx] || null; }
    querySelector(sel) {
      if (sel.includes('experiment-overlay')) return overlay;
      if (sel.includes('shorts-player')) return player;
      return null;
    }
    querySelectorAll(sel) { return sel === '.reel-video-in-sequence-new' ? slides : []; }
  }
  win.customElements.define('ytd-shorts', YtdShorts);

  const el = new YtdShorts();
  el.created();
  el.attached();

  // Trigger wheel jump to slide 1; keep el.index desynced at 0, player hidden, overlay 0-opacity
  scrollerHub.emit('wheel', { deltaY: 120, deltaX: 0, deltaMode: 0, target: scroller, preventDefault() {} });

  // Fast check at 120ms -> reconciles index to 1 and calls YouTube recovery APIs
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(loadVideoArg, 1);
  assert.equal(el.index, 1);
  assert.ok(movePlayerCalls >= 1);
  assert.ok(unhideCalls >= 1);

  // Recovery check at 420ms -> since still hidden/0-opacity, restores visibility/opacity & nudges playVideo()
  await new Promise((r) => setTimeout(r, 310));
  assert.equal(player.style.visibility, 'visible');
  assert.equal(overlay.style.opacity, '1');
  assert.equal(playVideoCalls, 1);

  // User pause (Space) prevents forced playVideo; error screen prevents unhiding
  player.style.visibility = 'hidden';
  overlay.style.opacity = '0';
  el.hasError = true;
  docHub.emit('keydown', { key: 'ArrowDown' });
  docHub.emit('keydown', { key: ' ' });
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(player.style.visibility, 'hidden', 'must not unhide when error screen is present');
  assert.equal(playVideoCalls, 1, 'must not force play when user paused');

  winHub.emit('yt-navigate-start');
});

test('fullscreen + shorts-snap: fullscreenchange on /shorts/ clears Watch attrs, never hides Watch-flexy, and resyncs Shorts in rAF', () => {
  const registry = new Map();
  const winHub = createEventHub();
  const docHub = createEventHub();
  const rafQueue = [];
  const win = {
    location: { pathname: '/shorts/fs123456789' },
    customElements: {
      define(n, c) { registry.set(n, c); },
      get(n) { return registry.get(n); },
    },
    getComputedStyle: () => ({ scrollSnapAlign: 'start', scrollPaddingTop: '16px' }),
    requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length; },
    addEventListener: winHub.addEventListener,
    removeEventListener: winHub.removeEventListener,
  };
  const watchAttrs = new Map([['data-ytho-fs-reveal', '1']]);
  const watchHost = {
    isConnected: true,
    getAttribute: (k) => watchAttrs.get(k) ?? null,
    setAttribute: (k, v) => watchAttrs.set(k, v),
    removeAttribute: (k) => watchAttrs.delete(k),
  };

  let shortsReqFs = 0;
  let docReqFs = 0;
  let updateItemHeightCalls = 0;
  const scrollCalls = [];
  const scrollerHub = createEventHub();
  const scroller = {
    scrollTop: 40,
    isConnected: true,
    addEventListener: scrollerHub.addEventListener,
    getBoundingClientRect: () => ({ top: 0, height: 900 }),
    scrollTo(opts) { scrollCalls.push(opts); this.scrollTop = opts.top; },
  };
  const slide0 = {
    id: '0',
    classList: { contains: () => true },
    getBoundingClientRect: () => ({ top: 16 - scroller.scrollTop, height: 868 }),
  };

  class YtdShorts {
    created() {
      this.index = 0;
      this.isConnected = true;
      this.shouldUpdateItemHeight = false;
      this.shortsContainer = scroller;
    }
    attached() {}
    updateItemHeight() { updateItemHeightCalls += 1; }
    requestFullscreen() { shortsReqFs += 1; return Promise.resolve(); }
    getActiveReelVideo(idx) { return idx === 0 ? slide0 : null; }
    querySelector(sel) {
      if (sel.includes('FullscreenButtonShape')) {
        return {
          click() { throw new Error('hidden 0x0 native button must not be clicked'); },
          getAttribute: () => 'false',
          getBoundingClientRect: () => ({ width: 0, height: 0 }),
        };
      }
      return null;
    }
    querySelectorAll() { return [slide0]; }
  }

  let shortsInstance = null;
  const doc = {
    fullscreenElement: null,
    documentElement: { requestFullscreen() { docReqFs += 1; return Promise.resolve(); } },
    addEventListener: docHub.addEventListener,
    removeEventListener: docHub.removeEventListener,
    getElementById: () => null,
    querySelector: (sel) => {
      if (sel === 'ytd-watch-flexy' || sel.includes('ytd-watch-flexy')) return watchHost;
      if (sel === 'ytd-shorts') return shortsInstance;
      return null;
    },
  };

  const ctx = { win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats() };
  installDeferredShortsSnap(ctx);
  installDeferredFullscreen(ctx);

  win.customElements.define('ytd-shorts', YtdShorts);
  shortsInstance = new YtdShorts();
  shortsInstance.created();
  shortsInstance.attached();

  // Emit fullscreenchange on /shorts/
  docHub.emit('fullscreenchange');
  assert.equal(watchAttrs.has('data-ytho-fs-exiting'), false, 'must never apply Watch-flexy exit hiding on Shorts');
  assert.equal(watchAttrs.has('data-ytho-fs-reveal'), false, 'stale Watch fs-reveal attr must be cleared');
  assert.equal(shortsInstance.shouldUpdateItemHeight, true);

  while (rafQueue.length > 0) rafQueue.shift()();
  assert.ok(updateItemHeightCalls >= 1, 'updateItemHeight must run in rAF on fullscreenchange');
  assert.deepEqual(scrollCalls[0], { top: 0, behavior: 'instant' });

  // Double-click player surface skips hidden 0x0 native FS button and prefers shortsEl.requestFullscreen()
  docHub.emit('dblclick', {
    button: 0,
    target: {
      nodeType: 1,
      closest: (sel) => {
        if (sel === 'ytd-shorts') return shortsInstance;
        if (sel.startsWith('#shorts-player')) return {};
        return null;
      },
    },
    preventDefault() {},
  });
  assert.equal(shortsReqFs, 1);
  assert.equal(docReqFs, 0);

  winHub.emit('yt-navigate-start');
});

test('cold-pages: SPA Shorts navigation never defers anchoredPanel/engagementPanels and flushes deferred cinematicContainer on rapid nav', () => {
  const winHub = createEventHub();
  const docHub = createEventHub();
  const win = {
    location: { pathname: '/watch', origin: 'https://www.youtube.com' },
    addEventListener: winHub.addEventListener,
    removeEventListener: winHub.removeEventListener,
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  const doc = {
    addEventListener: docHub.addEventListener,
    removeEventListener: docHub.removeEventListener,
  };
  const patchedTags = new Map();
  const ctx = { win, doc, config: { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true } };
  registerColdPagePatches(ctx, {
    patchWatchComponent: (tag, applyProto) => patchedTags.set(tag, applyProto),
    wrapMethod: poWrapMethod,
    isColdChromeDeferActive: () => false,
    deferColdChromeSlot: () => {},
    primeColdChromeSlot: () => {},
    isColdHeroStampActive: () => false,
    promoteHeroSlot: () => {},
    runWithColdHeroBoost: (fn) => fn(),
    poPatchPolymerTarget,
    poEnsureWritableSlot: (ctrl, prop) => ctrl.stampDom?.[prop] || null,
  });

  const applyShortsProto = patchedTags.get('ytd-shorts');
  assert.equal(typeof applyShortsProto, 'function');

  const applied = [];
  const proto = {
    rendererStamperApplyChangeRecord_(prop, cid, rec) {
      applied.push({ prop, cid, rec });
    },
  };
  applyShortsProto(proto);

  // Navigate SPA /watch -> /shorts/vid1
  winHub.emit('yt-navigate-start', { detail: { url: '/shorts/vid1' } });

  const inst = Object.create(proto);
  inst.isConnected = true;
  inst.stampDom = {};

  inst.rendererStamperApplyChangeRecord_('anchoredPanel', 'ap', { v: 1 });
  inst.rendererStamperApplyChangeRecord_('engagementPanels', 'ep', { v: 2 });
  inst.rendererStamperApplyChangeRecord_('cinematicContainer', 'cc', { v: 3 });

  assert.deepEqual(applied.map((a) => a.prop), ['anchoredPanel', 'engagementPanels'], 'anchoredPanel & engagementPanels must execute immediately');

  // Rapid SPA nav to /shorts/vid2 must flush previously deferred cinematicContainer (NOT drop it)
  winHub.emit('yt-navigate-start', { detail: { url: '/shorts/vid2' } });
  assert.deepEqual(applied.map((a) => a.prop), ['anchoredPanel', 'engagementPanels', 'cinematicContainer']);
});

test('polymer-optimizer: classifyThumbContext unconditionally excludes Shorts poster thumbnails without .player-wrapper', () => {
  const registry = new Map();
  const win = {
    location: { pathname: '/shorts/abc12345678' },
    customElements: {
      define(n, c) { registry.set(n, c); },
      get(n) { return registry.get(n); },
    },
  };
  const ctx = { win, config: { ...DEFAULT_CONFIG, enabled: true, lazyThumbnails: true }, stats: createStats() };
  installPolymerOptimizer(ctx);

  class YtImage {
    connectedCallback() {}
    attached() {}
  }
  win.customElements.define('yt-image', YtImage);

  // Case 1: img inside ytd-reel-video-renderer-cow with NO .player-wrapper
  const cowHost = { tagName: 'YTD-REEL-VIDEO-RENDERER-COW', parentElement: null };
  const img1 = { tagName: 'IMG', className: '', parentElement: cowHost, setAttribute(k, v) { this[k] = v; } };
  const ytImg1 = new YtImage();
  ytImg1.parentElement = cowHost;
  ytImg1.querySelector = () => img1;
  ytImg1.connectedCallback();
  ytImg1.attached();
  assert.equal(img1.loading, undefined, 'img inside ytd-reel-video-renderer-cow must not be lazy-loaded');

  // Case 2: img with class reel-video-in-sequence-thumbnail directly under plain div
  const divParent = { tagName: 'DIV', className: '', parentElement: null };
  const img2 = {
    tagName: 'IMG',
    className: 'reel-video-in-sequence-thumbnail',
    classList: { contains: (c) => c === 'reel-video-in-sequence-thumbnail' },
    parentElement: divParent,
    setAttribute(k, v) { this[k] = v; },
  };
  const ytImg2 = new YtImage();
  ytImg2.parentElement = divParent;
  ytImg2.querySelector = () => img2;
  ytImg2.connectedCallback();
  ytImg2.attached();
  assert.equal(img2.loading, undefined, '.reel-video-in-sequence-thumbnail must not be lazy-loaded');
});

test('dom-write-dedup: Shorts scroll/slide/overlay/panel ResizeObservers are never dampened even during documentElement fullscreen', () => {
  const docHub = createEventHub();
  const winHub = createEventHub();
  const docEl = { tagName: 'HTML', contains: () => true };
  const doc = {
    documentElement: docEl,
    fullscreenElement: docEl,
    addEventListener: docHub.addEventListener,
    removeEventListener: docHub.removeEventListener,
  };

  let nativeCb = null;
  class FakeRO {
    constructor(cb) { nativeCb = cb; }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  const win = {
    ResizeObserver: FakeRO,
    addEventListener: winHub.addEventListener,
    removeEventListener: winHub.removeEventListener,
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  const stats = createStats();
  installDomWriteDedup({ win, doc, config: { ...DEFAULT_CONFIG, enabled: true, resizeLoopGuard: true }, stats });

  const targets = [
    { id: 'shorts-container', tagName: 'DIV', isConnected: true },
    { tagName: 'DIV', classList: { contains: (c) => c === 'reel-video-in-sequence-new' }, isConnected: true },
    { tagName: 'YTD-REEL-PLAYER-OVERLAY-RENDERER-COW', isConnected: true },
    { tagName: 'REEL-ACTION-BAR-VIEW-MODEL', isConnected: true },
    { id: 'anchored-panel', tagName: 'DIV', isConnected: true },
  ];

  let deliveries = 0;
  const ro = new win.ResizeObserver(() => { deliveries += 1; });
  for (const t of targets) ro.observe(t);

  for (let i = 0; i < 16; i++) {
    nativeCb([{ target: targets[i % targets.length] }]);
  }

  assert.equal(deliveries, 16, 'all 16 Shorts ResizeObserver callbacks must deliver immediately');
  assert.equal(stats.dampenedResizeLoops, 0, 'Shorts ResizeObservers must never be dampened during documentElement fullscreen');
});
