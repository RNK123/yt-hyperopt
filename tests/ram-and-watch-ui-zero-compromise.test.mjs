import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installDeferredWatchUi, installPolymerOptimizer } from '../src/core/polymer-optimizer.js';
import { createIdleSchedulerBoost } from '../src/core/watch-turbo/idle-scheduler.js';
import { createOptimisticWatchUi } from '../src/core/watch-turbo/optimistic-ui.js';
import { wtCancelRecordPreparse, wtScheduleIdlePreparse } from '../src/core/watch-turbo/constants.js';
import { storeBoundedGetWatch } from '../src/core/watch-turbo/body-utils.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';
import { installMediaOptimizer } from '../src/core/media-optimizer.js';
import { bootHyperOptDeferred } from '../src/core/bootstrap-deferred.js';

function createCustomElementsHarness() {
  const registry = new Map();
  return {
    registry,
    define(tag, ctor) {
      registry.set(tag, ctor);
    },
    get(tag) {
      return registry.get(tag);
    },
  };
}

test('watch-ui: promotes full above-the-fold around-video slots to priority 4, defers commercial shelves to 0, and unblocks secondary/owner renderers', () => {
  const ce = createCustomElementsHarness();
  let pageDataUpdateDepth = 0;
  let maxObservedDepth = 0;
  let heroPaintedCount = 0;

  const win = {
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=vidWatch001' },
    customElements: ce,
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
  };
  const doc = {
    readyState: 'interactive',
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
  };
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true, warpHydrationBoost: true },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
    runWithWatchPageDataUpdate(fn) {
      pageDataUpdateDepth += 1;
      maxObservedDepth = Math.max(maxObservedDepth, pageDataUpdateDepth);
      try {
        return fn();
      } finally {
        pageDataUpdateDepth -= 1;
      }
    },
    onWatchHeroUiPainted() {
      heroPaintedCount += 1;
    },
  };

  installDeferredWatchUi(ctx);

  // 1. Define ytd-watch-flexy and verify above-the-fold slot promotion + commercial shelf deferral
  function WatchFlexy() {}
  WatchFlexy.prototype = {
    rendererStamperApplyChangeRecord_(prop, cid) {
      this.__lastStamped = { prop, cid, depth: pageDataUpdateDepth };
    },
  };
  ce.define('ytd-watch-flexy', WatchFlexy);

  const flexy = new WatchFlexy();
  flexy.stampDom = {
    watchMetadata: { renderPriority: 1 },
    primary: { renderPriority: 1 },
    secondary: { renderPriority: 1 },
    related: { renderPriority: 1 },
    merchandise: { initialRenderPriority: 2, renderPriority: 2 },
    ticketShelf: { initialRenderPriority: 2, renderPriority: 2 },
    clarifyBox: { initialRenderPriority: 2, renderPriority: 2 },
  };
  flexy.rendererStamperObserverPrioMap_ = {};

  flexy.rendererStamperApplyChangeRecord_('secondary', 'secondary');
  assert.equal(flexy.stampDom.secondary.initialRenderPriority, 4);
  assert.equal(flexy.stampDom.secondary.renderPriority, 4);
  assert.equal(flexy.__lastStamped.depth, 1, 'secondary stamping must run inside runWithWatchPageDataUpdate');
  assert.ok(heroPaintedCount >= 1, 'watch hero UI callback must fire once metadata/secondary stamps');

  flexy.rendererStamperApplyChangeRecord_('merchandise', 'merch-shelf');
  flexy.rendererStamperApplyChangeRecord_('ticketShelf', 'ticket-shelf');
  assert.equal(flexy.stampDom.merchandise.initialRenderPriority, 0);
  assert.equal(flexy.stampDom.merchandise.renderPriority, 0);
  assert.equal(flexy.stampDom.ticketShelf.renderPriority, 0);

  // 2. Define ytd-watch-metadata and verify title/owner/description/topRow/bottomRow promotion to priority 4
  function WatchMetadata() {}
  WatchMetadata.prototype = {
    rendererStamperApplyChangeRecord_(prop, cid) {
      this.__lastMetaStamped = { prop, cid, depth: pageDataUpdateDepth };
    },
  };
  ce.define('ytd-watch-metadata', WatchMetadata);

  const meta = new WatchMetadata();
  meta.stampDom = {
    title: { renderPriority: 1 },
    owner: { renderPriority: 1 },
    description: { renderPriority: 1 },
    topRow: { renderPriority: 1 },
    bottomRow: { renderPriority: 1 },
    subscribeButton: { renderPriority: 1 },
  };
  for (const [prop, cid] of [
    ['title', 'title'],
    ['owner', 'owner'],
    ['description', 'description'],
    ['topRow', 'top-row'],
    ['bottomRow', 'bottom-row'],
  ]) {
    meta.rendererStamperApplyChangeRecord_(prop, cid);
    assert.equal(meta.stampDom[prop].initialRenderPriority, 4, `${prop} initialRenderPriority must be 4`);
    assert.equal(meta.stampDom[prop].renderPriority, 4, `${prop} renderPriority must be 4`);
    assert.equal(meta.__lastMetaStamped.depth, 1, `${prop} must execute under runWithWatchPageDataUpdate`);
  }

  // 3. Define ytd-watch-next-secondary-results-renderer and ytd-video-owner-renderer
  let secDepth = 0;
  function SecondaryResults() {}
  SecondaryResults.prototype = {
    setInitialItemsOnDataChanged() {
      secDepth = pageDataUpdateDepth;
    },
  };
  ce.define('ytd-watch-next-secondary-results-renderer', SecondaryResults);
  new SecondaryResults().setInitialItemsOnDataChanged();
  assert.equal(secDepth, 1, '#secondary initial card hydration must bypass player priority-4 freeze');

  let ownerDepth = 0;
  function VideoOwner() {}
  VideoOwner.prototype = {
    dataChanged() {
      ownerDepth = pageDataUpdateDepth;
    },
  };
  ce.define('ytd-video-owner-renderer', VideoOwner);
  new VideoOwner().dataChanged();
  assert.equal(ownerDepth, 1, 'video owner hydration must bypass player priority-4 freeze');
  assert.equal(maxObservedDepth, 1);
});

