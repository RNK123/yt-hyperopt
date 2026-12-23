import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { installDomWriteDedup } from '../src/core/dom-write-dedup.js';
import { installSpaHeapGuard } from '../src/core/spa-heap-guard.js';
import { installTelemetryCollector } from '../src/core/telemetry-collector.js';
import { installDeferredWatchUi, installPolymerOptimizer } from '../src/core/polymer-optimizer.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';
import { installFlashbangDefender } from '../src/core/flashbang-defender.js';
import { createIdleSchedulerBoost } from '../src/core/watch-turbo/idle-scheduler.js';
import { installYtcfgPatcher } from '../src/core/ytcfg-patcher.js';
import { createStats } from '../src/core/stats.js';

const ROOT = path.resolve(import.meta.dirname, '..');

function makeEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, ev = {}) {
      for (const fn of listeners.get(type) || []) fn(ev);
    },
  };
}

test('dom-write-dedup: player/watch-flexy resize batches bypass dampening immediately outside fullscreen', () => {
  const realDateNow = Date.now;
  let now = 10_000;
  Date.now = () => now;
  const timers = [];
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

  let nativeCb = null;
  class MockRO {
    constructor(cb) { nativeCb = cb; }
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const win = { ...makeEventTarget(), ResizeObserver: MockRO };
  const doc = { ...makeEventTarget(), fullscreenElement: null, webkitFullscreenElement: null, mozFullScreenElement: null };
  const stats = { dampenedResizeLoops: 0 };
  const config = { enabled: true, resizeLoopGuard: true };

  try {
    installDomWriteDedup({ win, doc, config, stats, natives });
    // Advance past initial 3000ms navBypassUntil
    now += 4000;

    const delivered = [];
    const ro = new win.ResizeObserver((entries) => delivered.push(entries));
    ro.observe({});

    // Trigger >=12 non-player resize callbacks within 500ms to engage dampening
    const sidebarTarget = { tagName: 'YTD-RICH-ITEM-RENDERER', id: '', closest: () => null };
    for (let i = 0; i < 14; i++) {
      now += 10;
      nativeCb([{ target: sidebarTarget }]);
    }
    assert.ok(stats.dampenedResizeLoops >= 2, 'non-player loop should be dampened');
    const dampenedBefore = stats.dampenedResizeLoops;
    const deliveredBefore = delivered.length;

    // Now simulate Theater toggle resizing ytd-watch-flexy / #movie_player during active dampening
    const flexyTarget = { tagName: 'YTD-WATCH-FLEXY', id: '', closest: () => null };
    const playerTarget = { tagName: 'DIV', id: 'movie_player', closest: () => null };
    nativeCb([{ target: flexyTarget }]);
    nativeCb([{ target: playerTarget }]);

    assert.equal(delivered.length, deliveredBefore + 2, 'player/flexy batches must deliver immediately');
    assert.equal(stats.dampenedResizeLoops, dampenedBefore, 'player/flexy batches must not increment dampenedResizeLoops');
  } finally {
    Date.now = realDateNow;
  }
});

test('spa-heap-guard & telemetry-collector: prefer getElementsByTagName(*) on Firefox (win.chrome === undefined)', () => {
  let gtnCalls = 0;
  let qsaCalls = 0;
  const idleCbs = [];
  const natives = {
    setTimeout: () => 1,
    clearTimeout: () => {},
    requestIdleCallback: (fn) => { idleCbs.push(fn); return idleCbs.length; },
    cancelIdleCallback: () => {},
  };

  const win = {
    ...makeEventTarget(),
    chrome: undefined,
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=abc' },
    performance: { now: () => 100 },
  };
  win.top = win;
  const doc = {
    ...makeEventTarget(),
    hidden: false,
    readyState: 'complete',
    getElementsByTagName(tag) {
      if (tag === '*') gtnCalls += 1;
      return { length: 1234 };
    },
    querySelectorAll(sel) {
      if (sel === '*') qsaCalls += 1;
      return { length: 1234 };
    },
  };

  const guardCtx = {
    win,
    doc,
    config: { enabled: true, spaHeapGuard: true, domNodeResetThreshold: 50000 },
    stats: { spaNavCount: 0 },
    natives,
  };
  installSpaHeapGuard(guardCtx, null);

  // Trigger nav finish -> schedules idle DOM sample
  win.dispatch('yt-navigate-finish');
  while (idleCbs.length) idleCbs.shift()();
  assert.ok(gtnCalls >= 1, 'spa-heap-guard should use getElementsByTagName("*") on Firefox');
  assert.equal(qsaCalls, 0, 'spa-heap-guard must not call querySelectorAll("*") when getElementsByTagName exists');
  assert.equal(guardCtx.getCachedDomCount(), 1234);

  // Also verify telemetry-collector (without ctx.getCachedDomCount)
  gtnCalls = 0;
  qsaCalls = 0;
  const tc = installTelemetryCollector({
    win,
    doc,
    config: { enabled: true },
    stats: {},
    natives,
    telemetry: { enabled: true },
  });
  tc.flush();
  while (idleCbs.length) idleCbs.shift()();
  assert.ok(gtnCalls >= 1, 'telemetry-collector should use getElementsByTagName("*") on Firefox');
  assert.equal(qsaCalls, 0, 'telemetry-collector must not call querySelectorAll("*") when getElementsByTagName exists');
  tc.destroy?.();
});

test('telemetry-collector: detects mozFullScreenElement via isDocumentFullscreen', () => {
  const rafs = [];
  let mono = 1000;
  const win = {
    ...makeEventTarget(),
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=abc' },
    performance: { now: () => mono },
    dispatchEvent: () => {},
  };
  win.top = win;
  const doc = {
    ...makeEventTarget(),
    hidden: false,
    readyState: 'complete',
    fullscreenElement: null,
    webkitFullscreenElement: null,
    mozFullScreenElement: { tagName: 'YTD-WATCH-FLEXY' },
  };
  const natives = {
    setTimeout: () => 1,
    clearTimeout: () => {},
    requestAnimationFrame: (fn) => { rafs.push(fn); return rafs.length; },
    cancelAnimationFrame: () => {},
    requestIdleCallback: () => 1,
    cancelIdleCallback: () => {},
  };
  const tc = installTelemetryCollector({
    win,
    doc,
    config: { enabled: true },
    stats: {},
    natives,
  });

  doc.dispatch('keydown', { isTrusted: true, key: 'f' });
  mono = 1045;
  doc.dispatch('fullscreenchange');
  mono = 1060;
  while (rafs.length) rafs.shift()();

  const summary = tc.getSessionMetrics();
  assert.ok(summary.lastFullscreenEnterMs > 0, 'should record fullscreen enter timing via mozFullScreenElement');
  tc.destroy?.();
});

test('polymer-optimizer: never toggles root data-ytho-scrolling attribute on scroll/wheel (avoids full-document Gecko restyle)', () => {
  let setCalls = 0;
  let removeCalls = 0;
  const doc = {
    documentElement: {
      setAttribute() { setCalls += 1; },
      removeAttribute() { removeCalls += 1; },
    },
  };
  const win = {
    ...makeEventTarget(),
    location: { pathname: '/' },
    customElements: { define() {} },
  };

  installPolymerOptimizer({
    win,
    doc,
    config: { enabled: true, cssContainment: true },
    stats: {},
  });

  win.dispatch('scroll');
  win.dispatch('wheel');
  win.dispatch('scroll');
  assert.equal(setCalls, 0, 'scroll/wheel must never mutate html root attributes');
  assert.equal(removeCalls, 0);
});

test('extension/content.css: never toggles content-visibility on :hover (prevents Gecko 1-frame card flicker), uses overflow-clip-margin, and preserves containment/will-change rules', () => {
  const css = fs.readFileSync(path.join(ROOT, 'extension/content.css'), 'utf8');
  assert.doesNotMatch(
    css,
    /:hover[^{]*\{[^}]*content-visibility\s*:/,
    'content.css must never toggle content-visibility on :hover (triggers Gecko 1-frame card/thumbnail blanking on hover exit while scrolling)'
  );
  assert.ok(
    css.includes('overflow-clip-margin: 600px;'),
    'feed cards with content-visibility: auto should use static overflow-clip-margin to avoid clipping hover glows'
  );
  assert.equal(css.includes('data-ytho-scrolling'), false);
  assert.equal(css.includes('data-ytho-theater-shift'), false);
  for (const sel of ['ytd-guide-renderer', 'ytd-mini-guide-renderer']) {
    assert.ok(css.includes(sel), `expected ${sel} in content.css`);
  }
  const layoutContainBlock = css.match(/contain:\s*layout[\s\S]*?\}/)
    ? css.split('\n').find((line) => line.includes('ytd-guide-renderer') && line.includes('ytd-mini-guide-renderer'))
    : '';
  assert.ok(
    layoutContainBlock && !layoutContainBlock.includes('ytd-feed-filter-chip-bar-renderer'),
    'ytd-feed-filter-chip-bar-renderer must NOT have contain: layout (breaks position:fixed #chips-wrapper and traps its z-index behind feed thumbnails)'
  );
  assert.ok(
    layoutContainBlock && !layoutContainBlock.includes('ytd-comments-header-renderer'),
    'ytd-comments-header-renderer must NOT have contain: layout (traps inline Sort-by tp-yt-iron-dropdown stacking context behind ytd-comment-thread-renderer comments and blocks clicks)'
  );
  for (const sel of ['ytd-rich-grid-slim-media', 'ytd-backstage-post-thread-renderer', 'ytd-guide-entry-renderer', 'ytd-notification-renderer']) {
    assert.ok(css.includes(sel), `expected ${sel} in content.css will-change rule`);
  }
});

test('memory-reclaimer: scanImages avoids img.closest() when parentElement exists and throttles getEntriesByType', () => {
  let closestCalls = 0;
  let resourceEntriesCalls = 0;
  let clearResourceCalls = 0;

  const parent = { tagName: 'YTD-RICH-ITEM-RENDERER', id: '', className: '', parentElement: null };
  const img = {
    tagName: 'IMG',
    complete: false,
    decoding: 'auto',
    parentElement: parent,
    getAttribute: (k) => (k === 'src' ? 'https://i.ytimg.com/vi/abc/hqdefault.jpg' : null),
    closest() { closestCalls += 1; return null; },
  };

  const win = {
    ...makeEventTarget(),
    location: { href: 'https://www.youtube.com/' },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    performance: {
      getEntriesByType(type) {
        if (type === 'resource') resourceEntriesCalls += 1;
        return new Array(160);
      },
      clearResourceTimings() { clearResourceCalls += 1; },
      clearMarks() {},
      clearMeasures() {},
    },
  };
  const doc = {
    ...makeEventTarget(),
    hidden: false,
    readyState: 'complete',
    documentElement: { setAttribute() {}, removeAttribute() {} },
    querySelectorAll(sel) { return sel === 'img[src]' ? [img] : []; },
  };
  const natives = { setTimeout: () => 1, clearTimeout: () => {} };

  const mr = installMemoryReclaimer({
    win,
    doc,
    config: { enabled: true, offloadOffscreenImages: true, imageOffloadMarginPx: 800 },
    stats: { imagesOffloaded: 0, imagesRestored: 0, currentlyOffloadedImages: 0 },
    natives,
  });

  mr.updateConfig(['offloadOffscreenImages']);
  assert.equal(img.decoding, 'async');
  assert.equal(closestCalls, 0, 'scanImages should use parentElement walk instead of img.closest()');

  // 1st and 2nd navs should NOT call getEntriesByType('resource')
  mr.onNavigate();
  mr.onNavigate();
  assert.equal(resourceEntriesCalls, 0);
  // 3rd nav should trigger the throttled check and clear
  mr.onNavigate();
  assert.equal(resourceEntriesCalls, 1);
  assert.equal(clearResourceCalls, 1);
});

test('flashbang-defender: ensurePlayerButton fast-exits when button and parent are connected', () => {
  let getByIdCalls = 0;
  const controls = {
    isConnected: true,
    children: [],
    insertBefore(el) { el.parentNode = this; el.isConnected = true; this.children.push(el); },
    appendChild(el) { el.parentNode = this; el.isConnected = true; this.children.push(el); },
    closest: () => null,
    querySelector: () => null,
  };
  const moviePlayer = {
    querySelector: (sel) => (sel === '.ytp-right-controls' ? controls : null),
  };
  const win = {
    ...makeEventTarget(),
    navigator: { userAgent: 'Mozilla/5.0 Gecko/20100101 Firefox/161.0' },
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=abc' },
  };
  win.top = win;
  const doc = {
    ...makeEventTarget(),
    readyState: 'complete',
    documentElement: { setAttribute() {}, removeAttribute() {}, style: { setProperty() {} } },
    getElementById(id) {
      getByIdCalls += 1;
      if (id === 'movie_player') return moviePlayer;
      return null;
    },
    createElement(tag) {
      return {
        tagName: tag.toUpperCase(),
        style: {},
        setAttribute() {},
        appendChild() {},
        addEventListener() {},
        isConnected: false,
        parentNode: null,
      };
    },
    createElementNS() {
      return { style: {}, setAttribute() {}, appendChild() {} };
    },
  };
  const natives = { setTimeout: () => 1, clearTimeout: () => {} };

  installFlashbangDefender({
    win,
    doc,
    config: { enabled: true, flashbangDefender: true, flashbangBrightness: 55, flashbangContrast: 100 },
    stats: {},
    natives,
  });

  assert.equal(controls.children.length, 1, 'button should be mounted on initial readyState=complete');
  const callsAfterCreate = getByIdCalls;

  win.dispatch('yt-page-data-updated');
  assert.equal(getByIdCalls, callsAfterCreate, 'fast-exit should not re-query DOM when button and parent are connected');
});

test('popup/lifecycle.js: no redundant unload listener', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/popup/lifecycle.js'), 'utf8');
  assert.ok(src.includes("addEventListener('pagehide'"));
  assert.equal(src.includes("addEventListener('unload'"), false);
});

