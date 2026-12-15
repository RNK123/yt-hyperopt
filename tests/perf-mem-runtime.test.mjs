import test from 'node:test';
import assert from 'node:assert/strict';
import { installTitleAntiTranslate } from '../src/core/title-antitranslate.js';
import { installSpaHeapGuard } from '../src/core/spa-heap-guard.js';
import { installMemoryReclaimer, TRANSPARENT_1X1_GIF } from '../src/core/memory-reclaimer.js';
import { installMediaOptimizer } from '../src/core/media-optimizer.js';
import { installTelemetryCollector } from '../src/core/telemetry-collector.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

test('title-antitranslate skips scans while hidden, scans only added subtrees, and omits mobile selectors on desktop', async () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const observers = [];
  let docQsaCalls = 0;
  let lastDocSelector = '';

  const addedCard = {
    nodeType: 1,
    tagName: 'A',
    isConnected: true,
    children: [],
    textContent: 'Translated Added',
    getAttribute: (k) => (k === 'href' ? '/watch?v=AddedVid001' : null),
    hasAttribute: (k) => k === 'href',
    setAttribute() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    matches: () => true,
  };

  let subtreeQsaCalls = 0;
  const addedWrapper = {
    nodeType: 1,
    tagName: 'DIV',
    isConnected: true,
    matches: () => false,
    querySelectorAll() {
      subtreeQsaCalls += 1;
      return [addedCard];
    },
  };

  const doc = {
    readyState: 'complete',
    hidden: true,
    title: 'YouTube',
    body: { nodeType: 1 },
    documentElement: { nodeType: 1 },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll(sel) {
      docQsaCalls += 1;
      lastDocSelector = sel;
      return [];
    },
  };

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      observers.push(this);
    }
    observe() {}
    disconnect() {}
  }

  const win = {
    location: { hostname: 'www.youtube.com', pathname: '/', href: 'https://www.youtube.com/' },
    MutationObserver: FakeMutationObserver,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener() {},
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ title: 'Original Added Title' }) }),
  };

  const pendingTimers = [];
  const handle = installTitleAntiTranslate({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, disableAutoTranslateTitles: true },
    stats: createStats(),
    natives: {
      setTimeout: (fn) => {
        const id = pendingTimers.length + 1;
        pendingTimers.push({ id, fn, cleared: false });
        return id;
      },
      clearTimeout: (id) => {
        const t = pendingTimers.find((x) => x.id === id);
        if (t) t.cleared = true;
      },
      fetch: win.fetch,
    },
  });
  const flushTimers = () => {
    while (pendingTimers.length > 0) {
      const t = pendingTimers.shift();
      if (!t.cleared) t.fn();
    }
  };

  // Hidden on boot -> zero doc.querySelectorAll scans
  flushTimers();
  assert.equal(docQsaCalls, 0);

  // Becoming visible triggers one full scan
  doc.hidden = false;
  for (const fn of docListeners.get('visibilitychange') || []) fn();
  flushTimers();
  assert.equal(docQsaCalls, 1);
  assert.equal(lastDocSelector.includes(':has('), false, 'feedCardSelector must not use :has()');
  assert.equal(lastDocSelector.includes('ytm-video-with-context-renderer'), false);
  assert.equal(lastDocSelector.includes('ytm-compact-video-renderer'), false);

  // Incremental MutationObserver insertion scans ONLY the added subtree, NOT full document
  docQsaCalls = 0;
  observers[0].cb([{ addedNodes: [addedWrapper] }]);
  flushTimers();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(docQsaCalls, 0);
  assert.equal(subtreeQsaCalls, 1);
  assert.equal(addedCard.textContent, 'Original Added Title');

  // Recycled Polymer node with aria-hidden="true" must NOT be permanently blacklisted in rejectedNodes
  let isAriaHidden = true;
  const recycledCard = {
    nodeType: 1,
    tagName: 'A',
    isConnected: true,
    children: [],
    textContent: 'Translated Recycled',
    getAttribute: (k) => (k === 'href' ? '/watch?v=AddedVid001' : k === 'aria-hidden' ? (isAriaHidden ? 'true' : null) : null),
    hasAttribute: (k) => k === 'href' || (k === 'aria-hidden' && isAriaHidden),
    setAttribute() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    matches: () => true,
  };
  const recycledWrap = {
    nodeType: 1,
    tagName: 'DIV',
    isConnected: true,
    matches: () => false,
    querySelectorAll: () => [recycledCard],
  };
  observers[0].cb([{ addedNodes: [recycledWrap] }]);
  flushTimers();
  assert.equal(recycledCard.textContent, 'Translated Recycled', 'aria-hidden node must be skipped while hidden');
  isAriaHidden = false;
  observers[0].cb([{ addedNodes: [recycledWrap] }]);
  flushTimers();
  assert.equal(recycledCard.textContent, 'Original Added Title', 'unhidden recycled node must be restored');

  handle.destroy();
});

