import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installTelemetryCollector } from '../src/core/telemetry-collector.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';
import { installPolymerOptimizer } from '../src/core/polymer-optimizer.js';
import { installPlayerShield } from '../src/core/player-shield.js';

const LIVE_CHAT_JS = fs.readFileSync(new URL('../extension/live-chat.js', import.meta.url), 'utf8');
const TELEMETRY_STORE_JS = fs.readFileSync(new URL('../extension/telemetry-store.js', import.meta.url), 'utf8');
const CONTENT_CSS = fs.readFileSync(new URL('../extension/content.css', import.meta.url), 'utf8');

function makeNatives() {
  return {
    setTimeout: (fn) => ({ fn }),
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => fn(),
    cancelAnimationFrame: () => {},
    requestIdleCallback: (fn) => fn({ timeRemaining: () => 50 }),
    cancelIdleCallback: () => {},
  };
}

function loadTelemetryStoreModule() {
  const sandbox = {
    globalThis: {},
    Date,
    Math,
    Number,
    Object,
    Array,
    Promise,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(TELEMETRY_STORE_JS, sandbox);
  return sandbox.__YTHO_TELEMETRY_STORE__;
}

test('P2-1a: telemetry-collector prefers querySelectorAll(*) over getElementsByTagName(*) and falls back cleanly', () => {
  let qsaCalls = 0;
  let gtnCalls = 0;
  const dispatched = [];
  const win = {
    location: { pathname: '/watch' },
    performance: { now: () => 100 },
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    dispatchEvent(ev) {
      dispatched.push(ev);
    },
    addEventListener() {},
  };
  win.top = win;
  const doc = {
    hidden: false,
    querySelectorAll(sel) {
      if (sel === '*') {
        qsaCalls += 1;
        return new Array(42);
      }
      return [];
    },
    getElementsByTagName(tag) {
      if (tag === '*') {
        gtnCalls += 1;
        return new Array(99);
      }
      return [];
    },
    addEventListener() {},
  };
  const idleCbs = [];
  const collectorNatives = {
    ...makeNatives(),
    requestIdleCallback: (fn) => {
      idleCbs.push(fn);
      return idleCbs.length;
    },
    cancelIdleCallback: () => {},
  };
  const stats1 = createStats();
  const collector = installTelemetryCollector({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: stats1,
    natives: collectorNatives,
  });
  collector.flush(true);
  assert.equal(qsaCalls, 0, 'flush must not synchronously call querySelectorAll("*")');
  assert.equal(gtnCalls, 0, 'flush must not synchronously call getElementsByTagName("*")');
  assert.equal(idleCbs.length, 1, 'should schedule idle DOM sample');
  idleCbs[0]();
  assert.equal(gtnCalls, 1, 'idle sample should call getElementsByTagName("*") first');
  assert.equal(qsaCalls, 0, 'idle sample should not call querySelectorAll("*") when getElementsByTagName exists');
  stats1.spaNavCount += 1;
  collector.flush(true);
  assert.equal(JSON.parse(dispatched[1]?.detail || '{}')?.resources?.domNodes, 99);

  // Fallback when querySelectorAll is absent
  let fbGtnCalls = 0;
  const fbDispatched = [];
  const fbIdleCbs = [];
  const fbWin = { ...win, dispatchEvent: (ev) => fbDispatched.push(ev) };
  fbWin.top = fbWin;
  const fbStats = createStats();
  const fbCollector = installTelemetryCollector({
    win: fbWin,
    doc: {
      hidden: false,
      getElementsByTagName(tag) {
        if (tag === '*') {
          fbGtnCalls += 1;
          return new Array(17);
        }
        return [];
      },
      addEventListener() {},
    },
    config: { ...DEFAULT_CONFIG },
    stats: fbStats,
    natives: {
      ...makeNatives(),
      requestIdleCallback: (fn) => {
        fbIdleCbs.push(fn);
        return fbIdleCbs.length;
      },
      cancelIdleCallback: () => {},
    },
  });
  fbCollector.flush(true);
  assert.equal(fbGtnCalls, 0, 'flush must not synchronously call getElementsByTagName("*")');
  assert.equal(fbIdleCbs.length, 1);
  fbIdleCbs[0]();
  assert.equal(fbGtnCalls, 1, 'idle sample should fall back to getElementsByTagName("*")');
  fbStats.spaNavCount += 1;
  fbCollector.flush(true);
  assert.equal(JSON.parse(fbDispatched[1]?.detail || '{}')?.resources?.domNodes, 17);
});

test('P2-1b: live-chat.js prefers querySelectorAll(img) over getElementsByTagName(img) with fallback', () => {
  const qsaIdx = LIVE_CHAT_JS.indexOf("node.querySelectorAll('img')");
  const gtnIdx = LIVE_CHAT_JS.indexOf("node.getElementsByTagName('img')");
  assert.ok(qsaIdx > 0, 'live-chat.js should use node.querySelectorAll("img")');
  assert.ok(gtnIdx > qsaIdx, 'node.getElementsByTagName("img") should only be fallback after querySelectorAll');
});

test('P2-1c: memory-reclaimer prefers querySelectorAll(img[src]) and falls back to getElementsByTagName(img) with src filter', () => {
  let qsaCalls = 0;
  let gtnCalls = 0;
  const observed = [];
  class MockIO {
    observe(el) {
      observed.push(el);
    }
    unobserve() {}
    disconnect() {}
  }
  const imgWithSrc = {
    tagName: 'IMG',
    complete: true,
    hasAttribute: (k) => k === 'src',
    getAttribute: (k) => (k === 'src' ? 'https://i.ytimg.com/vi/a/hqdefault.jpg' : null),
  };
  const imgNoSrc = {
    tagName: 'IMG',
    complete: true,
    hasAttribute: () => false,
    getAttribute: () => null,
  };

  const doc = {
    readyState: 'complete',
    hidden: false,
    documentElement: { setAttribute() {}, removeAttribute() {} },
    querySelectorAll(sel) {
      if (sel === 'img[src]') {
        qsaCalls += 1;
        return [imgWithSrc];
      }
      return [];
    },
    getElementsByTagName(tag) {
      if (tag === 'img') {
        gtnCalls += 1;
        return [imgWithSrc, imgNoSrc];
      }
      return [];
    },
    querySelector: () => null,
    addEventListener() {},
  };
  const win = {
    location: { href: 'https://www.youtube.com/', pathname: '/' },
    IntersectionObserver: MockIO,
    addEventListener() {},
  };
  const timers = [];
  const recNatives = { ...makeNatives(), setTimeout: (fn) => { timers.push(fn); return timers.length; } };
  installMemoryReclaimer({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, offloadOffscreenImages: true },
    stats: createStats(),
    natives: recNatives,
  });
  for (const fn of timers.splice(0)) fn();
  assert.ok(gtnCalls >= 1, 'should call getElementsByTagName("img")');
  assert.equal(qsaCalls, 0, 'should not call querySelectorAll("img[src]") when getElementsByTagName exists');
  assert.equal(observed.length, 1);
  assert.equal(observed[0], imgWithSrc);

  // Fallback when getElementsByTagName is unavailable
  const fbObserved = [];
  class MockIO2 {
    observe(el) {
      fbObserved.push(el);
    }
    unobserve() {}
    disconnect() {}
  }
  let fbQsaCalls = 0;
  installMemoryReclaimer({
    win: { ...win, IntersectionObserver: MockIO2 },
    doc: {
      readyState: 'complete',
      hidden: false,
      documentElement: { setAttribute() {}, removeAttribute() {} },
      querySelectorAll(sel) {
        if (sel === 'img[src]') {
          fbQsaCalls += 1;
          return [imgWithSrc];
        }
        return [];
      },
      querySelector: () => null,
      addEventListener() {},
    },
    config: { ...DEFAULT_CONFIG, offloadOffscreenImages: true },
    stats: createStats(),
    natives: recNatives,
  });
  for (const fn of timers.splice(0)) fn();
  assert.ok(fbQsaCalls >= 1, 'should fall back to querySelectorAll("img[src]")');
  assert.equal(fbObserved.length, 1, 'fallback must observe img[src]');
  assert.equal(fbObserved[0], imgWithSrc);
});

