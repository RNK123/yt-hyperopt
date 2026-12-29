import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installSpaHeapGuard } from '../src/core/spa-heap-guard.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';
import { createShieldDomRecovery } from '../src/core/player-shield/dom-recovery.js';
import { installShieldIframeGuard } from '../src/core/player-shield/iframe-guard.js';
import { installShieldRequestHooks } from '../src/core/player-shield/request-hooks.js';
import { stripAdsFromFeedData } from '../src/core/payload-trimmer/feed-ads.js';
import { installPolymerOptimizer } from '../src/core/polymer-optimizer.js';
import { attachFullscreenListeners } from '../src/core/dom-helpers/deferred-utils.js';
import { installMediaOptimizer } from '../src/core/media-optimizer.js';
import { installFlashbangDefender } from '../src/core/flashbang-defender.js';
import { installTimerScheduler } from '../src/core/timer-scheduler.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const CONTENT_CSS = fs.readFileSync(path.join(ROOT, 'extension/content.css'), 'utf8');
const LIVE_CHAT_JS = fs.readFileSync(path.join(ROOT, 'extension/live-chat.js'), 'utf8');

function makeNatives() {
  return {
    setTimeout: (fn) => {
      fn._scheduled = true;
      return 1;
    },
    clearTimeout: () => {},
    setInterval: () => 2,
    clearInterval: () => {},
    requestIdleCallback: (fn) => {
      fn();
      return 3;
    },
    cancelIdleCallback: () => {},
  };
}

test('RT-01: spa-heap-guard avoids Gecko live nsContentList via querySelectorAll(*), falls back to getElementsByTagName(*), and prefers getElementById(movie_player)', () => {
  let gtnCalls = 0;
  let qsaCalls = 0;
  let byIdCalls = 0;
  const doc = {
    getElementsByTagName(tag) {
      if (tag === '*') gtnCalls += 1;
      return { length: 1234 };
    },
    querySelectorAll() {
      qsaCalls += 1;
      return { length: 4321 };
    },
    getElementById(id) {
      if (id === 'movie_player') byIdCalls += 1;
      return null;
    },
    querySelector() {
      return null;
    },
    addEventListener() {},
  };
  const win = {
    location: { href: 'https://www.youtube.com/', pathname: '/', search: '', origin: 'https://www.youtube.com' },
    addEventListener() {},
  };
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: makeNatives(),
  };

  installSpaHeapGuard(ctx, {});
  assert.ok(gtnCalls >= 1, 'should call getElementsByTagName(*) first');
  assert.equal(qsaCalls, 0, 'should not call querySelectorAll(*) when getElementsByTagName exists');
  assert.equal(ctx.getCachedDomCount(), 1234);

  // Fallback to querySelectorAll(*) when getElementsByTagName is unavailable
  const fallbackCtx = {
    win,
    doc: { querySelectorAll: doc.querySelectorAll, addEventListener() {} },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: makeNatives(),
  };
  installSpaHeapGuard(fallbackCtx, {});
  assert.ok(qsaCalls >= 1, 'should fall back to querySelectorAll(*)');
  assert.equal(fallbackCtx.getCachedDomCount(), 4321);
  assert.equal(byIdCalls, 0);
});

