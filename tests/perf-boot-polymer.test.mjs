import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { CORE_BOOT_FILES, CORE_DEFERRED_FILES, computeBootDeferredBridge } from '../scripts/build.mjs';
import { minifyJs } from '../scripts/build/js-minifier.mjs';
import { installDeferredWatchUi } from '../src/core/polymer-optimizer/watch-ui.js';
import { installDeferredFullscreen } from '../src/core/polymer-optimizer/fullscreen.js';
import { registerColdFeedPatches } from '../src/core/polymer-optimizer/cold-feed.js';
import { installDomWriteDedup } from '../src/core/dom-write-dedup.js';
import { createGoogleFontDeferrer } from '../src/core/page-load-accelerator/font-defer.js';
import { syncYthoCssAttributes } from '../src/core/dom-helpers/events.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('P0-1: watch-ui tears down prototype accessor traps, restores mountComponent/createElement, and avoids Object.getOwnPropertyNames', () => {
  class OwnerCtrl {
    dataChanged() { return 'ok'; }
  }
  const origMount = function mountComponent() {
    this.polymerController = new OwnerCtrl();
    return this.polymerController;
  };
  const origCreate = function createElement() { return null; };
  class YtdVideoOwnerRenderer {}
  YtdVideoOwnerRenderer.prototype.mountComponent = origMount;
  YtdVideoOwnerRenderer.prototype.createElement = origCreate;

  const registry = new Map([['ytd-video-owner-renderer', YtdVideoOwnerRenderer]]);
  const win = {
    location: { pathname: '/watch' },
    customElements: {
      get: (t) => registry.get(t),
      whenDefined: () => new Promise(() => {}),
    },
    addEventListener() {},
  };
  const doc = {
    readyState: 'loading',
    addEventListener() {},
    querySelectorAll: () => [],
  };

  let gopnCalls = 0;
  const origGopn = Object.getOwnPropertyNames;
  Object.getOwnPropertyNames = function trackedGopn(obj) {
    gopnCalls += 1;
    return origGopn.call(this, obj);
  };
  try {
    installDeferredWatchUi({
      win,
      doc,
      config: { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true },
    });

    // Before first instance, traps are installed
    assert.equal(typeof Object.getOwnPropertyDescriptor(YtdVideoOwnerRenderer.prototype, 'polymerController')?.set, 'function');
    assert.equal(YtdVideoOwnerRenderer.prototype.mountComponent.__ytHyperOptWrapped, true);

    // First instance triggers ctrlProto patching + immediate trap teardown
    const host1 = new YtdVideoOwnerRenderer();
    host1.mountComponent();
    assert.equal(OwnerCtrl.prototype.dataChanged.__ytHyperOptWrapped, true, 'ctrlProto.dataChanged must be wrapped');
    assert.equal(host1.__ythoSynced, host1.polymerController, 'host1 must be marked __ythoSynced');

    // Prototype traps & wrappers must be torn down for !applyCtrlInstance && !hookControllerDiscovery tags
    assert.equal(Object.getOwnPropertyDescriptor(YtdVideoOwnerRenderer.prototype, 'polymerController'), undefined, 'polymerController trap must be removed');
    assert.equal(Object.getOwnPropertyDescriptor(YtdVideoOwnerRenderer.prototype, 'inst'), undefined, 'inst trap must be removed');
    assert.equal(YtdVideoOwnerRenderer.prototype.mountComponent, origMount, 'mountComponent must be restored');
    assert.equal(YtdVideoOwnerRenderer.prototype.createElement, origCreate, 'createElement must be restored');

    // Second instance inherits wrapped ctrlProto with zero prototype trap overhead
    const host2 = new YtdVideoOwnerRenderer();
    host2.mountComponent();
    assert.equal(host2.polymerController.dataChanged.__ytHyperOptWrapped, true);
    assert.equal(host2.polymerController.dataChanged(), 'ok');

    // Zero Object.getOwnPropertyNames reflection scans across install & instance mounting
    assert.equal(gopnCalls, 0, 'watch-ui must not call Object.getOwnPropertyNames when checking/collecting wrapped methods');
  } finally {
    Object.getOwnPropertyNames = origGopn;
  }

  // Static guard: watch-ui.js source must not reference Object.getOwnPropertyNames
  const watchUiSrc = fs.readFileSync(path.join(ROOT, 'src/core/polymer-optimizer/watch-ui.js'), 'utf8');
  assert.equal(watchUiSrc.includes('getOwnPropertyNames'), false, 'watch-ui.js must not use Object.getOwnPropertyNames');
});

