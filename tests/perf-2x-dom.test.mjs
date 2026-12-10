import test from 'node:test';
import assert from 'node:assert/strict';
import { findActiveSegment } from '../src/core/sponsorblock.js';
import { TRANSPARENT_1X1_GIF, installMemoryReclaimer, isOffloadableImage } from '../src/core/memory-reclaimer.js';
import { installTimerScheduler } from '../src/core/timer-scheduler.js';
import { installDomWriteDedup } from '../src/core/dom-write-dedup.js';
import { installFlashbangDefender } from '../src/core/flashbang-defender.js';
import { extractCurrentVideoId, isNonNavigableRawHref } from '../src/core/dom-helpers.js';

test('sponsorblock findActiveSegment binary search matches linear scan on sorted, overlapping, skipped, and unsorted lists', () => {
  // 1. 30 sorted non-overlapping segments
  const sorted = [];
  for (let i = 0; i < 30; i++) {
    const start = 10 + i * 30;
    sorted.push({ UUID: `u-${i}`, category: 'sponsor', segment: [start, start + 10] });
  }
  const skipped = new Set(['u-0', 'u-10']);
  const extra = new Set(['u-20']);

  assert.equal(findActiveSegment(sorted, 5, skipped, extra), null);
  assert.equal(findActiveSegment(sorted, 12, skipped, extra), null); // skipped
  assert.equal(findActiveSegment(sorted, 40, skipped, extra)?.UUID, 'u-1');
  assert.equal(findActiveSegment(sorted, 49.84, skipped, extra)?.UUID, 'u-1');
  assert.equal(findActiveSegment(sorted, 49.86, skipped, extra), null); // within 0.15s tail
  assert.equal(findActiveSegment(sorted, 315, skipped, extra), null); // u-10 skipped
  assert.equal(findActiveSegment(sorted, 615, skipped, extra), null); // u-20 extraSkipped
  assert.equal(findActiveSegment(sorted, 885, skipped, extra)?.UUID, 'u-29');
  assert.equal(findActiveSegment(sorted, 950, skipped, extra), null);

  // 2. Overlapping segments (10 items so binary-search path triggers)
  const overlapping = [
    { UUID: 'ov-0', segment: [10, 60] },
    { UUID: 'ov-1', segment: [20, 30] },
    { UUID: 'ov-2', segment: [25, 45] },
    { UUID: 'ov-3', segment: [70, 80] },
    { UUID: 'ov-4', segment: [90, 100] },
    { UUID: 'ov-5', segment: [110, 120] },
    { UUID: 'ov-6', segment: [130, 140] },
    { UUID: 'ov-7', segment: [150, 160] },
    { UUID: 'ov-8', segment: [170, 180] },
    { UUID: 'ov-9', segment: [190, 200] },
  ];
  // At t=26, ov-0, ov-1, ov-2 all cover t=26; linear scan returns earliest (ov-0)
  assert.equal(findActiveSegment(overlapping, 26, new Set())?.UUID, 'ov-0');
  // If ov-0 is skipped, returns ov-1
  assert.equal(findActiveSegment(overlapping, 26, new Set(['ov-0']))?.UUID, 'ov-1');
  // If ov-0 and ov-1 are skipped, returns ov-2
  assert.equal(findActiveSegment(overlapping, 26, new Set(['ov-0', 'ov-1']))?.UUID, 'ov-2');

  // 3. Unsorted segments (>8 items) falls back to linear scan
  const unsorted = [...sorted].reverse();
  assert.equal(findActiveSegment(unsorted, 40, skipped, extra)?.UUID, 'u-1');
  assert.equal(findActiveSegment(unsorted, 885, skipped, extra)?.UUID, 'u-29');

  // 4. Non-finite bounds (NaN / undefined) in >=8-item list fall back safely to linear scan
  const withNaN = [
    { UUID: 'n-0', segment: [NaN, 20] },
    { UUID: 'n-1', segment: [10, 20] },
    { UUID: 'n-2', segment: [30, 40] },
    { UUID: 'n-3', segment: [50, 60] },
    { UUID: 'n-4', segment: [70, 80] },
    { UUID: 'n-5', segment: [90, 100] },
    { UUID: 'n-6', segment: [110, 120] },
    { UUID: 'n-7', segment: [130, 140] },
  ];
  assert.equal(findActiveSegment(withNaN, 15, new Set())?.UUID, 'n-1');
  assert.equal(findActiveSegment(withNaN, 135, new Set())?.UUID, 'n-7');
});

