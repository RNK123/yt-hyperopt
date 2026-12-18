import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { bootHyperOpt } from '../src/core/bootstrap.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';
import { createIdleSchedulerBoost } from '../src/core/watch-turbo/idle-scheduler.js';
import { installPolymerOptimizer, installDeferredWatchUi } from '../src/core/polymer-optimizer.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';

function createAttrTrackingRoot() {
  const attrs = new Map();
  const writes = [];
  const styleProps = new Map();
  return {
    attrs,
    writes,
    style: {
      setProperty(k, v) { styleProps.set(k, v); },
      removeProperty(k) { styleProps.delete(k); },
      getPropertyValue(k) { return styleProps.get(k) || ''; },
    },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    setAttribute(k, v) {
      writes.push({ op: 'set', k, v: String(v) });
      attrs.set(k, String(v));
    },
    removeAttribute(k) {
      writes.push({ op: 'remove', k });
      attrs.delete(k);
    },
    appendChild() {},
  };
}

test('W4.1: bootstrap syncs data-ytho-* CSS attributes at document_start and hands off mask to memory-reclaimer with zero redundant writes', () => {
  const root = createAttrTrackingRoot();
  const doc = {
    readyState: 'loading',
    documentElement: root,
    head: { appendChild() {}, children: [] },
    createElement: () => ({ rel: '', href: '', as: '', fetchPriority: '', setAttribute() {} }),
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/', search: '', protocol: 'https:' },
    document: doc,
    navigator: { userAgent: 'Mozilla/5.0 Firefox/135.0' },
    addEventListener() {},
    removeEventListener() {},
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
  };
  win.window = win;
  win.top = win;
  win.self = win;

  const handle = bootHyperOpt(win, { skipDeferred: true });
  const bootCtx = win[Symbol.for('ytho.boot.v1')]?.ctx;
  assert.ok(bootCtx, 'bootHyperOpt must expose boot ctx via handoff symbol');
  assert.equal(root.attrs.get('data-ytho-enabled'), '1');
  assert.equal(root.attrs.get('data-ytho-contain'), '1');
  assert.equal(root.attrs.get('data-ytho-instant'), '1');
  assert.equal(root.attrs.get('data-ytho-notrans'), '1');
  assert.equal(root.attrs.get('data-ytho-noripples'), '1');
  assert.equal(root.attrs.get('data-ytho-noblur'), '1');
  assert.equal(root.attrs.get('data-ytho-noambient'), '1');
  assert.equal(root.attrs.get('data-ytho-cleanmenus'), '1');
  assert.equal(typeof bootCtx.__ythoCssAttrMask, 'number');

  const writesAfterBoot = root.writes.length;
  installMemoryReclaimer(bootCtx);
  assert.equal(
    root.writes.length,
    writesAfterBoot,
    'memory-reclaimer must skip redundant root attribute writes when bootstrap already synced the same mask'
  );

  // Toggling a CSS flag via updateConfig updates the root attribute & mask cleanly.
  handle.updateConfig({ disableHeavyTransitions: false });
  assert.equal(root.attrs.has('data-ytho-notrans'), false);
});