test('P0-4: watch-ui.js and watch-panels.js live in CORE_DEFERRED_FILES, bridge is valid, and js-minifier strips safe trailing commas while preserving array holes', () => {
  assert.equal(CORE_BOOT_FILES.includes('src/core/polymer-optimizer/watch-ui.js'), false);
  assert.equal(CORE_BOOT_FILES.includes('src/core/polymer-optimizer/watch-panels.js'), false);
  assert.equal(CORE_DEFERRED_FILES.includes('src/core/polymer-optimizer/watch-ui.js'), true);
  assert.equal(CORE_DEFERRED_FILES.includes('src/core/polymer-optimizer/watch-panels.js'), true);
  assert.equal(CORE_BOOT_FILES.includes('src/core/polymer-optimizer/watch-ui-deferred.js'), false);
  assert.equal(CORE_DEFERRED_FILES.includes('src/core/polymer-optimizer/watch-ui-deferred.js'), false);
  assert.ok(Array.isArray(computeBootDeferredBridge()));

  // Trailing commas in objects, destructuring, and arrays
  const sample = '(() => { const o = { a: 1, b: [10, 20, ], }; const { a, b, } = o; const holes = [1,,]; const lead = [,]; const keep = [, 2, ]; globalThis.out = { a, b, hl: holes.length, h1: 1 in holes, ll: lead.length, kl: keep.length, k1: keep[1] }; })();';
  const min = minifyJs(sample);
  assert.equal(min.includes(',}'), false, `should strip trailing comma before }: ${min}`);
  assert.equal(min.includes('20,]'), false, `should strip trailing comma after value before ]: ${min}`);
  assert.equal(min.includes('[1,,]'), true, `must preserve trailing hole in [1,,]: ${min}`);
  assert.equal(min.includes('[,]'), true, `must preserve single hole [,]: ${min}`);

  const ref = {};
  const got = {};
  vm.runInNewContext(sample, ref);
  vm.runInNewContext(min, got);
  assert.deepEqual(JSON.stringify(got.out), JSON.stringify(ref.out));
});

test('P0-3: fullscreen enter checks ctrl.engagementPanelExpanded without DOM query, exit coalesces clearFsExiting + resize into 1 rAF, and updatePanelsLocation prefers ctrl.$', () => {
  // 1) fullscreen.js enter & exit
  let qsaCalls = 0;
  let fsEl = {};
  const attrs = new Map();
  const order = [];
  const rafQueue = [];
  const docListeners = new Map();

  const host = {
    isConnected: true,
    polymerController: { engagementPanelExpanded: false },
    hasAttribute: (k) => attrs.has(k),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    setAttribute: (k, v) => { attrs.set(k, v); order.push(`set:${k}=${v}`); },
    removeAttribute: (k) => { attrs.delete(k); order.push(`rm:${k}`); },
    querySelector: () => { qsaCalls += 1; return null; },
    calculateNormalPlayerSize_: () => { order.push('calcSize'); },
  };
  const player = { setSize: () => { order.push('playerSetSize'); } };
  const doc = {
    get fullscreenElement() { return fsEl; },
    querySelector: (sel) => (sel.includes('ytd-watch-flexy') ? host : null),
    getElementById: (id) => (id === 'movie_player' ? player : null),
    addEventListener: (ev, fn) => {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    removeEventListener() {},
  };
  const win = {
    scrollY: 0,
    location: { pathname: '/watch' },
    requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length; },
    cancelAnimationFrame: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    addEventListener() {},
    removeEventListener() {},
  };

  installDeferredFullscreen({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, cssContainment: true, disableHeavyTransitions: true },
  });

  // Trigger FS enter
  for (const fn of docListeners.get('fullscreenchange') || []) fn();
  assert.equal(qsaCalls, 0, 'FS enter must not call host.querySelector when ctrl.engagementPanelExpanded is boolean');

  // Trigger FS exit (host has no fullscreen attr -> coalesced 1-rAF path)
  fsEl = null;
  order.length = 0;
  rafQueue.length = 0;
  for (const fn of docListeners.get('fullscreenchange') || []) fn();
  assert.equal(rafQueue.length, 1, 'FS exit must schedule 1 coalesced rAF instead of 2 separate rAFs');
  rafQueue.shift()();
  const rmIdx = order.indexOf('rm:data-ytho-fs-exiting');
  const calcIdx = order.indexOf('calcSize');
  const setSizeIdx = order.indexOf('playerSetSize');
  assert.ok(rmIdx !== -1 && calcIdx !== -1 && setSizeIdx !== -1);
  assert.ok(rmIdx < calcIdx && calcIdx < setSizeIdx, `Expected rm:data-ytho-fs-exiting before calcSize & playerSetSize, got ${order.join(', ')}`);

  // Duplicate FS exit event within PO_FS_EXIT_BOOST_MS must still schedule fallback rAF to clear data-ytho-fs-exiting
  rafQueue.length = 0;
  for (const fn of docListeners.get('fullscreenchange') || []) fn();
  assert.equal(attrs.get('data-ytho-fs-exiting'), '1');
  assert.equal(rafQueue.length, 1, 'duplicate FS exit must schedule fallback rAF to clear data-ytho-fs-exiting');
  rafQueue.shift()();
  assert.equal(attrs.has('data-ytho-fs-exiting'), false, 'data-ytho-fs-exiting must be cleared after duplicate FS exit');

  // 2) watch-ui updatePanelsLocation uses ctrl.$ instead of host.querySelector
  let flexyQsCalls = 0;
  let origUpdateCalls = 0;
  const panelsNode = { parentElement: {} };
  const fullBleedNode = {};
  class FlexyCtor {
    updatePanelsLocation() { origUpdateCalls += 1; }
  }
  const flexyReg = new Map([['ytd-watch-flexy', FlexyCtor]]);
  installDeferredWatchUi({
    win: {
      location: { pathname: '/watch' },
      customElements: { get: (t) => flexyReg.get(t), whenDefined: () => new Promise(() => {}) },
      addEventListener() {},
    },
    doc: { readyState: 'loading', addEventListener() {}, querySelectorAll: () => [] },
    config: { ...DEFAULT_CONFIG, enabled: true, disableHeavyTransitions: true, instantWatchPaint: true },
  });
  const flexy = new FlexyCtor();
  flexy.$ = {
    panels: panelsNode,
    'inline-panels': { querySelector: () => null },
    'chat-container': { querySelector: () => null },
    'panels-full-bleed-container': fullBleedNode,
  };
  flexy.querySelector = () => { flexyQsCalls += 1; return null; };
  flexy.fullscreen = true;
  flexy.updatePanelsLocation();
  flexy.fullscreen = false;
  flexy.updatePanelsLocation();
  assert.equal(flexyQsCalls, 0, 'updatePanelsLocation must use ctrl.$ instead of host.querySelector');
  assert.equal(origUpdateCalls, 0, 'unchanged FS enter/exit with no expanded panels should skip DOM reparenting');
});