test('watch-comments: capture-phase yt-action slices 20-item comments continuation into 4-item rAF chunks and defers during active scroll', () => {
  const rafs = [];
  const timers = [];
  const dispatched = [];
  const win = {
    ...makeEventTarget(),
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    customElements: { get: () => null, define() {} },
    requestAnimationFrame: (fn) => { rafs.push(fn); return rafs.length; },
    cancelAnimationFrame() {},
  };
  const target = {
    isConnected: true,
    closest: () => null,
    dispatchEvent(ev) { dispatched.push(ev); },
  };
  const doc = {
    readyState: 'complete',
    querySelector: () => target,
    addEventListener() {},
  };
  installDeferredWatchUi({
    win,
    doc,
    config: { enabled: true, instantWatchPaint: true },
    natives: {
      requestAnimationFrame: win.requestAnimationFrame,
      cancelAnimationFrame() {},
      setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimeout() {},
    },
  });

  const items = Array.from({ length: 12 }, (_, i) => ({ commentThreadRenderer: { id: i } }));
  items.push({ continuationItemRenderer: { token: 'next' } });
  const cmd = { targetId: 'comments-section', continuationItems: items };

  win.dispatch('yt-action', {
    target,
    detail: {
      actionName: 'yt-reload-continuation-items-command',
      args: [{ reloadContinuationItemsCommand: cmd }],
    },
  });

  // Synchronously mutated in-place to 4 items
  assert.equal(cmd.continuationItems.length, 4);
  assert.equal(cmd.__ythoSliced, true);
  assert.equal(rafs.length, 1);

  // Active scroll defers pumping by up to 220ms (WATCH_COMMENTS_SCROLL_BURST_MS)
  win.dispatch('scroll');
  rafs.shift()();
  assert.equal(dispatched.length, 0, 'must defer chunk pump while scroll is active');
  assert.equal(timers.length, 1);
  assert.ok(timers[0].ms > 0 && timers[0].ms <= 220);

  // Once scroll settles (simulate scroll burst expired), drain remaining chunks (4 + 4 + continuation)
  // Fast-forward by calling pump without active scroll
  let delivered = 4;
  let sawCont = false;
  // Wait for timers/rafs after scroll window expires
  const origNow = Date.now;
  Date.now = () => origNow() + 250;
  try {
    timers.shift().fn();
    let guard = 0;
    while (rafs.length > 0 && guard++ < 10) {
      rafs.shift()();
    }
  } finally {
    Date.now = origNow;
  }
  for (const ev of dispatched) {
    const chunk = ev.detail.args[0].appendContinuationItemsAction.continuationItems;
    for (const it of chunk) {
      if (it.continuationItemRenderer) sawCont = true;
      else delivered += 1;
    }
  }
  assert.equal(delivered, 12, 'all 12 comments delivered without loss');
  assert.equal(sawCont, true, 'continuationItemRenderer preserved at tail');
});