test('spa-heap-guard skips hasActiveUnsavedQueue DOM queries when below threshold', () => {
  let clickHandler = null;
  let querySelectorCalls = 0;
  const doc = {
    readyState: 'complete',
    addEventListener(type, fn) {
      if (type === 'click') clickHandler = fn;
    },
    querySelector() {
      querySelectorCalls += 1;
      return null;
    },
    getElementsByTagName: () => ({ length: 100 }),
  };
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/', assign() {} },
    addEventListener() {},
    performance: { memory: { usedJSHeapSize: 10 * 1024 * 1024 } },
  };
  installSpaHeapGuard({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, jsHeapResetMB: 500, domNodeResetThreshold: 20000, spaNavResetThreshold: 30 },
    stats: createStats(),
    natives: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
  });

  let closestCalls = 0;
  clickHandler({
    defaultPrevented: false,
    button: 0,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    target: {
      closest: () => {
        closestCalls += 1;
        return {
          href: 'https://www.youtube.com/watch?v=abc12345678',
          target: '',
          hasAttribute: () => false,
          getAttribute: () => '/watch?v=abc12345678',
        };
      },
    },
  });

  assert.equal(closestCalls, 0);
  assert.equal(querySelectorCalls, 0);
});

test('memory-reclaimer disconnects detached preview host, prefers querySelectorAll(img[src]), uses 20s hidden timer, and applies post-restore cooldown', () => {
  let ioCallback = null;
  class MockIO {
    constructor(cb) { ioCallback = cb; }
    observe() {}
    disconnect() {}
  }
  let previewDisconnected = false;
  class MockMO {
    observe() {}
    disconnect() { previewDisconnected = true; }
  }

  const timers = [];
  const docListeners = new Map();
  let tagNameCalls = 0;
  let qsaImgCalls = 0;
  const previewHost = { isConnected: true, hidden: false, hasAttribute: () => true };

  const attrs = new Map([['src', 'https://i.ytimg.com/vi/xyz/hqdefault.jpg']]);
  const img = {
    tagName: 'IMG',
    isConnected: true,
    naturalWidth: 320,
    naturalHeight: 180,
    closest: () => null,
    hasAttribute: (k) => attrs.has(k),
    getAttribute: (k) => attrs.get(k) ?? null,
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => attrs.delete(k),
  };

  const root = { setAttribute() {}, removeAttribute() {}, getAttribute: () => null };
  const doc = {
    readyState: 'complete',
    hidden: false,
    documentElement: root,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    getElementById: () => null,
    getElementsByTagName(tag) {
      if (tag === 'img') tagNameCalls += 1;
      return [img];
    },
    querySelector(sel) {
      if (sel === 'ytd-video-preview') return previewHost;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'img[src]') {
        qsaImgCalls += 1;
        return [img];
      }
      return [];
    },
  };

  const ricQueue = [];
  const win = {
    IntersectionObserver: MockIO,
    MutationObserver: MockMO,
    setTimeout: (fn, delay) => {
      const id = timers.length + 1;
      timers.push({ id, fn, delay, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    setInterval: () => 1,
  };
  const natives = {
    setTimeout: win.setTimeout,
    clearTimeout: win.clearTimeout,
    setInterval: win.setInterval,
    requestIdleCallback: (fn) => { ricQueue.push(fn); return ricQueue.length; },
    cancelIdleCallback: () => {},
  };

  const handle = installMemoryReclaimer({ win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });
  handle.purgeNow();

  // Prefers querySelectorAll('img[src]') over getElementsByTagName('img') (P2-1c)
  assert.ok(qsaImgCalls >= 1);
  assert.equal(tagNameCalls, 0);

  // Detached previewHost is disconnected on onNavigate()
  previewHost.isConnected = false;
  handle.onNavigate();
  assert.equal(previewDisconnected, true);

  // Offload -> restore -> immediate IO non-intersecting is skipped by 8s post-restore cooldown
  ioCallback([{ target: img, isIntersecting: false }]);
  while (ricQueue.length) ricQueue.shift()();
  assert.equal(img.getAttribute('src'), TRANSPARENT_1X1_GIF);

  ioCallback([{ target: img, isIntersecting: true }]);
  assert.equal(img.getAttribute('src'), 'https://i.ytimg.com/vi/xyz/hqdefault.jpg');

  ioCallback([{ target: img, isIntersecting: false }]);
  while (ricQueue.length) ricQueue.shift()();
  assert.equal(img.getAttribute('src'), 'https://i.ytimg.com/vi/xyz/hqdefault.jpg');

  // Hidden-tab visible offload timer is 20_000ms (not 1_000ms)
  doc.hidden = true;
  for (const fn of docListeners.get('visibilitychange') || []) fn();
  assert.ok(timers.some((t) => !t.cleared && t.delay === 20_000));
});

test('media-optimizer omits timeupdate listener and enforces 45s visible minFreedSec', () => {
  const docListeners = new Map();
  let removed = 0;
  const video = {
    tagName: 'VIDEO',
    paused: false,
    ended: false,
    seeking: false,
    readyState: 4,
    duration: 600,
    currentTime: 100,
    getBoundingClientRect: () => ({ width: 640, height: 360 }),
  };
  let bufStart = 55; // safeCutoff = 100 - 15 = 85 => freedSec = 30 (< 45)
  class MockMediaSource {
    constructor() { this.readyState = 'open'; }
    addSourceBuffer() {
      return {
        updating: false,
        buffered: { length: 1, start: () => bufStart, end: () => 200 },
        remove: () => { removed += 1; },
      };
    }
  }
  const win = { MediaSource: MockMediaSource, WeakRef, setInterval: () => 1 };
  const doc = {
    hidden: false,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    querySelectorAll: (sel) => (sel === 'video' ? [video] : []),
    querySelector: () => null,
  };
  const handle = installMediaOptimizer({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, keepPastBufferSeconds: 15 },
    stats: createStats(),
    natives: { setInterval: win.setInterval },
  });

  assert.equal(docListeners.get('timeupdate'), undefined);

  const ms = new win.MediaSource();
  ms.addSourceBuffer('video/mp4');
  handle.trimNow();
  assert.equal(removed, 0);

  bufStart = 30; // freedSec = 85 - 30 = 55 (>= 45)
  handle.trimNow();
  assert.equal(removed, 1);
});

test('telemetry-collector releases detached movie_player on navigate-start and filters errors without concat', () => {
  const winListeners = new Map();
  const docListeners = new Map();
  let getByIdCalls = 0;
  const mp1 = { isConnected: true, contains: () => true };
  const mp2 = { isConnected: true, contains: () => true };
  const batches = [];

  const win = {
    top: null,
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=abc12345678' },
    performance: { now: () => 100 },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    dispatchEvent(ev) {
      if (ev.type === 'yt-hyperopt:telemetry-flush') {
        batches.push(typeof ev.detail === 'string' ? JSON.parse(ev.detail) : ev.detail);
      }
      return true;
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener() {},
  };
  win.top = win;

  const doc = {
    hidden: false,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener() {},
    getElementById(id) {
      if (id === 'movie_player') {
        getByIdCalls += 1;
        return getByIdCalls === 1 ? mp1 : mp2;
      }
      return null;
    },
  };

  const collector = installTelemetryCollector({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, setInterval: () => 1, clearInterval() {} },
    emit: (b) => batches.push(b),
  });

  // Prime cachedMoviePlayer via trusted click
  for (const fn of docListeners.get('click') || []) fn({ isTrusted: true, target: {} });
  assert.equal(getByIdCalls, 1);

  // Detach mp1 and fire yt-navigate-start -> next click must re-query movie_player
  mp1.isConnected = false;
  for (const fn of winListeners.get('yt-navigate-start') || []) fn();
  for (const fn of docListeners.get('click') || []) fn({ isTrusted: true, target: {} });
  assert.equal(getByIdCalls, 2);

  // Error filter matches stack/filename/msg individually
  for (const fn of winListeners.get('error') || []) {
    fn({ filename: 'https://www.youtube.com/base.js', message: 'unrelated', error: { stack: 'at base.js:1' } });
    fn({ filename: 'moz-extension://abc/content.js', message: 'boom', error: { stack: '' } });
  }
  for (const fn of winListeners.get('pagehide') || []) fn();
  const events = batches.flatMap((b) => b.events || []);
  assert.equal(events.length, 1);
  assert.equal(events[0].code, 'error');

  collector.destroy();
});
