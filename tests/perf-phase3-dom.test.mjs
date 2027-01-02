import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import { installSpaHeapGuard } from '../src/core/spa-heap-guard.js';
import { installTelemetryCollector } from '../src/core/telemetry-collector.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';

const ROOT = path.resolve(import.meta.dirname, '..');

function makeNatives() {
  const timeouts = [];
  const idleCbs = [];
  let nextId = 1;
  return {
    timeouts,
    idleCbs,
    natives: {
      setTimeout(fn, delay) {
        const id = nextId++;
        timeouts.push({ id, fn, delay, cleared: false });
        return id;
      },
      clearTimeout(id) {
        const entry = timeouts.find((t) => t.id === id);
        if (entry) entry.cleared = true;
      },
      setInterval(fn, delay) {
        const id = nextId++;
        return id;
      },
      clearInterval() {},
      requestIdleCallback(fn, opts) {
        const id = nextId++;
        idleCbs.push({ id, fn, opts, cancelled: false });
        return id;
      },
      cancelIdleCallback(id) {
        const entry = idleCbs.find((c) => c.id === id);
        if (entry) entry.cancelled = true;
      },
    },
  };
}

test('spa-heap-guard: capture click never calls doc.querySelectorAll("*") synchronously when uncached', () => {
  const { idleCbs, natives } = makeNatives();
  let qsaStarCalls = 0;
  const docListeners = new Map();
  const doc = {
    querySelectorAll(sel) {
      if (sel === '*') qsaStarCalls += 1;
      return new Array(5000);
    },
    querySelector() {
      return null;
    },
    addEventListener(ev, fn) {
      docListeners.set(ev, fn);
    },
    removeEventListener() {},
  };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=abc', origin: 'https://www.youtube.com', pathname: '/watch', assign() {} },
    addEventListener() {},
    removeEventListener() {},
  };
  const ctx = {
    win,
    doc,
    config: { enabled: true, smartSpaHeapReset: true, domNodeResetThreshold: 4000, spaNavResetThreshold: 99, jsHeapResetMB: 0 },
    stats: { spaNavCount: 0, hardResetsTriggered: 0 },
    natives,
  };

  installSpaHeapGuard(ctx, null);
  assert.equal(qsaStarCalls, 0, 'install must not synchronously walk full DOM');
  assert.equal(idleCbs.length, 1, 'initial idle sample should be scheduled');

  // Fire click before initial idle sample completes
  const clickHandler = docListeners.get('click');
  assert.equal(typeof clickHandler, 'function');
  let prevented = false;
  clickHandler({
    defaultPrevented: false,
    button: 0,
    target: { closest: () => ({ href: 'https://www.youtube.com/watch?v=xyz', getAttribute: () => '/watch?v=xyz' }) },
    preventDefault() {
      prevented = true;
    },
  });

  assert.equal(qsaStarCalls, 0, 'click handler must NOT synchronously call querySelectorAll("*")');
  assert.equal(prevented, false, 'click should not trigger hard reset while uncached');

  // Now run the scheduled idle callback -> populates cache
  idleCbs[0].fn();
  assert.equal(qsaStarCalls, 1, 'idle callback samples DOM once');
  assert.equal(ctx.getCachedDomCount(), 5000);
});