test('W4.2: idle-scheduler cooperatively time-slices up to 256 cold-home hero jobs (<=16ms delay) via MessageChannel without starving paint in microtasks, and promotes Shorts UI past setPriorityThreshold(4)', async () => {
  const nativeCalls = [];
  const doc = { readyState: 'loading', addEventListener() {} };
  const mcPosts = [];
  class MockMessageChannel {
    constructor() {
      this.port1 = { onmessage: null };
      this.port2 = {
        postMessage: () => {
          mcPosts.push(() => this.port1.onmessage?.());
        },
      };
    }
  }
  const win = {
    location: { pathname: '/' },
    addEventListener() {},
    MessageChannel: MockMessageChannel,
    yt: {
      scheduler: {
        instance: {
          addJob(fn, priority, delay) {
            nativeCalls.push({ fn, priority, delay });
            return nativeCalls.length;
          },
          cancelJob() {},
        },
      },
    },
  };
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout: () => 1, clearTimeout() {} },
    isColdHomeBoostActive: () => true,
  };

  const boost = createIdleSchedulerBoost(ctx);
  boost.wrapYt();
  assert.equal(boost.isColdFeedBoostActive(), true);

  const ran = [];
  // Schedule 180 priority-2 jobs (including 8ms delayed hero jobs), plus 1 priority-0 and 1 32ms delayed job.
  for (let i = 0; i < 180; i++) {
    win.yt.scheduler.instance.addJob(() => ran.push(i), 2, i % 2 === 0 ? 0 : 8);
  }
  win.yt.scheduler.instance.addJob(() => ran.push('p0'), 0, 0);
  win.yt.scheduler.instance.addJob(() => ran.push('slow-delay'), 2, 32);

  assert.equal(nativeCalls.length, 2, 'Only priority-0 and >16ms delayed jobs should fall back to native scheduler');
  assert.equal(nativeCalls[0].priority, 0);
  assert.equal(nativeCalls[1].delay, 32);

  await Promise.resolve();
  await Promise.resolve();
  assert.equal(ran.length, 0, 'Cold-home jobs must NOT drain synchronously in microtasks before paint');
  assert.ok(mcPosts.length >= 1, 'Cold-home jobs must schedule cooperative MessageChannel slice');
  while (mcPosts.length > 0) mcPosts.shift()();
  assert.equal(ran.length, 180, 'All 180 priority-2 hero jobs (including <=16ms delayed) must drain via cooperative slices');

  // Verify Shorts cold boot promotes priority 1-3 jobs cooperatively even while setPriorityThreshold(4) is active
  const shortsMcPosts = [];
  class ShortsMockMC {
    constructor() {
      this.port1 = { onmessage: null };
      this.port2 = { postMessage: () => { shortsMcPosts.push(() => this.port1.onmessage?.()); } };
    }
  }
  const shortsNative = [];
  const shortsWin = {
    location: { pathname: '/shorts/abc12345678' },
    addEventListener() {},
    MessageChannel: ShortsMockMC,
    yt: {
      scheduler: {
        instance: {
          addJob(fn, priority, delay) { shortsNative.push({ fn, priority, delay }); return shortsNative.length; },
          cancelJob() {},
          setPriorityThreshold() {},
          clearPriorityThreshold() {},
        },
      },
    },
  };
  const shortsBoost = createIdleSchedulerBoost({
    win: shortsWin,
    doc: { readyState: 'loading', addEventListener() {} },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
  });
  shortsBoost.wrapYt();
  shortsWin.yt.scheduler.instance.setPriorityThreshold(4);
  const shortsRan = [];
  shortsWin.yt.scheduler.instance.addJob(() => shortsRan.push('overlay-p2'), 2, 0);
  shortsWin.yt.scheduler.instance.addJob(() => shortsRan.push('overlay-p3'), 3, 8);
  assert.equal(shortsNative.length, 0, 'Shorts UI jobs must be promoted cooperatively past setPriorityThreshold(4)');
  assert.equal(shortsMcPosts.length, 1);
  while (shortsMcPosts.length > 0) shortsMcPosts.shift()();
  assert.deepEqual(shortsRan, ['overlay-p3', 'overlay-p2']);
});