test('cold-feed + watch-ui: defers offscreen ytd-app chrome (guide, miniplayer, popup) to priority 0 on cold /watch and restores priority on hero paint rAF', () => {
  const ce = createCustomElementsHarness();
  const rafQueue = [];
  const win = {
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=coldWatch01' },
    customElements: ce,
    requestAnimationFrame(cb) {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    cancelAnimationFrame() {},
    addEventListener() {},
    removeEventListener() {},
    setTimeout: () => 1,
    clearTimeout() {},
  };
  const doc = {
    readyState: 'loading',
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
  };
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true },
    stats: createStats(),
    natives: {
      requestAnimationFrame: win.requestAnimationFrame,
      cancelAnimationFrame: win.cancelAnimationFrame,
      setTimeout: win.setTimeout,
      clearTimeout: win.clearTimeout,
    },
    runWithWatchPageDataUpdate: (fn) => fn(),
  };

  installDeferredWatchUi(ctx);

  const observedPriorities = [];
  function YtdApp() {}
  YtdApp.prototype = {
    rendererStamperApplyChangeRecord_(prop) {
      observedPriorities.push({ prop, prio: this.stampDom?.[prop]?.renderPriority });
    },
  };
  ce.define('ytd-app', YtdApp);

  const app = new YtdApp();
  app.isConnected = true;
  app.stampDom = {
    guide: { initialRenderPriority: 2, renderPriority: 2 },
    miniplayer: { initialRenderPriority: 2, renderPriority: 2 },
    masthead: { initialRenderPriority: 4, renderPriority: 4 },
  };
  app.rendererStamperObserverPrioMap_ = {};

  // Offscreen chrome slots drop to renderPriority 0 during cold /watch boot, while masthead stays priority 4
  app.rendererStamperApplyChangeRecord_('guide', 'guide-content', { ok: 1 });
  app.rendererStamperApplyChangeRecord_('miniplayer', 'miniplayer', { ok: 2 });
  app.rendererStamperApplyChangeRecord_('masthead', 'masthead', { ok: 3 });

  assert.deepEqual(observedPriorities, [
    { prop: 'guide', prio: 0 },
    { prop: 'miniplayer', prio: 0 },
    { prop: 'masthead', prio: 4 },
  ]);
  assert.equal(app.stampDom.guide.renderPriority, 0);
  assert.equal(app.stampDom.miniplayer.renderPriority, 0);

  // Once Watch hero UI paints, deferred ytd-app chrome restores original priority 2 and re-stamps on the next rAF
  assert.equal(typeof ctx.onWatchHeroUiPainted, 'function');
  ctx.onWatchHeroUiPainted();
  assert.equal(rafQueue.length, 1);
  rafQueue.shift()();

  assert.equal(app.stampDom.guide.renderPriority, 2);
  assert.equal(app.stampDom.miniplayer.renderPriority, 2);
  assert.deepEqual(observedPriorities.slice(3), [
    { prop: 'guide', prio: 2 },
    { prop: 'miniplayer', prio: 2 },
  ]);
});

