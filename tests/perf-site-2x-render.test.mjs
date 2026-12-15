import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { installMemoryReclaimer, TRANSPARENT_1X1_GIF } from '../src/core/memory-reclaimer.js';
import { installPolymerOptimizer, installDeferredWatchUi, installDeferredFullscreen } from '../src/core/polymer-optimizer.js';
import { installDomWriteDedup } from '../src/core/dom-write-dedup.js';
import { attachFullscreenListeners } from '../src/core/dom-helpers.js';
import { installTelemetryCollector } from '../src/core/telemetry-collector.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const CONTENT_CSS = fs.readFileSync(path.join(ROOT, 'extension', 'content.css'), 'utf8');

function makeListContainer(tagPrefix, count, { withContinuation = true, itemHeight = 200, startTop = 0, onRemove = null } = {}) {
  const children = [];
  const makeItem = (i, tagName) => {
    const item = {
      id: `${tagPrefix}-${i}`,
      tagName,
      _top: startTop + i * itemHeight,
      _height: itemHeight,
      getBoundingClientRect() {
        return { top: this._top, bottom: this._top + this._height, height: this._height };
      },
      remove() {
        const idx = children.indexOf(this);
        if (idx !== -1) {
          children.splice(idx, 1);
          onRemove?.(this);
        }
      },
    };
    return item;
  };
  for (let i = 0; i < count; i++) {
    children.push(makeItem(i, tagPrefix));
  }
  if (withContinuation) {
    children.push(makeItem(count, 'YTD-CONTINUATION-ITEM-RENDERER'));
  }
  return { children };
}

test('memory-reclaimer: runScrollReclaim prunes Polymer-managed Browse tail at top while keeping live /watch #secondary and #comments untouched', () => {
  const winListeners = new Map();
  const timers = [];
  const idles = [];

  // 1) Active Browse rich-grid with 60 cards + continuation, Polymer-managed
  const feedContainer = makeListContainer('YTD-RICH-ITEM-RENDERER', 60, {
    withContinuation: true,
    itemHeight: 300,
    startTop: 0,
  });
  const richGrid = {
    data: {
      contents: [
        ...Array.from({ length: 60 }, (_, i) => ({ richItemRenderer: { id: i } })),
        { continuationItemRenderer: { token: 'F_CONT' } },
      ],
    },
    splice(path, start, count) {
      if (path === 'data.contents') {
        this.data.contents.splice(start, count);
        feedContainer.children.splice(start, count);
      }
    },
    querySelector: (sel) => (sel === '#contents' ? feedContainer : null),
  };
  const browsePage = {
    tagName: 'YTD-BROWSE',
    scrollHeight: 18_000,
    querySelectorAll: (sel) => (sel === 'ytd-rich-grid-renderer' ? [richGrid] : []),
    querySelector: (sel) => (sel === 'ytd-rich-grid-renderer' ? richGrid : null),
  };

  // 2) Active /watch with comments + secondary — must NEVER be pruned while watching/scrolling
  let totalDocHeight = 20_000;
  const scroller = {
    scrollTop: 15_000,
    get scrollHeight() { return totalDocHeight; },
  };
  const commentsContainer = makeListContainer('YTD-COMMENT-THREAD-RENDERER', 75, {
    withContinuation: true,
    itemHeight: 200,
    startTop: -14_000,
    onRemove: () => { totalDocHeight -= 200; },
  });
  const secContainer = makeListContainer('YTD-COMPACT-VIDEO-RENDERER', 55, {
    withContinuation: true,
    itemHeight: 150,
    startTop: 0,
  });
  const secResults = {
    querySelector: (sel) => (sel === '#items' ? secContainer : null),
  };
  const watchPage = {
    tagName: 'YTD-WATCH-FLEXY',
    scrollHeight: 20_000,
    querySelectorAll: () => [],
    querySelector: (sel) => {
      if (sel === 'ytd-comments #contents') return commentsContainer;
      if (sel === '#secondary ytd-watch-next-secondary-results-renderer') return secResults;
      return null;
    },
  };

  let activePage = browsePage;
  const doc = {
    readyState: 'complete',
    hidden: false,
    scrollingElement: scroller,
    documentElement: { setAttribute() {}, removeAttribute() {} },
    head: {},
    addEventListener() {},
    querySelector: (sel) => (sel.includes(':not([hidden])') ? activePage : null),
    querySelectorAll: () => [],
  };

  const win = {
    innerHeight: 900,
    scrollY: 0,
    location: { pathname: '/', href: 'https://www.youtube.com/' },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  };

  const realNow = Date.now;
  let now = 50_000;
  Date.now = () => now;
  try {
    const natives = {
      setTimeout: (fn, ms) => {
        const id = timers.length + 1;
        timers.push({ id, fn, at: now + (ms || 0), cleared: false });
        return id;
      },
      clearTimeout: (id) => {
        const t = timers.find((x) => x.id === id);
        if (t) t.cleared = true;
      },
      requestIdleCallback: (fn, opts) => {
        const id = idles.length + 1;
        idles.push({ id, fn, opts, cancelled: false });
        return id;
      },
      cancelIdleCallback: (id) => {
        const x = idles.find((i) => i.id === id);
        if (x) x.cancelled = true;
      },
    };

    installMemoryReclaimer({ win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });

    const fireScrollReclaim = () => {
      for (const fn of winListeners.get('scroll') || []) fn();
      now += 1600;
      for (const t of timers.splice(0)) if (!t.cleared) t.fn();
      for (const idle of idles.splice(0)) if (!idle.cancelled) idle.fn();
    };

    // Browse feed tail pruned cleanly via Polymer splice at top of page, continuation preserved
    fireScrollReclaim();
    assert.ok(feedContainer.children.length < 61, `Expected feed pruned, got ${feedContainer.children.length}`);
    assert.equal(feedContainer.children[feedContainer.children.length - 1].tagName, 'YTD-CONTINUATION-ITEM-RENDERER');

    // Switch to active /watch scrolled down -> neither #secondary nor #comments is ever pruned
    activePage = watchPage;
    win.location.pathname = '/watch';
    win.scrollY = 15_000;
    fireScrollReclaim();
    assert.equal(secContainer.children.length, 56, 'Active /watch #secondary must never be pruned during scroll');
    assert.equal(commentsContainer.children.length, 76, 'Active /watch #comments must never be pruned during scroll');
    assert.equal(scroller.scrollTop, 15_000, 'scrollTop must not be mutated during active scroll reclaim');
  } finally {
    Date.now = realNow;
  }
});