test('idle-scheduler: pre-DCL yt.scheduler.instance setter trap + 96-job priority 1-3 micro-flush & cancelJob', async () => {
  const microtasks = [];
  const win = {
    location: { pathname: '/watch' },
    queueMicrotask: (fn) => microtasks.push(fn),
  };
  const stats = { schedulerJobsPromoted: 0, ytcfgFlagsPatched: 0 };
  const config = { enabled: true, instantWatchPaint: true, warpHydrationBoost: true, patchYtcfg: true };
  const ctx = { win, doc: { readyState: 'loading' }, config, stats };

  installYtcfgPatcher(ctx);
  const idle = createIdleSchedulerBoost(ctx);

  // Simulate desktop_polymer.js creating win.yt -> yt.scheduler -> scheduler.instance BEFORE DCL
  const nativeCalls = [];
  const canceledNative = [];
  const schedulerInst = {
    addJob(fn, prio, delay) {
      nativeCalls.push({ fn, prio, delay });
      return nativeCalls.length;
    },
    cancelJob(id) {
      canceledNative.push(id);
    },
  };
  win.yt = {};
  win.yt.scheduler = {};
  win.yt.scheduler.instance = schedulerInst;

  assert.equal(schedulerInst.__ytHyperOptWrapped, true, 'scheduler.instance must be wrapped immediately on assignment');

  // Verify 96 priority 1-3 jobs are promoted during watchPageDataUpdateDepth > 0 and 97th falls through to native
  const ran = [];
  let canceledId = null;
  idle.runWithWatchPageDataUpdate(() => {
    for (let i = 0; i < 96; i++) {
      const prio = (i % 3) + 1; // 1, 2, 3
      const id = schedulerInst.addJob(() => ran.push(i), prio, 0);
      assert.ok(id < 0, `job ${i} (prio ${prio}) must be promoted with negative synthetic id`);
      if (i === 5) canceledId = id;
    }
    // 97th job exceeds 96-job cap -> native addJob
    const overflowId = schedulerInst.addJob(() => ran.push(96), 2, 0);
    assert.ok(overflowId > 0, '97th job should fall back to native addJob');
    // Cancel synthetic job #5 before microtask flush
    schedulerInst.cancelJob(canceledId);
  });

  assert.equal(nativeCalls.length, 1, 'only 97th overflow job should hit native addJob');
  assert.equal(canceledNative.length, 0, 'canceling synthetic id must not hit native cancelJob');
  assert.equal(microtasks.length, 1);
  microtasks.shift()();
  assert.equal(ran.length, 95, '95 non-canceled promoted jobs should execute');
  assert.equal(ran.includes(5), false, 'canceled synthetic job must not execute');

  // Verify ytcfg.set invokes ctx.wrapYtScheduler when a new instance appears
  let wrapCalls = 0;
  const origWrap = ctx.wrapYtScheduler;
  ctx.wrapYtScheduler = () => { wrapCalls += 1; origWrap(); };
  win.ytcfg = { data_: {}, set(k, v) { this.data_[k] = v; } };
  win.ytcfg.set({ INNERTUBE_CLIENT_NAME: 'WEB' });
  assert.ok(wrapCalls >= 1, 'ytcfg.set must invoke ctx.wrapYtScheduler');
});