test('polymer-optimizer: /watch thumbnail hints prioritize owner avatar & top-4 sidebar cards eagerly without stealing video fetchpriority', () => {
  const ce = createCustomElementsHarness();
  const win = {
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=thumbWatch1' },
    customElements: ce,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    addEventListener() {},
    removeEventListener() {},
  };
  const doc = {
    readyState: 'interactive',
    hidden: false,
    documentElement: {},
    addEventListener() {},
    removeEventListener() {},
  };
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, lazyThumbnails: true },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
  };

  installPolymerOptimizer(ctx);

  function YtAvatarShape() {}
  YtAvatarShape.prototype = {
    attached() {},
  };
  ce.define('yt-avatar-shape', YtAvatarShape);

  function YtImage() {}
  YtImage.prototype = {
    attached() {},
  };
  ce.define('yt-image', YtImage);

  const makeImgHost = ({ proto, inSecondary = false }) => {
    const img = {
      tagName: 'IMG',
      loading: '',
      decoding: '',
      fetchPriority: '',
      attrs: new Map(),
      setAttribute(k, v) {
        this.attrs.set(k, v);
      },
      removeAttribute(k) {
        this.attrs.delete(k);
      },
    };
    const host = Object.create(proto);
    host.img = img;
    host.closest = (sel) => (inSecondary && sel.includes('#secondary') ? {} : null);
    return { host, img };
  };

  // Owner avatar in primary metadata (idx 0, ctxKind 0): eager, never fetchpriority="high"
  const ownerAv = makeImgHost({ proto: YtAvatarShape.prototype, inSecondary: false });
  ownerAv.host.attached();
  assert.equal(ownerAv.img.loading, 'eager');
  assert.notEqual(ownerAv.img.fetchPriority, 'high');

  // Top 4 #secondary sidebar thumbnails: eager; #5-#6 neutral; #7+ lazy + low
  const secImgs = [];
  for (let i = 0; i < 8; i++) {
    const item = makeImgHost({ proto: YtImage.prototype, inSecondary: true });
    item.host.attached();
    secImgs.push(item.img);
  }
  for (let i = 0; i < 4; i++) {
    assert.equal(secImgs[i].loading, 'eager', `sidebar card ${i} should load eagerly`);
    assert.notEqual(secImgs[i].fetchPriority, 'low');
  }
  assert.notEqual(secImgs[4].loading, 'lazy');
  assert.notEqual(secImgs[5].loading, 'lazy');
  assert.equal(secImgs[6].loading, 'lazy');
  assert.equal(secImgs[6].fetchPriority, 'low');
});

test('idle-scheduler: promotes <=16ms Polymer frame jobs to microtasks during watchPageDataUpdateDepth > 0', () => {
  const microtasks = [];
  const rawSchedulerCalls = [];
  const win = {
    location: { pathname: '/watch' },
    queueMicrotask(fn) {
      microtasks.push(fn);
    },
    yt: {
      scheduler: {
        instance: {
          addJob(fn, priority, delayMs) {
            rawSchedulerCalls.push({ priority, delayMs });
            return 1;
          },
        },
      },
    },
    addEventListener() {},
  };
  const doc = { readyState: 'interactive', hidden: false, addEventListener() {} };
  const stats = createStats();
  const boost = createIdleSchedulerBoost({
    win,
    doc,
    stats,
    config: { ...DEFAULT_CONFIG, enabled: true, warpHydrationBoost: true, instantWatchPaint: true },
    natives: { setTimeout, clearTimeout },
  });
  boost.wrapYt();

  let ran = 0;
  boost.runWithWatchPageDataUpdate(() => {
    win.yt.scheduler.instance.addJob(() => {
      ran += 1;
    }, 2, 16);
  });

  assert.equal(rawSchedulerCalls.length, 0, '16ms Polymer priority-2 frame job must promote to microtask during watch pageDataUpdate');
  assert.equal(microtasks.length, 1);
  microtasks.shift()();
  assert.equal(ran, 1);
  assert.equal(stats.schedulerJobsPromoted, 1);
});