test('P1: dom-write-dedup skips closest() DOM walks on normal non-looping ResizeObserver callbacks', () => {
  let closestCalls = 0;
  let delivered = 0;
  let roCb = null;
  class FakeRO {
    constructor(cb) { roCb = cb; }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  const origNow = Date.now;
  let fakeNow = 10_000;
  Date.now = () => fakeNow;
  try {
    const win = {
      ResizeObserver: FakeRO,
      addEventListener() {},
      removeEventListener() {},
    };
    const doc = {
      fullscreenElement: null,
      addEventListener() {},
      removeEventListener() {},
    };
    installDomWriteDedup({
      win,
      doc,
      config: { ...DEFAULT_CONFIG, enabled: true, resizeLoopGuard: true },
      stats: { dampenedResizeLoops: 0 },
      natives: { setTimeout: () => 1, clearTimeout: () => {} },
    });

    const obs = new win.ResizeObserver(() => { delivered += 1; });
    const normalTarget = {
      id: 'card',
      closest: () => { closestCalls += 1; return null; },
    };
    // Advance past navBypassUntil (3s)
    fakeNow += 5_000;
    for (let i = 0; i < 5; i++) {
      roCb([{ target: normalTarget }], obs);
    }
    assert.equal(delivered, 5);
    assert.equal(closestCalls, 0, 'normal non-looping ResizeObserver callbacks must not call closest()');

    // Trigger loop dampening (>=12 calls in 500ms) with a player target -> closest() runs and delivers immediately
    const playerTarget = {
      id: 'inner',
      closest: () => { closestCalls += 1; return { id: 'movie_player' }; },
    };
    for (let i = 0; i < 7; i++) roCb([{ target: normalTarget }], obs);
    assert.ok(closestCalls > 0, 'closest() should run once callCount reaches dampening threshold');
    const beforePlayer = delivered;
    roCb([{ target: playerTarget }], obs);
    assert.equal(delivered, beforePlayer + 1, 'player target must still bypass dampening');
  } finally {
    Date.now = origNow;
  }
});

test('P1/P2: font-defer avoids duplicate head scan and syncYthoCssAttributes only mutates flipped attributes', () => {
  // 1) font-defer single scan when obs.init() runs
  let childReads = 0;
  const link = {
    tagName: 'LINK',
    rel: 'stylesheet',
    media: 'all',
    getAttribute: (k) => (k === 'href' ? 'https://fonts.googleapis.com/css2?family=Roboto' : null),
    setAttribute() {},
    addEventListener() {},
  };
  const head = {
    get children() {
      childReads += 1;
      return [link];
    },
  };
  const doc = {
    readyState: 'loading',
    head,
    addEventListener() {},
  };
  const win = {
    location: { href: 'https://www.youtube.com/' },
    MutationObserver: class { observe() {} disconnect() {} },
  };
  const deferrer = createGoogleFontDeferrer({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true, patchYtcfg: true },
    natives: { setTimeout: () => 1, clearTimeout: () => {} },
  });
  deferrer.init();
  assert.equal(childReads, 1, 'doc.head.children must be scanned once (by obs.init), not twice');

  // 2) syncYthoCssAttributes diffs against prevMask
  const setCalls = [];
  const rmCalls = [];
  const root = {
    setAttribute: (k, v) => setCalls.push(`${k}=${v}`),
    removeAttribute: (k) => rmCalls.push(k),
  };
  const ctx = {
    win: {},
    doc: { documentElement: root },
    config: {
      enabled: true,
      cssContainment: true,
      instantWatchPaint: false,
      disableHeavyTransitions: false,
      disableRipples: false,
      reduceBlurFilters: false,
      disableAmbientMode: false,
      cleanMenus: false,
    },
  };
  syncYthoCssAttributes(ctx);
  assert.deepEqual(setCalls, ['data-ytho-enabled=1', 'data-ytho-contain=1']);
  assert.deepEqual(rmCalls, [], 'initial sync should not call removeAttribute for already-unset flags');

  setCalls.length = 0;
  rmCalls.length = 0;
  ctx.config.disableRipples = true;
  syncYthoCssAttributes(ctx);
  assert.deepEqual(setCalls, ['data-ytho-noripples=1'], 'flipping 1 bit must only set that 1 attribute');
  assert.deepEqual(rmCalls, []);

  setCalls.length = 0;
  rmCalls.length = 0;
  ctx.config.cssContainment = false;
  syncYthoCssAttributes(ctx);
  assert.deepEqual(setCalls, []);
  assert.deepEqual(rmCalls, ['data-ytho-contain'], 'clearing 1 bit must only remove that 1 attribute');
});