test('watch-ui: 2026 ytd-watch-metadata & ytd-watch-flexy slot promotion/deferral and page-manager hooks', () => {
  let depthCalls = 0;
  const defined = new Map();
  const win = {
    ...makeEventTarget(),
    location: { pathname: '/watch' },
    customElements: {
      get: (t) => defined.get(t),
      define(name, ctor) { defined.set(name, ctor); },
    },
  };
  const doc = { readyState: 'loading', addEventListener() {}, querySelectorAll: () => [] };
  const ctx = {
    win,
    doc,
    config: { enabled: true, instantWatchPaint: true, warpHydrationBoost: true, trimPayloads: true },
    runWithWatchPageDataUpdate(fn) { depthCalls += 1; return fn(); },
  };
  installDeferredWatchUi(ctx);

  class FakePageManager {
    setPageData() {}
    attachPage() {}
    updatePageData() {}
  }
  class FakeFlexy {
    dataChanged() {}
    rendererStamperApplyChangeRecord_() {}
  }
  class FakeWatchMeta {
    dataChanged() {}
    rendererStamperApplyChangeRecord_() {}
  }
  win.customElements.define('ytd-page-manager', FakePageManager);
  win.customElements.define('ytd-watch-flexy', FakeFlexy);
  win.customElements.define('ytd-watch-metadata', FakeWatchMeta);

  const pm = new FakePageManager();
  pm.setPageData({ page: 'watch' });
  pm.attachPage({ tagName: 'YTD-WATCH-FLEXY' });
  assert.equal(depthCalls, 2, 'setPageData and attachPage on /watch must run inside runWithWatchPageDataUpdate');

  const flexy = new FakeFlexy();
  flexy.stampDom = {
    playerAds: { id: 'player-ads', initialRenderPriority: 3, renderPriority: 3 },
    'data.survey': { id: 'survey', initialRenderPriority: 3, renderPriority: 3 },
  };
  flexy.dataChanged();
  flexy.rendererStamperApplyChangeRecord_('playerAds', 'player-ads', { path: 'playerAds' });
  flexy.rendererStamperApplyChangeRecord_('data.survey', 'survey', { path: 'data.survey' });
  assert.equal(depthCalls, 3, 'flexy.dataChanged must run inside runWithWatchPageDataUpdate');
  assert.equal(flexy.stampDom.playerAds.initialRenderPriority, 0);
  assert.equal(flexy.stampDom.playerAds.renderPriority, 0);
  assert.equal(flexy.stampDom['data.survey'].initialRenderPriority, 0);
  assert.equal(flexy.stampDom['data.survey'].renderPriority, 0);

  const meta = new FakeWatchMeta();
  meta.stampDom = {
    'videoPrimaryInfoRenderer.videoActions': { id: 'menu', initialRenderPriority: 1, renderPriority: 1 },
    'videoSecondaryInfoRenderer.subscribeButton': { id: 'subscribe-button' },
    'videoPrimaryInfoRenderer.videoActionsDuringAds': { id: 'menu-during-ads', initialRenderPriority: 3, renderPriority: 3 },
  };
  meta.rendererStamperApplyChangeRecord_('videoPrimaryInfoRenderer.videoActions', 'menu', {});
  meta.rendererStamperApplyChangeRecord_('videoSecondaryInfoRenderer.subscribeButton', 'subscribe-button', {});
  meta.rendererStamperApplyChangeRecord_('videoPrimaryInfoRenderer.videoActionsDuringAds', 'menu-during-ads', {});
  assert.equal(depthCalls, 5, 'promoted watch-metadata slots must run inside runWithWatchPageDataUpdate');
  assert.equal(meta.stampDom['videoPrimaryInfoRenderer.videoActions'].initialRenderPriority, 4);
  assert.equal(meta.stampDom['videoPrimaryInfoRenderer.videoActions'].renderPriority, 4);
  assert.equal(meta.stampDom['videoSecondaryInfoRenderer.subscribeButton'].initialRenderPriority, undefined, 'synchronous slot must not be downgraded to async scheduler priority');
  assert.equal(meta.stampDom['videoSecondaryInfoRenderer.subscribeButton'].renderPriority, undefined, 'synchronous slot must remain synchronous');
  assert.equal(meta.stampDom['videoPrimaryInfoRenderer.videoActionsDuringAds'].renderPriority, 0);
});

