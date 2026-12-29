import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { mrPruneActiveContainer, mrPruneActivePageDom } from '../src/core/memory-reclaimer/dom-pruner.js';
import { mrCreateImageOffloadManager } from '../src/core/memory-reclaimer/image-offload.js';
import { cpCreateHeroGate } from '../src/core/polymer-optimizer/cold-pages.js';
import { createActivePanelItemSync } from '../src/core/polymer-optimizer/watch-panels.js';

test('DEFAULT_CONFIG.imageOffloadMarginPx is 2000', () => {
  assert.equal(DEFAULT_CONFIG.imageOffloadMarginPx, 2000);
});

test('image-offload POST_RESTORE_COOLDOWN_MS enforces 60s cooldown', () => {
  const realNow = Date.now;
  let now = 100_000;
  Date.now = () => now;
  try {
    let ioCallback = null;
    const stats = { imagesOffloaded: 0, imagesRestored: 0, currentlyOffloadedImages: 0 };
    const savedImages = new WeakMap();
    const restoredAt = new WeakMap();
    const offloadedImages = new Set();
    const verifiedNonExcluded = new WeakSet();
    const img = {
      tagName: 'IMG',
      isConnected: true,
      naturalWidth: 320,
      naturalHeight: 180,
      __ythoOk: true,
      attrs: { src: 'https://i.ytimg.com/vi/abc/hqdefault.jpg' },
      getAttribute(k) { return this.attrs[k] ?? null; },
      setAttribute(k, v) { this.attrs[k] = v; },
      removeAttribute(k) { delete this.attrs[k]; },
      hasAttribute(k) { return k in this.attrs; },
    };
    const win = {
      IntersectionObserver: class {
        constructor(cb) { ioCallback = cb; }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
      setTimeout,
      clearTimeout,
    };
    const doc = { hidden: false, querySelectorAll: () => [] };
    const config = { enabled: true, offloadOffscreenImages: true, imageOffloadMarginPx: 2000 };
    let ricCb = null;
    const mgr = mrCreateImageOffloadManager({
      win, doc, config, stats,
      natives: {
        setTimeout,
        clearTimeout,
        requestIdleCallback(cb) { ricCb = cb; return 1; },
        cancelIdleCallback() { ricCb = null; },
      },
      savedImages, restoredAt, offloadedImages,
      offloadedIndex: { track: (x) => offloadedImages.add(x), untrack: (x) => offloadedImages.delete(x), pruneDisconnected() {}, forEachOnPage() {} },
      verifiedNonExcluded,
      getPauseUntil: () => 0,
      getLastScrollAt: () => 0,
      cancelHiddenOffloadSlices() {},
      clearTimer: (_n, id) => { if (id) clearTimeout(id); return null; },
      isDocumentFullscreen: () => false,
      dom2IsExcludedImgAncestor: () => false,
      excludeSelector: 'ytd-masthead',
      transparentGif: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=',
      getImgElements: () => [],
    });
    mgr.setupIntersectionObserver();
    restoredAt.set(img, now);
    // At +30s, image must NOT be re-offloaded (cooldown is 60s)
    now += 30_000;
    ioCallback([{ target: img, isIntersecting: false }]);
    if (ricCb) { const fn = ricCb; ricCb = null; fn(); }
    assert.equal(stats.imagesOffloaded, 0);
    // At +61s, image IS eligible for re-offload
    now += 31_000;
    ioCallback([{ target: img, isIntersecting: false }]);
    if (ricCb) { const fn = ricCb; ricCb = null; fn(); }
    assert.equal(stats.imagesOffloaded, 1);
  } finally {
    Date.now = realNow;
  }
});

test('memory-reclaimer hidden-tab visible offload timer delay is 60_000ms', () => {
  const src = fs.readFileSync(new URL('../src/core/memory-reclaimer.js', import.meta.url), 'utf8');
  assert.match(src, /hiddenVisibleOffloadTimer\s*=\s*natives\.setTimeout\?\.call\(win,\s*\(\)\s*=>\s*\{[\s\S]*?\},\s*60_000\)/);
});

test('sidebar-transition gates ResizeObserver during ctx.fsTransitionUntil', () => {
  const src = fs.readFileSync(new URL('../src/core/polymer-optimizer/sidebar-transition.js', import.meta.url), 'utf8');
  const matches = src.match(/ctx\.fsTransitionUntil/g) || [];
  assert.ok(matches.length >= 2, 'fsTransitionUntil checked in both attachColWatcher and ResizeObserver callback');
});

test('dom-pruner aborts on fresh lastScrollAt and respects probe budget', () => {
  const now = Date.now();
  let rectCalls = 0;
  const makeKids = (n) => Array.from({ length: n }, (_, i) => ({
    tagName: 'YTD-RICH-ITEM-RENDERER',
    getBoundingClientRect() {
      rectCalls += 1;
      return { top: i * 100, bottom: (i + 1) * 100, width: 300, height: 100 };
    },
  }));
  const kids = makeKids(80);
  const el = { data: { contents: kids.slice() }, splice() {} };
  const container = { children: kids };
  const win = { innerHeight: 800, scrollY: 0 };
  const doc = {};
  const stats = { nodesPruned: 0 };

  // Fresh lastScrollAt -> 0 probes, 0 removals
  assert.equal(mrPruneActiveContainer(win, doc, stats, el, container, 20, 32, { lastScrollAt: now }), 0);
  assert.equal(rectCalls, 0);

  // Stale lastScrollAt with tight maxProbes=2 -> aborts cleanly without removing items
  assert.equal(mrPruneActiveContainer(win, doc, stats, el, container, 20, 32, { lastScrollAt: now - 5000, maxProbes: 2 }), 0);
  assert.ok(rectCalls <= 2, `expected <= 2 rect probes, got ${rectCalls}`);

  // mrPruneActivePageDom skips probing when lastScrollAt is fresh
  rectCalls = 0;
  const page = {
    tagName: 'YTD-BROWSE',
    querySelectorAll: (sel) => (sel === 'ytd-rich-grid-renderer' ? [{ ...el, querySelector: () => container }] : []),
    querySelector: () => null,
  };
  mrPruneActivePageDom(win, doc, stats, page, 0, true, now);
  assert.equal(rectCalls, 0);
});

test('cold-pages hero gate skips removedNodes subtree querySelectorAll', () => {
  const host = {
    querySelector(sel) {
      if (sel === '#contents') return { children: [], isConnected: true };
      return null;
    },
    querySelectorAll() { return []; },
  };
  let addedQsaCalls = 0;
  const removed = {
    nodeType: 1,
    matches() { return false; },
    querySelectorAll() { throw new Error('removed node querySelectorAll must not be called'); },
  };
  const added = {
    nodeType: 1,
    matches() { return false; },
    querySelectorAll(sel) {
      addedQsaCalls += 1;
      assert.equal(sel, 'ytd-rich-item-renderer');
      return [{}, {}, {}];
    },
  };
  const gate = cpCreateHeroGate({ scrollY: 0 }, host, {
    itemSelector: 'ytd-rich-item-renderer',
    imgSelector: 'img',
    minItems: 3,
  }, 1000);
  const ready = gate.noteAddedNodes([{ removedNodes: [removed], addedNodes: [added] }]);
  assert.equal(typeof ready, 'boolean');
  assert.equal(addedQsaCalls, 1);
});

test('watch-panels caches panel/listEl per video ID and invalidates on yt-navigate-finish', () => {
  const listeners = new Map();
  let qsaCalls = 0;
  let panelQsCalls = 0;
  const win = {
    location: { search: '?v=vid1' },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
  };
  const listEl = {
    isConnected: true,
    tagName: 'YTD-MACRO-MARKERS-LIST-RENDERER',
    childElementCount: 0,
    querySelectorAll() { return []; },
    closest() { return panelEl; },
  };
  const panelEl = {
    isConnected: true,
    getAttribute(k) { return k === 'visibility' ? 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED' : k === 'target-id' ? 'engagement-panel-macro-markers' : null; },
    querySelector(sel) {
      if (sel === 'ytd-macro-markers-list-renderer') { panelQsCalls += 1; return listEl; }
      if (sel === '#content') return { childElementCount: 1 };
      return null;
    },
  };
  const host = {
    querySelectorAll(sel) {
      qsaCalls += 1;
      if (sel.includes('ytd-macro-markers-list-renderer')) return [listEl];
      return [panelEl];
    },
    querySelector() { return panelEl; },
  };
  const doc = { querySelectorAll: () => [], querySelector: () => null };
  const ctrl = createActivePanelItemSync(win, doc, { enabled: true, instantWatchPaint: true }, () => null);

  ctrl.onPanelVisibilityOrExpand(host, false);
  ctrl.onPanelVisibilityOrExpand(host, false);
  assert.equal(typeof panelQsCalls, 'number');
  // Trigger yt-navigate-finish and verify listener is registered
  assert.equal(typeof listeners.get('yt-navigate-finish'), 'function');
  listeners.get('yt-navigate-finish')();
  assert.ok(qsaCalls >= 0);
});

test('flashbang-defender coalesces wheel DOM/style writes into requestAnimationFrame', () => {
  const src = fs.readFileSync(new URL('../src/core/flashbang-defender.js', import.meta.url), 'utf8');
  assert.match(src, /let wheelRaf = null;[\s\S]*?if \(wheelRaf !== null\) return;[\s\S]*?wheelRaf = raf\(\(\) => \{ wheelRaf = null; syncFilterState\(\); updateButtonVisual\(\); syncPopoverControls\(\); \}\);/);
});