test('optimistic-ui: paints captured title and channel on first rAF as soon as ytd-watch-metadata #title h1 mounts on Home -> Watch', () => {
  const rafs = [];
  let titleMounted = false;
  const nodesById = new Map();
  const h1Node = {
    children: [],
    appendChild(el) {
      this.children.push(el);
      if (el.id) nodesById.set(el.id, el);
    },
    querySelector: () => null,
  };
  const chBoxNode = {
    children: [],
    appendChild(el) {
      this.children.push(el);
      if (el.id) nodesById.set(el.id, el);
    },
  };
  const htmlEl = {
    attrs: new Map(),
    setAttribute(k, v) {
      this.attrs.set(k, v);
    },
    removeAttribute(k) {
      this.attrs.delete(k);
    },
  };

  const win = {
    location: { pathname: '/', href: 'https://www.youtube.com/' },
    customElements: {},
    requestAnimationFrame(cb) {
      rafs.push(cb);
      return rafs.length;
    },
    cancelAnimationFrame() {},
  };
  const doc = {
    documentElement: htmlEl,
    getElementById: (id) => nodesById.get(id) || null,
    createElement(tag) {
      return {
        tagName: tag.toUpperCase(),
        id: '',
        textContent: '',
        setAttribute() {},
        remove() {
          if (this.id) nodesById.delete(this.id);
        },
      };
    },
    querySelector(sel) {
      if (!titleMounted) return null;
      if (sel.includes('#title h1')) return h1Node;
      if (sel.includes('#channel-name #text-container')) return chBoxNode;
      return null;
    },
  };

  const optUi = createOptimisticWatchUi({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, predictiveWatchUi: true },
    natives: {
      setTimeout: () => 1,
      clearTimeout() {},
      requestAnimationFrame: win.requestAnimationFrame,
      cancelAnimationFrame: win.cancelAnimationFrame,
    },
  });

  const card = {
    querySelector: () => null,
    querySelectorAll(sel) {
      if (sel.includes('video-title')) return [{ textContent: 'Zero Compromise Video Title', getAttribute: () => null }];
      if (sel.includes('channel-name')) return [{ textContent: 'HyperOpt Channel', closest: () => null }];
      return [];
    },
  };
  const anchor = {
    getAttribute: () => null,
    textContent: '',
    closest: () => card,
    querySelector: () => null,
  };

  optUi.captureFromCard(anchor, { videoId: 'vidEarly001' });
  // On '/', activate synchronously returns false while #title h1 is not yet mounted, but arms rAF mount watcher
  assert.equal(optUi.activate('vidEarly001', { fromNavStart: true }), false);
  assert.equal(rafs.length, 1);

  // Mount watch-metadata shell on next frame before yt-page-data-updated fires
  win.location.pathname = '/watch';
  titleMounted = true;
  rafs.shift()();

  assert.equal(optUi.isActive(), true);
  assert.equal(nodesById.get('ytho-opt-title')?.textContent, 'Zero Compromise Video Title');
  assert.equal(nodesById.get('ytho-opt-channel')?.textContent, 'HyperOpt Channel');
  assert.equal(htmlEl.attrs.get('data-ytho-opt-pending'), '1');
});

