import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { installMemoryReclaimer, TRANSPARENT_1X1_GIF } from '../src/core/memory-reclaimer.js';
import { dom2IsExcludedImgAncestor } from '../src/core/memory-reclaimer/dom-pruner.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

const CONTENT_CSS = fs.readFileSync(
  path.resolve(import.meta.dirname, '../extension/content.css'),
  'utf8'
);

function makeMockRoot() {
  const attrs = new Map();
  let writeCount = 0;
  return {
    attrs,
    get writeCount() { return writeCount; },
    resetWriteCount() { writeCount = 0; },
    setAttribute(k, v) { writeCount += 1; attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    removeAttribute(k) { writeCount += 1; attrs.delete(k); },
  };
}

test('memory-reclaimer offloads/restores images with Polymer recycling guard', () => {
  let ioCallback = null;
  class MockIO {
    constructor(cb) { ioCallback = cb; }
    observe() {}
    disconnect() {}
  }

  function makeImg(src) {
    const attrs = new Map([['src', src]]);
    return {
      tagName: 'IMG',
      naturalWidth: 320,
      naturalHeight: 180,
      closest: () => null,
      getAttribute: (k) => attrs.get(k) ?? null,
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: (k) => attrs.delete(k),
    };
  }

  const img1 = makeImg('https://i.ytimg.com/vi/aaa/hqdefault.jpg');
  const img2 = makeImg('https://i.ytimg.com/vi/bbb/hqdefault.jpg');

  const root = makeMockRoot();
  const doc = {
    readyState: 'complete',
    head: { appendChild: () => {} },
    documentElement: root,
    querySelectorAll: (sel) => {
      if (sel.startsWith('ytd-page-manager')) return [];
      if (sel === 'img[data-ytho-offloaded="1"]') {
        return [img1, img2].filter((i) => i.getAttribute('src') === TRANSPARENT_1X1_GIF);
      }
      return sel.includes('img') ? [img1, img2] : [];
    },
    querySelector: () => null,
    addEventListener: () => {},
  };

  const win = { IntersectionObserver: MockIO };
  const stats = createStats();
  const natives = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, setInterval: () => 1 };

  const handle = installMemoryReclaimer({ win, doc, config: { ...DEFAULT_CONFIG }, stats, natives });
  handle.purgeNow();

  ioCallback([
    { target: img1, isIntersecting: false },
    { target: img2, isIntersecting: false },
  ]);
  assert.equal(img1.getAttribute('src'), TRANSPARENT_1X1_GIF);
  assert.equal(stats.currentlyOffloadedImages, 2);

  // Simulate Polymer recycling img2 to a new video thumbnail before it comes back into view
  img2.setAttribute('src', 'https://i.ytimg.com/vi/ccc/hqdefault.jpg');

  ioCallback([
    { target: img1, isIntersecting: true },
    { target: img2, isIntersecting: true },
  ]);

  assert.equal(img1.getAttribute('src'), 'https://i.ytimg.com/vi/aaa/hqdefault.jpg');
  assert.equal(img2.getAttribute('src'), 'https://i.ytimg.com/vi/ccc/hqdefault.jpg');
  assert.equal(stats.currentlyOffloadedImages, 0);

  // Unrelated config change must NOT recreate IO; disabling offload restores all offloaded images
  ioCallback([{ target: img1, isIntersecting: false }]);
  assert.equal(img1.getAttribute('src'), TRANSPARENT_1X1_GIF);
  handle.updateConfig(new Set(['flashbangBrightness']));
  assert.equal(img1.getAttribute('src'), TRANSPARENT_1X1_GIF);

  // Repeated purgeNow() must NOT rewrite data-ytho-* attributes when CSS flags are unchanged
  root.resetWriteCount();
  handle.purgeNow();
  assert.equal(root.writeCount, 0);
});

