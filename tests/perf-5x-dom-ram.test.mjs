import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { installTitleAntiTranslate } from '../src/core/title-antitranslate.js';
import { installSpaHeapGuard } from '../src/core/spa-heap-guard.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';
import { mrPruneActiveContainer } from '../src/core/memory-reclaimer/dom-pruner.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONTENT_CSS = fs.readFileSync(path.join(ROOT, 'extension/content.css'), 'utf8');
const LIVE_CHAT_SRC = fs.readFileSync(path.join(ROOT, 'extension/live-chat.js'), 'utf8');

test('title-antitranslate: scopes observer to ytd-page-manager, re-binds on mount, ignores player/popup/chat, splits active scan, and defers mid-scroll', () => {
  const winListeners = new Map();
  const timers = [];
  let pageManager = null;
  const appEl = { tagName: 'YTD-APP' };
  const bodyEl = { tagName: 'BODY' };
  const observedTargets = [];
  let disconnectCount = 0;
  let moCallback = null;
  let activeTitleQueryCount = 0;
  let feedQueryCount = 0;

  class FakeMutationObserver {
    constructor(cb) {
      moCallback = cb;
    }
    observe(target) {
      observedTargets.push(target);
    }
    disconnect() {
      disconnectCount += 1;
    }
  }

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', pathname: '/watch' },
    MutationObserver: FakeMutationObserver,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener() {},
  };

  const doc = {
    readyState: 'complete',
    hidden: false,
    body: bodyEl,
    documentElement: bodyEl,
    addEventListener() {},
    querySelector(sel) {
      if (sel === 'ytd-page-manager') return pageManager;
      if (sel === 'ytd-app') return appEl;
      if (sel === '.ytp-title-link') {
        activeTitleQueryCount += 1;
        return null;
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes('ytd-watch-metadata')) {
        activeTitleQueryCount += 1;
        return [];
      }
      feedQueryCount += 1;
      return [];
    },
  };

  const natives = {
    setTimeout(fn, ms) {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
  };

  const tat = installTitleAntiTranslate({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, disableAutoTranslateTitles: true },
    stats: createStats(),
    natives,
  });

  // 1. Before ytd-page-manager mounts, temporarily observes ytd-app
  assert.equal(observedTargets[0], appEl);
  const initialActiveQueries = activeTitleQueryCount;

  // 2. When ytd-page-manager appears on next mutation, disconnects and re-binds to ytd-page-manager
  pageManager = { tagName: 'YTD-PAGE-MANAGER' };
  const playerNode = { nodeType: 1, id: 'movie_player', tagName: 'DIV', closest: (s) => (s.includes('#movie_player') ? {} : null) };
  moCallback([{ target: playerNode, addedNodes: [{ nodeType: 1, tagName: 'SPAN', closest: () => ({}) }] }]);
  assert.equal(disconnectCount, 1, 'Must disconnect temporary observer once ytd-page-manager appears');
  assert.equal(observedTargets[1], pageManager, 'Must re-bind observer to ytd-page-manager');

  // 3. Ignored mutations (#movie_player / ytd-popup-container / yt-live-chat-renderer) schedule zero scans
  const timersBeforeIgnored = timers.length;
  for (const ignored of [
    { nodeType: 1, id: 'movie_player', tagName: 'DIV' },
    { nodeType: 1, id: 'shorts-player', tagName: 'DIV' },
    { nodeType: 1, tagName: 'YTD-POPUP-CONTAINER' },
    { nodeType: 1, tagName: 'YT-LIVE-CHAT-RENDERER' },
  ]) {
    moCallback([{ target: ignored, addedNodes: [{ nodeType: 1, tagName: 'DIV' }] }]);
  }
  assert.equal(timers.length, timersBeforeIgnored, 'Ignored container mutations must not schedule scans');

  // 4. Feed-card mutation does NOT re-run scanActiveVideo()
  const feedCardNode = {
    nodeType: 1,
    tagName: 'YTD-RICH-ITEM-RENDERER',
    isConnected: true,
    closest: () => null,
    matches: () => false,
    querySelectorAll: () => [],
  };
  moCallback([{ target: pageManager, addedNodes: [feedCardNode] }]);
  const pendingTimer = timers.find((t) => !t.cleared);
  assert.ok(pendingTimer, 'Feed-card mutation schedules debounced scan');
  pendingTimer.cleared = true;
  pendingTimer.fn();
  assert.equal(activeTitleQueryCount, initialActiveQueries, 'Feed-card mutation must NOT trigger scanActiveVideo()');

  // 5. Watch-metadata mutation DOES trigger scanActiveVideo()
  const metaNode = {
    nodeType: 1,
    tagName: 'YTD-WATCH-METADATA',
    isConnected: true,
    closest: (s) => (s.includes('ytd-watch-metadata') ? {} : null),
    matches: () => false,
    querySelectorAll: () => [],
  };
  moCallback([{ target: metaNode, addedNodes: [metaNode] }]);
  const metaTimer = timers.find((t) => !t.cleared);
  assert.ok(metaTimer);
  metaTimer.cleared = true;
  metaTimer.fn();
  assert.ok(activeTitleQueryCount > initialActiveQueries, 'Watch-metadata mutation must trigger scanActiveVideo()');

  // 6. Active scroll defers scanNow() instead of running querySelectorAll mid-scroll
  const scrollHandlers = winListeners.get('scroll') || [];
  assert.ok(scrollHandlers.length > 0, 'Must register passive scroll listener');
  for (const h of scrollHandlers) h();
  const feedQueriesBeforeScrollScan = feedQueryCount;
  const timersBeforeScrollScan = timers.length;
  tat.scanNow();
  assert.equal(feedQueryCount, feedQueriesBeforeScrollScan, 'scanNow() must not run querySelectorAll mid-scroll');
  assert.ok(timers.length > timersBeforeScrollScan, 'scanNow() must defer via timer while scroll is active');

  tat.destroy();
});