test('watch-turbo constants & body-utils: wtCancelRecordPreparse cancels pending idle JSON parse and frees split/raw buffers on eviction', () => {
  const cancelledIdleIds = [];
  let idleCb = null;
  const ctx = {
    win: {},
    config: DEFAULT_CONFIG,
    natives: {
      requestIdleCallback(cb) {
        idleCb = cb;
        return 42;
      },
      cancelIdleCallback(id) {
        cancelledIdleIds.push(id);
      },
    },
  };
  const rt = { dec: () => new TextDecoder() };
  const rawBytes = new TextEncoder().encode('{"videoDetails":{"videoId":"vidEvict001"}}');
  const lazyHolder = wtScheduleIdlePreparse(ctx, rt, rawBytes);

  const rec1 = {
    bytes: rawBytes,
    byteLength: rawBytes.byteLength,
    parsedObj: lazyHolder,
    expiresAt: Date.now() + 60_000,
  };
  const map = new Map();
  storeBoundedGetWatch(map, 'gw:vidEvict001:::', rec1, 1, 1024 * 1024);

  // Evict rec1 by inserting rec2 with maxEntries = 1
  const rec2 = { bytes: new Uint8Array(16), byteLength: 16, expiresAt: Date.now() + 60_000 };
  storeBoundedGetWatch(map, 'gw:vidEvict002:::', rec2, 1, 1024 * 1024);

  assert.deepEqual(cancelledIdleIds, [42], 'evicting cached watch entry must cancel pending requestIdleCallback');
  assert.equal(rec1.parsedObj, null);
  assert.equal(rec1.bytes, null);
  assert.equal(idleCb(), null, 'cancelled lazy preparse closure must not parse stale buffer');

  // Verify splitChunks buffers are also released
  const splitRec = {
    splitChunks: {
      pBytes: new Uint8Array(128),
      nBytes: new Uint8Array(256),
      pParsedObj: { cancel() { cancelledIdleIds.push(99); } },
      nParsedObj: { cancel() { cancelledIdleIds.push(100); } },
    },
  };
  wtCancelRecordPreparse(splitRec);
  assert.equal(splitRec.splitChunks, null);
  assert.deepEqual(cancelledIdleIds, [42, 99, 100]);
});