test('P2-2: telemetry-store coalesces burst ingest() writes, serves in-memory getReport() without flushing, and persists on flush()/reset()', async () => {
  const mod = loadTelemetryStoreModule();
  const backing = {};
  let setCalls = 0;
  const ext = {
    runtime: { getManifest: () => ({ version: '9.9.1' }) },
    storage: {
      local: {
        async get(key) {
          return { [key]: backing[key] };
        },
        async set(obj) {
          setCalls += 1;
          Object.assign(backing, obj);
        },
      },
    },
  };
  const store = mod.createTelemetryStore(ext);
  const ts = Date.UTC(2026, 11, 9, 12, 0, 0);
  for (let i = 0; i < 10; i++) {
    await store.ingest({
      ts: ts + i * 1000,
      newSession: i === 0,
      deltas: { spaNavCount: 1 },
    });
  }
  assert.equal(setCalls, 0, 'burst of 10 ingests should debounce storage.local.set');

  // getReport() returns live in-memory state without forcing storage.local.set
  const report = await store.getReport();
  assert.equal(setCalls, 0, 'getReport() should not force storage.local.set');
  assert.equal(report.totals.spaNavCount, 10);

  // Explicit flush() persists dirty state in a single write
  await store.flush();
  assert.equal(setCalls, 1, 'flush() should persist dirty state in a single write');

  // Subsequent getReport() and flush() when clean do not write again
  await store.getReport();
  assert.equal(setCalls, 1, 'clean getReport() should not write again');

  // Ingest + reset() cancels pending timer and persists immediately
  await store.ingest({ ts: ts + 20_000, deltas: { spaNavCount: 5 } });
  assert.equal(setCalls, 1);
  const cleared = await store.reset();
  assert.equal(setCalls, 2, 'reset() should persist immediately');
  assert.equal(cleared.sessions, 0);
  assert.equal(cleared.totals.spaNavCount || 0, 0);

  // flush() when clean is a no-op
  await store.flush();
  assert.equal(setCalls, 2, 'clean flush() should not write');
});