test('memory-reclaimer sets data-ytho-notrans for 0s seek scrubber CSS and pauses reclaim during active seeking', () => {
  const docListeners = new Map();
  const root = makeMockRoot();
  let imgQueries = 0;
  const timers = [];
  const win = {
    addEventListener() {},
    setTimeout: (fn, delay) => {
      const id = timers.length + 1;
      timers.push({ id, fn, delay, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const entry = timers.find((t) => t.id === id);
      if (entry) entry.cleared = true;
    },
    setInterval: () => 2,
    location: { pathname: '/watch' },
    IntersectionObserver: class {
      observe() {}
      disconnect() {}
    },
  };
  let hiddenOffloadQueries = 0;
  const mockHiddenPage = {
    tagName: 'YTD-BROWSE',
    querySelectorAll(sel) {
      if (sel === 'img[src]' || sel.includes('ytd-thumbnail')) hiddenOffloadQueries += 1;
      return [];
    },
  };
  const doc = {
    readyState: 'loading',
    hidden: false,
    head: { appendChild() {} },
    documentElement: root,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    querySelectorAll(sel) {
      if (sel === 'ytd-page-manager > [hidden]') return doc.hidden ? [mockHiddenPage] : [];
      if (sel === 'img[src]' || sel.includes('ytd-thumbnail')) imgQueries += 1;
      return [];
    },
  };
  const natives = { setTimeout: win.setTimeout, clearTimeout: win.clearTimeout, setInterval: win.setInterval };
  const config = { ...DEFAULT_CONFIG };
  const handle = installMemoryReclaimer({ win, doc, config, stats: createStats(), natives });

  assert.equal(root.getAttribute('data-ytho-notrans'), '1');
  assert.ok(CONTENT_CSS.includes('html[data-ytho-notrans="1"] .ytp-scrubber-button'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-notrans="1"] .ytp-bezel'));

  // Disabling disableHeavyTransitions removes data-ytho-notrans
  config.disableHeavyTransitions = false;
  handle.updateConfig(new Set(['disableHeavyTransitions']));
  assert.equal(root.getAttribute('data-ytho-notrans'), null);

  for (const fn of docListeners.get('seeking') || []) fn();
  handle.purgeNow();
  assert.equal(imgQueries, 0);

  for (const fn of docListeners.get('seeked') || []) fn();
  handle.purgeNow();
  assert.equal(imgQueries, 1);

  // Backgrounding the tab defers hidden-page reclaim via setTimeout(..., 0) without blocking visibilitychange
  doc.hidden = true;
  for (const fn of docListeners.get('visibilitychange') || []) fn();
  assert.equal(hiddenOffloadQueries, 0);
  for (const t of timers) {
    if (!t.cleared && t.delay === 0) t.fn();
  }
  assert.equal(hiddenOffloadQueries, 1);
  assert.equal(imgQueries, 1);
});

test('memory-reclaimer toggles all 6 data-ytho-* attributes backed by content.css and pauses reclaim on fullscreenchange', () => {
  const docListeners = new Map();
  const root = makeMockRoot();
  let imgQueries = 0;
  const timers = [];
  const win = {
    addEventListener() {},
    setTimeout: (fn, delay) => {
      const id = timers.length + 1;
      timers.push({ id, fn, delay, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const entry = timers.find((t) => t.id === id);
      if (entry) entry.cleared = true;
    },
    setInterval: () => 2,
    location: { pathname: '/watch' },
    IntersectionObserver: class {
      observe() {}
      disconnect() {}
    },
  };
  const doc = {
    readyState: 'loading',
    hidden: false,
    head: { appendChild() {} },
    documentElement: root,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    querySelectorAll(sel) {
      if (sel === 'img[src]' || sel.includes('ytd-thumbnail')) imgQueries += 1;
      return [];
    },
  };
  const natives = { setTimeout: win.setTimeout, clearTimeout: win.clearTimeout, setInterval: win.setInterval };
  const config = { ...DEFAULT_CONFIG };
  const handle = installMemoryReclaimer({ win, doc, config, stats: createStats(), natives });

  for (const attr of [
    'data-ytho-enabled',
    'data-ytho-contain',
    'data-ytho-instant',
    'data-ytho-notrans',
    'data-ytho-noblur',
    'data-ytho-noambient',
    'data-ytho-cleanmenus',
  ]) {
    assert.equal(root.getAttribute(attr), '1', `Expected ${attr}="1" on <html>`);
  }

  assert.ok(
    CONTENT_CSS.includes('html[data-ytho-enabled="1"] .ytdShortsPlayerControlsHost:not(.ytdShortsPlayerControlsIsAdsOverlay) .ytdShortsPlayerControlsFullscreenButtonShape:not([hidden])')
  );
  assert.ok(
    CONTENT_CSS.includes('html[data-ytho-enabled="1"] :is(ytd-shorts-player-controls, desktop-shorts-player-controls):not(.ytdShortsPlayerControlsIsAdsOverlay) #fullscreen-button-shape:not([hidden])')
  );

  assert.ok(CONTENT_CSS.includes('html[data-ytho-cleanmenus="1"] ytd-multi-page-menu-renderer[menu-style="multi-page-menu-style-type-account"] #spinner.ytd-multi-page-menu-renderer'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-cleanmenus="1"] ytd-multi-page-menu-renderer[menu-style="multi-page-menu-style-type-system"] #spinner.ytd-multi-page-menu-renderer'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-notrans="1"] .ytp-fullscreen-metadata'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-noblur="1"] #movie_player :is(.ytp-fullscreen-grid-expand-button'));
  assert.equal(CONTENT_CSS.includes('html[data-ytho-contain="1"] ytd-watch-flexy[fullscreen] #below'), false);
  assert.ok(CONTENT_CSS.includes('html[data-ytho-instant="1"] img.yt-core-image'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-instant="1"] yt-core-image'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-contain="1"] ytd-rich-item-renderer:nth-child(n+7)'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-contain="1"] ytd-channel-renderer:nth-child(n+5)'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-contain="1"] ytd-item-section-renderer'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-noambient="1"] #shorts-cinematic-container'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-noambient="1"] #cinematic-shorts-scrim'));
  assert.equal(CONTENT_CSS.includes('#experiment-overlay'), false);
  assert.equal(/#anchored-panel[^{]*\{[^}]*(?:display\s*:\s*none|content-visibility\s*:\s*hidden)/i.test(CONTENT_CSS), false);

  for (const fn of docListeners.get('fullscreenchange') || []) fn();
  handle.purgeNow();
  assert.equal(imgQueries, 0);

  // Disabling cleanMenus removes only data-ytho-cleanmenus
  config.cleanMenus = false;
  handle.updateConfig(new Set(['cleanMenus']));
  assert.equal(root.getAttribute('data-ytho-cleanmenus'), null);
  assert.equal(root.getAttribute('data-ytho-contain'), '1');
  config.cleanMenus = true;
  handle.updateConfig(new Set(['cleanMenus']));
  assert.equal(root.getAttribute('data-ytho-cleanmenus'), '1');

  // Disabling master switch clears all 6 data-ytho-* attributes
  config.enabled = false;
  handle.updateConfig(new Set(['enabled']));
  for (const attr of [
    'data-ytho-contain',
    'data-ytho-instant',
    'data-ytho-notrans',
    'data-ytho-noblur',
    'data-ytho-noambient',
    'data-ytho-cleanmenus',
  ]) {
    assert.equal(root.getAttribute(attr), null, `Expected ${attr} removed when disabled`);
  }
});

test('memory-reclaimer IO skips offloadImage during fullscreen/transition and defers restores', () => {
  const docListeners = new Map();
  let ioCallback = null;
  let nextTimerId = 1;
  const timers = new Map();
  const win = {
    addEventListener() {},
    setTimeout: (fn) => {
      const id = nextTimerId++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
    setInterval: () => 1,
    location: { pathname: '/watch' },
    IntersectionObserver: class {
      constructor(cb) { ioCallback = cb; }
      observe() {}
      disconnect() {}
    },
  };
  const img = {
    tagName: 'IMG',
    naturalWidth: 320,
    naturalHeight: 180,
    attrs: { src: 'https://i.ytimg.com/vi/xyz/hqdefault.jpg' },
    getAttribute(k) { return this.attrs[k] ?? null; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    removeAttribute(k) { delete this.attrs[k]; },
  };
  const doc = {
    readyState: 'loading',
    hidden: false,
    fullscreenElement: { id: 'movie_player' },
    head: { appendChild() {} },
    createElement: () => ({ id: '', textContent: '', parentNode: null }),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    querySelectorAll: () => [],
  };
  const natives = { setTimeout: win.setTimeout, clearTimeout: win.clearTimeout, setInterval: win.setInterval };
  const stats = createStats();
  installMemoryReclaimer({ win, doc, config: { ...DEFAULT_CONFIG }, stats, natives });

  // While fullscreenElement is set, IO !isIntersecting must NOT offload
  ioCallback([{ target: img, isIntersecting: false }]);
  assert.equal(img.getAttribute('src'), 'https://i.ytimg.com/vi/xyz/hqdefault.jpg');
  assert.equal(stats.imagesOffloaded, 0);

  // Offload normally when not fullscreen
  doc.fullscreenElement = null;
  ioCallback([{ target: img, isIntersecting: false }]);
  assert.equal(stats.imagesOffloaded, 1);

  // Trigger fullscreenchange transition, then IO isIntersecting -> deferred restore (not synchronous)
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  try {
    for (const fn of docListeners.get('fullscreenchange') || []) fn();
    ioCallback([{ target: img, isIntersecting: true }]);
    assert.equal(stats.imagesRestored, 0);
    fakeNow += 2500;
    for (const fn of Array.from(timers.values())) fn();
    assert.equal(stats.imagesRestored, 1);
    assert.equal(img.getAttribute('src'), 'https://i.ytimg.com/vi/xyz/hqdefault.jpg');
  } finally {
    Date.now = realNow;
  }
});

test('dom2IsExcludedImgAncestor short-circuits on YT-LOCKUP-VIEW-MODEL (YouTube 2026 card container)', () => {
  let climbedPastLockup = false;
  const sentinelParent = {
    get tagName() {
      climbedPastLockup = true;
      return 'YTD-WATCH-NEXT-SECONDARY-RESULTS-RENDERER';
    },
    get parentElement() {
      climbedPastLockup = true;
      return null;
    },
  };
  const lockup = {
    tagName: 'YT-LOCKUP-VIEW-MODEL',
    id: '',
    className: '',
    parentElement: sentinelParent,
  };
  const img = { tagName: 'IMG', id: '', className: '', parentElement: lockup };
  assert.equal(dom2IsExcludedImgAncestor(img), false);
  assert.equal(climbedPastLockup, false);
});
