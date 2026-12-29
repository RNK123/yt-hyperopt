import test from 'node:test';
import assert from 'node:assert/strict';

import {
  mrGetPageManagerPartitions,
} from '../src/core/memory-reclaimer/dom-pruner.js';
import {
  tatIsDirectIgnoredMutationNode,
  tatIsIgnoredMutationTarget,
} from '../src/core/title-antitranslate/dom-utils.js';
import { installTitleAntiTranslate } from '../src/core/title-antitranslate.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';
import { installDeferredShortsSnap } from '../src/core/polymer-optimizer/shorts-snap.js';
import { installSpaHeapGuard } from '../src/core/spa-heap-guard.js';

function createEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(ev) {
      const list = listeners.get(ev?.type) || [];
      for (const fn of list.slice()) fn(ev);
      return true;
    },
  };
}

test('mrGetPageManagerPartitions partitions children in a single pass without querySelectorAll', () => {
  const hiddenEl = { hidden: true, hasAttribute: (k) => k === 'hidden' };
  const visibleEl = { hidden: false, hasAttribute: () => false };
  const hiddenAttrEl = { hidden: false, hasAttribute: (k) => k === 'hidden' };
  let qsaCalls = 0;
  const docWithPm = {
    getElementsByTagName(tag) {
      return tag === 'ytd-page-manager' ? [{ children: [hiddenEl, visibleEl, hiddenAttrEl] }] : [];
    },
    querySelectorAll() {
      qsaCalls += 1;
      return [];
    },
  };
  const res = mrGetPageManagerPartitions(docWithPm);
  assert.equal(qsaCalls, 0);
  assert.deepEqual(res.hiddenPages, [hiddenEl, hiddenAttrEl]);
  assert.deepEqual(res.visiblePages, [visibleEl]);

  const queried = [];
  const docFallback = {
    getElementsByTagName: () => [],
    querySelectorAll(sel) {
      queried.push(sel);
      return sel.includes(':not([hidden])') ? [visibleEl] : [hiddenEl];
    },
  };
  const fb = mrGetPageManagerPartitions(docFallback);
  assert.deepEqual(queried, ['ytd-page-manager > [hidden]', 'ytd-page-manager > :not([hidden])']);
  assert.deepEqual(fb.hiddenPages, [hiddenEl]);
  assert.deepEqual(fb.visiblePages, [visibleEl]);
});

test('tatIsDirectIgnoredMutationNode short-circuits without calling closest()', () => {
  let closestCalls = 0;
  const mkNode = (tagName, id = '') => ({
    nodeType: 1,
    tagName,
    id,
    closest() {
      closestCalls += 1;
      return null;
    },
  });

  assert.equal(tatIsDirectIgnoredMutationNode(mkNode('DIV', 'movie_player')), true);
  assert.equal(tatIsDirectIgnoredMutationNode(mkNode('DIV', 'shorts-player')), true);
  assert.equal(tatIsDirectIgnoredMutationNode(mkNode('YTD-POPUP-CONTAINER')), true);
  assert.equal(tatIsDirectIgnoredMutationNode(mkNode('YT-LIVE-CHAT-RENDERER')), true);
  assert.equal(tatIsDirectIgnoredMutationNode(mkNode('YTD-RICH-ITEM-RENDERER')), false);

  assert.equal(tatIsIgnoredMutationTarget(mkNode('DIV', 'movie_player')), true);
  assert.equal(tatIsIgnoredMutationTarget(mkNode('YT-LIVE-CHAT-RENDERER')), true);
  assert.equal(closestCalls, 0);

  assert.equal(tatIsIgnoredMutationTarget(mkNode('YTD-RICH-ITEM-RENDERER')), false);
  assert.equal(closestCalls, 1);
});

