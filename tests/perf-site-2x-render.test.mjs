import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { installMemoryReclaimer, TRANSPARENT_1X1_GIF } from '../src/core/memory-reclaimer.js';
import { installPolymerOptimizer } from '../src/core/polymer-optimizer.js';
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

test('memory-reclaimer: runScrollReclaim prunes active feed/comments/secondary tail and head with scrollTop compensation while preserving continuation', () => {
  const winListeners = new Map();
  const timers = [];
  const idles = [];

  // 1) Feed with 60 cards + continuation, far below viewport (tail prune)
  const feedContainer = makeListContainer('YTD-RICH-ITEM-RENDERER', 60, {
    withContinuation: true,
    itemHeight: 300,
    startTop: 0,
  });
  const richGrid = {
    querySelector: (sel) => (sel === '#contents' ? feedContainer : null),
  };

  // 2) Comments with 75 threads + continuation, scrolled far down (head prune with scrollTop compensation)
  let totalDocHeight = 20_000;
  const scroller = {
    scrollTop: 15_000,
    get scrollHeight() { return totalDocHeight; },
  };
  const commentsContainer = makeListContainer('YTD-COMMENT-THREAD-RENDERER', 75, {
    withContinuation: true,
    itemHeight: 200,
    startTop: -14_000, // top items are far above viewport (-14000..-2000), bottom items near viewport
    onRemove: () => { totalDocHeight -= 200; },
  });

  // 3) Secondary with 55 items + continuation, far below viewport (tail prune)
  const secContainer = makeListContainer('YTD-COMPACT-VIDEO-RENDERER', 55, {
    withContinuation: true,
    itemHeight: 150,
    startTop: 0,
  });
  const secResults = {
    querySelector: (sel) => (sel === '#items' ? secContainer : null),
  };

  const activePage = {
    tagName: 'YTD-WATCH-FLEXY',
    scrollHeight: 20_000,
    querySelectorAll: (sel) => (sel === 'ytd-rich-grid-renderer' ? [richGrid] : []),
    querySelector: (sel) => {
      if (sel === 'ytd-rich-grid-renderer') return richGrid;
      if (sel === 'ytd-comments #contents') return commentsContainer;
      if (sel === '#secondary ytd-watch-next-secondary-results-renderer') return secResults;
      return null;
    },
  };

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
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=aaa' },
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

    // Trigger scroll -> timer -> idle callback
    for (const fn of winListeners.get('scroll') || []) fn();
    now += 1600;
    for (const t of timers.splice(0)) {
      if (!t.cleared) t.fn();
    }
    for (const idle of idles.splice(0)) {
      if (!idle.cancelled) idle.fn();
    }

    // Feed tail pruned, continuation preserved
    assert.ok(feedContainer.children.length < 61, `Expected feed pruned, got ${feedContainer.children.length}`);
    assert.equal(feedContainer.children[feedContainer.children.length - 1].tagName, 'YTD-CONTINUATION-ITEM-RENDERER');

    // Secondary tail pruned, continuation preserved
    assert.ok(secContainer.children.length < 56, `Expected secondary pruned, got ${secContainer.children.length}`);
    assert.equal(secContainer.children[secContainer.children.length - 1].tagName, 'YTD-CONTINUATION-ITEM-RENDERER');

    // Comments head pruned with scrollTop compensation, continuation preserved
    assert.ok(commentsContainer.children.length <= 37, `Expected comments head-pruned to <=37, got ${commentsContainer.children.length}`);
    assert.equal(commentsContainer.children[commentsContainer.children.length - 1].tagName, 'YTD-CONTINUATION-ITEM-RENDERER');
    assert.ok(scroller.scrollTop < 15_000, `Expected scrollTop compensated downward, got ${scroller.scrollTop}`);
    const removedCount = 76 - commentsContainer.children.length;
    assert.equal(scroller.scrollTop, 15_000 - removedCount * 200);
  } finally {
    Date.now = realNow;
  }
});

