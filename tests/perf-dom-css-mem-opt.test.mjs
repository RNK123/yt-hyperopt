import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { cpCreateHeroGate } from '../src/core/polymer-optimizer/cold-pages.js';
import { mrPruneHiddenPageDom } from '../src/core/memory-reclaimer/dom-pruner.js';

function src(rel) {
  return readFileSync(new URL(rel, import.meta.url), 'utf8');
}

// ---------------------------------------------------------------------------
// 1. cpCreateHeroGate
// ---------------------------------------------------------------------------

function createFakeHost({ itemSelector, imgSelector, contentsKids, img }) {
  const state = {
    contentsCalls: 0,
    itemQsaCalls: 0,
    heroImgCalls: 0,
  };
  const contentsEl = { isConnected: true, children: contentsKids };
  const host = {
    isConnected: true,
    querySelector(sel) {
      if (sel === '#contents') {
        state.contentsCalls += 1;
        return contentsEl;
      }
      if (sel === itemSelector) {
        state.itemQsaCalls += 1;
        return null;
      }
      if (sel === imgSelector) {
        state.heroImgCalls += 1;
        return img;
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel === itemSelector) {
        state.itemQsaCalls += 1;
        return { length: 0 };
      }
      return { length: 0 };
    },
  };
  return { host, state };
}

function makeItemNode(itemSelector, tally) {
  return {
    nodeType: 1,
    matches(sel) {
      if (tally) tally.matches += 1;
      return sel === itemSelector;
    },
    querySelectorAll() {
      if (tally) tally.qsa += 1;
      throw new Error('should not scan added item nodes');
    },
  };
}

test('cpCreateHeroGate caches #contents and latches min-items via noteAddedNodes', () => {
  const itemSelector = '.hero-item';
  const imgSelector = 'img.hero';
  const tally = { matches: 0, qsa: 0 };
  const contentsKids = [];
  const { host, state } = createFakeHost({
    itemSelector,
    imgSelector,
    contentsKids,
    img: null,
  });
  const meta = { itemSelector, imgSelector, minItems: 3 };
  const win = { scrollY: 0 };
  const gate = cpCreateHeroGate(win, host, meta, 60_000);

  // Before latch: hasMinHeroItems caches #contents exactly once, then falls
  // back to a single querySelectorAll scan (empty kids list).
  assert.equal(gate.hasMinHeroItems(), false);
  assert.equal(state.contentsCalls, 1, 'querySelector("#contents") called once');
  assert.equal(state.itemQsaCalls, 1, 'one fallback querySelectorAll scan');

  // Accumulate running count across noteAddedNodes calls; no latch below min (3).
  const item1 = makeItemNode(itemSelector, null);
  const item2 = makeItemNode(itemSelector, null);
  const item3 = makeItemNode(itemSelector, tally);
  contentsKids.push(item1);
  assert.equal(gate.noteAddedNodes([{ addedNodes: [item1] }]), false);
  contentsKids.push(item2);
  assert.equal(gate.noteAddedNodes([{ addedNodes: [item2] }]), false);

  // Third item verifies against DOM and latches hasMinHeroItems() true.
  contentsKids.push(item3);
  assert.equal(gate.noteAddedNodes([{ addedNodes: [item3] }]), true);
  assert.equal(gate.hasMinHeroItems(), true);

  // After latch, further noteAddedNodes calls stop scanning added nodes.
  const before = tally.qsa + tally.matches;
  assert.equal(gate.noteAddedNodes([{ addedNodes: [makeItemNode(itemSelector, tally)] }]), true);
  assert.equal(tally.qsa + tally.matches, before, 'latched: added nodes not scanned');

  // isHeroReady() skips scanning children once latched: contents cache untouched.
  assert.equal(gate.isHeroReady(), false); // no hero image yet
  assert.equal(state.contentsCalls, 1, 'cached #contents, no rescan');
  assert.equal(state.itemQsaCalls, 1, 'no extra item scans');
});

test('cpCreateHeroGate latches ready without rescans once hero image completes', () => {
  const itemSelector = '.hero-item';
  const imgSelector = 'img.hero';
  const contentsKids = [];
  const { host, state } = createFakeHost({
    itemSelector,
    imgSelector,
    contentsKids,
    img: { complete: true, naturalWidth: 320 },
  });
  const gate = cpCreateHeroGate({ scrollY: 0 }, host, { itemSelector, imgSelector, minItems: 2 }, 60_000);

  const item1 = makeItemNode(itemSelector, null);
  const item2 = makeItemNode(itemSelector, null);
  contentsKids.push(item1, item2);
  gate.noteAddedNodes([{ addedNodes: [item1, item2] }]);
  assert.equal(gate.hasMinHeroItems(), true);
  assert.equal(gate.isHeroReady(), true);

  const imgCalls = state.heroImgCalls;
  const contentsCalls = state.contentsCalls;
  for (let i = 0; i < 5; i++) assert.equal(gate.isHeroReady(), true);
  assert.equal(state.heroImgCalls, imgCalls, 'ready result cached');
  assert.equal(state.contentsCalls, contentsCalls, 'no #contents rescan while connected');
});