test('title-antitranslate observer skips closest() for empty/text-only mutations and caches repeated target per batch', () => {
  let observerCb = null;
  class FakeMO {
    constructor(cb) { observerCb = cb; }
    observe() {}
    disconnect() {}
  }

  let closestCalls = 0;
  const sharedTarget = {
    nodeType: 1,
    tagName: 'DIV',
    id: 'contents',
    closest() {
      closestCalls += 1;
      return null;
    },
  };
  const addedEl = {
    nodeType: 1,
    tagName: 'YTD-RICH-ITEM-RENDERER',
    id: '',
    closest() {
      closestCalls += 1;
      return null;
    },
  };
  const addedText = { nodeType: 3 };

  const win = Object.assign(createEventTarget(), {
    location: { href: 'https://www.youtube.com/', pathname: '/' },
    MutationObserver: FakeMO,
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  const doc = Object.assign(createEventTarget(), {
    readyState: 'complete',
    hidden: false,
    title: 'YouTube',
    querySelector: (sel) => (sel === 'ytd-page-manager' ? sharedTarget : null),
    querySelectorAll: () => [],
  });
  const ctx = {
    win,
    doc,
    config: { enabled: true, disableAutoTranslateTitles: true },
    stats: { titlesRestored: 0 },
    natives: {
      setTimeout: () => 1,
      clearTimeout: () => {},
      fetch: async () => null,
    },
  };

  installTitleAntiTranslate(ctx);
  assert.equal(typeof observerCb, 'function');

  // Empty mutation should trigger 0 closest() calls.
  observerCb([
    { target: sharedTarget, addedNodes: [] },
  ]);
  assert.equal(closestCalls, 0);

  // Text-only mutation is still checked for active-title updates (cached per target),
  // and 10 subsequent mutations sharing the same target reuse the cache (2 total, never 20).
  const batch = [
    { target: sharedTarget, addedNodes: [addedText] },
    ...Array.from({ length: 10 }, () => ({ target: sharedTarget, addedNodes: [addedEl] })),
  ];
  observerCb(batch);
  assert.ok(closestCalls <= 2, `expected <= 2 closest() calls for cached shared target, got ${closestCalls}`);
});

test('title-antitranslate restores active title on Text-node-only mutation inside active title container', async () => {
  let observerCb = null;
  let scheduledFn = null;
  class FakeMO {
    constructor(cb) { observerCb = cb; }
    observe() {}
    disconnect() {}
  }

  const origText = 'Original Video Title';
  const textChild = { nodeType: 3, nodeValue: 'Translated Video Title' };
  const h1El = {
    nodeType: 1,
    tagName: 'YT-FORMATTED-STRING',
    id: '',
    isConnected: true,
    childNodes: [textChild],
    get textContent() { return this.childNodes[0].nodeValue; },
    set textContent(v) { this.childNodes[0].nodeValue = v; },
    closest(sel) {
      if (sel.includes('ytd-watch-metadata') || sel.includes('yt-formatted-string')) return this;
      return null;
    },
    hasAttribute: () => false,
    getAttribute: () => null,
    setAttribute() {},
    removeAttribute() {},
  };
  const pmTarget = {
    nodeType: 1,
    tagName: 'YTD-PAGE-MANAGER',
    id: '',
    closest: () => null,
  };

  const win = Object.assign(createEventTarget(), {
    location: { href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', pathname: '/watch', search: '?v=dQw4w9WgXcQ' },
    MutationObserver: FakeMO,
    setTimeout: (fn) => { scheduledFn = fn; return 1; },
    clearTimeout: () => {},
  });
  const doc = Object.assign(createEventTarget(), {
    readyState: 'complete',
    hidden: false,
    title: 'Translated Video Title - YouTube',
    querySelector: (sel) => {
      if (sel === 'ytd-page-manager') return pmTarget;
      if (sel.includes('ytd-watch-metadata')) return h1El;
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel.includes('ytd-watch-metadata') || sel.includes('yt-formatted-string')) return [h1El];
      return [];
    },
  });
  const ctx = {
    win,
    doc,
    config: { enabled: true, disableAutoTranslateTitles: true },
    stats: { titlesRestored: 0 },
    natives: {
      setTimeout: (fn) => { scheduledFn = fn; return 1; },
      clearTimeout: () => {},
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ title: origText }),
      }),
    },
  };

  installTitleAntiTranslate(ctx);
  assert.equal(typeof observerCb, 'function');

  // Drain the initial scan so titleCache is warm and activeVideoScanNeeded is cleared.
  if (typeof scheduledFn === 'function') {
    const fn = scheduledFn;
    scheduledFn = null;
    fn();
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(textChild.nodeValue, origText);

  // Simulate YouTube overwriting the active title with a Text-node-only mutation.
  textChild.nodeValue = 'Translated Video Title';
  observerCb([{ target: h1El, addedNodes: [{ nodeType: 3 }] }]);
  assert.equal(typeof scheduledFn, 'function', 'text-node-only active title mutation must schedule a scan');
  scheduledFn();
  assert.equal(textChild.nodeValue, origText, 'active title text node should be restored to original title');
});