test('cold-feed: ytd-rich-grid-renderer cold 6-card slice, lossless rAF continuation append, scroll defer, and nav cancel', () => {
  const rafs = [];
  const timers = [];
  const defined = new Map();
  const win = {
    ...makeEventTarget(),
    location: { pathname: '/' },
    customElements: {
      get: (t) => defined.get(t),
      define(name, ctor) { defined.set(name, ctor); },
    },
    requestAnimationFrame: (fn) => { rafs.push(fn); return rafs.length; },
    cancelAnimationFrame() {},
  };
  const doc = { readyState: 'loading', addEventListener() {}, querySelectorAll: () => [] };
  installDeferredWatchUi({
    win,
    doc,
    config: { enabled: true, instantWatchPaint: true, trimPayloads: true },
    natives: {
      requestAnimationFrame: win.requestAnimationFrame,
      cancelAnimationFrame() {},
      setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimeout() {},
    },
  });

  class FakeBrowse {
    rendererStamperApplyChangeRecord_() {}
  }
  const appended = [];
  const stampedInitialCounts = [];
  class FakeRichGrid {
    constructor() {
      this.isConnected = true;
      this.stampDom = { mastheadData: { id: 'masthead-ad', initialRenderPriority: 3, renderPriority: 3 } };
    }
    rendererStamperApplyChangeRecord_() {}
    dataChanged(d) {
      stampedInitialCounts.push((d || this.data).contents.length);
    }
    handleAppendContinuationItemsAction(cmd) {
      appended.push(cmd);
    }
  }
  win.customElements.define('ytd-browse', FakeBrowse);
  win.customElements.define('ytd-rich-grid-renderer', FakeRichGrid);

  const browse = new FakeBrowse();
  browse.stampDom = { 'data.survey': { id: 'survey', initialRenderPriority: 3, renderPriority: 3 } };
  browse.rendererStamperApplyChangeRecord_('data.survey', 'survey', {});
  assert.equal(browse.stampDom['data.survey'].initialRenderPriority, 0);
  assert.equal(browse.stampDom['data.survey'].renderPriority, 0);

  const grid = new FakeRichGrid();
  grid.rendererStamperApplyChangeRecord_('mastheadData', 'masthead-ad', {});
  assert.equal(grid.stampDom.mastheadData.initialRenderPriority, 0);
  assert.equal(grid.stampDom.mastheadData.renderPriority, 0);

  // Build 20 richItemRenderer cards + 1 trailing continuationItemRenderer
  const origContents = Array.from({ length: 20 }, (_, i) => ({ richItemRenderer: { id: i } }));
  origContents.push({ continuationItemRenderer: { token: 'home-next' } });
  const origData = { targetId: 'home-grid', contents: origContents };
  grid.data = origData;
  grid.dataChanged(origData);

  // Original ytInitialData object must NOT be mutated; initial stamp gets 6 cards
  assert.equal(origData.contents.length, 21, 'original data.contents must remain untouched');
  assert.deepEqual(stampedInitialCounts, [6], 'initial cold dataChanged must stamp exactly 6 cards');
  assert.equal(rafs.length, 1, 'should schedule first-paint rAF');

  // Step 1st rAF -> queues 2nd rAF (post first paint)
  rafs.shift()();
  assert.equal(appended.length, 0);
  assert.equal(rafs.length, 1);

  // Active scroll defers pump by <=120ms
  win.dispatch('scroll');
  rafs.shift()();
  assert.equal(appended.length, 0);
  assert.equal(timers.length, 1);
  assert.ok(timers[0].ms > 0 && timers[0].ms <= 120);

  // Drain all remaining slices after scroll window expires
  const realNow = Date.now;
  Date.now = () => realNow() + 200;
  try {
    timers.shift().fn();
    let guard = 0;
    while (rafs.length > 0 && guard++ < 10) rafs.shift()();
  } finally {
    Date.now = realNow;
  }

  let totalCards = 6;
  let sawCont = false;
  for (const cmd of appended) {
    assert.equal(cmd.targetId, 'home-grid');
    for (const it of cmd.continuationItems) {
      if (it.continuationItemRenderer) sawCont = true;
      else totalCards += 1;
    }
  }
  assert.equal(totalCards, 20, 'all 20 home cards delivered losslessly');
  assert.equal(sawCont, true, 'continuationItemRenderer preserved at tail');

  // Verify yt-navigate-start cancels any in-flight cold slice pump
  const grid2 = new FakeRichGrid();
  grid2.data = origData;
  // Reset via fresh install on /feed/subscriptions to test cancellation cleanly
  const rafs2 = [];
  const appended2 = [];
  const defined2 = new Map();
  const win2 = {
    ...makeEventTarget(),
    location: { pathname: '/feed/subscriptions' },
    customElements: { get: (t) => defined2.get(t), define(n, c) { defined2.set(n, c); } },
    requestAnimationFrame: (fn) => { rafs2.push(fn); return rafs2.length; },
    cancelAnimationFrame() {},
  };
  installDeferredWatchUi({
    win: win2,
    doc: { readyState: 'loading', addEventListener() {}, querySelectorAll: () => [] },
    config: { enabled: true, instantWatchPaint: true },
    natives: { requestAnimationFrame: win2.requestAnimationFrame, cancelAnimationFrame() {}, setTimeout, clearTimeout },
  });
  class FakeSubGrid {
    dataChanged() {}
    handleAppendContinuationItemsAction(cmd) { appended2.push(cmd); }
  }
  win2.customElements.define('ytd-rich-grid-renderer', FakeSubGrid);
  const subGrid = new FakeSubGrid();
  subGrid.data = origData;
  subGrid.dataChanged(origData);
  assert.equal(rafs2.length, 1);
  win2.dispatch('yt-navigate-start');
  while (rafs2.length > 0) rafs2.shift()();
  assert.equal(appended2.length, 0, 'yt-navigate-start must cancel pending cold feed slice appends');
});