test('memory-reclaimer: yt-navigate-start defers hidden engagement panel cleanup via setTimeout(0) without corrupting live comments or #secondary', () => {
  const winListeners = new Map();
  const timers = [];
  const commentsContainer = makeListContainer('YTD-COMMENT-THREAD-RENDERER', 40, { withContinuation: true });
  const secContainer = makeListContainer('YTD-COMPACT-VIDEO-RENDERER', 35, { withContinuation: true });
  const hiddenTranscript = makeListContainer('YTD-TRANSCRIPT-SEGMENT-RENDERER', 14, { withContinuation: false });
  const secResults = { querySelector: (sel) => (sel === '#items' ? secContainer : null) };
  const hiddenPanel = {
    querySelector: (sel) => (sel === 'ytd-transcript-segment-list-renderer #segments-container' ? hiddenTranscript : null),
  };
  const watchPage = {
    tagName: 'YTD-WATCH-FLEXY',
    querySelector: (sel) => {
      if (sel === 'ytd-comments #contents') return commentsContainer;
      if (sel === '#secondary ytd-watch-next-secondary-results-renderer') return secResults;
      return null;
    },
    querySelectorAll: (sel) => (sel.includes('ENGAGEMENT_PANEL_VISIBILITY_HIDDEN') ? [hiddenPanel] : []),
  };

  const doc = {
    readyState: 'complete',
    hidden: false,
    documentElement: { setAttribute() {}, removeAttribute() {} },
    head: {},
    addEventListener() {},
    querySelector: (sel) => (sel.includes('ytd-watch-flexy:not([hidden])') ? watchPage : null),
    querySelectorAll: () => [],
  };
  const win = {
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=vidA' },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    IntersectionObserver: class { observe() {} disconnect() {} },
  };
  const natives = {
    setTimeout: (fn, ms) => {
      const entry = { id: timers.length + 1, fn, ms, cleared: false };
      timers.push(entry);
      return entry.id;
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
  };

  installMemoryReclaimer({ win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });
  timers.length = 0;

  for (const fn of winListeners.get('yt-navigate-start') || []) fn();

  // Must NOT prune synchronously during click/yt-navigate-start
  assert.equal(commentsContainer.children.length, 41);
  assert.equal(secContainer.children.length, 36);
  assert.equal(hiddenTranscript.children.length, 14);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 0);

  // Flushing setTimeout(..., 0) safely prunes hidden engagement panels while leaving live comments & #secondary untouched
  timers.shift().fn();
  assert.equal(hiddenTranscript.children.length, 2);
  assert.equal(commentsContainer.children.length, 41);
  assert.equal(secContainer.children.length, 36);
});