test('P2-2b: background.js flushes debounced telemetryStore writes on runtime.onSuspend', async () => {
  const bgSrc =
    fs.readFileSync(new URL('../src/background/caches.js', import.meta.url), 'utf8') +
    '\n' +
    fs.readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
  const suspendListeners = [];
  const messageListeners = [];
  const backing = {};
  let setCalls = 0;

  const sandbox = {
    URL,
    Date,
    Math,
    Number,
    Object,
    Array,
    Map,
    Set,
    Promise,
    Uint8Array,
    TextEncoder,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    browser: {
      runtime: {
        getManifest: () => ({ version: '9.9.1' }),
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
        onSuspend: { addListener: (fn) => suspendListeners.push(fn) },
        onMessage: { addListener: (fn) => messageListeners.push(fn) },
      },
      storage: {
        local: {
          async get(key) { return { [key]: backing[key] }; },
          async set(obj) {
            setCalls += 1;
            Object.assign(backing, obj);
          },
        },
        session: {
          async get() { return {}; },
          async set() {},
        },
        onChanged: { addListener() {} },
      },
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(TELEMETRY_STORE_JS, sandbox);
  vm.runInNewContext(bgSrc, sandbox);

  assert.ok(suspendListeners.length >= 1, 'background.js/telemetry-store must register runtime.onSuspend listener');

  // Calling onSuspend when not dirty should be a clean no-op
  for (const fn of suspendListeners) fn();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(setCalls, 0, 'onSuspend with clean store should not write');

  // Ingest a telemetry batch via onMessage (debounced), then trigger onSuspend -> immediate flush
  await new Promise((resolve) => {
    messageListeners[0](
      { type: 'TELEMETRY_INGEST', payload: { ts: Date.UTC(2026, 11, 9, 12, 0, 0), deltas: { spaNavCount: 3 } } },
      {},
      resolve
    );
  });
  assert.equal(setCalls, 0, 'ingest should remain debounced before onSuspend');

  for (const fn of suspendListeners) fn();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(setCalls, 1, 'onSuspend must flush dirty telemetryStore immediately');
});

test('P2-3: polymer-optimizer memoizes hasScrollableAncestor during Shorts wheel bursts and invalidates on target/nav change', () => {
  let computedStyleCalls = 0;
  let wheelHandler = null;
  const winListeners = new Map();
  let fakeNow = 10_000;
  const origDateNow = Date.now;
  Date.now = () => fakeNow;

  try {
    const scroller = {
      addEventListener(type, fn) {
        if (type === 'wheel') wheelHandler = fn;
      },
      scrollTop: 0,
    };
    const nonScrollParent = {
      tagName: 'DIV',
      scrollHeight: 200,
      clientHeight: 100,
      parentElement: scroller,
    };
    const targetA = {
      nodeType: 1,
      tagName: 'SPAN',
      scrollHeight: 20,
      clientHeight: 20,
      parentElement: nonScrollParent,
      closest: () => null,
    };
    const targetB = {
      nodeType: 1,
      tagName: 'SPAN',
      scrollHeight: 20,
      clientHeight: 20,
      parentElement: nonScrollParent,
      closest: () => null,
    };
    const scrollableDrawer = {
      tagName: 'DIV',
      scrollHeight: 500,
      clientHeight: 100,
      parentElement: scroller,
    };
    const drawerTarget = {
      nodeType: 1,
      tagName: 'P',
      scrollHeight: 20,
      clientHeight: 20,
      parentElement: scrollableDrawer,
      closest: () => null,
    };

    const shortsEl = {
      index: 0,
      cowCarousel: true,
      carouselScrollToIndex() {},
      querySelector: (sel) => (sel === '#shorts-container' || sel === 'ytd-shorts-carousel' ? scroller : null),
    };

    const registry = new Map();
    const win = {
      location: { pathname: '/shorts/abc' },
      customElements: {
        get: (name) => registry.get(name),
        define: (name, ctor) => registry.set(name, ctor),
      },
      getComputedStyle(el) {
        computedStyleCalls += 1;
        return { overflowY: el === scrollableDrawer ? 'auto' : 'hidden' };
      },
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      },
    };
    const doc = {
      readyState: 'complete',
      querySelector: (sel) => (sel === 'ytd-shorts' ? shortsEl : null),
      addEventListener() {},
    };

    installPolymerOptimizer({
      win,
      doc,
      config: { ...DEFAULT_CONFIG, disableHeavyTransitions: true },
      stats: createStats(),
      natives: makeNatives(),
    });
    assert.ok(wheelHandler, 'wheel handler should be attached');

    // Burst of 20 wheel events on same target within 200ms -> 1 getComputedStyle call
    for (let i = 0; i < 20; i++) {
      fakeNow += 5;
      wheelHandler({ target: targetA, deltaY: 10, deltaX: 0, deltaMode: 0, preventDefault() {} });
    }
    assert.equal(computedStyleCalls, 1, 'same target within 200ms should hit memoized cache');

    // Sibling target sharing cached ancestor reuses WeakMap entry
    wheelHandler({ target: targetB, deltaY: 10, deltaX: 0, deltaMode: 0, preventDefault() {} });
    assert.equal(computedStyleCalls, 1, 'sibling target with cached ancestor should hit WeakMap cache');

    // SPA navigation invalidates cache even for same target
    for (const fn of winListeners.get('yt-navigate-start') || []) fn();
    wheelHandler({ target: targetB, deltaY: 10, deltaX: 0, deltaMode: 0, preventDefault() {} });
    assert.equal(computedStyleCalls, 2, 'yt-navigate-start should invalidate memoized cache');

    // Scrollable drawer still scrolls natively (no preventDefault)
    let prevented = false;
    wheelHandler({
      target: drawerTarget,
      deltaY: 100,
      deltaX: 0,
      deltaMode: 0,
      preventDefault() {
        prevented = true;
      },
    });
    assert.equal(prevented, false, 'scrollable ancestor should not be prevented');
  } finally {
    Date.now = origDateNow;
  }
});

test('P2-4: player-shield observePopupContainer performs single-pass subtree scan without redundant querySelector', () => {
  let popupMoCb = null;
  let scanCount = 0;
  class MockMO {
    constructor(cb) {
      if (!popupMoCb) popupMoCb = cb;
    }
    observe() {}
    disconnect() {}
  }

  const popupHost = {
    tagName: 'YTD-POPUP-CONTAINER',
    querySelectorAll(sel) {
      if (sel.includes('snackbarViewModelTitle')) scanCount += 1;
      return [];
    },
  };
  const doc = {
    readyState: 'complete',
    querySelector: (sel) => (sel === 'ytd-popup-container' ? popupHost : null),
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener() {},
  };
  const win = {
    location: { pathname: '/watch' },
    MutationObserver: MockMO,
    addEventListener() {},
  };

  installPlayerShield({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, playerShield: true },
    stats: createStats(),
    natives: makeNatives(),
  });
  assert.ok(popupMoCb, 'popup MutationObserver should be registered');

  // Non-toast popup insertion: only 1 querySelectorAll call, 0 querySelector calls
  let qsaCalls = 0;
  let qsCalls = 0;
  const nonToastMenu = {
    tagName: 'TP-YT-IRON-DROPDOWN',
    className: 'style-scope ytd-popup-container',
    querySelectorAll() {
      qsaCalls += 1;
      return [];
    },
    querySelector() {
      qsCalls += 1;
      return null;
    },
  };
  popupMoCb([{ target: popupHost, addedNodes: [nonToastMenu], removedNodes: [] }]);
  assert.equal(qsaCalls, 1, 'should scan addedNode subtree at most once');
  assert.equal(qsCalls, 0, 'should not run redundant querySelector pass');

  // Nested snackbar inside wrapper div is still detected in the single pass
  const beforeScan = scanCount;
  const wrapperWithSnackbar = {
    tagName: 'DIV',
    className: 'wrapper',
    querySelectorAll(sel) {
      assert.ok(sel.includes('.snackbarViewModelTitle'), 'combined selector must include snackbar title');
      return [{ tagName: 'SNACKBAR-CONTAINER', className: '' }];
    },
  };
  popupMoCb([{ target: popupHost, addedNodes: [wrapperWithSnackbar], removedNodes: [] }]);
  // Flush microtask
  return Promise.resolve().then(() => {
    assert.ok(scanCount > beforeScan, 'nested snackbar should still trigger scanSnackbars');
  });
});

test('P2-5: content.css narrows yt-interaction .fill/.stroke to direct children while preserving thumbnail rule', () => {
  assert.ok(
    CONTENT_CSS.includes('yt-interaction > :is(.fill, .stroke)'),
    'content.css should narrow yt-interaction .fill/.stroke to direct child combinator'
  );
  assert.ok(
    !CONTENT_CSS.includes('yt-interaction :is(.fill, .stroke)'),
    'content.css should not keep broad descendant yt-interaction :is(.fill, .stroke)'
  );
  assert.ok(
    CONTENT_CSS.includes('html[data-ytho-instant="1"] yt-thumbnail-view-model img'),
    'content.css must preserve canonical yt-thumbnail-view-model img selector'
  );
});
