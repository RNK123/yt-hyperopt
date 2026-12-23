import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createActivePanelItemSync } from '../src/core/polymer-optimizer/watch-panels.js';
import { installDeferredFullscreen } from '../src/core/polymer-optimizer/fullscreen.js';
import { poPatchPolymerTarget } from '../src/core/polymer-optimizer/patch-utils.js';
import { installMemoryReclaimer, TRANSPARENT_1X1_GIF } from '../src/core/memory-reclaimer.js';
import { tatIsActiveTitleMutation } from '../src/core/title-antitranslate/dom-utils.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';

const makeStats = () => ({
  imagesOffloaded: 0,
  imagesRestored: 0,
  currentlyOffloadedImages: 0,
  previewPlayersCleaned: 0,
  liveChatPruned: 0,
  playerShieldToastsHidden: 0,
});

function createET() {
  const map = new Map();
  return {
    addEventListener(t, fn) { if (!map.has(t)) map.set(t, []); map.get(t).push(fn); },
    removeEventListener(t, fn) { const a = map.get(t); if (!a) return; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); },
    dispatchEvent(ev) { for (const fn of (map.get(ev?.type) || []).slice()) fn(ev); return true; },
  };
}

test('watch-panels: reads scrollTop/clientHeight before dispatch, indexes panels, coalesces resync to 1 rAF', async () => {
  const win = Object.assign(createET(), {
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    _raf: [],
    requestAnimationFrame(cb) { this._raf.push(cb); return this._raf.length; },
  });
  let qsaCalls = 0;
  const order = [];
  const item = {
    isConnected: true,
    hasAttribute: () => false,
    dispatchEvent(ev) { if (ev.type === 'yt-synced-panel-active-item-update') order.push('dispatch'); },
  };
  const container = {
    get scrollTop() { order.push('scrollTop'); return 0; },
    get clientHeight() { order.push('clientHeight'); return 400; },
  };
  const list = {
    isConnected: true,
    polymerController: {
      panelTargetId: 'p1',
      syncEntity: { activeItemIndex: 1 },
      scrollController: {
        activeItem: item,
        browsingMode: false,
        contentVisible: true,
        containerElement: container,
        scrollToItem() { order.push('scrollToItem'); },
      },
    },
    contains: () => true,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const panel = {
    isConnected: true,
    getAttribute: (k) => (k === 'visibility' ? 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED' : 'p1'),
    querySelector: (s) => (s === '#content' ? { childElementCount: 1 } : s === 'ytd-macro-markers-list-renderer' ? list : null),
  };
  const host = {
    querySelectorAll(sel) {
      if (sel.includes('target-id="p1"')) { qsaCalls += 1; return [panel]; }
      return [];
    },
  };
  const doc = { querySelectorAll: () => [] };
  const sync = createActivePanelItemSync(win, doc, { enabled: true, instantWatchPaint: true }, () => ({ hostElement: host }), () => {});

  // Record active panel item
  win.dispatchEvent({
    type: 'yt-action',
    target: host,
    detail: { actionName: 'yt-set-active-panel-item-action', args: [{ panelTargetId: 'p1', itemIndex: 1 }] },
  });
  assert.equal(qsaCalls, 1);

  // Coalesce multiple visibility callbacks into 1 microtask flush
  sync.onPanelVisibilityOrExpand(host, false);
  sync.onPanelVisibilityOrExpand(host, false);
  await Promise.resolve();
  assert.equal(qsaCalls, 1, 'indexed panel reused across resyncExpanded without re-querying');

  // Reconcile order: scrollTop/clientHeight read BEFORE dispatch
  sync.reconcileMarkerList(list, true);
  await Promise.resolve();
  assert.ok(order.indexOf('scrollTop') < order.indexOf('dispatch'), `Expected read before write, got ${order}`);
  assert.ok(order.indexOf('clientHeight') < order.indexOf('dispatch'), `Expected read before write, got ${order}`);

  // Invalidate on onPanelsStamped
  sync.onPanelsStamped(host);
  sync.onPanelVisibilityOrExpand(host, false);
  await Promise.resolve();
  assert.equal(qsaCalls, 2);
});

test('fullscreen: defers initial tooltip dismissal to rAF and caches progress bar across sweep ticks', () => {
  let fsEl = {};
  let mpQsCalls = 0;
  let pbQsCalls = 0;
  const rafs = [];
  const timers = [];
  const docListeners = new Map();
  const pb = { isConnected: true, matches: () => false, dispatchEvent() {} };
  const mp = {
    isConnected: true,
    classList: { contains: (c) => c === 'ytp-progress-bar-hover' },
    querySelector(sel) {
      mpQsCalls += 1;
      if (sel === '.ytp-progress-bar') {
        pbQsCalls += 1;
        return pb;
      }
      return null;
    },
  };
  const doc = {
    get fullscreenElement() { return fsEl; },
    getElementById: (id) => (id === 'movie_player' ? mp : null),
    querySelector: () => null,
    addEventListener: (e, fn) => { if (!docListeners.has(e)) docListeners.set(e, []); docListeners.get(e).push(fn); },
    removeEventListener() {},
  };
  const win = {
    scrollY: 0,
    location: { pathname: '/watch' },
    requestAnimationFrame: (cb) => { rafs.push(cb); return rafs.length; },
    cancelAnimationFrame() {},
    setTimeout: (cb) => { timers.push(cb); return timers.length; },
    clearTimeout() {},
    addEventListener() {},
    removeEventListener() {},
  };
  installDeferredFullscreen({ win, doc, config: { ...DEFAULT_CONFIG, enabled: true } });
  for (const fn of docListeners.get('fullscreenchange') || []) fn();
  assert.equal(mpQsCalls, 0, 'no synchronous mp.querySelector inside fullscreenchange');
  rafs.shift()();
  const afterRafPb = pbQsCalls;
  assert.ok(afterRafPb >= 1);
  // Subsequent sweep tick should reuse cached pb instead of re-querying .ytp-progress-bar
  timers[0]?.();
  assert.equal(pbQsCalls, afterRafPb, 'cached progress bar reused on sweep tick');
});

test('patch-utils: poPatchPolymerTarget invokes _registered callbacks only once per proto', () => {
  let runs = 0;
  class FakeEl { _registered() {} }
  poPatchPolymerTarget(FakeEl, () => { runs += 1; });
  const before = runs;
  const inst = new FakeEl();
  inst._registered();
  assert.equal(runs, before + 1);
  inst._registered();
  assert.equal(runs, before + 1, 'second _registered() must be a no-op');
});

test('memory-reclaimer: batches IO restoreImage via rAF (16/frame) and uses tracked Set', () => {
  let ioCb = null;
  const idleCbs = [];
  const rafs = [];
  let offloadedQsa = 0;
  class FakeIO { constructor(cb) { ioCb = cb; } observe() {} unobserve() {} disconnect() {} }
  const imgs = Array.from({ length: 20 }, (_, i) => {
    const attrs = new Map([['src', `https://i.ytimg.com/vi/${i}/hqdefault.jpg`]]);
    return {
      tagName: 'IMG',
      isConnected: true,
      parentElement: null,
      getAttribute: (k) => attrs.get(k) ?? null,
      setAttribute: (k, v) => attrs.set(k, v),
      removeAttribute: (k) => attrs.delete(k),
      hasAttribute: (k) => attrs.has(k),
      closest: () => null,
    };
  });
  const page = {
    hidden: false,
    hasAttribute: () => false,
    contains: () => true,
    querySelector: () => null,
    querySelectorAll(sel) { if (sel.includes('data-ytho-offloaded')) offloadedQsa += 1; return []; },
    getElementsByTagName: (t) => (t === 'img' ? imgs : []),
  };
  const doc = Object.assign(createET(), {
    readyState: 'complete',
    hidden: false,
    documentElement: { setAttribute() {}, removeAttribute() {} },
    getElementById: () => null,
    getElementsByTagName: (t) => (t === 'ytd-page-manager' ? [{ children: [page] }] : []),
    querySelector: () => null,
    querySelectorAll: () => [],
  });
  const win = Object.assign(createET(), {
    location: { href: 'https://www.youtube.com/', pathname: '/' },
    IntersectionObserver: FakeIO,
    performance: { setResourceTimingBufferSize() {} },
    requestAnimationFrame: (cb) => { rafs.push(cb); return rafs.length; },
    cancelAnimationFrame() {},
  });
  const stats = makeStats();
  const mr = installMemoryReclaimer({
    win, doc, stats, config: { ...DEFAULT_CONFIG, enabled: true, offloadOffscreenImages: true },
    natives: { setTimeout: () => 1, clearTimeout() {}, requestIdleCallback: (cb) => { idleCbs.push(cb); return idleCbs.length; }, cancelIdleCallback() {} },
  });
  ioCb(imgs.map((target) => ({ target, isIntersecting: false })));
  while (idleCbs.length) idleCbs.shift()();
  assert.equal(stats.currentlyOffloadedImages, 20);
  mr.purgeNow();
  assert.equal(offloadedQsa, 0, 'restoreVisibleOffloaded must use tracked Set instead of querySelectorAll');

  ioCb(imgs.map((target) => ({ target, isIntersecting: true })));
  assert.equal(stats.imagesRestored, 0, 'IO restore must be deferred to rAF');
  rafs.shift()();
  assert.equal(stats.imagesRestored, 16, 'first rAF restores batch of 16');
  assert.equal(imgs[19].getAttribute('src'), TRANSPARENT_1X1_GIF);
  rafs.shift()();
  assert.equal(stats.imagesRestored, 20, 'second rAF restores remaining 4');
});

test('title-antitranslate: tatIsActiveTitleMutation skips closest/matches for non-title wrapper tags', () => {
  let calls = 0;
  const mk = (tagName) => ({ nodeType: 1, tagName, closest() { calls += 1; return null; }, matches() { calls += 1; return false; } });
  assert.equal(tatIsActiveTitleMutation(mk('YTD-RICH-ITEM-RENDERER'), [mk('YTD-VIDEO-RENDERER'), mk('YTD-BROWSE')]), false);
  assert.equal(calls, 0);
});

test('player-shield/dom-recovery: uses combined closest selector and hiddenToastEls Set', () => {
  const src = fs.readFileSync('src/core/player-shield/dom-recovery.js', 'utf8');
  assert.ok(src.includes('PS_TOAST_CONTAINER_SEL'));
  assert.ok(src.includes('hiddenToastEls = new Set()'));
});

test('Phase 4 P1 regressions: patch-utils Object.hasOwn, cold-feed MO cleanup, memory-reclaimer hidden-page filter, fullscreen sweepCache reset', () => {
  // 1. patch-utils: subclass prototype inheriting __ythoRegDone / __ythoRegCbs must still run its own post-_registered cb
  let baseCalls = 0;
  let subCalls = 0;
  class BaseEl { _registered() {} }
  class SubEl extends BaseEl { _registered() {} }
  poPatchPolymerTarget(BaseEl, () => { baseCalls += 1; }, '__ythoTestBase');
  new BaseEl()._registered();
  assert.equal(baseCalls, 2, 'base patch runs on target and once after _registered');
  poPatchPolymerTarget(SubEl, () => { subCalls += 1; }, '__ythoTestSub');
  new SubEl()._registered();
  assert.equal(subCalls, 2, 'subclass patch must not be shadowed by inherited __ythoRegDone');

  // 2. cold-feed: cleanupPump and startPump both invoke cleanupHeroWaits (disconnecting heroObserver)
  const coldSrc = fs.readFileSync('src/core/polymer-optimizer/cold-feed.js', 'utf8');
  assert.ok(/const cleanupPump = \(\) => \{\s*cleanupHeroWaits\(\);/.test(coldSrc), 'cleanupPump must disconnect heroObserver');
  assert.ok(/pumpStarted = true;\s*cleanupHeroWaits\(\);/.test(coldSrc), 'startPump must disconnect heroObserver');

  // 3. memory-reclaimer: always checks page.contains(img) regardless of visiblePages.length
  const mrSrc = fs.readFileSync('src/core/memory-reclaimer.js', 'utf8');
  const prunerSrc = fs.readFileSync('src/core/memory-reclaimer/dom-pruner.js', 'utf8');
  assert.equal(mrSrc.includes('visiblePages.length > 1 && !page.contains(img)'), false);
  assert.ok(prunerSrc.includes('if (canCheckContains && !page.contains(img)) continue;'));

  // 4. fullscreen: resets cached refs on movie_player replacement and re-queries null tt while hovered
  const fsSrc = fs.readFileSync('src/core/polymer-optimizer/fullscreen.js', 'utf8');
  assert.ok(fsSrc.includes('sweepCache.pbContainer = undefined;\n        sweepCache.pb = undefined;\n        sweepCache.tt = undefined;'));
  assert.ok(fsSrc.includes('cached && cached.tt === null && !hasHoverCls'));
});