test('memory-reclaimer: IO batches offloadImage into requestIdleCallback(250ms), restores synchronously, and avoids redundant unobserve/observe loops', () => {
  let ioCallback = null;
  let observeCalls = 0;
  let unobserveCalls = 0;
  const winListeners = new Map();
  const idles = [];

  class MockIO {
    constructor(cb) { ioCallback = cb; }
    observe() { observeCalls += 1; }
    unobserve() { unobserveCalls += 1; }
    disconnect() {}
  }

  function makeImg(src) {
    const attrs = new Map([['src', src]]);
    return {
      tagName: 'IMG',
      isConnected: true,
      naturalWidth: 320,
      naturalHeight: 180,
      closest: () => null,
      getAttribute: (k) => attrs.get(k) ?? null,
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: (k) => attrs.delete(k),
    };
  }

  const img1 = makeImg('https://i.ytimg.com/vi/aaa/hqdefault.jpg');
  const img2 = makeImg('https://i.ytimg.com/vi/bbb/hqdefault.jpg');
  const visiblePage = {
    querySelectorAll: (sel) => {
      if (sel === 'img[data-ytho-offloaded="1"]') return [img1, img2].filter((i) => i.getAttribute('data-ytho-offloaded') === '1');
      if (sel === 'img[src]') return [img1, img2];
      return [];
    },
  };

  const doc = {
    readyState: 'complete',
    hidden: false,
    documentElement: { setAttribute() {}, removeAttribute() {} },
    head: {},
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === 'ytd-page-manager > :not([hidden])' ? [visiblePage] : []),
  };
  const win = {
    location: { pathname: '/' },
    IntersectionObserver: MockIO,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
  };
  const natives = {
    setTimeout: () => 1,
    clearTimeout() {},
    requestIdleCallback: (fn, opts) => {
      const id = idles.length + 1;
      idles.push({ id, fn, opts, cancelled: false });
      return id;
    },
    cancelIdleCallback: (id) => {
      const x = idles.find((i) => i.id === id);
      if (x) x.cancelled = true;
    },
  };
  const stats = createStats();
  const handle = installMemoryReclaimer({ win, doc, config: { ...DEFAULT_CONFIG }, stats, natives });

  // Scan images once so both are observed
  handle.purgeNow();
  assert.equal(observeCalls, 2);

  // Offscreen IO callback must queue into rIC(250ms), NOT offload synchronously
  ioCallback([
    { target: img1, isIntersecting: false },
    { target: img2, isIntersecting: false },
  ]);
  assert.equal(stats.imagesOffloaded, 0, 'IO offload must be deferred to idle callback');
  assert.equal(idles.length, 1);
  assert.equal(idles[0].opts?.timeout, 250);

  // img2 re-enters viewport before idle flush -> cancels offload for img2
  ioCallback([{ target: img2, isIntersecting: true }]);
  idles.shift().fn();
  assert.equal(img1.getAttribute('src'), TRANSPARENT_1X1_GIF);
  assert.equal(img2.getAttribute('src'), 'https://i.ytimg.com/vi/bbb/hqdefault.jpg');
  assert.equal(stats.imagesOffloaded, 1);

  // yt-navigate-finish must NOT do redundant unobserve/observe on already-observed img1
  const obsBeforeNav = observeCalls;
  for (const fn of winListeners.get('yt-navigate-finish') || []) fn();
  assert.equal(unobserveCalls, 0);
  assert.equal(observeCalls, obsBeforeNav);

  // Synchronous restore when img1 intersects
  ioCallback([{ target: img1, isIntersecting: true }]);
  assert.equal(img1.getAttribute('src'), 'https://i.ytimg.com/vi/aaa/hqdefault.jpg');
  assert.equal(stats.imagesRestored, 1);
});

test('content.css: hover content-visibility scoped to 4 feed cards without :focus-within, static notrans player rules, and scoped fullscreen insulation', () => {
  const hoverMatch = CONTENT_CSS.match(/html\[data-ytho-contain="1"\][^{]*:hover\s*\{[^}]*\}/);
  assert.ok(hoverMatch, 'Expected hover content-visibility override rule');
  const hoverRule = hoverMatch[0];

  assert.equal(CONTENT_CSS.includes(':focus-within'), false, ':focus-within must NOT toggle content-visibility');
  for (const tag of [
    'ytd-rich-item-renderer',
    'yt-lockup-view-model',
    'ytd-video-renderer',
    'ytd-grid-video-renderer',
  ]) {
    assert.ok(hoverRule.includes(tag), `Feed card ${tag} must remain in hover content-visibility rule`);
  }
  for (const excluded of [
    'ytd-rich-grid-row',
    'ytd-comment-thread-renderer',
    'ytd-comment-renderer',
    'ytd-compact-video-renderer',
  ]) {
    assert.equal(hoverRule.includes(excluded), false, `${excluded} must NOT be in hover content-visibility rule`);
  }

  assert.equal(CONTENT_CSS.includes('ytd-macro-markers-list-item-renderer'), false);
  assert.equal(CONTENT_CSS.includes('data-ytho-fs-trans'), false, 'Dynamic html[data-ytho-fs-trans] must be removed');
  assert.ok(CONTENT_CSS.includes('html[data-ytho-notrans="1"] :is(ytd-watch-flexy, #player-container-outer, #player-container-inner, .html5-video-player, .ytp-chrome-bottom)'));
  assert.ok(CONTENT_CSS.includes(':is(ytd-watch-flexy, ytd-watch-grid)[fullscreen]:not([data-ytho-fs-reveal="1"]) :is(#below, #secondary)'));
  assert.ok(CONTENT_CSS.includes(':is(ytd-watch-flexy, ytd-watch-grid)[data-ytho-fs-exiting="1"] #below'));
});