test('spa-heap-guard: click never runs synchronous soft reclaim or DOM scan, schedules async soft reclaim when elevated, and rate-limits nav-finish DOM sampling to 30s', () => {
  const winListeners = new Map();
  const docListeners = new Map();
  const timers = [];
  const idles = [];
  let domCount = 30_000; // 78.9% of 38,000 (>= 0.7 threshold, < 1.0 hard reset)
  let domScanCalls = 0;
  let softReclaimCalls = 0;
  let beforeResetCalls = 0;
  let assignedUrl = null;

  const win = {
    location: {
      href: 'https://www.youtube.com/watch?v=aaa',
      origin: 'https://www.youtube.com',
      pathname: '/watch',
      search: '?v=aaa',
      assign: (u) => { assignedUrl = u; },
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
  };
  const doc = {
    readyState: 'complete',
    addEventListener(type, fn) { docListeners.set(type, fn); },
    querySelector: () => null,
    getElementById: () => null,
    getElementsByTagName() {
      domScanCalls += 1;
      return { length: domCount };
    },
  };
  const natives = {
    setTimeout(fn, ms) {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    requestIdleCallback(fn) {
      const id = idles.length + 1;
      idles.push({ id, fn });
      return id;
    },
    cancelIdleCallback() {},
  };

  installSpaHeapGuard(
    {
      win,
      doc,
      config: { ...DEFAULT_CONFIG, smartSpaHeapReset: true, domNodeResetThreshold: 38_000, spaNavResetThreshold: 55 },
      stats: createStats(),
      natives,
      onBeforeReset() { beforeResetCalls += 1; },
    },
    { onNavigate() { softReclaimCalls += 1; } }
  );

  // Flush initial idle DOM sample -> caches 30,000
  for (const idle of idles.splice(0)) idle.fn();
  assert.equal(domScanCalls, 1);

  const fireClick = (href) => {
    let prevented = false;
    docListeners.get('click')({
      defaultPrevented: false,
      button: 0,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      preventDefault: () => { prevented = true; },
      stopImmediatePropagation: () => {},
      target: { closest: () => ({ href, target: '', hasAttribute: () => false }) },
    });
    return prevented;
  };

  // 1. Approaching threshold (30k >= 0.7 * 38k): click schedules async soft reclaim in idle without blocking synchronously
  assert.equal(fireClick('https://www.youtube.com/watch?v=bbb'), false);
  assert.equal(softReclaimCalls, 0, 'Soft reclaim must NOT run synchronously in click');
  assert.equal(domScanCalls, 1, 'DOM scan must NOT run synchronously in click');
  assert.ok(idles.length > 0, 'Approaching threshold must schedule async soft reclaim in idle');

  // Running the idle task executes soft reclaim + schedules DOM sample
  for (const idle of idles.splice(0)) idle.fn();
  assert.equal(softReclaimCalls, 1);
  assert.equal(beforeResetCalls, 1);

  // 2. Rapid yt-navigate-finish within 30s does NOT re-run sampleDomCount()
  domCount = 45_000;
  for (const idle of idles.splice(0)) idle.fn(); // refreshes cachedDomCount to 45,000
  const scansAfterIdle = domScanCalls;
  const navFinishHandlers = winListeners.get('yt-navigate-finish') || [];
  for (const h of navFinishHandlers) h();
  for (const t of timers.splice(0)) if (!t.cleared) t.fn();
  for (const idle of idles.splice(0)) idle.fn();
  assert.equal(domScanCalls, scansAfterIdle, 'yt-navigate-finish must rate-limit sampleDomCount() to once per 30s');

  // 3. Even above threshold (45k >= 38k), click uses cachedDomCount in O(1) without synchronous DOM scan or soft reclaim
  const scansBeforeResetClick = domScanCalls;
  const softBeforeResetClick = softReclaimCalls;
  assert.equal(fireClick('https://www.youtube.com/watch?v=ccc'), true);
  assert.equal(domScanCalls, scansBeforeResetClick, 'Click must never call getElementsByTagName(*) synchronously');
  assert.equal(softReclaimCalls, softBeforeResetClick, 'Click must never call runSoftReclaim() synchronously');
  assert.equal(assignedUrl, 'https://www.youtube.com/watch?v=ccc');
});

test('dom-pruner: mrPruneActiveContainer uses O(log N) binary search, guards uninitialized rect.height===0, and prunes far-below-viewport tail when scrollY > 120', () => {
  let rectCalls = 0;
  const makeItems = (n, height = 200) => {
    const kids = [];
    for (let i = 0; i < n; i++) {
      const top = i * height;
      kids.push({
        tagName: 'YTD-RICH-ITEM-RENDERER',
        getAttribute: () => null,
        getBoundingClientRect() {
          rectCalls += 1;
          return { top, bottom: top + height, height };
        },
      });
    }
    return kids;
  };

  // 1. O(log N) binary search on 200 items while scrolled down (scrollY = 500, vh = 800 -> cutoff = 2200)
  const kids = makeItems(200, 200);
  const polyEl = {
    data: { contents: Array.from({ length: kids.length }, (_, i) => ({ id: i })) },
    splice(path, start, count) {
      if (path === 'data.contents') {
        this.data.contents.splice(start, count);
        kids.splice(start, count);
      }
    },
  };
  const removed = mrPruneActiveContainer({ innerHeight: 800, scrollY: 500 }, {}, createStats(), polyEl, { children: kids }, 20, 32);
  assert.ok(removed > 100, 'Must prune far-below-viewport tail items even when scrollY > 120');
  assert.equal(kids.length, 20, 'Must preserve keepCount items');
  assert.ok(rectCalls <= 12, `Expected O(log N) <= 12 getBoundingClientRect calls for 200 items, got ${rectCalls}`);

  // 2. Uninitialized layout (rect.height === 0) must bail safely without pruning
  const zeroKids = makeItems(60, 0);
  const zeroEl = {
    data: { contents: Array.from({ length: zeroKids.length }, (_, i) => ({ id: i })) },
    splice() { throw new Error('must not splice uninitialized layout'); },
  };
  assert.equal(mrPruneActiveContainer({ innerHeight: 800, scrollY: 0 }, {}, createStats(), zeroEl, { children: zeroKids }, 20, 32), 0);
});

test('memory-reclaimer: prefers getElementsByTagName(img), defers verifyImageNotExcluded to idle, avoids scrollHeight, prunes watch sections on nav-start, and defaults imageOffloadMarginPx=1200', () => {
  assert.equal(DEFAULT_CONFIG.imageOffloadMarginPx, 1200);

  const winListeners = new Map();
  const timers = [];
  const idles = [];
  let ioCallback = null;
  let ioOptions = null;
  let scrollHeightReads = 0;
  let qsaImgSrcCalls = 0;
  let getByTagImgCalls = 0;
  let naturalWidthReads = 0;
  let commentsSpliced = 0;
  let secondarySpliced = 0;

  class FakeIO {
    constructor(cb, opts) {
      ioCallback = cb;
      ioOptions = opts;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const fakeImg = {
    tagName: 'IMG',
    isConnected: true,
    complete: true,
    parentElement: null,
    _attrs: new Map([['src', 'https://i.ytimg.com/vi/abc/hqdefault.jpg']]),
    hasAttribute(k) { return this._attrs.has(k); },
    getAttribute(k) { return this._attrs.get(k) ?? null; },
    setAttribute(k, v) { this._attrs.set(k, v); },
    removeAttribute(k) { this._attrs.delete(k); },
    get naturalWidth() {
      naturalWidthReads += 1;
      return 320;
    },
    get naturalHeight() { return 180; },
  };
  const noSrcImg = {
    tagName: 'IMG',
    isConnected: true,
    hasAttribute: () => false,
    getAttribute: () => null,
  };

  const commentsIsr = {
    data: { contents: Array.from({ length: 12 }, (_, i) => ({ id: i })) },
    splice(_p, s, c) { commentsSpliced += c; this.data.contents.splice(s, c); },
  };
  const secondaryIsr = {
    data: { contents: Array.from({ length: 12 }, (_, i) => ({ id: i })) },
    splice(_p, s, c) { secondarySpliced += c; this.data.contents.splice(s, c); },
  };
  const watchPage = {
    tagName: 'YTD-WATCH-FLEXY',
    childElementCount: 3,
    get scrollHeight() {
      scrollHeightReads += 1;
      return 4000;
    },
    getElementsByTagName(tag) {
      if (tag === 'img') {
        getByTagImgCalls += 1;
        return [fakeImg, noSrcImg];
      }
      return [];
    },
    querySelector(sel) {
      if (sel === '#contents') return { childElementCount: 10 };
      if (sel === 'ytd-comments ytd-item-section-renderer') return commentsIsr;
      if (sel === '#secondary ytd-watch-next-secondary-results-renderer') {
        return { querySelector: (s) => (s === 'ytd-item-section-renderer' ? secondaryIsr : null) };
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'img[src]') qsaImgSrcCalls += 1;
      return [];
    },
  };

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=abc', pathname: '/watch' },
    IntersectionObserver: FakeIO,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    documentElement: { setAttribute() {}, removeAttribute() {} },
    addEventListener() {},
    getElementsByTagName(tag) {
      if (tag === 'img') {
        getByTagImgCalls += 1;
        return [fakeImg, noSrcImg];
      }
      return [];
    },
    querySelector(sel) {
      if (sel.includes('ytd-watch-flexy:not([hidden])')) return watchPage;
      if (sel === 'ytd-page-manager > :not([hidden])') return watchPage;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'img[src]') qsaImgSrcCalls += 1;
      return [];
    },
  };
  const natives = {
    setTimeout(fn, ms) {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    requestIdleCallback(fn) {
      const id = idles.length + 1;
      idles.push({ id, fn });
      return id;
    },
    cancelIdleCallback() {},
  };

  installMemoryReclaimer({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives,
  });

  assert.equal(ioOptions.rootMargin, '1200px 0px');

  // 1. IO callback does NOT synchronously run verifyImageNotExcluded (naturalWidth reads stay 0 until idle flush)
  ioCallback([{ isIntersecting: false, target: fakeImg }]);
  assert.equal(naturalWidthReads, 0, 'verifyImageNotExcluded must be deferred out of IntersectionObserver callback');
  for (const idle of idles.splice(0)) idle.fn();
  assert.ok(naturalWidthReads > 0, 'flushPendingOffloads runs verifyImageNotExcluded in idle');
  assert.equal(fakeImg.getAttribute('data-ytho-offloaded'), '1');

  // 2. Scroll reclaim prefers getElementsByTagName('img') and never touches activePage.scrollHeight when structural counts exist
  const scrollHandlers = winListeners.get('scroll') || [];
  for (const h of scrollHandlers) h();
  for (const t of timers.splice(0)) if (!t.cleared) t.fn();
  for (const idle of idles.splice(0)) idle.fn();
  assert.equal(scrollHeightReads, 0, 'runScrollReclaim must avoid synchronous scrollHeight layout read');
  assert.equal(qsaImgSrcCalls, 0, 'scanImages must prefer getElementsByTagName(img) over querySelectorAll(img[src])');
  assert.ok(getByTagImgCalls > 0);

  // 3. yt-navigate-start prunes outgoing /watch comments and #secondary cleanly via Polymer splice()
  const navStartHandlers = winListeners.get('yt-navigate-start') || [];
  for (const h of navStartHandlers) h();
  for (const t of timers.splice(0)) if (!t.cleared) t.fn();
  assert.ok(commentsSpliced > 0, 'Outgoing /watch comments must be spliced on yt-navigate-start');
  assert.ok(secondarySpliced > 0, 'Outgoing /watch #secondary must be spliced on yt-navigate-start');
});

test('content.css: raises /watch content-visibility thresholds (n+8 comments, n+16 sidebar), tightens img selectors, keeps overflow-clip-margin, and never re-adds :hover content-visibility', () => {
  assert.equal(/:hover[^{]*\{[^}]*content-visibility/i.test(CONTENT_CSS), false, 'Never toggle content-visibility on :hover');
  assert.ok(CONTENT_CSS.includes('overflow-clip-margin: 16px;'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-contain="1"] ytd-comment-thread-renderer:nth-child(n+8)'));
  assert.equal(CONTENT_CSS.includes('html[data-ytho-contain="1"] ytd-comment-thread-renderer:nth-child(n+3)'), false);
  assert.ok(CONTENT_CSS.includes('ytd-compact-movie-renderer):nth-child(n+16)'));
  assert.equal(CONTENT_CSS.includes('ytd-compact-movie-renderer):nth-child(n+11)'), false);
  assert.ok(CONTENT_CSS.includes('html[data-ytho-instant="1"] yt-thumbnail-view-model img.yt-core-image'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-instant="1"] :is(yt-avatar-shape, yt-decorated-avatar-view-model) img.yt-core-image'));
  assert.equal(CONTENT_CSS.includes('html[data-ytho-instant="1"] ytd-thumbnail :is(yt-image, img)'), false);
});

test('live-chat.js: guards startPeriodicFallback() so no 25s interval starts when domObserver attaches immediately', () => {
  let intervalCalls = 0;
  let observerAttached = false;
  const chatItems = {
    isConnected: true,
    children: [],
    parentNode: { isConnected: true },
  };
  const sandbox = {
    window: {
      location: { pathname: '/live_chat' },
      addEventListener() {},
      MutationObserver: class {
        observe() { observerAttached = true; }
        disconnect() {}
      },
    },
    document: {
      hidden: false,
      documentElement: { setAttribute() {}, removeAttribute() {} },
      addEventListener() {},
      querySelector(sel) {
        if (sel.includes('#items')) return chatItems;
        return null;
      },
    },
    MutationObserver: class {
      observe() { observerAttached = true; }
      disconnect() {}
    },
    chrome: {
      storage: {
        local: { get: () => Promise.resolve({}) },
        onChanged: { addListener() {} },
      },
    },
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval() {
      intervalCalls += 1;
      return 1;
    },
    clearInterval() {},
    Promise,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(LIVE_CHAT_SRC, sandbox);
  return new Promise((resolve) => setImmediate(() => {
    assert.equal(observerAttached, true, 'Live chat observer should attach immediately');
    assert.equal(intervalCalls, 0, 'startPeriodicFallback() must not schedule 25s setInterval when domObserver is already active');
    resolve();
  }));
});