test('extension/content.css: Gecko cold containment thresholds (rich-item n+9, all rich-section, guide-entry n+9)', () => {
  const css = fs.readFileSync(path.join(ROOT, 'extension/content.css'), 'utf8');
  assert.ok(css.includes('ytd-rich-item-renderer:nth-child(n+7)'));
  assert.equal(css.includes('ytd-rich-item-renderer:nth-child(n+5)'), false);
  assert.match(css, /html\[data-ytho-contain="1"\]\s+ytd-rich-section-renderer:nth-child\(n\+2\)\s*\{/);
  assert.ok(css.includes('ytd-guide-entry-renderer:nth-child(n+9)'));
  assert.equal(css.includes('ytd-guide-entry-renderer:nth-child(n+15)'), false);
});

test('watch-ui: inherited PolySi polymerController accessor trap patches controller BEFORE mountComponent finishes', () => {
  const defined = new Map();
  const win = {
    ...makeEventTarget(),
    location: { pathname: '/watch' },
    customElements: {
      get: (t) => defined.get(t),
      define(name, ctor) { defined.set(name, ctor); },
    },
  };
  const doc = { readyState: 'loading', addEventListener() {}, querySelectorAll: () => [] };
  installDeferredWatchUi({
    win,
    doc,
    config: { enabled: true, instantWatchPaint: true },
    natives: { setTimeout: () => 1, clearTimeout() {} },
  });

  // Simulate live YouTube PolySi base class with inherited configurable polymerController accessor
  class PolySiBase {}
  const backing = new WeakMap();
  Object.defineProperty(PolySiBase.prototype, 'polymerController', {
    configurable: true,
    enumerable: true,
    get() { return backing.get(this); },
    set(v) { backing.set(this, v); },
  });

  const seenDuringMount = { patchedBeforeMountEnd: false, getterWorks: false, metaPrio: 0 };
  class FakeFlexyCtrl {
    constructor() {
      this.stampDom = {
        watchMetadata: { id: 'above-the-fold', initialRenderPriority: 2, renderPriority: 2 },
        microformatData: { id: 'microformat', initialRenderPriority: 3, renderPriority: 3 },
      };
    }
    rendererStamperApplyChangeRecord_() {}
  }
  class FakeWatchFlexy extends PolySiBase {
    mountComponent() {
      const ctrl = new FakeFlexyCtrl();
      this.polymerController = ctrl;
      seenDuringMount.getterWorks = this.polymerController === ctrl;
      seenDuringMount.metaPrio = ctrl.stampDom.watchMetadata.initialRenderPriority;
      // Trap must have fired synchronously on assignment BEFORE mountComponent returns
      seenDuringMount.patchedBeforeMountEnd = Boolean(ctrl.__ythoJobPrio && ctrl.rendererStamperApplyChangeRecord_?.__ytHyperOptWrapped);
      return ctrl;
    }
  }

  win.customElements.define('ytd-watch-flexy', FakeWatchFlexy);
  const desc = Object.getOwnPropertyDescriptor(FakeWatchFlexy.prototype, 'polymerController');
  assert.ok(desc?.set?.__ythoCtrlTrap, 'must wrap inherited polymerController setter on subclass prototype');

  const host = new FakeWatchFlexy();
  host.mountComponent();
  assert.equal(seenDuringMount.getterWorks, true, 'delegated getter must return assigned controller');
  assert.equal(seenDuringMount.patchedBeforeMountEnd, true, 'controller must be patched before mountComponent returns');
  assert.equal(seenDuringMount.metaPrio, 4, 'watchMetadata slot must be promoted to priority 4 during cold mount');
});

test('cold-feed: prefers ctrl.push("data.contents", ...chunk) over no-op handleAppendContinuationItemsAction to restore all 31 cards', () => {
  const rafs = [];
  const defined = new Map();
  const win = {
    ...makeEventTarget(),
    location: { pathname: '/' },
    customElements: {
      get: (t) => defined.get(t),
      define(name, ctor) { defined.set(name, ctor); },
    },
    requestAnimationFrame: (fn) => { rafs.push(fn); return rafs.length; },
    cancelAnimationFrame() {},
  };
  installDeferredWatchUi({
    win,
    doc: { readyState: 'loading', addEventListener() {}, querySelectorAll: () => [] },
    config: { enabled: true, instantWatchPaint: true },
    natives: { requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame() {}, setTimeout, clearTimeout },
  });

  const pushedPaths = [];
  let jspbCalls = 0;
  class FakePolymerRichGrid {
    constructor() { this.isConnected = true; }
    dataChanged() {}
    push(path, ...items) {
      pushedPaths.push(path);
      this.data.contents.push(...items);
      return this.data.contents.length;
    }
    handleAppendContinuationItemsAction() {
      // Live YouTube silently returns undefined for non-JSPB plain objects
      jspbCalls += 1;
      return undefined;
    }
  }
  win.customElements.define('ytd-rich-grid-renderer', FakePolymerRichGrid);

  const origContents = Array.from({ length: 31 }, (_, i) => ({ richItemRenderer: { id: i } }));
  origContents.push({ continuationItemRenderer: { token: 'home-next' } });
  const origData = { targetId: 'browse-feedFEwhat_to_watch', contents: origContents };

  const grid = new FakePolymerRichGrid();
  grid.data = origData;
  grid.dataChanged(origData);
  assert.equal(grid.data.contents.length, 6, 'initial cold slice renders 6 cards');

  let guard = 0;
  while (rafs.length > 0 && guard++ < 15) rafs.shift()();

  assert.equal(jspbCalls, 0, 'must prefer Polymer .push() instead of JSPB handleAppendContinuationItemsAction');
  assert.ok(pushedPaths.length >= 3 && pushedPaths.every((p) => p === 'data.contents'));
  const cards = grid.data.contents.filter((it) => it.richItemRenderer);
  const conts = grid.data.contents.filter((it) => it.continuationItemRenderer);
  assert.equal(cards.length, 31, 'all 31 cards must be restored losslessly');
  assert.equal(conts.length, 1, 'trailing continuationItemRenderer must be preserved');
});

test('cold-home Phase 2: idle-scheduler cold-home micro-flush window, DCL+1000ms cap, and disarm', async () => {
  const win = { ...makeEventTarget(), location: { pathname: '/' }, queueMicrotask };
  let dclCb = null;
  const doc = {
    readyState: 'loading',
    addEventListener(ev, fn) { if (ev === 'DOMContentLoaded') dclCb = fn; },
  };
  const stats = createStats();
  const ctx = {
    win,
    doc,
    config: { enabled: true, instantWatchPaint: true, warpHydrationBoost: true },
    stats,
  };
  const idle = createIdleSchedulerBoost(ctx);
  assert.equal(idle.isColdFeedBoostActive(), true, 'cold-home boost active on / while loading');

  const nativeCalls = [];
  win.yt = {
    scheduler: {
      instance: {
        addJob(fn, prio, delay) { nativeCalls.push({ fn, prio, delay }); return nativeCalls.length; },
        cancelJob() {},
        cancelAllJobs() {},
      },
    },
  };

  const ran = [];
  win.yt.scheduler.instance.addJob(() => ran.push('p2'), 2, 0);
  win.yt.scheduler.instance.addJob(() => ran.push('p0'), 0, 0);
  assert.equal(nativeCalls.length, 1, 'prio 0 stays native while prio 2 micro-flushes');
  assert.equal(nativeCalls[0].prio, 0);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(ran, ['p2'], 'prio 2 job micro-flushed during cold-home boost');

  // DCL clamps cap to +1000ms; disarm stops promotion immediately
  dclCb?.();
  idle.disarmColdFeedBoost();
  assert.equal(idle.isColdFeedBoostActive(), false);
  win.yt.scheduler.instance.addJob(() => ran.push('p2-after'), 2, 0);
  assert.equal(nativeCalls.length, 2, 'after disarm prio 2 falls back to native scheduler');
});

test('cold-home Phase 2: pre-ingestion onColdHomeInitialData 6-card slice, hero load pump, chrome deferral/restore, and hero slot promotion', () => {
  const rafs = [];
  const timers = [];
  const defined = new Map();
  const win = {
    ...makeEventTarget(),
    location: { pathname: '/' },
    customElements: {
      get: (t) => defined.get(t),
      define(name, ctor) { defined.set(name, ctor); },
      whenDefined: () => new Promise(() => {}),
    },
    requestAnimationFrame: (fn) => { rafs.push(fn); return rafs.length; },
    cancelAnimationFrame() {},
  };
  let dclCb = null;
  const doc = {
    readyState: 'loading',
    addEventListener(ev, fn) { if (ev === 'DOMContentLoaded') dclCb = fn; },
    querySelectorAll: () => [],
  };
  let depthCalls = 0;
  let boostActive = true;
  const ctx = {
    win,
    doc,
    config: { enabled: true, instantWatchPaint: true, warpHydrationBoost: true, trimPayloads: true },
    natives: {
      requestAnimationFrame: win.requestAnimationFrame,
      cancelAnimationFrame() {},
      setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimeout() {},
    },
    runWithWatchPageDataUpdate(fn) { depthCalls += 1; return fn(); },
    isColdFeedBoostActive: () => boostActive,
    disarmColdFeedBoost: () => { boostActive = false; },
  };
  installDeferredWatchUi(ctx);
  assert.equal(typeof ctx.onColdHomeInitialData, 'function');

  // Pre-ingestion ytInitialData slicing: 31 richItemRenderers + 1 richSectionRenderer + 1 continuation
  const rawContents = [
    { richSectionRenderer: { id: 'shorts-shelf' } },
    ...Array.from({ length: 31 }, (_, i) => ({ richItemRenderer: { id: i } })),
    { continuationItemRenderer: { token: 'home-cont' } },
  ];
  const initialData = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{ tabRenderer: { selected: true, content: { richGridRenderer: { targetId: 'home-feed', contents: rawContents } } } }],
      },
    },
  };
  const plan = ctx.onColdHomeInitialData(initialData);
  assert.ok(plan);
  assert.equal(rawContents.length, 6, 'in-place pre-ingestion slice keeps 6 hero cards only');
  assert.ok(rawContents.every((it) => it.richItemRenderer !== undefined), 'richSectionRenderer moved to tail');
  assert.equal(plan.deferred.length, 27, '25 cards + 1 richSectionRenderer + 1 continuation queued');

  // Sync ce.define traps must intercept ytd-app, ytd-browse, ytd-two-column-browse-results-renderer, ytd-rich-grid-renderer
  const appStamps = [];
  class FakeApp {
    constructor() {
      this.stampDom = {
        guide: { id: 'guide', initialRenderPriority: 3, renderPriority: 3 },
        'mini-guide': { id: 'mini-guide', initialRenderPriority: 3, renderPriority: 3 },
      };
    }
    rendererStamperApplyChangeRecord_(prop) { appStamps.push({ prop, prio: this.stampDom[prop].renderPriority }); }
  }
  class FakePageMgr {
    updatePageData() {}
  }
  class FakeBrowse {
    constructor() { this.stampDom = { contents: { id: 'contents', initialRenderPriority: 2, renderPriority: 2 } }; }
    dataChanged() {}
    rendererStamperApplyChangeRecord_() {}
  }
  class FakeTwoCol {
    constructor() { this.stampDom = { tabs: { id: 'tabs', initialRenderPriority: 2, renderPriority: 2 } }; }
    dataChanged() {}
    rendererStamperApplyChangeRecord_() {}
  }
  const heroImgListeners = {};
  const fakeHeroImg = {
    complete: false,
    naturalWidth: 0,
    addEventListener(ev, fn) { heroImgListeners[ev] = fn; },
    removeEventListener(ev) { delete heroImgListeners[ev]; },
  };
  class FakeGrid {
    constructor() {
      this.isConnected = true;
      this.stampDom = {
        contents: { id: 'contents', initialRenderPriority: 2, renderPriority: 2 },
        header: { id: 'header', initialRenderPriority: 3, renderPriority: 3 },
      };
    }
    querySelectorAll() { return Array.from({ length: 6 }, () => ({})); }
    querySelector() { return fakeHeroImg; }
    dataChanged() {}
    rendererStamperApplyChangeRecord_() {}
    push(_path, ...items) { this.data.contents.push(...items); return this.data.contents.length; }
  }
  win.customElements.define('ytd-app', FakeApp);
  win.customElements.define('ytd-page-manager', FakePageMgr);
  win.customElements.define('ytd-browse', FakeBrowse);
  win.customElements.define('ytd-two-column-browse-results-renderer', FakeTwoCol);
  win.customElements.define('ytd-rich-grid-renderer', FakeGrid);

  const pm = new FakePageMgr();
  pm.updatePageData({ page: 'browse' });
  const app = new FakeApp();
  app.rendererStamperApplyChangeRecord_('guide', 'guide', { path: 'guide' });
  assert.equal(app.stampDom.guide.renderPriority, 0, 'ytd-app guide slot deferred to prio 0 during cold hero stamp');

  const browse = new FakeBrowse();
  browse.rendererStamperApplyChangeRecord_('contents', 'contents', { path: 'contents' });
  assert.equal(browse.stampDom.contents.renderPriority, 3, 'ytd-browse contents slot promoted to cooperative prio 3');

  const twoCol = new FakeTwoCol();
  twoCol.rendererStamperApplyChangeRecord_('tabs', 'tabs', { path: 'tabs' });
  assert.equal(twoCol.stampDom.tabs.renderPriority, 3, 'ytd-two-column-browse-results-renderer tabs promoted to cooperative prio 3');

  const grid = new FakeGrid();
  grid.rendererStamperApplyChangeRecord_('header', 'header', { path: 'header' });
  assert.equal(grid.stampDom.header.renderPriority, 0, 'ytd-rich-grid-renderer header chip-bar deferred to prio 0');

  // Bind cloned richGrid object to verify fallback tail restoration works even when Polymer clones data
  const clonedGridData = { targetId: 'home-feed', contents: rawContents.slice() };
  grid.data = clonedGridData;
  grid.dataChanged(clonedGridData);
  assert.ok(depthCalls >= 4, 'page-manager, browse, two-col, and rich-grid ran inside runWithWatchPageDataUpdate');
  assert.equal(rafs.length, 1);

  // First rAF attaches one-shot load listener on hero <img>
  rafs.shift()();
  assert.equal(typeof heroImgListeners.load, 'function', 'one-shot load listener attached to first hero img');

  // Hero img load triggers pump + disarms cold boost + schedules deferred chrome restore without waiting for 50ms poll
  fakeHeroImg.complete = true;
  fakeHeroImg.naturalWidth = 640;
  heroImgListeners.load();
  assert.equal(boostActive, false, 'cold-home boost disarmed once hero is ready and tail pump begins');

  let guard = 0;
  while (rafs.length > 0 && guard++ < 20) rafs.shift()();
  const finalCards = grid.data.contents.filter((it) => it.richItemRenderer);
  const finalSections = grid.data.contents.filter((it) => it.richSectionRenderer);
  const finalConts = grid.data.contents.filter((it) => it.continuationItemRenderer);
  assert.equal(finalCards.length, 31, 'all 31 cards restored losslessly from pre-sliced tail');
  assert.equal(finalSections.length, 1, 'richSectionRenderer restored in tail');
  assert.equal(finalConts.length, 1, 'continuationItemRenderer preserved at end');
  assert.equal(app.stampDom.guide.renderPriority, 3, 'ytd-app guide slot priority restored after hero ready');
  assert.equal(grid.stampDom.header.renderPriority, 3, 'ytd-rich-grid-renderer header slot priority restored after hero ready');
  assert.ok(appStamps.some((s) => s.prop === 'guide' && s.prio === 3), 'deferred guide slot re-stamped on restore');
  dclCb?.();
});