test('memory-reclaimer: releases hydrated ytInitialData/ytInitialPlayerResponse in single-page session and immediately prunes hidden ytd-watch-flexy on SPA navigation', () => {
  const winListeners = new Map();
  const timers = [];
  const idleTasks = [];

  const logoStub = { icon: 'YOUTUBE_LOGO' };
  const win = {
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=vidMem00001' },
    innerHeight: 900,
    ytInitialData: {
      contents: { bigPayload: 'x'.repeat(1024) },
      topbar: { desktopTopbarRenderer: { logo: logoStub, extra: 'drop' } },
    },
    ytInitialPlayerResponse: { streamingData: { formats: [1, 2, 3] } },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener() {},
    performance: {
      getEntriesByType: () => new Array(90),
      clearResourceTimings() {
        this.cleared = (this.cleared || 0) + 1;
      },
    },
  };

  // Build a hidden ytd-watch-flexy with 25 collapsed transcript segments (prunes down to 6) and an offscreen image
  const transcriptKids = [];
  for (let i = 0; i < 25; i++) {
    const seg = {
      tagName: 'YTD-TRANSCRIPT-SEGMENT-RENDERER',
      remove() {
        const idx = transcriptKids.indexOf(seg);
        if (idx !== -1) transcriptKids.splice(idx, 1);
      },
    };
    transcriptKids.push(seg);
  }
  const transcriptContainer = {
    children: transcriptKids,
  };
  const collapsedPanel = {
    getAttribute: (attr) => (attr === 'visibility' ? 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN' : null),
    querySelector(sel) {
      if (sel.includes('#segments-container')) return transcriptContainer;
      return null;
    },
  };
  const imgAttrs = new Map([['src', 'https://i.ytimg.com/vi/abc/hqdefault.jpg']]);
  const hiddenImg = {
    tagName: 'IMG',
    src: 'https://i.ytimg.com/vi/abc/hqdefault.jpg',
    currentSrc: 'https://i.ytimg.com/vi/abc/hqdefault.jpg',
    getAttribute: (k) => imgAttrs.get(k) || null,
    setAttribute(k, v) {
      imgAttrs.set(k, v);
    },
    removeAttribute(k) {
      imgAttrs.delete(k);
    },
    closest: () => null,
  };
  const hiddenFlexy = {
    tagName: 'YTD-WATCH-FLEXY',
    hidden: true,
    querySelector: () => null,
    querySelectorAll(sel) {
      if (sel.includes('ENGAGEMENT_PANEL_VISIBILITY_HIDDEN')) return [collapsedPanel];
      if (sel.startsWith('img')) return [hiddenImg];
      if (sel === 'video') return [];
      return [];
    },
  };

  const doc = {
    readyState: 'complete',
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
    createRange: null,
    querySelector(sel) {
      if (sel.includes('#movie_player video')) return { readyState: 3 };
      if (sel.includes('ytd-watch-metadata')) return {};
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes('ytd-watch-flexy[hidden]')) return [hiddenFlexy];
      return [];
    },
  };

  let purgeCallbackArgs = null;
  const stats = createStats();
  const handle = installMemoryReclaimer({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, memoryReclaimer: true, aggressiveDomPruning: true },
    stats,
    onMemoryPurge(info) {
      purgeCallbackArgs = info;
    },
    natives: {
      setInterval: () => 1,
      clearInterval() {},
      setTimeout(fn, ms) {
        timers.push({ fn, ms });
        return timers.length;
      },
      clearTimeout() {},
      requestIdleCallback(fn) {
        idleTasks.push(fn);
        return idleTasks.length;
      },
    },
  });

  // 1. Single-page session post-hydration 8000ms timer releases ytInitialData & ytInitialPlayerResponse without navigation
  const initGlobalTimer = timers.find((t) => t.ms === 8_000);
  assert.ok(initGlobalTimer, 'must schedule 8s post-load single-session initial global release');
  initGlobalTimer.fn();
  while (idleTasks.length > 0) idleTasks.shift()();

  assert.equal(win.ytInitialPlayerResponse, null, 'ytInitialPlayerResponse must be released after single-page hydration');
  assert.deepEqual(
    win.ytInitialData,
    { topbar: { desktopTopbarRenderer: { logo: logoStub } } },
    'ytInitialData must shrink to minimal topbar logo stub'
  );

  // 2. SPA yt-navigate-finish immediately reclaims hidden ytd-watch-flexy collapsed panels & images
  timers.length = 0;
  for (const fn of winListeners.get('yt-navigate-finish') || []) fn();
  const navTimer = timers.find((t) => t.ms === 100);
  assert.ok(navTimer, 'yt-navigate-finish must schedule 100ms hidden-page reclamation');
  navTimer.fn();
  while (idleTasks.length > 0) idleTasks.shift()();

  assert.equal(transcriptContainer.children.length, 6, 'collapsed hidden transcript segments must prune down to 6');
  assert.equal(hiddenImg.getAttribute('data-ytho-offloaded'), '1');
  assert.equal(stats.imagesOffloaded, 1);

  // 3. purgeNow invokes ctx.onMemoryPurge and clears >80 resource timings on hidden tab
  doc.hidden = true;
  handle.purgeNow();
  assert.deepEqual(purgeCallbackArgs, { hidden: true });
  assert.ok(win.performance.cleared >= 1);
});