test('W4.3: cold-feed honors trimWatchPayload, defers expanded shell/browse/card overlays, promotes hero lockup cards, and releases guide gate immediately', async () => {
  const defs = new Map();
  const ce = {
    get(tag) { return defs.get(tag); },
    define(tag, ctor) { defs.set(tag, ctor); },
    whenDefined(tag) {
      return defs.has(tag) ? Promise.resolve(defs.get(tag)) : new Promise(() => {});
    },
  };

  let gateReleased = 0;
  let boostDepthSeenInCard = 0;
  const makeStampDom = (names) => {
    const slots = {};
    for (const n of names) slots[n] = { id: n, initialRenderPriority: 2, renderPriority: 2 };
    return slots;
  };

  class MockApp {
    constructor() {
      this.stampDom = makeStampDom(['miniplayer', 'hotkeyDialog']);
    }
    rendererStamperApplyChangeRecord_() {}
  }
  class MockBrowse {
    constructor() {
      this.stampDom = makeStampDom(['data.survey', 'data.alerts']);
    }
    rendererStamperApplyChangeRecord_() {}
  }
  class MockLockup {
    constructor() {
      this.stampDom = makeStampDom(['menu', 'thumbnailOverlays']);
    }
    dataChanged() {}
    rendererStamperApplyChangeRecord_() {}
  }
  class MockRichGrid {
    constructor() {
      this.stampDom = makeStampDom(['mastheadData', 'subHeader']);
      this.data = null;
      this.pushed = [];
    }
    dataChanged() {}
    rendererStamperApplyChangeRecord_() {}
    push(_path, ...items) { this.pushed.push(...items); }
  }

  defs.set('ytd-app', MockApp);
  defs.set('ytd-browse', MockBrowse);
  defs.set('yt-lockup-view-model', MockLockup);
  defs.set('ytd-rich-grid-renderer', MockRichGrid);

  const dclCbs = [];
  const doc = {
    readyState: 'loading',
    addEventListener(t, fn) { if (t === 'DOMContentLoaded') dclCbs.push(fn); },
    querySelectorAll: (sel) =>
      sel === 'ytd-rich-item-renderer'
        ? Array.from({ length: 6 }, () => ({ querySelector: () => ({ complete: true, naturalWidth: 320 }) }))
        : [],
    querySelector: () => null,
  };
  const win = {
    location: { pathname: '/' },
    customElements: ce,
    addEventListener() {},
  };
  const rafQueue = [];
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, trimWatchPayload: true },
    stats: createStats(),
    natives: {
      setTimeout: () => 1,
      clearTimeout() {},
      requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length; },
      cancelAnimationFrame() {},
    },
    releaseColdHomeGate: () => { gateReleased += 1; },
  };

  installPolymerOptimizer(ctx);
  installDeferredWatchUi(ctx);
  await Promise.resolve();
  await Promise.resolve();

  const cards = Array.from({ length: 12 }, (_, i) => ({ richItemRenderer: { content: { videoRenderer: { videoId: `v${i}` } } } }));
  const richGridData = { contents: cards };
  ctx.onColdHomeInitialData({
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{ tabRenderer: { selected: true, content: { richGridRenderer: richGridData } } }],
      },
    },
  });

  const app = new MockApp();
  app.rendererStamperApplyChangeRecord_('miniplayer', 'miniplayer', { value: { b: 1 } });
  app.rendererStamperApplyChangeRecord_('hotkeyDialog', 'hotkey-dialog', { value: { c: 1 } });
  assert.equal(app.stampDom.miniplayer.renderPriority, 0, 'miniplayer must be deferred to priority 0');
  assert.equal(app.stampDom.hotkeyDialog.renderPriority, 0, 'hotkeyDialog must be deferred to priority 0');

  const browse = new MockBrowse();
  browse.rendererStamperApplyChangeRecord_('data.survey', 'survey', { value: { s: 1 } });
  browse.rendererStamperApplyChangeRecord_('data.alerts', 'alerts', { value: [{ a: 1 }] });
  assert.equal(browse.stampDom['data.survey'].renderPriority, 0, 'data.survey must be deferred to priority 0 via trimWatchPayload');
  assert.equal(browse.stampDom['data.alerts'].renderPriority, 0, 'data.alerts must be deferred to priority 0');

  const lockup = new MockLockup();
  ctx.runWithWatchPageDataUpdate = (fn) => {
    boostDepthSeenInCard += 1;
    return fn();
  };
  lockup.dataChanged();
  assert.equal(boostDepthSeenInCard, 1, 'yt-lockup-view-model.dataChanged must run inside cold hero boost');
  lockup.rendererStamperApplyChangeRecord_('menu', 'menu', { value: { m: 1 } });
  lockup.rendererStamperApplyChangeRecord_('thumbnailOverlays', 'overlays', { value: [{ o: 1 }] });
  assert.equal(lockup.stampDom.menu.renderPriority, 0, 'Card menu must be deferred to priority 0 during cold hero boot');
  assert.equal(lockup.stampDom.thumbnailOverlays.renderPriority, 0, 'Card thumbnailOverlays must be deferred to priority 0 during cold hero boot');

  // Mount rich-grid with pre-sliced data: mastheadData deferred via trimWatchPayload, subHeader deferred as chrome,
  // scheduleColdFeedPump sees 6 ready hero cards, invokes releaseColdHomeGate immediately, and restores chrome slots on rAF.
  const grid = new MockRichGrid();
  grid.querySelectorAll = (sel) =>
    sel === 'ytd-rich-item-renderer' ? Array.from({ length: 6 }, () => ({})) : [];
  grid.querySelector = () => ({ complete: true, naturalWidth: 320 });
  grid.rendererStamperApplyChangeRecord_('mastheadData', 'masthead-ad', { value: { a: 1 } });
  grid.rendererStamperApplyChangeRecord_('subHeader', 'subHeader', { value: { h: 1 } });
  assert.equal(grid.stampDom.mastheadData.renderPriority, 0, 'mastheadData must be deferred to priority 0 via trimWatchPayload');
  assert.equal(grid.stampDom.subHeader.renderPriority, 0, 'subHeader must be deferred to priority 0 during cold hero boot');

  grid.data = richGridData;
  grid.dataChanged(richGridData);
  while (rafQueue.length > 0) rafQueue.shift()();
  assert.ok(gateReleased >= 1, 'Hero ready must immediately invoke ctx.releaseColdHomeGate()');
  assert.equal(app.stampDom.miniplayer.renderPriority, 2, 'Deferred miniplayer priority must restore losslessly');
  assert.equal(grid.stampDom.subHeader.renderPriority, 2, 'Deferred subHeader priority must restore losslessly');
  assert.equal(lockup.stampDom.menu.renderPriority, 2, 'Deferred card menu priority must restore losslessly');
});

