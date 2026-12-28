import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWatchCommentsHelpers } from '../src/core/polymer-optimizer/watch-comments.js';
import { installTelemetryCollector } from '../src/core/telemetry-collector.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('Test 1: content.css static checks', () => {
  const cssPath = path.resolve(__dirname, '../extension/content.css');
  const css = fs.readFileSync(cssPath, 'utf-8');

  // 1. Check ytd-rich-item-renderer block exclusion
  const containBlockMatch = css.match(/ytd-rich-item-renderer.*\{[^}]*contain: layout style/s);
  assert.ok(containBlockMatch, 'Should find contain: layout style block for ytd-rich-item-renderer');
  const block = containBlockMatch[0];
  const forbidden = [
    '.reel-video-in-sequence-new',
    'ytd-reel-player-overlay-renderer',
    'ytd-reel-player-overlay-renderer-cow',
    'yt-reel-player-overlay-view-model',
    'desktop-shorts-player-controls',
    'reel-action-bar-view-model'
  ];
  for (const f of forbidden) {
    assert.strictEqual(block.includes(f), false, `Forbidden selector ${f} found in block`);
  }

  // 2. Global exclusions
  assert.strictEqual(css.includes('scroll-snap-stop: always'), false, 'scroll-snap-stop: always found in CSS');
  assert.strictEqual(css.includes('opacity 0s linear 0.3s'), false, 'opacity 0s linear 0.3s found in CSS');

  // 3. #anchored-panel rule
  assert.ok(css.includes('#anchored-panel') && css.includes('transition: translate 0.16s cubic-bezier(0.2, 0, 0, 1)'), 'anchored-panel missing correct transition');
  
  // 4. is-watch-while-mode exclusion
  const watchWhileRule = css.match(/is-watch-while-mode\]:not\(\[small-screen-persistent-panel\]\)\s+#anchored-panel\s*\{[^}]*\}/s);
  assert.ok(watchWhileRule, 'is-watch-while-mode rule not found');
  assert.strictEqual(watchWhileRule[0].includes('will-change: translate'), false, 'is-watch-while-mode should not have will-change');

  // 5. Fullscreen rule exists
  assert.ok(css.includes('ytd-shorts[is-fullscreen]:not([small-screen-persistent-panel]) #anchored-panel'), 'Fullscreen anchor rule missing');

  // 6. Virtualization (Double quotes required)
  assert.ok(css.includes('target-id="shorts-engagement-panel-comments-section"'), 'Shorts virtualization target missing');
  assert.ok(css.includes('target-id="engagement-panel-comments-section"'), 'Watch virtualization target missing');

  // 7. nth-child(n+11)
  assert.ok(css.includes(':nth-child(n+11)'), 'nth-child(n+11) rule missing');
  assert.ok(css.includes('content-visibility: auto;'), 'Missing content-visibility');
  assert.ok(css.includes('contain-intrinsic-block-size: auto 110px;'), 'Missing contain-intrinsic');
});