test('memory-reclaimer: yt-navigate-start prunes stale comments & sidebar on visible Watch page immediately', () => {
  const winListeners = new Map();
  const commentsContainer = makeListContainer('YTD-COMMENT-THREAD-RENDERER', 40, { withContinuation: true });
  const secContainer = makeListContainer('YTD-COMPACT-VIDEO-RENDERER', 35, { withContinuation: true });
  const secResults = { querySelector: (sel) => (sel === '#items' ? secContainer : null) };
  const watchPage = {
    tagName: 'YTD-WATCH-FLEXY',
    querySelector: (sel) => {
      if (sel === 'ytd-comments #contents') return commentsContainer;
      if (sel === '#secondary ytd-watch-next-secondary-results-renderer') return secResults;
      return null;
    },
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
  const natives = { setTimeout: () => 1, clearTimeout() {} };

  installMemoryReclaimer({ win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });

  for (const fn of winListeners.get('yt-navigate-start') || []) fn();

  // Comments pruned to 6 + 1 continuation = 7; sidebar pruned to 12 + 1 continuation = 13
  assert.equal(commentsContainer.children.length, 7);
  assert.equal(commentsContainer.children[commentsContainer.children.length - 1].tagName, 'YTD-CONTINUATION-ITEM-RENDERER');
  assert.equal(secContainer.children.length, 13);
  assert.equal(secContainer.children[secContainer.children.length - 1].tagName, 'YTD-CONTINUATION-ITEM-RENDERER');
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

test('content.css: hover content-visibility scoped to leaf cards only, macro-markers absent, and fs-trans isolation rules present', () => {
  const hoverMatch = CONTENT_CSS.match(/html\[data-ytho-contain="1"\][^{]*:is\(:hover,\s*:focus-within\)\s*\{[^}]*\}/);
  assert.ok(hoverMatch, 'Expected hover content-visibility override rule');
  const hoverRule = hoverMatch[0];

  for (const coarse of [
    'ytd-rich-grid-row',
    'ytd-rich-section-renderer',
    'ytd-item-section-renderer',
    'ytd-shelf-renderer',
    'ytd-horizontal-card-list-renderer',
  ]) {
    assert.equal(hoverRule.includes(coarse), false, `Coarse wrapper ${coarse} must NOT be in hover content-visibility rule`);
  }

  for (const leaf of [
    'ytd-rich-item-renderer',
    'yt-lockup-view-model',
    'ytd-compact-video-renderer',
    'ytd-video-renderer',
    'ytd-comment-thread-renderer',
  ]) {
    assert.ok(hoverRule.includes(leaf), `Leaf card ${leaf} must remain in hover content-visibility rule`);
  }

  assert.equal(CONTENT_CSS.includes('ytd-macro-markers-list-item-renderer'), false);
  assert.ok(CONTENT_CSS.includes('html[data-ytho-fs-trans="1"] :is(ytd-watch-flexy, #player-container-outer, #player-container-inner, .html5-video-player, .ytp-chrome-bottom)'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-fs-trans="1"] :is(ytd-watch-flexy, ytd-watch-grid) :is(#below, #secondary)'));
});

test('polymer-optimizer: toggles html[data-ytho-fs-trans="1"] for 250ms on fullscreenchange and intent', () => {
  const docListeners = new Map();
  const attrs = new Map();
  const timers = [];
  let now = 20_000;
  const origNow = Date.now;
  Date.now = () => now;

  try {
    const doc = {
      readyState: 'complete',
      location: { pathname: '/watch' },
      documentElement: {
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: (k) => attrs.get(k) ?? null,
        removeAttribute: (k) => attrs.delete(k),
      },
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
      querySelectorAll: () => [],
    };
    const win = {
      location: { pathname: '/watch' },
      customElements: { define() {}, get() { return undefined; } },
      addEventListener() {},
      removeEventListener() {},
      setTimeout(fn, ms) {
        const entry = { fn, at: now + (ms || 0) };
        timers.push(entry);
        return entry;
      },
    };
    installPolymerOptimizer({ win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats() });

    assert.equal(attrs.get('data-ytho-fs-trans'), undefined);
    for (const fn of docListeners.get('fullscreenchange') || []) fn();
    assert.equal(attrs.get('data-ytho-fs-trans'), '1');

    now += 260;
    for (const t of timers.splice(0)) t.fn();
    assert.equal(attrs.get('data-ytho-fs-trans'), undefined);
  } finally {
    Date.now = origNow;
  }
});

test('dom-write-dedup: 250ms fsPolishWindow bypasses player ResizeObserver immediately while deferring & coalescing non-player ResizeObservers', () => {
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

    // Enter fullscreen -> 250ms fsPolishWindow starts
    for (const fn of docListeners.get('fullscreenchange') || []) fn();

    playerNative.cb([{ target: playerEl, contentRect: { width: 1920 } }]);
    sidebarNative.cb([{ target: sidebarEl, contentRect: { width: 400 } }]);
    now += 80;
    sidebarNative.cb([{ target: sidebarEl, contentRect: { width: 420 } }]);

    assert.equal(playerBatches.length, 1, 'Player ResizeObserver must deliver immediately during fullscreen transition');
    assert.equal(sidebarBatches.length, 0, 'Non-player ResizeObserver must defer during 250ms fsPolishWindow');

    // Advance past 250ms window and flush timers
    now += 200;
    for (const t of timers.splice(0)) {
      if (!t.cleared) t.fn();
    }
    assert.equal(sidebarBatches.length, 1, 'Non-player ResizeObserver must coalesce into 1 batch after transition settles');
    assert.equal(sidebarBatches[0][0].contentRect.width, 420);
  } finally {
    Date.now = origNow;
  }
});

test('watch-ui: applyItemSectionProto caps initialCount for ytd-comments while preserving smaller counts and restoring on disable', () => {
  const registry = new Map();
  const win = {
    location: { pathname: '/watch' },
    addEventListener() {},
    removeEventListener() {},
    customElements: {
      define(name, ctor) { registry.set(name, ctor); },
      get(name) { return registry.get(name); },
    },
  };
  const doc = {
    readyState: 'complete',
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll: () => [],
  };
  const config = { ...DEFAULT_CONFIG };
  installPolymerOptimizer({ win, doc, config, stats: createStats() });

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
  win.customElements.define('ytd-item-section-renderer', IsrHost);

  // Uncapped comments section (20) -> capped to 6
  const bigComments = new IsrHost('ytd-comments', 20);
  bigComments.mountComponent();
  bigComments.polymerController.setInitialItemsOnDataChanged();
  assert.equal(bigComments.polymerController.initialCount, 6);

  // Already small comments section (4) -> left untouched
  const smallComments = new IsrHost('ytd-comments', 4);
  smallComments.mountComponent();
  smallComments.polymerController.setInitialItemsOnDataChanged();
  assert.equal(smallComments.polymerController.initialCount, 4);

  // Disabling instantWatchPaint restores original initialCount
  config.instantWatchPaint = false;
  bigComments.polymerController.setInitialItemsOnDataChanged();
  assert.equal(bigComments.polymerController.initialCount, 20);
});

test('events & telemetry-collector: O(1) non-media route bail avoids closest() and DOM sampling preserves querySelectorAll', () => {
  // 1) attachFullscreenListeners fast-bails on Home ('/') with 0 closest() calls
  const docListeners = new Map();
  let pathname = '/';
  const doc = {
    location: { get pathname() { return pathname; } },
    fullscreenElement: null,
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

  // On /watch, pointerdown runs normally
  pathname = '/watch';
  docListeners.get('pointerdown')({ target });
  assert.equal(closestCalls, 1);
  assert.equal(intentCount, 1);
  dispose();

  // 2) telemetry-collector onFsPointerIntent bails on '/' and uses getElementsByTagName('*')
  const tcDocListeners = new Map();
  let tcPath = '/';
  let qsaCalls = 0;
  let gebtCalls = 0;
  const idles = [];

  const tcDoc = {
    hidden: false,
    fullscreenElement: null,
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
  assert.equal(tcClosestCalls, 0, 'onFsPointerIntent must skip closest() on Home route');

  // Trigger flush -> schedules idle DOM sample -> preserves querySelectorAll('*') (Firefox Gecko live-nsContentList avoidance)
  collector.flush();
  assert.equal(idles.length, 1);
  idles.shift()();
  assert.equal(qsaCalls, 1);
  assert.equal(gebtCalls, 0);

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

  installPolymerOptimizer({ win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats() });
  assert.notEqual(win.customElements.define, rawDefine, 'define should be hooked initially');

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