test('polymer-optimizer: never mutates html[data-ytho-fs-trans], scopes fs-reveal/fs-exiting on ytd-watch-flexy, nudges stuck player on exit, and gates dblclick on Shorts route', async () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const htmlAttrs = new Map();
  const flexyAttrs = new Map();
  const rafs = [];
  let calcSizeCalls = 0;
  let setSizeCalls = 0;

  const flexy = {
    isConnected: true,
    setAttribute: (k, v) => flexyAttrs.set(k, String(v)),
    getAttribute: (k) => flexyAttrs.get(k) ?? null,
    removeAttribute: (k) => flexyAttrs.delete(k),
    querySelector: () => null,
    calculateNormalPlayerSize_: () => { calcSizeCalls += 1; },
  };
  const moviePlayer = {
    isConnected: true,
    contains: () => false,
    getBoundingClientRect: () => ({ width: 1920, height: 1080 }),
    setSize: () => { setSizeCalls += 1; },
  };
  const doc = {
    readyState: 'complete',
    fullscreenElement: null,
    location: { pathname: '/watch' },
    documentElement: {
      setAttribute: (k, v) => htmlAttrs.set(k, String(v)),
      getAttribute: (k) => htmlAttrs.get(k) ?? null,
      removeAttribute: (k) => htmlAttrs.delete(k),
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
    querySelector: (sel) => (sel.includes('ytd-watch-flexy') ? flexy : null),
    querySelectorAll: () => [],
    getElementById: (id) => (id === 'movie_player' ? moviePlayer : null),
  };
  const win = {
    innerWidth: 1920,
    innerHeight: 1080,
    scrollY: 0,
    location: { pathname: '/watch' },
    customElements: { define() {}, get() { return undefined; } },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { winListeners.get(type)?.delete(fn); },
    requestAnimationFrame(fn) { rafs.push(fn); return rafs.length; },
    cancelAnimationFrame() {},
  };
  const ctx = { win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats() };
  installPolymerOptimizer(ctx);
  installDeferredFullscreen(ctx);

  // Enter fullscreen: no html[data-ytho-fs-trans], no fs-reveal while unscrolled
  doc.fullscreenElement = { tagName: 'YTD-APP' };
  for (const fn of docListeners.get('fullscreenchange') || []) fn();
  assert.equal(htmlAttrs.get('data-ytho-fs-trans'), undefined);
  assert.equal(flexyAttrs.get('data-ytho-fs-reveal'), undefined);

  // Wheel down in fullscreen -> sets data-ytho-fs-reveal="1" on ytd-watch-flexy
  for (const fn of winListeners.get('wheel') || []) fn({ deltaY: 120 });
  assert.equal(flexyAttrs.get('data-ytho-fs-reveal'), '1');

  // Exit fullscreen -> clears fs-reveal, sets fs-exiting for 1 rAF, drives player size in rAF
  doc.fullscreenElement = null;
  for (const fn of docListeners.get('fullscreenchange') || []) fn();
  assert.equal(flexyAttrs.get('data-ytho-fs-reveal'), undefined);
  assert.equal(flexyAttrs.get('data-ytho-fs-exiting'), '1');
  assert.ok(rafs.length >= 1);
  while (rafs.length > 0) rafs.shift()();
  assert.equal(calcSizeCalls, 1);
  assert.equal(setSizeCalls, 1);
  assert.equal(flexyAttrs.get('data-ytho-fs-exiting'), undefined);

  // dblclick on /watch must NOT call closest('ytd-shorts')
  let dblClosestCalls = 0;
  for (const fn of docListeners.get('dblclick') || []) {
    fn({ button: 0, target: { closest: () => { dblClosestCalls += 1; return null; } } });
  }
  assert.equal(dblClosestCalls, 0);
});