test('Test 2: watch-comments.js open-only deferral', () => {
  const listeners = new Map();
  const mockCtx = {
    win: { 
      addEventListener: (ev, fn) => listeners.set(ev, fn),
      location: { pathname: '/shorts/abc' },
      requestAnimationFrame: (cb) => setTimeout(cb, 0)
    },
    doc: { 
      querySelector: () => ({ hasAttribute: (attr) => attr === 'is-watch-while-mode' ? false : true }),
      addEventListener: () => {} 
    },
    config: { enabled: true, instantWatchPaint: true },
    natives: { requestAnimationFrame: (cb) => setTimeout(cb, 0), setTimeout }
  };
  
  const shortsEl = { hasAttribute: (attr) => attr === 'is-watch-while-mode' ? false : true };
  mockCtx.doc.querySelector = (sel) => (sel === 'ytd-shorts' ? shortsEl : { hasAttribute: (attr) => attr === 'is-watch-while-mode' ? false : true });

  const helper = createWatchCommentsHelpers(mockCtx, {
    wrapMethod: (obj, name, wrapper) => { obj[name] = wrapper(obj[name]); },
    markWrapped: (fn) => { fn.__ytHyperOptWrapped = true; return fn; },
    markOwn: () => {},
    hasOwnMarker: () => false,
    setSidebarInitialCount: () => {}
  });

  let calls = 0;
  const expander = { calculateCanCollapse: () => { calls += 1; return true; } };
  helper.applyExpanderProto(expander);

  // 1. Dispatch Hidden
  const actEvHidden = { detail: { actionName: 'yt-engagement-panel-visible-changed', visibility: 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN' } };
  listeners.get('yt-action')(actEvHidden);
  const res1 = expander.calculateCanCollapse();
  assert.strictEqual(res1, true);
  assert.strictEqual(calls, 1);

  // 2. Dispatch Expanded
  const actEvExpanded = { detail: { actionName: 'yt-engagement-panel-visible-changed', visibility: 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED' } };
  listeners.get('yt-action')(actEvExpanded);
  const res2 = expander.calculateCanCollapse();
  assert.strictEqual(res2, undefined); // Deferred
  assert.strictEqual(calls, 1);

  // 3. Navigate + toggle with watch-while-mode
  listeners.get('yt-navigate-start')();
  shortsEl.hasAttribute = (attr) => true;
  const actEvToggle = { detail: { actionName: 'yt-toggle-engagement-panel' } };
  listeners.get('yt-action')(actEvToggle);
  const res3 = expander.calculateCanCollapse();
  assert.strictEqual(res3, true);
  assert.strictEqual(calls, 2);
});

test('Test 3: scroll inside #anchored-panel does not stall', () => {
  let rafCallback = null;
  const mockCtx = {
    win: { 
      addEventListener: () => {},
      location: { pathname: '/watch' },
      requestAnimationFrame: (cb) => { rafCallback = cb; } 
    },
    doc: { querySelector: () => null, addEventListener: () => {} },
    config: { enabled: true, instantWatchPaint: true },
    natives: { requestAnimationFrame: (cb) => { rafCallback = cb; }, setTimeout }
  };

  const helper = createWatchCommentsHelpers(mockCtx, {
    wrapMethod: (obj, name, wrapper) => { obj[name] = wrapper(obj[name]); },
    markWrapped: (fn) => { fn.__ytHyperOptWrapped = true; return fn; },
    markOwn: () => {},
    hasOwnMarker: () => false,
    setSidebarInitialCount: () => {}
  });

  // Test 10 expanders
  for(let i = 0; i < 10; i++) {
    const inst = { hostElement: { isConnected: true }, calculateCanCollapse: () => true };
    helper.applyExpanderProto(inst);
    inst.calculateCanCollapse();
  }

  assert.strictEqual(helper.pendingExpanders.size, 10);
  assert.ok(rafCallback);
  
  // Run first rAF
  rafCallback();
  assert.strictEqual(helper.pendingExpanders.size, 2); // 10 - 8 batch size = 2 remaining
});

test('Test 4: yt-navigate-start prunes disconnected', () => {
  const listeners = new Map();
  const mockCtx = {
    win: { 
      addEventListener: (ev, fn) => listeners.set(ev, fn),
      location: { pathname: '/watch' }
    },
    doc: { addEventListener: () => {} },
    config: { enabled: true },
    natives: { setTimeout }
  };

  const helper = createWatchCommentsHelpers(mockCtx, {
    wrapMethod: () => {},
    markWrapped: (fn) => fn,
    markOwn: () => {},
    hasOwnMarker: () => false,
    setSidebarInitialCount: () => {}
  });

  const connected = { hostElement: { isConnected: true } };
  const disconnected = { hostElement: { isConnected: false } };

  helper.pendingExpanders.set(connected, {});
  helper.pendingExpanders.set(disconnected, {});

  listeners.get('yt-navigate-start')();
  
  assert.ok(helper.pendingExpanders.has(connected));
  assert.strictEqual(helper.pendingExpanders.has(disconnected), false);
});

test('Test 5: telemetry-collector.js shortsCommentOpenMs probe', () => {
  const docListeners = new Map();
  const winListeners = new Map();
  let lastMo = null;
  class MockMO {
    constructor(cb) { this.cb = cb; this.disconnected = false; lastMo = this; }
    observe() {}
    disconnect() { this.disconnected = true; }
  }

  const clearedIds = [];
  let timerCounter = 0;
  const setTimeoutFn = (cb, ms) => { const id = ++timerCounter; return id; };
  const clearTimeoutFn = (id) => { clearedIds.push(id); };

  let nowMs = 1000;
  const win = {
    top: null,
    location: { pathname: '/shorts/abc' },
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    addEventListener: (ev, fn, opts) => winListeners.set(ev, fn),
    removeEventListener: () => {},
    MutationObserver: MockMO,
    performance: { now: () => nowMs },
    CustomEvent: class { constructor(name, init) { this.type = name; this.detail = init?.detail; } },
    dispatchEvent: null,
  };
  let lastDispatched = null;
  win.dispatchEvent = (ev) => { lastDispatched = ev; return true; };
  win.top = win;

  let panelOpen = false;
  let hasThread = false;
  const panelEl = {
    id: 'anchored-panel',
    getAttribute: (a) => (a === 'visibility' && panelOpen) ? 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED' : null,
    querySelector: (sel) => (hasThread ? { id: 'thread' } : null),
  };
  const shortsEl = {
    hasAttribute: (a) => false,
    querySelector: (sel) => (sel === '#anchored-panel' ? panelEl : null),
  };
  const commentBtn = {
    closest: (sel) => {
      if (String(sel).includes('ytd-shorts')) return shortsEl;
      return commentBtn;
    },
  };

  const doc = {
    hidden: false,
    addEventListener: (ev, fn, opts) => docListeners.set(ev, fn),
    removeEventListener: () => {},
    getElementById: () => null,
    querySelector: () => null,
  };

  const mockCtx = {
    win,
    doc,
    stats: {},
    natives: { setTimeout: setTimeoutFn, clearTimeout: clearTimeoutFn },
  };

  const collector = installTelemetryCollector(mockCtx);

  // Probe 1
  docListeners.get('click')({ isTrusted: true, target: commentBtn });
  // timer id 1
  nowMs = 1240;
  panelOpen = true;
  hasThread = true;
  const mo1 = lastMo;
  mo1.cb([]);
  assert.strictEqual(collector.getSessionMetrics().lastShortsCommentOpenMs, 240);
  assert.strictEqual(mo1.disconnected, true);

  // flush
  collector.flush();
  const detail = (typeof lastDispatched.detail === 'string') ? JSON.parse(lastDispatched.detail) : lastDispatched.detail;
  assert.deepEqual(detail.timings.shortsCommentOpenMs, [240]);

  // Probe 2 cancelled by yt-navigate-start
  panelOpen = false;
  hasThread = false;
  docListeners.get('click')({ isTrusted: true, target: commentBtn });
  const mo2 = lastMo;
  const clearedBefore2 = clearedIds.length;
  winListeners.get('yt-navigate-start')();
  assert.ok(clearedIds.length > clearedBefore2, 'timer cleared');
  assert.strictEqual(mo2.disconnected, true);
  assert.strictEqual(collector.getSessionMetrics().lastShortsCommentOpenMs, 240);

  // Probe 3 cancelled by destroy
  panelOpen = false;
  hasThread = false;
  docListeners.get('click')({ isTrusted: true, target: commentBtn });
  const mo3 = lastMo;
  const clearedBefore3 = clearedIds.length;
  collector.destroy();
  assert.ok(clearedIds.length > clearedBefore3, 'timer cleared');
  assert.strictEqual(mo3.disconnected, true);
  assert.strictEqual(collector.getSessionMetrics().lastShortsCommentOpenMs, 240);
});