test('P1: cold-feed stampers & dataChanged take zero-closure fast-path after cold boot while preserving mastheadData deferral', () => {
  const protos = new Map();
  let boostCalls = 0;
  let origBrowseCalls = 0;
  let origGridCalls = 0;
  let origCardCalls = 0;
  let origDataCalls = 0;

  const ctx = {
    win: {
      location: { pathname: '/watch' },
      addEventListener() {},
      removeEventListener() {},
    },
    doc: {
      readyState: 'complete',
      addEventListener() {},
    },
    config: { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true, trimPayloads: true },
    runWithWatchUiUpdate: (fn) => { boostCalls += 1; return fn(); },
  };

  registerColdFeedPatches(
    ctx,
    (tag, applyProto) => {
      const target = {
        rendererStamperApplyChangeRecord_(prop) {
          if (tag === 'ytd-browse') origBrowseCalls += 1;
          else if (tag === 'ytd-rich-grid-renderer') origGridCalls += 1;
          else origCardCalls += 1;
          return `orig:${prop}`;
        },
        dataChanged() {
          origDataCalls += 1;
          return 'data-ok';
        },
      };
      applyProto(target);
      protos.set(tag, target);
    },
    (target, method, build) => {
      const orig = target[method];
      if (typeof orig === 'function') target[method] = build(orig);
    }
  );

  // On readyState === 'complete' and /watch, cold chrome defer & cold hero stamp are inactive
  const browse = protos.get('ytd-browse');
  const card = protos.get('ytd-rich-item-renderer');
  const grid = protos.get('ytd-rich-grid-renderer');

  assert.equal(browse.rendererStamperApplyChangeRecord_('contents', 'contents', {}), 'orig:contents');
  assert.equal(browse.dataChanged(), 'data-ok');
  assert.equal(card.rendererStamperApplyChangeRecord_('thumbnail', 'thumb', {}), 'orig:thumbnail');
  assert.equal(card.dataChanged(), 'data-ok');
  assert.equal(grid.rendererStamperApplyChangeRecord_('contents', 'contents', {}), 'orig:contents');
  assert.equal(boostCalls, 0, 'post-boot stampers/dataChanged must bypass runWithColdHeroBoost');
  assert.equal(origBrowseCalls, 1);
  assert.equal(origCardCalls, 1);
  assert.equal(origGridCalls, 1);
  assert.equal(origDataCalls, 2);

  // mastheadData deferral on ytd-rich-grid-renderer must still run even post-boot
  const gridInst = Object.create(grid);
  gridInst.stampDom = { mastheadData: { renderPriority: 4 } };
  assert.equal(gridInst.rendererStamperApplyChangeRecord_('mastheadData', 'masthead-ad', {}), 'orig:mastheadData');
  assert.equal(gridInst.stampDom.mastheadData.renderPriority, 0, 'mastheadData must still be deferred to priority 0');
});