test('cpCreateHeroGate noteAddedNodes subtracts removedNodes (clamped >= 0) and verifies DOM before latching', () => {
  const itemSelector = '.hero-item';
  const imgSelector = 'img.hero';
  const contentsKids = [];
  const { host, state } = createFakeHost({
    itemSelector,
    imgSelector,
    contentsKids,
    img: null,
  });
  const gate = cpCreateHeroGate({ scrollY: 0 }, host, { itemSelector, imgSelector, minItems: 3 }, 60_000);

  const n1 = makeItemNode(itemSelector, null);
  const n2 = makeItemNode(itemSelector, null);
  const n3 = makeItemNode(itemSelector, null);

  // Removing more items than seen clamps runningItemCount to 0.
  assert.equal(gate.noteAddedNodes([{ removedNodes: [n1, n2] }]), false);

  // Re-parenting/moving 2 items (removed + added) does not drift upward.
  contentsKids.push(n1, n2);
  assert.equal(gate.noteAddedNodes([{ addedNodes: [n1, n2] }]), false);
  assert.equal(gate.noteAddedNodes([{ removedNodes: [n1, n2], addedNodes: [n1, n2] }]), false);
  assert.equal(state.itemQsaCalls, 0, 'no recount while runningItemCount < minItems');

  // Spurious addedNode pushing runningItemCount >= minItems recounts DOM, reconciles down, and does NOT latch.
  assert.equal(gate.noteAddedNodes([{ addedNodes: [n3] }]), false);
  assert.equal(gate.hasMinHeroItems(), false, 'must not latch when DOM only has 2 items');

  // Once the 3rd item is truly in the DOM, noteAddedNodes verifies and latches true.
  contentsKids.push(n3);
  assert.equal(gate.noteAddedNodes([{ addedNodes: [n3] }]), true);
  assert.equal(gate.hasMinHeroItems(), true);
});

test('cpCreateHeroGate falls back to heroCapMs deadline when hero never completes', async () => {
  const itemSelector = '.hero-item';
  const imgSelector = 'img.hero';
  const { host } = createFakeHost({
    itemSelector,
    imgSelector,
    contentsKids: [],
    img: null,
  });
  const gate = cpCreateHeroGate({ scrollY: 0 }, host, { itemSelector, imgSelector, minItems: 2 }, 25);
  assert.equal(gate.isHeroReady(), false);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(gate.isHeroReady(), true, 'heroCapMs fallback forces readiness');
});

// ---------------------------------------------------------------------------
// 2. mrPruneHiddenContainerChildren
// ---------------------------------------------------------------------------

function createFakeDoc() {
  const ranges = [];
  const doc = {
    createRange() {
      const range = {
        startBefore: null,
        endAfter: null,
        deleted: false,
        setStartBefore(n) { this.startBefore = n; },
        setEndAfter(n) { this.endAfter = n; },
        deleteContents() { this.deleted = true; },
      };
      ranges.push(range);
      return range;
    },
  };
  return { doc, ranges };
}

function makeKid({ offloaded = false, tag = 'YTD-RICH-ITEM-RENDERER' } = {}) {
  const kid = {
    tagName: tag,
    qsaCalls: 0,
    removed: false,
    getAttribute(name) {
      if (name === 'data-ytho-offloaded' && offloaded) return '1';
      return null;
    },
    querySelectorAll(sel) {
      kid.qsaCalls += 1;
      return { length: 0 };
    },
    remove() { kid.removed = true; },
  };
  return kid;
}

function makeHiddenBrowsePage(container) {
  const grid = {
    querySelector(sel) { return sel === '#contents' ? container : null; },
  };
  return {
    tagName: 'YTD-BROWSE',
    querySelectorAll(sel) { return sel === 'ytd-rich-grid-renderer' ? [grid] : []; },
  };
}

test('mrPruneHiddenPageDom makes zero querySelectorAll calls when no offloaded images', () => {
  const { doc, ranges } = createFakeDoc();
  const kids = Array.from({ length: 8 }, () => makeKid());
  const container = { children: kids };
  const stats = { currentlyOffloadedImages: 0 };

  mrPruneHiddenPageDom(doc, stats, makeHiddenBrowsePage(container));

  assert.equal(ranges.length, 1, 'single range delete used');
  assert.ok(ranges[0].deleted);
  for (const kid of kids) {
    assert.equal(kid.qsaCalls, 0, 'no querySelectorAll on removed children');
  }
  assert.equal(stats.currentlyOffloadedImages, 0);
});