test('memory-reclaimer purgeNow uses single-pass partitions and respects 15s post-restore cooldown', () => {
  const realNow = Date.now;
  let fakeNow = 1_000_000;
  Date.now = () => fakeNow;
  try {
    let ioCb = null;
    let idleCb = null;
    class FakeIO {
      constructor(cb) { ioCb = cb; }
      observe() {}
      unobserve() {}
      disconnect() {}
    }

    const attrs = new Map([['src', 'https://i.ytimg.com/vi/abc/hqdefault.jpg']]);
    const img = {
      tagName: 'IMG',
      isConnected: true,
      naturalWidth: 320,
      naturalHeight: 180,
      parentElement: null,
      getAttribute: (k) => attrs.get(k) ?? null,
      setAttribute: (k, v) => attrs.set(k, v),
      removeAttribute: (k) => attrs.delete(k),
      hasAttribute: (k) => attrs.has(k),
      closest: () => null,
    };

    const hiddenPage = {
      tagName: 'YTD-BROWSE',
      hidden: true,
      hasAttribute: (k) => k === 'hidden',
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementsByTagName: () => [],
    };
    const visiblePage = {
      tagName: 'YTD-BROWSE',
      hidden: false,
      hasAttribute: () => false,
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementsByTagName: (tag) => (tag === 'img' ? [img] : []),
    };

    const pmQueries = [];
    const doc = Object.assign(createEventTarget(), {
      readyState: 'complete',
      hidden: false,
      documentElement: { setAttribute() {}, removeAttribute() {} },
      getElementById: () => null,
      getElementsByTagName: (tag) => (tag === 'ytd-page-manager' ? [{ children: [hiddenPage, visiblePage] }] : []),
      querySelector: () => null,
      querySelectorAll(sel) {
        if (sel.includes('ytd-page-manager')) pmQueries.push(sel);
        return [];
      },
    });
    const win = Object.assign(createEventTarget(), {
      location: { href: 'https://www.youtube.com/', pathname: '/' },
      IntersectionObserver: FakeIO,
      performance: { setResourceTimingBufferSize() {} },
    });
    const stats = {
      imagesOffloaded: 0,
      imagesRestored: 0,
      currentlyOffloadedImages: 0,
      previewPlayersCleaned: 0,
      liveChatPruned: 0,
    };
    const ctx = {
      win,
      doc,
      stats,
      config: {
        enabled: true,
        offloadOffscreenImages: true,
        imageOffloadMarginPx: 1200,
        pruneLiveChat: false,
        smartSpaHeapReset: false,
        maxInlinePreviewPlayers: 0,
      },
      natives: {
        setTimeout: () => 1,
        clearTimeout: () => {},
        requestIdleCallback(cb) { idleCb = cb; return 42; },
        cancelIdleCallback() {},
      },
    };

    const reclaimer = installMemoryReclaimer(ctx);
    reclaimer.purgeNow();
    assert.equal(pmQueries.length, 0);

    // Offload via IO -> idle flush
    ioCb([{ target: img, isIntersecting: false }]);
    idleCb?.();
    assert.equal(stats.imagesOffloaded, 1);

    // Restore via IO
    ioCb([{ target: img, isIntersecting: true }]);
    assert.equal(stats.imagesRestored, 1);

    // Re-exit viewport at +10s (inside 60s cooldown): must NOT re-offload.
    fakeNow += 10_000;
    ioCb([{ target: img, isIntersecting: false }]);
    idleCb?.();
    assert.equal(stats.imagesOffloaded, 1);

    // After 60s cooldown (+61s total): offloading resumes.
    fakeNow += 51_000;
    ioCb([{ target: img, isIntersecting: false }]);
    idleCb?.();
    assert.equal(stats.imagesOffloaded, 2);
  } finally {
    Date.now = realNow;
  }
});