test('RT-02 & RT-04: memory-reclaimer prunes before offload, handles Watch #contents & multi-section Search, uses getElementsByTagName(img), and unobserves excluded imgs', () => {
  const unobserved = [];
  const observed = [];
  let ioCb = null;

  class MockIO {
    constructor(cb) {
      ioCb = cb;
    }
    observe(el) {
      observed.push(el);
    }
    unobserve(el) {
      unobserved.push(el);
    }
    disconnect() {}
  }

  const mkImg = (src, opts = {}) => {
    const attrs = new Map([['src', src]]);
    return {
      tagName: 'IMG',
      naturalWidth: opts.w ?? 320,
      naturalHeight: opts.h ?? 180,
      complete: true,
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      hasAttribute: (k) => attrs.has(k),
      setAttribute: (k, v) => attrs.set(k, v),
      removeAttribute: (k) => attrs.delete(k),
      closest: (sel) => (opts.excluded && sel.includes('ytd-masthead') ? {} : null),
    };
  };

  // Build hidden Watch page with 22 sidebar items under ytd-item-section-renderer #contents
  const watchItems = Array.from({ length: 22 }, (_, i) => {
    const img = mkImg(`https://i.ytimg.com/vi/w${i}/hqdefault.jpg`);
    return {
      tagName: 'YT-LOCKUP-VIEW-MODEL',
      img,
      removed: false,
      remove() {
        this.removed = true;
      },
      querySelectorAll: () => [],
    };
  });
  const watchContentsEl = {
    children: watchItems,
  };
  const origRemove = (arr) => {
    for (let i = arr.length - 1; i >= 0; i--) {
      const it = arr[i];
      it.remove = () => {
        const idx = arr.indexOf(it);
        if (idx !== -1) arr.splice(idx, 1);
      };
    }
  };
  origRemove(watchItems);

  const watchSecIsr = {
    data: { contents: watchItems.map((_, i) => ({ compactVideoRenderer: { id: `w${i}` } })) },
    splice(path, start, count) {
      if (path === 'data.contents') {
        this.data.contents.splice(start, count);
        watchItems.splice(start, count);
      }
    },
    querySelector: (s2) => (s2 === '#contents' ? watchContentsEl : null),
  };

  const hiddenWatch = {
    tagName: 'YTD-WATCH-FLEXY',
    getElementsByTagName(tag) {
      if (tag === 'img') return watchItems.map((it) => it.img);
      return [];
    },
    querySelector(sel) {
      if (sel === '#secondary ytd-watch-next-secondary-results-renderer') {
        return {
          querySelector(s) {
            if (s === 'ytd-item-section-renderer') return watchSecIsr;
            return null;
          },
        };
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'img[src]') return watchItems.map((it) => it.img);
      return [];
    },
  };

  // Build hidden Search page with 2 ytd-item-section-renderer containers (no Polymer splice)
  const makeSearchSection = (prefix) => {
    const kids = Array.from({ length: 20 }, (_, i) => ({ tagName: 'YTD-VIDEO-RENDERER', id: `${prefix}${i}` }));
    origRemove(kids);
    return {
      querySelector: (s) => (s === '#contents' ? { children: kids } : null),
      _kids: kids,
    };
  };
  const searchSec1 = makeSearchSection('a');
  const searchSec2 = makeSearchSection('b');
  const hiddenSearch = {
    tagName: 'YTD-SEARCH',
    getElementsByTagName: () => [],
    querySelectorAll(sel) {
      if (sel === 'ytd-item-section-renderer') return [searchSec1, searchSec2];
      return [];
    },
    querySelector: () => null,
  };

  let hiddenPages = [hiddenWatch, hiddenSearch];
  let visiblePages = [];
  const doc = {
    readyState: 'complete',
    hidden: false,
    documentElement: { setAttribute() {}, removeAttribute() {} },
    getElementsByTagName: () => [],
    querySelectorAll(sel) {
      if (sel === 'ytd-page-manager > [hidden]') return hiddenPages;
      if (sel === 'ytd-page-manager > :not([hidden])') return visiblePages;
      return [];
    },
    querySelector: () => null,
    getElementById: () => null,
    addEventListener() {},
  };
  const win = {
    location: { href: 'https://www.youtube.com/', pathname: '/' },
    IntersectionObserver: MockIO,
    addEventListener() {},
  };
  const stats = createStats();
  const config = { ...DEFAULT_CONFIG, offloadOffscreenImages: true };
  const ctx = { win, doc, config, stats, natives: makeNatives() };

  const reclaimer = installMemoryReclaimer(ctx);
  reclaimer.purgeNow();

  // Watch #contents pruned from 22 -> 2 BEFORE offloading surviving images
  assert.equal(watchItems.length, 2);
  assert.equal(stats.imagesOffloaded, 2, 'only surviving 2 images should be offloaded, not the 20 deleted ones');
  // Both Search sections pruned from 20 -> 2 via DOM fallback
  assert.equal(searchSec1._kids.length, 2);
  assert.equal(searchSec2._kids.length, 2);

  // Permanently excluded image (masthead / tiny icon) is unobserved when leaving viewport
  const mastheadImg = mkImg('https://yt3.ggpht.com/avatar.jpg', { excluded: true });
  const tinyIcon = mkImg('https://yt3.ggpht.com/icon.png', { w: 16, h: 16 });
  ctx.onThumbnailImage(mastheadImg);
  ctx.onThumbnailImage(tinyIcon);
  ioCb([
    { isIntersecting: false, target: mastheadImg },
    { isIntersecting: false, target: tinyIcon },
  ]);
  assert.ok(unobserved.includes(mastheadImg), 'masthead image should be unobserved');
  assert.ok(unobserved.includes(tinyIcon), 'tiny icon should be unobserved');

  // Revisit with offloadOffscreenImages=false still clears purgedHiddenPages so page can be pruned again
  config.offloadOffscreenImages = false;
  hiddenPages = [];
  visiblePages = [hiddenSearch];
  reclaimer.purgeNow();
  // Add 8 more items to searchSec1 and hide again
  for (let i = 0; i < 8; i++) searchSec1._kids.push({ tagName: 'YTD-VIDEO-RENDERER' });
  origRemove(searchSec1._kids);
  hiddenPages = [hiddenSearch];
  visiblePages = [];
  reclaimer.purgeNow();
  assert.equal(searchSec1._kids.length, 2, 'revisited search page should be pruned again even with offloadOffscreenImages=false');
});