test('cold-home Phase 2: polymer-optimizer eager first-6 thumbnail loading=eager, fetchPriority=high, and eager img.src hydration', () => {
  const defined = new Map();
  const win = {
    ...makeEventTarget(),
    location: { pathname: '/' },
    customElements: {
      get: (t) => defined.get(t),
      define(name, ctor) { defined.set(name, ctor); },
    },
  };
  const doc = { readyState: 'loading', documentElement: { setAttribute() {}, removeAttribute() {} } };
  installPolymerOptimizer({
    win,
    doc,
    config: { enabled: true, instantWatchPaint: true },
    stats: createStats(),
  });

  class FakeThumbVm {
    connectedCallback() {}
    onComponentDataChanged() {}
  }
  win.customElements.define('yt-thumbnail-view-model', FakeThumbVm);

  for (let i = 0; i < 7; i++) {
    const img = { tagName: 'IMG', src: '', complete: false, setAttribute(k, v) { this[k] = v; }, getAttribute(k) { return this[k] || ''; } };
    const host = Object.assign(new FakeThumbVm(), {
      isConnected: true,
      firstElementChild: img,
      data: {
        image: {
          sources: [
            { url: `https://i.ytimg.com/vi/vid${i}/hqdefault.jpg`, width: 320 },
            { url: `https://i.ytimg.com/vi/vid${i}/hq720.jpg`, width: 686 },
          ],
        },
      },
    });
    host.connectedCallback();
    if (i < 6) {
      assert.equal(img.loading, 'eager', `hero thumb #${i} must be loading=eager`);
      assert.equal(img.decoding, 'async', `hero thumb #${i} must be decoding=async`);
      assert.equal(img.fetchPriority, 'high', `hero thumb #${i} must be fetchPriority=high`);
      assert.equal(img.src, `https://i.ytimg.com/vi/vid${i}/hq720.jpg`, `hero thumb #${i} must eagerly hydrate best-fit 360-720w src`);
    } else {
      assert.equal(img.loading, 'lazy', 'thumb #6 (7th) must be lazy');
      assert.equal(img.fetchPriority, 'low', 'thumb #6 (7th) must be low priority');
      assert.equal(img.src, '', 'thumb #6 must not be eagerly hydrated');
    }
  }
});