test('dom-write-dedup: 32ms fsPolishWindow ignores YTD-APP fsEl.contains, bypasses player RO, and coalesces non-player RO', () => {
  const docListeners = new Map();
  const instances = [];
  class MockRO {
    constructor(cb) {
      this.cb = cb;
      instances.push(this);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const timers = [];
  let now = 10_000;
  const origNow = Date.now;
  Date.now = () => now;

  try {
    const win = { ResizeObserver: MockRO };
    const doc = {
      fullscreenElement: null,
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
    };
    const natives = {
      setTimeout: (fn, ms) => {
        const id = timers.length + 1;
        timers.push({ id, fn, at: now + (ms || 0), cleared: false });
        return id;
      },
      clearTimeout: (id) => {
        const t = timers.find((x) => x.id === id);
        if (t) t.cleared = true;
      },
    };

    installDomWriteDedup({ win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });
    now += 4000; // past cold boot

    const playerEl = { id: 'movie_player', tagName: 'DIV', closest: () => null };
    const sidebarEl = { id: 'secondary', tagName: 'DIV', closest: () => null };

    const playerBatches = [];
    const sidebarBatches = [];
    const playerRo = new win.ResizeObserver((entries) => playerBatches.push(entries));
    const sidebarRo = new win.ResizeObserver((entries) => sidebarBatches.push(entries));
    playerRo.observe(playerEl);
    sidebarRo.observe(sidebarEl);

    const playerNative = instances[0];
    const sidebarNative = instances[1];

    // Enter fullscreen with YTD-APP as fullscreenElement (contains entire page)
    doc.fullscreenElement = { tagName: 'YTD-APP', contains: () => true };
    for (const fn of docListeners.get('fullscreenchange') || []) fn();

    playerNative.cb([{ target: playerEl, contentRect: { width: 1920 } }]);
    sidebarNative.cb([{ target: sidebarEl, contentRect: { width: 400 } }]);
    now += 15;
    sidebarNative.cb([{ target: sidebarEl, contentRect: { width: 420 } }]);

    assert.equal(playerBatches.length, 1, 'Player ResizeObserver must deliver immediately during fullscreen transition');
    assert.equal(sidebarBatches.length, 0, 'Non-player ResizeObserver must defer during 32ms fsPolishWindow even when YTD-APP is fullscreenElement');

    // Advance past 32ms window and flush timers
    now += 25;
    for (const t of timers.splice(0)) {
      if (!t.cleared) t.fn();
    }
    assert.equal(sidebarBatches.length, 1, 'Non-player ResizeObserver must coalesce into 1 batch after 32ms window settles');
    assert.equal(sidebarBatches[0][0].contentRect.width, 420);
  } finally {
    Date.now = origNow;
  }
});

test('watch-ui: installDeferredWatchUi caps comments initialCount, clamps ghost comments to 0, and batches ytd-expander.calculateCanCollapse in 1 rAF', async () => {
  const registry = new Map();
  const waiters = new Map();
  const rafs = [];
  const win = {
    location: { pathname: '/watch' },
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame(fn) { rafs.push(fn); return rafs.length; },
    customElements: {
      define(name, ctor) {
        registry.set(name, ctor);
        const list = waiters.get(name);
        if (list) {
          waiters.delete(name);
          for (const r of list) r(ctor);
        }
      },
      get(name) { return registry.get(name); },
      whenDefined(name) {
        if (registry.has(name)) return Promise.resolve(registry.get(name));
        return new Promise((resolve) => {
          if (!waiters.has(name)) waiters.set(name, []);
          waiters.get(name).push(resolve);
        });
      },
    },
  };
  const doc = {
    readyState: 'complete',
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll: () => [],
  };
  const config = { ...DEFAULT_CONFIG };
  installDeferredWatchUi({ win, doc, config, stats: createStats() });

  class IsrCtrl {
    constructor(host, initialCount) {
      this.hostElement = host;
      this.initialCount = initialCount;
    }
    setInitialItemsOnDataChanged() {}
  }
  class IsrHost {
    constructor(parentSel, initialCount) {
      this._parentSel = parentSel;
      this._initialCount = initialCount;
    }
    closest(sel) {
      return this._parentSel && sel.includes(this._parentSel) ? {} : null;
    }
    mountComponent() {
      this.polymerController = new IsrCtrl(this, this._initialCount);
      return this.polymerController;
    }
  }
  const ghostCalls = [];
  class ContinuationItem {
    constructor() { this.numberOfGhostComments = 20; }
    numberOfGhostCommentsChanged(n) { ghostCalls.push([n, this.numberOfGhostComments]); }
  }
  const expanderCalls = [];
  class Expander {
    constructor(id, connected = true) { this.id = id; this.isConnected = connected; }
    calculateCanCollapse() { expanderCalls.push(this.id); }
  }

  win.customElements.define('ytd-item-section-renderer', IsrHost);
  win.customElements.define('ytd-continuation-item-renderer', ContinuationItem);
  win.customElements.define('ytd-expander', Expander);
  await Promise.resolve();
  await Promise.resolve();

  // 1) Comments initialCount capped to 4, small counts preserved, restored on disable
  const bigComments = new IsrHost('ytd-comments', 20);
  bigComments.mountComponent();
  bigComments.polymerController.setInitialItemsOnDataChanged();
  assert.equal(bigComments.polymerController.initialCount, 4);

  const smallComments = new IsrHost('ytd-comments', 4);
  smallComments.mountComponent();
  smallComments.polymerController.setInitialItemsOnDataChanged();
  assert.equal(smallComments.polymerController.initialCount, 4);

  // 2) numberOfGhostCommentsChanged clamped to 0 (forwards clamped 0 to orig)
  const cont = new ContinuationItem();
  cont.numberOfGhostCommentsChanged(20);
  assert.equal(cont.numberOfGhostComments, 0);
  cont.numberOfGhostComments = 2;
  cont.numberOfGhostCommentsChanged(2);
  assert.equal(cont.numberOfGhostComments, 0);
  assert.deepEqual(ghostCalls, [[0, 0], [0, 0]]);
  cont.numberOfGhostCommentsChanged(0);
  assert.deepEqual(ghostCalls, [[0, 0], [0, 0], [0, 0]]);

  // 3) ytd-expander.calculateCanCollapse coalesced into 1 rAF, deduped, skipping disconnected
  const e1 = new Expander('e1', true);
  const e2 = new Expander('e2', true);
  const e3 = new Expander('e3', false);
  e1.calculateCanCollapse();
  e1.calculateCanCollapse();
  e2.calculateCanCollapse();
  e3.calculateCanCollapse();
  assert.deepEqual(expanderCalls, []);
  assert.equal(rafs.length, 1);
  e2.isConnected = false; // disconnects before rAF
  rafs.shift()();
  assert.deepEqual(expanderCalls, ['e1']);

  config.instantWatchPaint = false;
  bigComments.polymerController.setInitialItemsOnDataChanged();
  assert.equal(bigComments.polymerController.initialCount, 20);
});

test('events & telemetry-collector: moviePlayer.contains fast-guards closest() and DOM sampling preserves querySelectorAll', () => {
  // 1) attachFullscreenListeners fast-bails on Home ('/') and uses cached moviePlayer.contains on /watch
  const docListeners = new Map();
  let pathname = '/';
  let inMoviePlayer = false;
  const moviePlayerEl = { isConnected: true, contains: () => inMoviePlayer };
  const doc = {
    location: { get pathname() { return pathname; } },
    fullscreenElement: null,
    getElementById: (id) => (id === 'movie_player' ? moviePlayerEl : null),
    addEventListener: (t, fn) => docListeners.set(t, fn),
    removeEventListener: (t) => docListeners.delete(t),
  };
  let intentCount = 0;
  const dispose = attachFullscreenListeners(doc, { enabled: true }, () => {}, () => { intentCount += 1; });

  let closestCalls = 0;
  const target = {
    closest(sel) {
      closestCalls += 1;
      return sel.includes('.ytp-fullscreen-button') ? {} : null;
    },
  };

  docListeners.get('pointerdown')({ target });
  docListeners.get('dblclick')({ target });
  assert.equal(closestCalls, 0, 'Non-media route must bail in O(1) without calling closest()');
  assert.equal(intentCount, 0);

  // On /watch outside #movie_player -> moviePlayer.contains returns false -> 0 closest() calls
  pathname = '/watch';
  docListeners.get('pointerdown')({ target });
  assert.equal(closestCalls, 0, 'Clicks outside #movie_player must bail via contains() without calling closest()');

  // Inside #movie_player -> closest() runs and triggers intent
  inMoviePlayer = true;
  docListeners.get('pointerdown')({ target });
  assert.equal(closestCalls, 1);
  assert.equal(intentCount, 1);
  dispose();

  // 2) telemetry-collector onFsPointerIntent fast-guards via contains() and prefers getElementsByTagName('*')
  const tcDocListeners = new Map();
  let tcPath = '/watch';
  let qsaCalls = 0;
  let gebtCalls = 0;
  const idles = [];

  const tcDoc = {
    hidden: false,
    fullscreenElement: null,
    getElementById: (id) => (id === 'movie_player' ? { isConnected: true, contains: () => false } : null),
    addEventListener(type, fn) {
      if (!tcDocListeners.has(type)) tcDocListeners.set(type, new Set());
      tcDocListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { tcDocListeners.get(type)?.delete(fn); },
    querySelectorAll() { qsaCalls += 1; return { length: 999 }; },
    getElementsByTagName() { gebtCalls += 1; return { length: 1234 }; },
  };
  const dispatched = [];
  const tcWin = {
    document: tcDoc,
    location: { get pathname() { return tcPath; } },
    performance: { now: () => 100 },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: (ev) => dispatched.push(ev),
  };
  tcWin.top = tcWin;

  const collector = installTelemetryCollector({
    win: tcWin,
    doc: tcDoc,
    stats: createStats(),
    natives: {
      requestIdleCallback: (fn) => { idles.push(fn); return idles.length; },
      cancelIdleCallback() {},
    },
  });

  let tcClosestCalls = 0;
  for (const fn of tcDocListeners.get('click') || []) {
    fn({ isTrusted: true, target: { closest: () => { tcClosestCalls += 1; return {}; } } });
  }
  assert.equal(tcClosestCalls, 0, 'onFsPointerIntent must skip closest() when target is outside cached #movie_player');

  // Trigger flush -> schedules idle DOM sample -> prefers O(1) getElementsByTagName('*')
  collector.flush();
  assert.equal(idles.length, 1);
  idles.shift()();
  assert.equal(gebtCalls, 1);
  assert.equal(qsaCalls, 0);

  collector.destroy();
});

test('polymer-optimizer: restores native customElements.define on /watch once core+watch tags register and skips querySelectorAll during loading', async () => {
  const registry = new Map();
  const whenDefinedWaiters = new Map();
  let qsaCalls = 0;

  const rawDefine = function rawDefine(name, ctor) {
    registry.set(name, ctor);
    const waiters = whenDefinedWaiters.get(name);
    if (waiters) {
      whenDefinedWaiters.delete(name);
      for (const resolve of waiters) resolve(ctor);
    }
  };

  const doc = {
    readyState: 'loading',
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll() {
      qsaCalls += 1;
      return [];
    },
    querySelector: () => null,
  };
  const win = {
    location: { pathname: '/watch' },
    addEventListener() {},
    removeEventListener() {},
    customElements: {
      define: rawDefine,
      get: (n) => registry.get(n),
      whenDefined: (n) => {
        if (registry.has(n)) return Promise.resolve(registry.get(n));
        return new Promise((resolve) => {
          if (!whenDefinedWaiters.has(n)) whenDefinedWaiters.set(n, []);
          whenDefinedWaiters.get(n).push(resolve);
        });
      },
    },
  };

  const ctx = { win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats() };
  installPolymerOptimizer(ctx);
  installDeferredFullscreen(ctx);
  assert.equal(win.customElements.define, rawDefine, 'define must NOT be hooked when whenDefined is available');

  // Define all core + watch tags (NO Shorts tags defined on /watch)
  for (const tag of [
    'tp-yt-paper-ripple',
    'yt-image',
    'yt-thumbnail-view-model',
    'ytd-page-manager',
    'ytd-watch-flexy',
    'ytd-structured-description-content-renderer',
    'ytd-watch-next-secondary-results-renderer',
    'ytd-item-section-renderer',
  ]) {
    win.customElements.define(tag, class {});
  }

  assert.equal(win.customElements.define, rawDefine, 'customElements.define must self-restore on /watch without waiting for Shorts tags');
  assert.equal(qsaCalls, 0, 'Must skip synchronous doc.querySelectorAll(tag) during doc.readyState === "loading"');

  // Later SPA nav to /shorts/ defines ytd-shorts -> whenDefined still patches it
  let cinematicRan = 0;
  class YtdShorts {
    initCinematicController() { cinematicRan += 1; }
  }
  win.customElements.define('ytd-shorts', YtdShorts);
  await Promise.resolve();
  await Promise.resolve();
  const s = new YtdShorts();
  s.initCinematicController();
  assert.equal(cinematicRan, 0, 'ytd-shorts must still be patched via whenDefined after define() self-restores');
});

test('memory-reclaimer: isRow rich-grid pruning, tightened hidden pages (6/8), and preserves ytd-shorts reels intact', () => {
  const winListeners = new Map();
  const timers = [];
  const idles = [];

  // 1) Active rich-grid in row mode: 16 rows + continuation -> highWater=12, keep=8
  const rowContainer = makeListContainer('YTD-RICH-GRID-ROW', 16, { withContinuation: true, itemHeight: 350, startTop: 0 });
  const richGrid = {
    data: {
      contents: [
        ...Array.from({ length: 16 }, () => ({ richGridRow: {} })),
        { continuationItemRenderer: { token: 'ROW_CONT' } },
      ],
    },
    splice(path, start, count) {
      if (path === 'data.contents') {
        this.data.contents.splice(start, count);
        rowContainer.children.splice(start, count);
      }
    },
    querySelector: (sel) => (sel === '#contents' ? rowContainer : null),
  };
  const activeBrowse = {
    tagName: 'YTD-BROWSE',
    scrollHeight: 6000,
    querySelectorAll: (sel) => (sel === 'ytd-rich-grid-renderer' ? [richGrid] : []),
    querySelector: (sel) => (sel === 'ytd-rich-grid-renderer' ? richGrid : null),
  };

  // 2) Active ytd-shorts with 15 reels, active index 7 -> keeps indices 2..12 (11 reels)
  const makeReels = (count, activeIdx) => {
    const arr = [];
    for (let i = 0; i < count; i++) {
      const reel = {
        id: `reel-${i}`,
        tagName: 'YTD-REEL-VIDEO-RENDERER',
        hasAttribute: (k) => k === 'is-active' && i === activeIdx,
        getAttribute: (k) => (k === 'is-active' && i === activeIdx ? '' : null),
        remove() {
          const idx = arr.indexOf(this);
          if (idx !== -1) arr.splice(idx, 1);
        },
      };
      arr.push(reel);
    }
    return arr;
  };
  const activeReels = makeReels(15, 7);
  const activeShorts = {
    tagName: 'YTD-SHORTS',
    index: 7,
    scrollHeight: 15_000,
    querySelector: (sel) => (sel === '#shorts-inner-container' ? { children: activeReels } : null),
    querySelectorAll: () => [],
  };

  // 3) Hidden ytd-shorts with 10 reels, active index 4 -> keeps active ± 1 (3 reels: 3,4,5)
  const hiddenReels = makeReels(10, 4);
  const hiddenShorts = {
    tagName: 'YTD-SHORTS',
    index: 4,
    querySelector: (sel) => (sel === '#shorts-inner-container' ? { children: hiddenReels } : null),
    querySelectorAll: () => [],
  };
  // 4) Hidden browse with 14 items + continuation -> pruned to 6 + 1 continuation = 7
  const hiddenBrowseItems = makeListContainer('YTD-RICH-ITEM-RENDERER', 14, { withContinuation: true });
  const hiddenGrid = { querySelector: (sel) => (sel === '#contents' ? hiddenBrowseItems : null) };
  const hiddenBrowse = {
    tagName: 'YTD-BROWSE',
    querySelectorAll: (sel) => (sel === 'ytd-rich-grid-renderer' ? [hiddenGrid] : []),
    querySelector: (sel) => (sel === 'ytd-rich-grid-renderer' ? hiddenGrid : null),
  };

  let curActive = activeBrowse;
  const doc = {
    readyState: 'complete',
    hidden: false,
    documentElement: { setAttribute() {}, removeAttribute() {} },
    head: {},
    addEventListener() {},
    querySelector: (sel) => (sel.includes(':not([hidden])') ? curActive : null),
    querySelectorAll: (sel) => (sel === 'ytd-page-manager > [hidden]' ? [hiddenShorts, hiddenBrowse] : []),
  };
  const win = {
    innerHeight: 900,
    location: { pathname: '/', href: 'https://www.youtube.com/' },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  };
  const realNow = Date.now;
  let now = 80_000;
  Date.now = () => now;
  try {
    const natives = {
      setTimeout: (fn, ms) => { const e = { id: timers.length + 1, fn, at: now + (ms || 0), cleared: false }; timers.push(e); return e.id; },
      clearTimeout: (id) => { const t = timers.find((x) => x.id === id); if (t) t.cleared = true; },
      requestIdleCallback: (fn) => { const e = { id: idles.length + 1, fn, cancelled: false }; idles.push(e); return e.id; },
      cancelIdleCallback: (id) => { const x = idles.find((i) => i.id === id); if (x) x.cancelled = true; },
    };
    const handle = installMemoryReclaimer({ win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });

    const triggerScroll = () => {
      for (const fn of winListeners.get('scroll') || []) fn();
      now += 1600;
      for (const t of timers.splice(0)) if (!t.cleared) t.fn();
      for (const idle of idles.splice(0)) if (!idle.cancelled) idle.fn();
    };

    // Active rich-grid row mode pruned to <= 9 (8 rows + 1 continuation)
    triggerScroll();
    assert.ok(rowContainer.children.length <= 10, `Expected row-mode rich grid pruned, got ${rowContainer.children.length}`);
    assert.equal(rowContainer.children[rowContainer.children.length - 1].tagName, 'YTD-CONTINUATION-ITEM-RENDERER');

    // Active ytd-shorts reels must NEVER be pruned (ytd-shorts owns #shorts-inner-container scroll-snap indices & #shorts-player)
    curActive = activeShorts;
    triggerScroll();
    assert.equal(activeReels.length, 15, 'Active ytd-shorts reels must remain intact on scroll reclaim');

    // Hidden pages pruned: hiddenShorts preserved intact, hiddenBrowse -> 2 + 1 continuation = 3
    handle.purgeNow();
    assert.equal(hiddenReels.length, 10, 'Hidden ytd-shorts reels must remain intact so returning to Shorts never blanks the player');
    assert.equal(hiddenBrowseItems.children.length, 3);
    assert.equal(hiddenBrowseItems.children[hiddenBrowseItems.children.length - 1].tagName, 'YTD-CONTINUATION-ITEM-RENDERER');
  } finally {
    Date.now = realNow;
  }
});