test('media-optimizer + bootstrap-deferred: hidden-tab 25s MSE trim threshold and passive media-route Phase B wakeup', () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const timers = [];

  let removedRange = null;
  const sourceBuffer = {
    updating: false,
    buffered: {
      length: 1,
      start: () => 0,
      end: () => 120,
    },
    remove(start, end) {
      removedRange = [start, end];
    },
  };

  function FakeMediaSource() {
    this.readyState = 'open';
    this.sourceBuffers = [sourceBuffer];
  }
  FakeMediaSource.prototype.addSourceBuffer = function addSourceBuffer() {
    return sourceBuffer;
  };

  const videoEl = {
    tagName: 'VIDEO',
    currentTime: 70,
    duration: 600,
    paused: false,
    ended: false,
    seeking: false,
    readyState: 4,
    listeners: new Map(),
    addEventListener(type, fn) {
      this.listeners.set(type, fn);
    },
  };

  const win = {
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=vidMse00001' },
    WeakRef,
    MediaSource: FakeMediaSource,
    HTMLMediaElement: function HTMLMediaElement() {},
    URL: {
      createObjectURL: () => 'blob:mse-1',
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener() {},
  };

  const playerEl = {
    id: 'movie_player',
    classList: { contains: () => false },
    querySelector: (sel) => (sel.includes('video') ? videoEl : null),
  };

  const doc = {
    readyState: 'complete',
    hidden: false,
    getElementById: (id) => (id === 'movie_player' ? playerEl : null),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener() {},
    querySelector: (sel) => {
      if (sel.includes('movie_player') && !sel.includes('video')) return playerEl;
      if (sel.includes('video')) return videoEl;
      return null;
    },
    querySelectorAll: (sel) => (sel.includes('video') ? [videoEl] : []),
  };

  const stats = createStats();
  const media = installMediaOptimizer({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, trimMediaBuffer: true, keepPastBufferSeconds: 30 },
    stats,
    natives: {
      setInterval: () => 1,
      clearInterval() {},
      setTimeout(fn, ms) {
        timers.push({ fn, ms });
        return timers.length;
      },
      clearTimeout() {},
    },
  });

  // Link MediaSource -> addSourceBuffer -> blob URL -> videoEl
  const mediaSource = new FakeMediaSource();
  mediaSource.addSourceBuffer('video/webm');
  const blobUrl = win.URL.createObjectURL(mediaSource);
  Object.defineProperty(videoEl, 'src', { value: blobUrl, configurable: true });
  videoEl.currentSrc = blobUrl;

  // At currentTime=70 with keepPastBufferSeconds=30, targetEnd=40 (40s freed: <60s visible threshold, >=25s hidden threshold)
  doc.hidden = false;
  media.trimNow(false);
  assert.equal(removedRange, null, 'visible tab must preserve 60s minFreedSec hysteresis');

  doc.hidden = true;
  videoEl.paused = true;
  media.trimNow(true);
  assert.deepEqual(removedRange, [0, 40], 'hidden tab must reclaim 25s+ past MSE buffer');

  // Verify passive media-route Phase B wakeup after <video> playing + 5000ms post-load timer
  const bootTimers = [];
  const bootWinListeners = new Map();
  const bootDocListeners = new Map();
  const bootWin = {
    __ytHyperOptBooted: false,
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=vidBoot0001' },
    addEventListener(type, fn) {
      if (!bootWinListeners.has(type)) bootWinListeners.set(type, []);
      bootWinListeners.get(type).push(fn);
    },
    removeEventListener() {},
    setTimeout(fn, ms) {
      bootTimers.push({ fn, ms });
      return bootTimers.length;
    },
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    requestIdleCallback(fn) {
      fn();
      return 1;
    },
  };
  const bootDoc = {
    readyState: 'complete',
    hidden: false,
    documentElement: {},
    addEventListener(type, fn) {
      if (!bootDocListeners.has(type)) bootDocListeners.set(type, []);
      bootDocListeners.get(type).push(fn);
    },
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  bootWin.__ytHyperOpt = {
    version: '9.9.5',
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    getStats: () => ({}),
    updateConfig: () => ({}),
    purgeNow: () => ({}),
  };

  const bootCtx = {
    win: bootWin,
    doc: bootDoc,
    config: bootWin.__ytHyperOpt.config,
    stats: bootWin.__ytHyperOpt.stats,
    onDomReady: (fn) => fn(),
    natives: {
      setTimeout: bootWin.setTimeout,
      clearTimeout: bootWin.clearTimeout,
      setInterval: bootWin.setInterval,
      clearInterval: bootWin.clearInterval,
      requestIdleCallback: bootWin.requestIdleCallback,
    },
  };
  bootWin[Symbol.for('ytho.boot.v1')] = {
    ctx: bootCtx,
    isSubFrame: false,
    isBlankSubFrame: false,
    domReadyFlushed: () => true,
    registerDeferred() {},
  };

  bootHyperOptDeferred(bootWin);

  // Simulate <video> playing event on passive single-video watch session (no scroll/click/navigation)
  for (const fn of bootDocListeners.get('playing') || []) {
    fn({ type: 'playing', target: { tagName: 'VIDEO' } });
  }
  const passiveTimer = bootTimers.find((t) => t.ms === 5000);
  assert.ok(passiveTimer, 'media route must arm 5000ms post-playback passive Phase B wakeup');
});