test('cold-home Phase 2: nav-start before dataChanged restores pre-sliced tail into ytInitialData losslessly', () => {
  const defined = new Map();
  const win = {
    ...makeEventTarget(),
    location: { pathname: '/' },
    customElements: { get: (t) => defined.get(t), define(n, c) { defined.set(n, c); } },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
  };
  const ctx = {
    win,
    doc: { readyState: 'loading', addEventListener() {}, querySelectorAll: () => [] },
    config: { enabled: true, instantWatchPaint: true },
    natives: { requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame() {}, setTimeout: () => 1, clearTimeout() {} },
  };
  installDeferredWatchUi(ctx);
  const rawContents = Array.from({ length: 31 }, (_, i) => ({ richItemRenderer: { id: i } }));
  rawContents.push({ continuationItemRenderer: { token: 't' } });
  const data = { contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { selected: true, content: { richGridRenderer: { contents: rawContents } } } }] } } };
  ctx.onColdHomeInitialData(data);
  assert.equal(rawContents.length, 6);
  win.dispatch('yt-navigate-start');
  assert.equal(rawContents.filter((i) => i.richItemRenderer).length, 31);
  assert.equal(rawContents.filter((i) => i.continuationItemRenderer).length, 1);
});

test('cold-home Phase 2: canSlice=false grid (no push/append) gets tail restored by orphan guard', () => {
  const defined = new Map();
  const timers = [];
  const win = {
    ...makeEventTarget(),
    location: { pathname: '/' },
    customElements: { get: (t) => defined.get(t), define(n, c) { defined.set(n, c); } },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
  };
  const ctx = {
    win,
    doc: { readyState: 'loading', addEventListener() {}, querySelectorAll: () => [] },
    config: { enabled: true, instantWatchPaint: true },
    natives: { requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame() {}, setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout() {} },
  };
  installDeferredWatchUi(ctx);
  class NoPushGrid { dataChanged() {} }
  win.customElements.define('ytd-rich-grid-renderer', NoPushGrid);
  const rawContents = Array.from({ length: 31 }, (_, i) => ({ richItemRenderer: { id: i } }));
  rawContents.push({ continuationItemRenderer: { token: 't' } });
  const data = { contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { selected: true, content: { richGridRenderer: { contents: rawContents } } } }] } } };
  ctx.onColdHomeInitialData(data);
  assert.equal(rawContents.length, 6);
  const grid = new NoPushGrid();
  grid.data = { contents: rawContents };
  grid.dataChanged();
  assert.equal(rawContents.length, 6, 'no pump possible without push/append');
  timers.forEach((t) => t.fn());
  assert.equal(rawContents.filter((i) => i.richItemRenderer).length, 31, 'orphan guard restores all cards');
  assert.equal(rawContents.filter((i) => i.continuationItemRenderer).length, 1);
});