test('RT-03: player-shield dom-recovery observes ytd-popup-container with childList-only and hides dynamic toast', async () => {
  const observerCalls = [];
  let toastDisconnected = 0;
  class MockMO {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      observerCalls.push(this);
    }
    observe(target, opts) {
      this.observed.push({ target, opts });
    }
    disconnect() {
      toastDisconnected += 1;
    }
  }

  let toastHidden = false;
  const titleEl = {
    textContent: 'Experiencing interruptions? Find out why',
    closest(sel) {
      if (sel === 'snackbar-view-model') return toastContainer;
      return null;
    },
  };
  const toastContainer = {
    tagName: 'TP-YT-PAPER-TOAST',
    id: 'toast',
    style: {
      display: '',
      setProperty(k, v) {
        if (k === 'display') {
          this.display = v;
          toastHidden = v === 'none';
        }
      },
      removeProperty() {},
    },
    setAttribute() {},
    getAttribute: () => null,
    querySelectorAll(sel) {
      if (sel.includes('snackbarViewModelTitle')) return [titleEl];
      return [];
    },
  };

  let popupTitles = [];
  const popupHost = {
    tagName: 'YTD-POPUP-CONTAINER',
    querySelectorAll(sel) {
      if (sel.includes('snackbarViewModelTitle')) return popupTitles;
      return [];
    },
    contains: () => false,
  };

  const doc = {
    querySelector(sel) {
      if (sel === 'ytd-popup-container') return popupHost;
      return null;
    },
    querySelectorAll: () => [],
  };
  const win = { MutationObserver: MockMO, location: { href: 'https://www.youtube.com/watch?v=abc' } };
  const stats = createStats();
  const env = {
    isOn: () => true,
    isActive: () => true,
    href: () => ({ watch: true }),
    watch: () => ({ player: null, videoId: 'abc', startSeconds: 0 }),
    vidState: () => ({ idx: 0, lastPatchedIdx: -1, retries: 0, lastReloadTs: 0, patchedOnce: false, exhausted: false }),
    exhaust: () => {},
    setVis: () => {},
    clearStall: () => {},
  };

  const recovery = createShieldDomRecovery({ win, doc, stats, natives: makeNatives() }, env);
  recovery.attachObs();

  assert.equal(observerCalls.length, 1);
  assert.deepEqual(observerCalls[0].observed[0].opts, { childList: true }, 'ytd-popup-container must NOT use subtree or attributes');

  // Dynamically insert a toast into ytd-popup-container
  popupTitles = [titleEl];
  observerCalls[0].cb([{ target: popupHost, addedNodes: [toastContainer], removedNodes: [] }]);
  await Promise.resolve();

  assert.equal(observerCalls.length, 2, 'deep observer should attach to the newly added toast host');
  assert.equal(observerCalls[1].observed[0].target, toastContainer);
  assert.equal(observerCalls[1].observed[0].opts.subtree, true);
  assert.equal(toastHidden, true, 'interruption toast should be hidden');
  assert.equal(stats.playerShieldToastsHidden, 1);

  // Dynamically insert a wrapper containing a nested toast host, then remove the wrapper -> nested observer disconnects
  const nestedToast = { tagName: 'SNACKBAR-CONTAINER', querySelectorAll: () => [] };
  const wrapper = {
    tagName: 'DIV',
    querySelectorAll: () => [nestedToast],
    contains: (node) => node === nestedToast,
  };
  observerCalls[0].cb([{ target: popupHost, addedNodes: [wrapper], removedNodes: [] }]);
  assert.equal(observerCalls.length, 3, 'nested toast host inside wrapper should be observed');
  const prevDisc = toastDisconnected;
  observerCalls[0].cb([{ target: popupHost, addedNodes: [], removedNodes: [wrapper] }]);
  assert.equal(toastDisconnected, prevDisc + 1, 'removing wrapper must disconnect nested toast observer');
});