test('mrPruneHiddenPageDom breaks early and decrements offloaded count', () => {
  const { doc } = createFakeDoc();
  const kids = Array.from({ length: 8 }, () => makeKid());
  kids[2] = makeKid({ offloaded: true });
  const container = { children: kids };
  const stats = { currentlyOffloadedImages: 1 };

  mrPruneHiddenPageDom(doc, stats, makeHiddenBrowsePage(container));

  assert.equal(stats.currentlyOffloadedImages, 0, 'decremented to zero');
  assert.equal(kids[3].qsaCalls, 0, 'early break: later children not scanned');
  assert.equal(kids[4].qsaCalls, 0);
  assert.equal(kids[5].qsaCalls, 0);
  assert.equal(kids[6].qsaCalls, 0);
  assert.equal(kids[7].qsaCalls, 0);
});

test('mrPruneHiddenPageDom respects minThreshold and continuation tail', () => {
  const { doc, ranges } = createFakeDoc();
  const kids = Array.from({ length: 4 }, () => makeKid());
  const container = { children: kids };
  const stats = { currentlyOffloadedImages: 0 };

  mrPruneHiddenPageDom(doc, stats, makeHiddenBrowsePage(container));
  assert.equal(ranges.length, 0, 'nothing removed at/below threshold');

  const kids2 = Array.from({ length: 6 }, () => makeKid());
  kids2[5] = makeKid({ tag: 'YTD-CONTINUATION-ITEM-RENDERER' });
  const container2 = { children: kids2 };
  mrPruneHiddenPageDom(doc, stats, makeHiddenBrowsePage(container2));
  assert.ok(ranges.length >= 1, 'tail trimmed while preserving trailing continuation');
});

// ---------------------------------------------------------------------------
// 3. Static source contract checks
// ---------------------------------------------------------------------------

test('cold-feed.js coalesces heroObserver callbacks via heroObsRaf and feeds noteAddedNodes', () => {
  const s = src('../src/core/polymer-optimizer/cold-feed.js');
  assert.ok(/heroObsRaf\s*=\s*raf\(flushHeroObs\)/.test(s), 'heroObserver callbacks coalesced via heroObsRaf');
  assert.ok(/heroGate\.noteAddedNodes\?\.\(records\)/.test(s), 'records passed to heroGate.noteAddedNodes');
  assert.ok(/heroObsRaf\s*=\s*null/.test(s), 'heroObsRaf cleared on flush/disconnect');
});

test('fullscreen.js guards applyFsRevealAttr, checks visibility/opacity, and backs off scheduleColdFsReconcile', () => {
  const s = src('../src/core/polymer-optimizer/fullscreen.js');
  assert.ok(s.includes("hasAttribute?.('data-ytho-fs-reveal')"), 'applyFsRevealAttr guarded by hasAttribute');
  assert.ok(s.includes("ttStyle?.visibility !== 'hidden'") && s.includes("ttStyle?.opacity !== '0'"), 'tooltip visibility/opacity guarded before layout reads');
  assert.ok(s.includes('delayMs = Math.min(400, delayMs * 2);'), 'scheduleColdFsReconcile uses 100 -> 200 -> 400ms backoff');
});

test('shorts-snap.js fast-paths non-scrollable containers and caches scrollerMetricsCache', () => {
  const s = src('../src/core/polymer-optimizer/shorts-snap.js');
  const c = src('../src/core/polymer-optimizer/shorts-snap-constants.js');
  assert.ok(s.includes("cls?.contains?.('reel-player-overlay-renderer')"), 'fast-paths known non-scrollable Shorts container classes');
  assert.ok(c.includes('scrollerMetricsCache'), 'caches slide metrics per scroller');
  assert.ok(s.includes("onSharedEvent(win, 'resize'"), 'invalidates cached slide metrics on win resize');
});

test('polymer-optimizer.js guards img[prop] writes and caches poCollectPreloadedImages per nav', () => {
  const s = src('../src/core/polymer-optimizer.js');
  assert.ok(s.includes('if (img[prop] !== val) img[prop] = val;'), 'dom2PoSetImgAttr guards redundant property write');
  assert.ok(s.includes('cachedPreloadedUrls = null;'), 'resets cachedPreloadedUrls on yt-navigate-start');
  assert.ok(s.includes('cachedPreloadedUrls || (cachedPreloadedUrls = poCollectPreloadedImages(doc))'), 'caches poCollectPreloadedImages per navigation');
});

test('memory-reclaimer.js avoids Array.from(offloadedImages), hoists disconnected pruning, skips purged pages, and uses 50ms pageImgLists slices', () => {
  const s = src('../src/core/memory-reclaimer.js');
  assert.equal(s.includes('Array.from(offloadedImages)'), false, 'no Array.from(offloadedImages) allocations');
  assert.ok(s.includes('if (!purgedHiddenPages.has(hiddenPages[i])) reclaimHiddenPageResources(hiddenPages[i]);'), 'skips already-purged hidden pages on nav-finish');
  assert.ok(s.includes('const pageImgLists = [];') && !s.includes('imgsToOffload'), 'processes hidden-tab offload via per-page cursor without flat imgsToOffload[]');
  assert.ok(s.includes('natives.setTimeout.call(win, runSlice, 50);'), 'uses gentler 50ms slice interval while hidden');
});