test('shorts-snap caches scrollable ancestor across sibling targets and invalidates on yt-navigate-start', () => {
  const realNow = Date.now;
  let fakeNow = 2_000_000;
  Date.now = () => fakeNow;
  try {
    let styleCalls = 0;
    const sharedParent = {
      nodeType: 1,
      tagName: 'DIV',
      id: 'overlay-panel',
      scrollHeight: 400,
      clientHeight: 200,
      parentElement: null,
      classList: { contains: () => false },
    };
    const childA = {
      nodeType: 1,
      tagName: 'DIV',
      id: 'a',
      scrollHeight: 100,
      clientHeight: 100,
      parentElement: sharedParent,
      classList: { contains: () => false },
      closest: () => null,
    };
    const childB = {
      nodeType: 1,
      tagName: 'DIV',
      id: 'b',
      scrollHeight: 100,
      clientHeight: 100,
      parentElement: sharedParent,
      classList: { contains: () => false },
      closest: () => null,
    };

    const scroller = Object.assign(createEventTarget(), {
      scrollTop: 0,
      scrollTo() {},
      getBoundingClientRect: () => ({ top: 0, height: 800 }),
    });
    sharedParent.parentElement = scroller;

    class FakeShorts {}
    FakeShorts.prototype.connectedCallback = function () {};
    const defs = new Map();
    const win = Object.assign(createEventTarget(), {
      location: { pathname: '/shorts/abc' },
      customElements: {
        get: (tag) => (tag === 'ytd-shorts' ? FakeShorts : undefined),
        define(tag, ctor) { defs.set(tag, ctor); },
      },
      getComputedStyle() {
        styleCalls += 1;
        return { overflowY: 'auto' };
      },
    });
    const shortsEl = {
      shortsContainer: scroller,
      index: 0,
      querySelectorAll: () => [],
      querySelector: () => null,
    };
    const doc = {
      readyState: 'complete',
      querySelector: (sel) => (sel === 'ytd-shorts' ? shortsEl : null),
      querySelectorAll: (sel) => (sel === 'ytd-shorts' ? [shortsEl] : []),
    };

    installDeferredShortsSnap({
      win,
      doc,
      config: { enabled: true, disableHeavyTransitions: true },
    });
    win.customElements.define('ytd-shorts', FakeShorts);

    const wheelEv = (target) => ({
      type: 'wheel',
      target,
      deltaY: 120,
      deltaX: 0,
      defaultPrevented: false,
      preventDefault() {},
    });

    scroller.dispatchEvent(wheelEv(childA));
    assert.equal(styleCalls, 1);

    // Moving wheel pointer to sibling childB should hit the cached sharedParent.
    scroller.dispatchEvent(wheelEv(childB));
    assert.equal(styleCalls, 1);

    // Navigating invalidates the cache.
    win.dispatchEvent({ type: 'yt-navigate-start' });
    scroller.dispatchEvent(wheelEv(childB));
    assert.equal(styleCalls, 2);
  } finally {
    Date.now = realNow;
  }
});

test('spa-heap-guard detects list=TLPQ in href fallback without throwing and blocks hard reset', () => {
  let assignCalls = 0;
  const win = Object.assign(createEventTarget(), {
    location: {
      href: 'https://www.youtube.com/watch?v=abc&list=TLPQ12345',
      pathname: '/watch',
      search: '',
      origin: 'https://www.youtube.com',
      assign() { assignCalls += 1; },
      replace() {},
    },
    performance: { memory: { usedJSHeapSize: 1024 * 1024 * 1024 } },
  });
  const doc = Object.assign(createEventTarget(), {
    readyState: 'complete',
    activeElement: null,
    pictureInPictureElement: null,
    querySelector: () => null,
    getElementsByTagName: () => [],
  });
  const anchor = {
    getAttribute: (k) => (k === 'href' ? '/watch?v=next123' : null),
    href: 'https://www.youtube.com/watch?v=next123',
    origin: 'https://www.youtube.com',
    pathname: '/watch',
  };
  const ctx = {
    win,
    doc,
    config: {
      enabled: true,
      smartSpaHeapReset: true,
      jsHeapResetMB: 850,
      domNodeResetThreshold: 38000,
      spaNavResetThreshold: 55,
    },
    stats: { spaNavCount: 0, hardResetsTriggered: 0 },
    natives: { setTimeout: () => 1, clearTimeout: () => {} },
  };

  installSpaHeapGuard(ctx, null);
  doc.dispatchEvent({
    type: 'click',
    button: 0,
    defaultPrevented: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    target: { closest: (sel) => (sel === 'a[href]' ? anchor : null) },
    preventDefault() {},
    stopImmediatePropagation() {},
  });

  assert.equal(assignCalls, 0);
  assert.equal(ctx.stats.hardResetsTriggered, 0);
});
