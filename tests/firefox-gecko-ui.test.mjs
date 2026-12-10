import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { installDomWriteDedup } from '../src/core/dom-write-dedup.js';
import { installSpaHeapGuard } from '../src/core/spa-heap-guard.js';
import { installTelemetryCollector } from '../src/core/telemetry-collector.js';
import { installPolymerOptimizer } from '../src/core/polymer-optimizer.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';
import { installFlashbangDefender } from '../src/core/flashbang-defender.js';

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

test('polymer-optimizer: sets data-ytho-scrolling="1" once on scroll/wheel and clears after 140ms idle', () => {
  const attrs = new Map();
  let setCalls = 0;
  let removeCalls = 0;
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
  const doc = {
    documentElement: {
      setAttribute(k, v) { setCalls += 1; attrs.set(k, v); },
      removeAttribute(k) { removeCalls += 1; attrs.delete(k); },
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
    natives,
  });

  win.dispatch('scroll');
  win.dispatch('wheel');
  win.dispatch('scroll');
  assert.equal(attrs.get('data-ytho-scrolling'), '1');
  assert.equal(setCalls, 1, 'should set data-ytho-scrolling only once per scroll burst');
  assert.equal(timers[timers.length - 1].ms, 140);

  // Fire latest idle timer
  timers[timers.length - 1].fn();
  assert.equal(attrs.has('data-ytho-scrolling'), false);
  assert.equal(removeCalls, 1);
});

test('extension/content.css: Gecko scroll-hover guard and expanded containment/will-change rules', () => {
  const css = fs.readFileSync(path.join(ROOT, 'extension/content.css'), 'utf8');
  assert.match(
    css,
    /html\[data-ytho-contain="1"\]:not\(\[data-ytho-scrolling="1"\]\)\s*:is\(ytd-rich-item-renderer, ytd-browse yt-lockup-view-model, ytd-search yt-lockup-view-model, ytd-video-renderer, ytd-grid-video-renderer\):hover\s*\{\s*content-visibility:\s*visible\s*!important;/
  );
  for (const sel of ['ytd-guide-renderer', 'ytd-mini-guide-renderer', 'ytd-feed-filter-chip-bar-renderer']) {
    assert.ok(css.includes(sel), `expected ${sel} in content.css`);
  }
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