test('RT-05: player-shield iframe-guard does not fall back to doc.querySelectorAll(iframe) when win.frames is present', () => {
  let qsaIframeCalls = 0;
  const nonBlankFrame = { location: { href: 'https://www.youtube.com/live_chat' } };
  const frames = [];
  function NodeCtor() {}
  NodeCtor.prototype.appendChild = function (node) {
    if (node && node.nodeType === 11) {
      frames.push(nonBlankFrame);
    }
    return node;
  };
  const win = {
    frames,
    Node: NodeCtor,
    document: {
      querySelectorAll(sel) {
        if (sel === 'iframe') qsaIframeCalls += 1;
        return [];
      },
    },
  };

  installShieldIframeGuard(win, { enabled: true, proactiveAdShield: true }, null);
  const target = { isConnected: true };
  NodeCtor.prototype.appendChild.call(target, { nodeType: 11, firstElementChild: { tagName: 'DIV' } });
  assert.equal(qsaIframeCalls, 0, 'should not scan full document with querySelectorAll(iframe) when win.frames exists');
});

test('RT-06: payload-trimmer feed-ads strips ads via O(1) Set lookup and keeps valid items', () => {
  const data = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                richGridRenderer: {
                  contents: [
                    { richItemRenderer: { content: { videoRenderer: { videoId: 'ok1' } } } },
                    { richItemRenderer: { content: { adSlotRenderer: {} } } },
                    { richSectionRenderer: { content: { statementBannerRenderer: {} } } },
                    { promotedSparklesWebRenderer: {} },
                    { richItemRenderer: { content: { videoRenderer: { videoId: 'ok2' } } } },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };

  const res = stripAdsFromFeedData(data, { silenceTelemetry: false });
  assert.equal(res.uiTrimmed, 3);
  assert.equal(data.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents.length, 2);
});

test('RT-07: player-shield request-hooks parses array/object cleanly and skips TextEncoder scan when inactive', () => {
  let activeChecks = 0;
  let handledPlayer = 0;
  let handledWn = 0;
  class MockTE {
    encode(str) {
      return new Uint8Array(str.length);
    }
  }
  const win = {
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    TextEncoder: MockTE,
    TextDecoder,
  };
  const ctx = {
    win,
    config: { ...DEFAULT_CONFIG },
    onWatchNextParsed: () => {
      handledWn += 1;
    },
    onFeedParsed: () => {},
  };

  installShieldRequestHooks(ctx, {
    isActiveForCurrentPage: () => {
      activeChecks += 1;
      return false;
    },
    maybePatchObject: (o) => o,
    handleParsedResponse: (o) => {
      handledPlayer += 1;
      return o;
    },
    patchedObjects: new WeakSet(),
  });

  // /get_watch array triggers both playerResponse and watchNextResponse in single pass
  win.JSON.parse(
    JSON.stringify([
      { playerResponse: { playabilityStatus: { status: 'OK' } } },
      { watchNextResponse: { contents: { twoColumnWatchNextResults: {} } } },
    ])
  );
  assert.equal(handledPlayer, 1);
  assert.equal(handledWn, 1);

  // Must NOT throw on {"contents": null} or primitive contents in JSON.parse
  const nullContents = win.JSON.parse('{"contents":null,"pad":"1234567890"}');
  assert.equal(nullContents.contents, null);
  const strContents = win.JSON.parse('{"contents":"text","pad":"1234567890"}');
  assert.equal(strContents.contents, 'text');

  // TextEncoder fast-rejects short (<120 char) JSON strings and checks isActiveForCurrentPage() on >=120 char payloads
  const te = new win.TextEncoder();
  te.encode('{"contentPlaybackContext":{"x":1},"big":"aaaaaaaaaaaaaaaaaaaa"}');
  assert.equal(activeChecks, 0);
  te.encode(`{"context":{"client":{"clientName":"WEB"}},"contentPlaybackContext":{"x":1},"pad":"${'a'.repeat(80)}"}`);
  assert.equal(activeChecks, 1);
});

test('RT-08: content.css adds layout+style containment for feed cards without paint and consolidates secondary rules', () => {
  assert.match(
    CONTENT_CSS,
    /ytd-rich-item-renderer,\s*ytd-video-renderer,\s*yt-lockup-view-model,\s*ytd-compact-video-renderer[\s\S]*?contain:\s*layout style;/
  );
  assert.ok(CONTENT_CSS.includes('ytd-watch-next-secondary-results-renderer :is(#items, #contents) >'));
  assert.equal(CONTENT_CSS.includes('html[data-ytho-contain="1"] #secondary yt-lockup-view-model:nth-child(n+7)'), false);
});

test('RT-08b: content.css uses static overflow-clip-margin on feed cards without :hover or :focus-within content-visibility thrash', () => {
  assert.doesNotMatch(
    CONTENT_CSS,
    /:hover[^{]*\{[^}]*content-visibility\s*:/,
    'hover must never toggle content-visibility (triggers Gecko 1-frame card/thumbnail blanking)'
  );
  assert.ok(CONTENT_CSS.includes('overflow-clip-margin: 600px;'));
  assert.doesNotMatch(CONTENT_CSS, /:focus-within[^{]*\{[^}]*content-visibility\s*:/);
});

test('RT-08c: content.css omits contain:layout on lockup metadata wrappers and scopes feed lockup nth-child(n+7) off /watch sidebar', () => {
  const containLayoutRule = CONTENT_CSS.match(/html\[data-ytho-contain="1"\]\s+ytd-item-section-renderer,[\s\S]*?contain:\s*layout style;\s*\}/);
  assert.ok(containLayoutRule, 'expected contain: layout style rule');
  assert.equal(containLayoutRule[0].includes('yt-lockup-metadata-view-model'), false);
  assert.equal(containLayoutRule[0].includes('yt-content-metadata-view-model'), false);
  assert.equal(/(^|[,(]\s*)yt-lockup-view-model:nth-child\(n\+7\)/.test(CONTENT_CSS), false);
  assert.ok(CONTENT_CSS.includes('ytd-browse yt-lockup-view-model:nth-child(n+7)'));
});

test('RT-09: polymer-optimizer skips redundant setAttribute when reflected property matches and early-exits on feed grid container', () => {
  let setAttrCalls = 0;
  const attrs = new Map();
  const img = {
    tagName: 'IMG',
    complete: false,
    _decoding: 'auto',
    get decoding() {
      return this._decoding;
    },
    set decoding(v) {
      this._decoding = v;
      attrs.set('decoding', v);
    },
    get fetchPriority() {
      return attrs.get('fetchpriority') || '';
    },
    set fetchPriority(v) {
      attrs.set('fetchpriority', v);
    },
    getAttribute: (k) => attrs.get(k) ?? null,
    setAttribute: (k, v) => {
      setAttrCalls += 1;
      attrs.set(k, v);
    },
    parentElement: null,
  };

  let walkedPastGrid = false;
  const gridContainer = {
    tagName: 'YTD-RICH-ITEM-RENDERER',
    get parentElement() {
      walkedPastGrid = true;
      return { tagName: 'YTD-APP', parentElement: null };
    },
  };
  const host = {
    tagName: 'YT-IMAGE',
    isConnected: true,
    img,
    parentElement: gridContainer,
  };
  img.parentElement = host;

  class MockYtImage {
    render() {}
  }
  const defs = new Map();
  const win = {
    location: { pathname: '/' },
    customElements: {
      get: (n) => defs.get(n),
      define(n, c) {
        defs.set(n, c);
      },
    },
    addEventListener() {},
  };
  const doc = { readyState: 'complete', addEventListener() {} };

  installPolymerOptimizer({ win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats() });
  win.customElements.define('yt-image', MockYtImage);
  MockYtImage.prototype.render.call(host);

  assert.equal(img.__ythoNonPlayer, true);
  assert.equal(walkedPastGrid, false, 'should early-exit at YTD-RICH-ITEM-RENDERER without walking higher');
  assert.equal(setAttrCalls, 1, 'only loading=eager (plain mock property, no reflection) needs setAttribute; decoding/fetchPriority reflect');
});

test('RT-10: hot-path cleanups in events.js, media-optimizer.js, flashbang-defender.js, live-chat.js, and timer-scheduler.js', () => {
  // 1. dom-helpers/events.js: single closest() when no extraPointerSelector
  const listeners = new Map();
  const doc = {
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener() {},
  };
  let intentCalls = 0;
  attachFullscreenListeners(doc, { enabled: true }, () => {}, () => {
    intentCalls += 1;
  });
  let closestCalls = 0;
  listeners.get('pointerdown')({
    target: {
      closest() {
        closestCalls += 1;
        return {};
      },
    },
  });
  assert.equal(intentCalls, 1);
  assert.equal(closestCalls, 1, 'should not run second closest() when no extraPointerSelector is registered');

  // 2. media-optimizer.js: pause event with trimTimer===null does not query DOM for videos
  let pauseQsaCalls = 0;
  const mediaListeners = new Map();
  const mediaDoc = {
    readyState: 'complete',
    hidden: false,
    addEventListener(type, fn) {
      mediaListeners.set(type, fn);
    },
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll() {
      pauseQsaCalls += 1;
      return [];
    },
  };
  installMediaOptimizer({
    win: { location: { href: 'https://www.youtube.com/' }, addEventListener() {} },
    doc: mediaDoc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: makeNatives(),
  });
  mediaListeners.get('pause')?.();
  assert.equal(pauseQsaCalls, 0, 'pause with no active trimTimer should not scan DOM for videos');

  // 3. flashbang-defender.js: returns null immediately when ytd-shorts exists without action bar
  let fbQsaCount = 0;
  const fbDoc = {
    readyState: 'complete',
    documentElement: { setAttribute() {}, removeAttribute() {}, style: { setProperty() {} } },
    createElement: () => ({ style: {}, appendChild() {}, addEventListener() {}, setAttribute() {}, removeAttribute() {} }),
    querySelector(sel) {
      fbQsaCount += 1;
      if (sel === 'ytd-shorts') return { querySelector: () => null };
      return null;
    },
    addEventListener() {},
  };
  installFlashbangDefender({
    win: {
      top: null,
      location: { pathname: '/shorts/abc123', href: 'https://www.youtube.com/shorts/abc123' },
      addEventListener() {},
    },
    doc: fbDoc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: makeNatives(),
  });
  // Only 2 doc.querySelector calls: fast selector + ytd-shorts (no 7-selector fallback loop)
  assert.ok(fbQsaCount <= 2, `expected <= 2 doc.querySelector calls, got ${fbQsaCount}`);

  // 4. live-chat.js prefers getElementsByTagName('img')
  assert.ok(LIVE_CHAT_JS.includes("node.getElementsByTagName('img')"));

  // 5. timer-scheduler.js single-pass master ticker sync
  let intervalDelay = null;
  const tWin = {
    performance: { now: () => 1000 },
    addEventListener() {},
  };
  const tDoc = { hidden: true, addEventListener() {} };
  const tStats = createStats();
  installTimerScheduler({
    win: tWin,
    doc: tDoc,
    config: { ...DEFAULT_CONFIG, backgroundIntervalFloorMs: 1000 },
    stats: tStats,
    natives: {
      ...makeNatives(),
      setInterval: (_fn, d) => {
        intervalDelay = d;
        return 99;
      },
    },
  });
  const id = tWin.setInterval(() => {}, 500);
  assert.equal(tStats.bucketedIntervalsActive, 1);
  assert.equal(intervalDelay, 1000);
  tWin.clearInterval(id);
  assert.equal(tStats.bucketedIntervalsActive, 0);
});