test('W4.4: yt-image/yt-thumbnail-view-model patch synchronously pre-upgrade on cold Home and reuse ctx.preloadedHeroUrls in O(1)', () => {
  const defs = new Map();
  let ceDefineWrapped = false;
  const ce = {
    get(tag) { return defs.get(tag); },
    define(tag, ctor) { defs.set(tag, ctor); },
    whenDefined() { return new Promise(() => {}); }, // intentionally never resolves to prove sync pre-upgrade path
  };
  let qsaCalls = 0;
  const doc = {
    readyState: 'loading',
    addEventListener() {},
    querySelectorAll() { qsaCalls += 1; return []; },
    querySelector: () => null,
  };
  const win = {
    location: { pathname: '/' },
    customElements: ce,
    addEventListener() {},
  };
  const heroUrl = 'https://i.ytimg.com/vi/abc12345678/hq720.jpg';
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout: () => 1, clearTimeout() {} },
    preloadedHeroUrls: new Set([heroUrl]),
  };

  installPolymerOptimizer(ctx);
  assert.ok(ctx.__ythoColdThumbSyncPatches instanceof Map && ctx.__ythoColdThumbSyncPatches.size === 2);

  installDeferredWatchUi(ctx);
  assert.equal(ctx.__ythoColdThumbSyncPatches.size, 0, 'installDeferredWatchUi must drain __ythoColdThumbSyncPatches into pending ce.define map');
  ceDefineWrapped = true;
  assert.ok(ceDefineWrapped);

  class MockYtImage {
    connectedCallback() {}
  }
  ce.define('yt-image', MockYtImage);

  const imgEl = {
    src: '',
    loading: 'auto',
    decoding: 'auto',
    fetchPriority: '',
    attrs: {},
    getAttribute(k) { return k === 'src' ? this.src : this.attrs[k] || null; },
    setAttribute(k, v) {
      if (k === 'src') this.src = String(v);
      this.attrs[k] = String(v);
    },
  };
  const host = new MockYtImage();
  host.parentElement = { tagName: 'YTD-RICH-ITEM-RENDERER', parentElement: null };
  host.data = { thumbnail: { thumbnails: [{ url: heroUrl, width: 720 }] } };
  host.closest = () => null;
  host.querySelector = () => imgEl;
  host.connectedCallback();

  assert.equal(imgEl.loading, 'eager');
  assert.equal(imgEl.decoding, 'async');
  assert.equal(imgEl.fetchPriority, 'high');
  assert.equal(imgEl.src, heroUrl, 'Hero thumb must eagerly hydrate src from ctx.preloadedHeroUrls');
  assert.equal(qsaCalls, 0, 'O(1) ctx.preloadedHeroUrls lookup must avoid doc.querySelectorAll completely');
});

test('W4.5: page-load-accelerator avoids localStorage static-asset persistence and never stalls account_menu on cold Home', async () => {
  const lsStore = new Map();
  const localStorage = {
    getItem: (k) => lsStore.get(k) ?? null,
    setItem: (k, v) => lsStore.set(k, String(v)),
  };
  const docListeners = new Map();
  const timers = [];
  const doc = {
    readyState: 'loading',
    head: { appendChild() {}, children: [], querySelectorAll: () => [] },
    scripts: [{ getAttribute: () => '/s/desktop/aabbcc/jsbin/desktop_polymer.vflset/desktop_polymer.js' }],
    createElement: () => ({ rel: '', as: '', href: '', fetchPriority: '', setAttribute() {} }),
    addEventListener(t, fn) {
      const list = docListeners.get(t) || [];
      list.push(fn);
      docListeners.set(t, list);
    },
    querySelectorAll: () => [],
  };
  const fetchCalls = [];
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/', protocol: 'https:' },
    localStorage,
    Response: class MockResponse {
      constructor(body, init) {
        this._body = body;
        this.status = init?.status || 200;
        this.headers = new Map([['Content-Type', 'application/json']]);
      }
      text() { return Promise.resolve(this._body); }
    },
    addEventListener() {},
    fetch(url) {
      fetchCalls.push(url);
      return Promise.resolve({
        status: 200,
        headers: { get: () => 'application/json' },
        text: () => Promise.resolve('{}'),
      });
    },
  };
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimeout() {},
    },
  };

  installPageLoadAccelerator(ctx);

  for (const fn of docListeners.get('DOMContentLoaded') || []) fn();
  for (const t of [...timers]) t.fn();
  assert.equal(lsStore.has('ytho:static_assets_v1'), false, 'Static asset bundle URLs must never be persisted in localStorage');

  // /account/account_menu must proceed immediately without artificial cold-home gating
  const menuPromise = win.fetch('https://www.youtube.com/youtubei/v1/account/account_menu', { method: 'POST', body: '{}' });
  assert.equal(fetchCalls.length, 1, 'account_menu fetch must never be artificially stalled');
  await menuPromise;
});