test('telemetry-collector: flush/visibilitychange/pagehide never fall back to synchronous querySelectorAll("*")', () => {
  const { idleCbs, natives } = makeNatives();
  let qsaStarCalls = 0;
  let gebtnStarCalls = 0;
  const flushedBatches = [];
  const docListeners = new Map();
  const winListeners = new Map();

  const doc = {
    hidden: false,
    querySelectorAll(sel) {
      if (sel === '*') qsaStarCalls += 1;
      return new Array(3210);
    },
    getElementsByTagName(tag) {
      if (tag === '*') gebtnStarCalls += 1;
      return { length: 3210 };
    },
    addEventListener(ev, fn) {
      docListeners.set(ev, fn);
    },
    removeEventListener() {},
  };
  const win = {
    top: null,
    location: { pathname: '/watch' },
    performance: { now: () => 1000, memory: { usedJSHeapSize: 100 * 1048576 } },
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    dispatchEvent(ev) {
      flushedBatches.push(JSON.parse(ev.detail));
    },
    addEventListener(ev, fn) {
      winListeners.set(ev, fn);
    },
    removeEventListener() {},
  };
  win.top = win;

  const ctx = {
    win,
    doc,
    stats: { spaNavCount: 0 },
    natives,
  };

  const collector = installTelemetryCollector(ctx);
  collector.flush();
  assert.equal(qsaStarCalls, 0, 'flush() must not synchronously call querySelectorAll("*")');
  assert.equal(flushedBatches.length, 1);
  assert.equal(flushedBatches[0].resources.domNodes, null);
  assert.equal(idleCbs.length, 1, 'should schedule idle DOM sample when getCachedDomCount is absent');

  // visibilitychange (hidden) and pagehide must also not run sync querySelectorAll("*")
  ctx.stats.spaNavCount += 1;
  doc.hidden = true;
  docListeners.get('visibilitychange')();
  ctx.stats.spaNavCount += 1;
  winListeners.get('pagehide')();
  assert.equal(qsaStarCalls, 0, 'visibilitychange and pagehide must not synchronously call querySelectorAll("*")');

  // When idle callback runs while visible, it populates lastDomNodes via getElementsByTagName('*')
  doc.hidden = false;
  idleCbs[0].fn();
  assert.equal(qsaStarCalls, 0);
  assert.equal(gebtnStarCalls, 1);
  ctx.stats.spaNavCount += 1;
  collector.flush();
  assert.equal(flushedBatches[flushedBatches.length - 1].resources.domNodes, 3210);
  collector.destroy();
});

test('memory-reclaimer: throttles scroll scanImages cooldown and defers visibilitychange purgeNow (cancelled if visible again)', () => {
  const { timeouts, idleCbs, natives } = makeNatives();
  let imgScanCalls = 0;
  let hiddenPageQueryCalls = 0;
  const docListeners = new Map();
  const winListeners = new Map();

  const activePage = {
    scrollHeight: 2400,
    querySelectorAll(sel) {
      if (sel === 'img[src]') imgScanCalls += 1;
      return [];
    },
  };
  const doc = {
    hidden: false,
    readyState: 'complete',
    documentElement: { setAttribute() {}, removeAttribute() {} },
    querySelector(sel) {
      if (sel === 'ytd-page-manager > :not([hidden])') return activePage;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'ytd-page-manager > [hidden]') hiddenPageQueryCalls += 1;
      return [];
    },
    getElementById() {
      return null;
    },
    addEventListener(ev, fn) {
      docListeners.set(ev, fn);
    },
    removeEventListener() {},
  };
  const win = {
    location: { href: 'https://www.youtube.com/', pathname: '/' },
    IntersectionObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    addEventListener(ev, fn) {
      winListeners.set(ev, fn);
    },
    removeEventListener() {},
  };

  const ctx = {
    win,
    doc,
    config: {
      enabled: true,
      offloadOffscreenImages: true,
      imageOffloadMarginPx: 1200,
      pruneLiveChat: false,
    },
    stats: { imagesOffloaded: 0, imagesRestored: 0, currentlyOffloadedImages: 0, previewPlayersCleaned: 0 },
    natives,
  };

  installMemoryReclaimer(ctx);

  // 1. Scroll reclaim cooldown: first scroll triggers scanImages, second scroll within cooldown skips it
  const scrollHandler = winListeners.get('scroll');
  assert.equal(typeof scrollHandler, 'function');
  const realNow = Date.now;
  let nowMs = 100_000;
  Date.now = () => nowMs;
  try {
    scrollHandler();
    nowMs += 1600;
    const t1 = timeouts.find((t) => !t.cleared && t.delay === 1500 && t.fn.name === 'onScrollReclaimTimer');
    assert.ok(t1, 'scroll reclaim timer scheduled');
    t1.fn();
    assert.ok(idleCbs.length >= 1);
    idleCbs[idleCbs.length - 1].fn();
    assert.equal(imgScanCalls, 1, 'first scroll reclaim scans activePage');

    // Second scroll 3s later (well inside 20s cooldown) -> must NOT re-scan
    scrollHandler();
    nowMs += 3000;
    const t2 = timeouts.findLast((t) => !t.cleared && t.fn.name === 'onScrollReclaimTimer');
    t2.fn();
    idleCbs[idleCbs.length - 1].fn();
    assert.equal(imgScanCalls, 1, 'second scroll within cooldown must skip scanImages');
  } finally {
    Date.now = realNow;
  }

  // 2. visibilitychange (hidden) defers purgeNow() instead of running synchronously
  const visHandler = docListeners.get('visibilitychange');
  assert.equal(typeof visHandler, 'function');
  doc.hidden = true;
  visHandler();
  assert.equal(hiddenPageQueryCalls, 0, 'visibilitychange(hidden) must NOT call purgeNow() synchronously');

  // If tab becomes visible again before timer fires, deferred purge is cancelled
  doc.hidden = false;
  visHandler();
  for (const t of timeouts) {
    if (!t.cleared && t.delay === 0) t.fn();
  }
  assert.equal(hiddenPageQueryCalls, 0, 'deferred purgeNow() must be cancelled when tab becomes visible again');
});