test('memory-reclaimer ancestor walk classifies feed vs excluded images and restores string/srcset', () => {
  const makeEl = (tag, id = '', cls = '', parent = null) => {
    const attrs = new Map();
    const clsSet = new Set(cls ? cls.split(/\s+/) : []);
    return {
      tagName: tag.toUpperCase(),
      id,
      className: cls,
      classList: { contains: (c) => clsSet.has(c) },
      parentElement: parent,
      naturalWidth: 480,
      naturalHeight: 360,
      decoding: 'auto',
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: (k) => attrs.delete(k),
    };
  };

  const app = makeEl('ytd-app');
  const richItem = makeEl('ytd-rich-item-renderer', '', '', app);
  const feedImg = makeEl('img', '', 'yt-core-image', richItem);
  feedImg.setAttribute('src', 'https://i.ytimg.com/vi/abc/hqdefault.jpg');
  assert.equal(isOffloadableImage(feedImg), true);

  const player = makeEl('div', 'movie_player', 'html5-video-player', app);
  const playerImg = makeEl('img', '', '', player);
  playerImg.setAttribute('src', 'https://i.ytimg.com/vi/abc/hqdefault.jpg');
  assert.equal(isOffloadableImage(playerImg), false);

  const masthead = makeEl('ytd-masthead', '', '', app);
  const mastImg = makeEl('img', '', '', masthead);
  mastImg.setAttribute('src', 'https://yt3.ggpht.com/avatar=s32');
  assert.equal(isOffloadableImage(mastImg), false);

  // Excluded class on img itself (.ytp-cued-thumbnail-overlay-image)
  const selfExclImg = makeEl('img', '', 'ytp-cued-thumbnail-overlay-image', richItem);
  selfExclImg.setAttribute('src', 'https://i.ytimg.com/vi/self/hqdefault.jpg');
  assert.equal(isOffloadableImage(selfExclImg), false);

  // Offload & restore both without srcset (string storage) and with srcset (object storage)
  let ioCb = null;
  const doc = {
    documentElement: makeEl('html'),
    head: makeEl('head'),
    hidden: false,
    readyState: 'complete',
    addEventListener() {},
    querySelectorAll: () => [],
  };
  const win = {
    document: doc,
    location: { href: 'https://www.youtube.com/' },
    addEventListener() {},
    setTimeout: () => 1,
    clearTimeout() {},
    IntersectionObserver: class {
      constructor(cb) { ioCb = cb; }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  };
  const config = {
    enabled: true,
    offloadOffscreenImages: true,
    imageOffloadMarginPx: 600,
  };
  const stats = { imagesOffloaded: 0, currentlyOffloadedImages: 0, imagesRestored: 0 };
  const natives = { setTimeout: win.setTimeout, clearTimeout: win.clearTimeout };
  const rec = installMemoryReclaimer({ win, doc, config, stats, natives });
  rec.onNavigate?.();

  const srcsetImg = makeEl('img', '', 'yt-core-image', richItem);
  srcsetImg.setAttribute('src', 'https://i.ytimg.com/vi/def/hqdefault.jpg');
  srcsetImg.setAttribute('srcset', 'https://i.ytimg.com/vi/def/hqdefault.jpg 1x');

  ioCb([
    { target: feedImg, isIntersecting: false },
    { target: srcsetImg, isIntersecting: false },
  ]);
  assert.equal(feedImg.getAttribute('src'), TRANSPARENT_1X1_GIF);
  assert.equal(srcsetImg.getAttribute('src'), TRANSPARENT_1X1_GIF);
  assert.equal(srcsetImg.getAttribute('srcset'), null);

  ioCb([
    { target: feedImg, isIntersecting: true },
    { target: srcsetImg, isIntersecting: true },
  ]);
  assert.equal(feedImg.getAttribute('src'), 'https://i.ytimg.com/vi/abc/hqdefault.jpg');
  assert.equal(srcsetImg.getAttribute('src'), 'https://i.ytimg.com/vi/def/hqdefault.jpg');
  assert.equal(srcsetImg.getAttribute('srcset'), 'https://i.ytimg.com/vi/def/hqdefault.jpg 1x');
});

test('timer-scheduler O(1) minDelayCount tracks shortest bucketed interval across add/clear', () => {
  const nativeIntervals = new Map();
  let nextId = 1;
  const doc = { hidden: true, addEventListener() {} };
  const win = {
    document: doc,
    performance: { now: () => 1000 },
    setInterval(fn, ms) {
      const id = nextId++;
      nativeIntervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) { nativeIntervals.delete(id); },
    clearTimeout() {},
  };
  const config = { enabled: true, timerScheduler: true, backgroundIntervalFloorMs: 1000 };
  const stats = { backgroundTimersThrottled: 0, bucketedIntervalsActive: 0 };
  const natives = {
    setInterval: win.setInterval,
    clearInterval: win.clearInterval,
    clearTimeout: win.clearTimeout,
  };
  installTimerScheduler({ win, doc, config, stats, natives });

  const id1 = win.setInterval(() => {}, 500);  // clamped to 1000
  const id2 = win.setInterval(() => {}, 800);  // clamped to 1000
  const id3 = win.setInterval(() => {}, 2500); // 2500
  assert.equal(stats.bucketedIntervalsActive, 3);
  assert.equal([...nativeIntervals.values()][0].ms, 1000);

  // Clearing one of the two 1000ms intervals keeps ticker at 1000ms
  win.clearInterval(id1);
  assert.equal(stats.bucketedIntervalsActive, 2);
  assert.equal([...nativeIntervals.values()][0].ms, 1000);

  // Clearing the second 1000ms interval relaxes ticker to 2500ms
  win.clearInterval(id2);
  assert.equal(stats.bucketedIntervalsActive, 1);
  assert.equal([...nativeIntervals.values()][0].ms, 2500);

  win.clearInterval(id3);
  assert.equal(stats.bucketedIntervalsActive, 0);
  assert.equal(nativeIntervals.size, 0);
});

test('dom-write-dedup reuses pending Map cleanly across dampened flushes', () => {
  let roCb = null;
  let flushFn = null;
  const doc = { addEventListener() {} };
  const win = {
    addEventListener() {},
    ResizeObserver: class {
      constructor(cb) { roCb = cb; }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  };
  const config = { enabled: true, resizeLoopGuard: true };
  const stats = { dampenedResizeLoops: 0 };
  const natives = {
    setTimeout(fn) { flushFn = fn; return 1; },
    clearTimeout() { flushFn = null; },
  };
  installDomWriteDedup({ win, doc, config, stats, natives });

  const received = [];
  new win.ResizeObserver((entries) => received.push(entries));

  // Bypass initial 3s window by stubbing Date.now temporarily
  const origNow = Date.now;
  let fakeNow = origNow() + 5000;
  Date.now = () => fakeNow;
  try {
    const t1 = { id: 'a' };
    const t2 = { id: 'b' };
    for (let i = 0; i < 14; i++) {
      roCb([{ target: t1, n: i }, { target: t2, n: i }]);
    }
    assert.ok(stats.dampenedResizeLoops >= 3);
    assert.ok(flushFn);
    flushFn();
    const lastBatch = received[received.length - 1];
    assert.equal(lastBatch.length, 2);
    assert.equal(lastBatch[0].n, 13);
    assert.equal(lastBatch[1].n, 13);
  } finally {
    Date.now = origNow;
  }
});

test('flashbang-defender formats brightness/contrast CSS variables identically', () => {
  const attrs = new Map();
  const props = new Map();
  const root = {
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: (k) => attrs.delete(k),
    style: { setProperty: (k, v) => props.set(k, v) },
  };
  const doc = { documentElement: root, head: {}, readyState: 'complete', addEventListener() {} };
  const win = { document: doc, location: { pathname: '/watch' }, addEventListener() {} };
  const config = { enabled: true, flashbangDefender: true, flashbangBrightness: 55, flashbangContrast: 100 };
  const stats = { fbEnabled: false, fbBrightnessPct: 100 };
  const natives = { setTimeout: () => 1, clearTimeout() {} };
  const fb = installFlashbangDefender({ win, doc, config, stats, natives });

  assert.equal(attrs.get('data-ytho-fb'), '1');
  assert.equal(props.get('--ytho-fb-bright'), '0.55');
  assert.equal(props.get('--ytho-fb-contrast'), '1.00');
  assert.equal(props.get('--ytho-fb-filter'), 'brightness(0.55)');

  config.flashbangBrightness = 8;
  config.flashbangContrast = 115;
  fb.updateConfig(['flashbangBrightness', 'flashbangContrast']);
  assert.equal(attrs.get('data-ytho-fb-contrast'), '1');
  assert.equal(props.get('--ytho-fb-bright'), '0.08');
  assert.equal(props.get('--ytho-fb-contrast'), '1.15');
  assert.equal(props.get('--ytho-fb-filter'), 'brightness(0.08) contrast(1.15)');
});

test('dom-helpers fast paths preserve exact URL and videoId semantics', () => {
  assert.equal(extractCurrentVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s'), 'dQw4w9WgXcQ');
  assert.equal(extractCurrentVideoId('/watch?v=9bZkp7q19f0&t=95s', 'https://www.youtube.com'), '9bZkp7q19f0');
  assert.equal(extractCurrentVideoId('https://www.youtube.com/shorts/AbCdEfGhIjK?feature=share'), 'AbCdEfGhIjK');
  assert.equal(extractCurrentVideoId('https://www.youtube.com/live/ZyXwVuTsRqP'), 'ZyXwVuTsRqP');
  assert.equal(extractCurrentVideoId('https://www.youtube.com/feed/subscriptions'), null);
  assert.equal(extractCurrentVideoId('https://www.youtube.com/watch'), null);

  assert.equal(isNonNavigableRawHref('https://www.youtube.com/watch?v=abc'), false);
  assert.equal(isNonNavigableRawHref('/watch?v=abc'), false);
  assert.equal(isNonNavigableRawHref('#top'), true);
  assert.equal(isNonNavigableRawHref('  javascript:void(0)'), true);
  assert.equal(isNonNavigableRawHref('JAVASCRIPT:alert(1)'), true);
  assert.equal(isNonNavigableRawHref('\u00a0#top'), true);
  assert.equal(isNonNavigableRawHref('\u00a0javascript:void(0)'), true);
  assert.equal(isNonNavigableRawHref(''), true);
  assert.equal(isNonNavigableRawHref(null), false);
});