test('content.css: deduplicates #secondary overlap and splits hot :is(...) chains', () => {
  const css = fs.readFileSync(path.join(ROOT, 'extension/content.css'), 'utf8');
  assert.equal(
    css.includes('html[data-ytho-contain="1"] #secondary yt-lockup-view-model:nth-child(n+7)'),
    false,
    'redundant #secondary yt-lockup-view-model:nth-child(n+7) rule should be removed'
  );
  assert.equal(
    css.includes('html[data-ytho-contain="1"] #secondary ytd-compact-video-renderer:nth-child(n+7)'),
    false,
    'redundant #secondary ytd-compact-video-renderer:nth-child(n+7) rule should be removed'
  );
  assert.ok(
    css.includes('ytd-watch-next-secondary-results-renderer :is(#items, #contents) > :is(ytd-compact-video-renderer, yt-lockup-view-model'),
    'direct-child secondary results content-visibility rule must remain'
  );
  assert.ok(
    css.includes('html[data-ytho-fb="1"][dark] > body'),
    'body rule should use direct child combinator'
  );
});

test('live-chat.js: batches img hinting asynchronously instead of synchronous querySelectorAll("img") in MutationObserver', () => {
  const src = fs.readFileSync(path.join(ROOT, 'extension/live-chat.js'), 'utf8');
  let observerCb = null;
  let idleCb = null;
  let qsaCalls = 0;

  const itemsContainer = {
    isConnected: true,
    children: [],
    parentNode: null,
  };
  const sandbox = {
    globalThis: {},
    document: {
      hidden: false,
      documentElement: { setAttribute() {}, removeAttribute() {} },
      querySelector(sel) {
        if (sel === 'yt-live-chat-item-list-renderer #items') return itemsContainer;
        return null;
      },
      addEventListener() {},
      removeEventListener() {},
    },
    window: {
      addEventListener() {},
      removeEventListener() {},
    },
    MutationObserver: class {
      constructor(cb) {
        observerCb = cb;
      }
      observe() {}
      disconnect() {}
    },
    requestIdleCallback(fn) {
      idleCb = fn;
      return 1;
    },
    cancelIdleCallback() {},
    setTimeout() {
      return 1;
    },
    clearTimeout() {},
    setInterval() {
      return 1;
    },
    clearInterval() {},
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox);

  assert.equal(typeof observerCb, 'function');

  const img = { decoding: 'auto', loading: 'auto' };
  const msgWithImg = {
    nodeType: 1,
    tagName: 'YT-LIVE-CHAT-TEXT-MESSAGE-RENDERER',
    isConnected: true,
    childElementCount: 2,
    querySelectorAll(sel) {
      if (sel === 'img') {
        qsaCalls += 1;
        return [img];
      }
      return [];
    },
  };
  const textOnlyMsg = {
    nodeType: 1,
    tagName: 'SPAN',
    isConnected: true,
    childElementCount: 0,
    querySelectorAll() {
      qsaCalls += 1;
      return [];
    },
  };

  observerCb([{ addedNodes: [msgWithImg, textOnlyMsg] }]);
  assert.equal(qsaCalls, 0, 'MutationObserver callback must NOT synchronously query images');
  assert.equal(img.decoding, 'auto', 'img hinting should be deferred until idle batch');
  assert.equal(typeof idleCb, 'function', 'idle batch callback should be scheduled');

  idleCb();
  assert.equal(qsaCalls, 1, 'only message with child elements is scanned in deferred batch');
  assert.equal(img.decoding, 'async');
  assert.equal(img.loading, 'lazy');
});
