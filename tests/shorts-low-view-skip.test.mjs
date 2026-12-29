import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installDeferredShortsSnap } from '../src/core/polymer-optimizer/shorts-snap.js';
import { installDeferredShortsLowView } from '../src/core/polymer-optimizer/shorts-low-view.js';
import { extractShortsPlayerMeta } from '../src/core/payload-trimmer/low-view-filter.js';
import { bootHyperOpt } from '../src/core/bootstrap.js';
import { bootHyperOptDeferred } from '../src/core/bootstrap-deferred.js';
import { CORE_BOOT_FILES, CORE_DEFERRED_FILES } from '../scripts/build.mjs';

function createHub() {
  const map = new Map();
  return {
    addEventListener(type, fn) {
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      map.get(type)?.delete(fn);
    },
    emit(type, ev = {}) {
      for (const fn of Array.from(map.get(type) || [])) fn(ev);
    },
  };
}

test('bundle placement: shorts-low-view-nav.js precedes shorts-low-view.js in CORE_DEFERRED_FILES and stays out of CORE_BOOT_FILES', () => {
  assert.equal(CORE_BOOT_FILES.includes('src/core/polymer-optimizer/shorts-low-view-nav.js'), false);
  const navIdx = CORE_DEFERRED_FILES.indexOf('src/core/polymer-optimizer/shorts-low-view-nav.js');
  const mainIdx = CORE_DEFERRED_FILES.indexOf('src/core/polymer-optimizer/shorts-low-view.js');
  assert.ok(navIdx >= 0, 'shorts-low-view-nav.js must be in CORE_DEFERRED_FILES');
  assert.ok(mainIdx > navIdx, 'shorts-low-view-nav.js must be bundled before shorts-low-view.js');
});

test('shorts-low-view + shorts-snap + shorts-recovery: auto-skip reconciles stuck index/player/overlay/paused video without double-skipping', async () => {
  const registry = new Map();
  const winHub = createHub();
  const docHub = createHub();
  const scrollerHub = createHub();

  const scrollCalls = [];
  const scroller = {
    scrollTop: 0,
    clientHeight: 800,
    isConnected: true,
    addEventListener: scrollerHub.addEventListener,
    getBoundingClientRect: () => ({ top: 0, height: 800 }),
    scrollTo(opts) {
      scrollCalls.push(opts);
      this.scrollTop = opts.top;
    },
  };

  const makeSlide = (id, offsetTop) => ({
    id: String(id),
    _snapAlign: 'start',
    classList: { contains: (c) => c === 'reel-video-in-sequence-new' },
    getBoundingClientRect: () => ({ top: offsetTop - scroller.scrollTop, height: 634 }),
    querySelector: () => null,
    querySelectorAll: () => [],
  });
  const slides = [makeSlide(0, 0), makeSlide(1, 634), makeSlide(2, 1268)];

  let updateItemHeightCalls = 0;
  let loadVideoCalls = [];
  let movePlayerCalls = [];
  let unhideCalls = 0;
  let playVideoCalls = 0;
  let handleNextCalls = 0;
  const video = { tagName: 'VIDEO', readyState: 4, paused: true };
  const player = {
    style: { visibility: 'hidden' },
    querySelector: (sel) => (sel.includes('video') ? video : null),
    playVideo() {
      playVideoCalls += 1;
      video.paused = false;
    },
  };
  const overlay = { style: { opacity: '0' } };

  class YtdShorts {
    created() {
      this.index = 0;
      this.isConnected = true;
      this.shouldUpdateItemHeight = true;
      this.measuredContainerHeight = 658;
      this.playerInPosition = false;
      this.hasError = false;
      this.shortsContainer = scroller;
      this.__data = {
        shortsProcessedSequence: [
          { command: { reelWatchEndpoint: { videoId: 'LowDesk0001' } } },
          { command: { reelWatchEndpoint: { videoId: 'GoodDesk002' } } },
          { command: { reelWatchEndpoint: { videoId: 'GoodDesk003' } } },
        ],
      };
    }
    attached() {}
    updateItemHeight() {
      updateItemHeightCalls += 1;
      this.measuredContainerHeight = scroller.clientHeight;
    }
    getPlayer() { return player; }
    loadVideo(idx) {
      loadVideoCalls.push(idx);
      this.index = idx;
    }
    movePlayerToVideo(idx) { movePlayerCalls.push(idx); }
    unhideCurrentOverlay() { unhideCalls += 1; }
    handleNextButtonClick() { handleNextCalls += 1; }
    getActiveReelVideo(idx) { return slides[idx] || null; }
    querySelector(sel) {
      if (sel.includes('experiment-overlay')) return overlay;
      if (sel.includes('shorts-player')) return player;
      return null;
    }
    querySelectorAll(sel) { return sel === '.reel-video-in-sequence-new' ? slides : []; }
  }

  let shortsEl = null;
  const win = {
    location: { pathname: '/shorts/LowDesk0001', href: 'https://www.youtube.com/shorts/LowDesk0001' },
    customElements: {
      define(n, c) { registry.set(n, c); },
      get(n) { return registry.get(n); },
    },
    getComputedStyle: (el) => ({
      overflowY: 'visible',
      scrollSnapAlign: el?._snapAlign || '',
      scrollPaddingTop: el === scroller ? '16px' : '0px',
    }),
    addEventListener: winHub.addEventListener,
    removeEventListener: winHub.removeEventListener,
    setTimeout,
    clearTimeout,
  };
  const doc = {
    addEventListener: docHub.addEventListener,
    removeEventListener: docHub.removeEventListener,
    querySelector: (sel) => (sel === 'ytd-shorts' ? shortsEl : null),
    getElementById: (id) => (id === 'shorts-player' ? player : null),
  };
  const config = { ...DEFAULT_CONFIG, enabled: true, hideLowViewRecs: true, minRecViews: 1000 };
  const stats = createStats();
  const shortsMetaCache = new Map([
    ['LowDesk0001', { videoId: 'LowDesk0001', views: 7, isLive: false, isSubscribed: false }],
    ['GoodDesk002', { videoId: 'GoodDesk002', views: 50000, isLive: false, isSubscribed: false }],
  ]);
  const ctx = {
    win,
    doc,
    config,
    stats,
    natives: { setTimeout, clearTimeout },
    shortsMetaCache,
  };

  installDeferredShortsSnap(ctx);
  win.customElements.define('ytd-shorts', YtdShorts);
  shortsEl = new YtdShorts();
  shortsEl.created();
  shortsEl.attached();

  installDeferredShortsLowView(ctx);

  // Immediately syncs item height and scrolls to slide 1 (634 - 16 = 618)
  assert.equal(updateItemHeightCalls, 1);
  assert.deepEqual(scrollCalls, [{ top: 618, behavior: 'instant' }]);
  assert.equal(stats.payloadItemsTrimmed, 1);

  // Programmatic scroll event at 30ms must NOT starve shorts-recovery fastCheck
  await new Promise((r) => setTimeout(r, 30));
  scrollerHub.emit('scroll', {});

  // At ~150ms, shorts-recovery fastCheck reconciles index 0 -> 1 and moves player/overlay
  await new Promise((r) => setTimeout(r, 140));
  assert.equal(shortsEl.index, 1, 'shortsEl.index must reconcile to slide 1');
  assert.ok(loadVideoCalls.includes(1), 'loadVideo(1) must be invoked to activate slide 1');
  assert.ok(movePlayerCalls.includes(1), 'movePlayerToVideo(1) must be invoked');
  assert.ok(unhideCalls >= 1, 'unhideCurrentOverlay() must be invoked');

  // Even if URL hasn't updated yet when <video> fires playing at ~450ms, must NOT double-skip to slide 2!
  await new Promise((r) => setTimeout(r, 310));
  docHub.emit('playing', { target: video });
  assert.equal(scrollCalls.length, 1, 'must NOT double-skip good slide 1 while URL catches up');
  assert.equal(handleNextCalls, 0, 'must NOT fire handleNextButtonClick when already at target index 1');
  assert.equal(player.style.visibility, 'visible', 'recoveryCheck must restore hidden player');
  assert.equal(overlay.style.opacity, '1', 'recoveryCheck must restore hidden overlay');
  assert.equal(playVideoCalls, 1, 'recoveryCheck must resume paused video after auto-skip');

  // Clean up timers
  win.location.pathname = '/watch';
  winHub.emit('yt-navigate-start', { detail: { url: '/watch?v=done1234567' } });
});

test('shorts-low-view standalone: reconciles stuck scroller at 180ms and catches consecutive prefetched low-view Shorts on history.replaceState', async () => {
  const winHub = createHub();
  const docHub = createHub();
  const scroller = {
    scrollTop: 0,
    clientHeight: 800,
    getBoundingClientRect: () => ({ top: 0, height: 800 }),
    scrollTo(opts) { this.scrollTop = opts.top; },
  };
  const makeSlide = (id, offsetTop) => ({
    id: String(id),
    classList: { contains: () => true },
    getBoundingClientRect: () => ({ top: offsetTop - scroller.scrollTop, height: 800 }),
    querySelector: () => null,
    querySelectorAll: () => [],
  });
  const slides = [makeSlide(0, 0), makeSlide(1, 800), makeSlide(2, 1600)];

  const loadedIndices = [];
  const win = {
    location: { pathname: '/shorts/ChainLow001', href: 'https://www.youtube.com/shorts/ChainLow001' },
    getComputedStyle: () => ({ scrollSnapAlign: 'start', scrollPaddingTop: '0px' }),
    addEventListener: winHub.addEventListener,
    removeEventListener: winHub.removeEventListener,
    setTimeout,
    clearTimeout,
  };
  const shortsEl = {
    index: 0,
    shortsContainer: scroller,
    __data: {
      shortsProcessedSequence: [
        { command: { reelWatchEndpoint: { videoId: 'ChainLow001' } } },
        { command: { reelWatchEndpoint: { videoId: 'ChainLow002' } } },
        { command: { reelWatchEndpoint: { videoId: 'ChainGood03' } } },
      ],
    },
    getActiveReelVideo: (idx) => slides[idx] || null,
    loadVideo(idx) {
      loadedIndices.push(idx);
      this.index = idx;
      // Simulate YouTube updating URL via history.replaceState (no yt-navigate-finish!)
      const vid = this.__data.shortsProcessedSequence[idx]?.command?.reelWatchEndpoint?.videoId;
      if (vid) win.location.pathname = `/shorts/${vid}`;
    },
  };
  const doc = {
    querySelector: (sel) => (sel === 'ytd-shorts' ? shortsEl : null),
    getElementById: () => null,
    addEventListener: docHub.addEventListener,
    removeEventListener: docHub.removeEventListener,
  };
  const shortsMetaCache = new Map([
    ['ChainLow001', { videoId: 'ChainLow001', views: 3, isLive: false, isSubscribed: false }],
    ['ChainLow002', { videoId: 'ChainLow002', views: 12, isLive: false, isSubscribed: false }],
    ['ChainGood03', { videoId: 'ChainGood03', views: 25000, isLive: false, isSubscribed: false }],
  ]);
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, hideLowViewRecs: true, minRecViews: 1000 },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
    shortsMetaCache,
  };

  installDeferredShortsLowView(ctx);

  // Scroller jumped to slide 1 (800), shortsEl.index stayed stuck at 0 initially
  assert.equal(scroller.scrollTop, 800);
  assert.equal(shortsEl.index, 0);

  // Wait for 180ms verify -> reconciles slide 1 via loadVideo(1), URL becomes ChainLow002;
  // Next 450ms verify detects URL changed to ChainLow002 via replaceState and skips to slide 2 -> reconciles to ChainGood03!
  await new Promise((r) => setTimeout(r, 950));
  assert.deepEqual(loadedIndices, [1, 2], 'both stuck slide 1 and chained slide 2 must reconcile cleanly');
  assert.equal(shortsEl.index, 2);
  assert.equal(win.location.pathname, '/shorts/ChainGood03');
  assert.equal(scroller.scrollTop, 1600);

  win.location.pathname = '/';
  winHub.emit('yt-navigate-start', { detail: { url: '/' } });
});

test('shorts-low-view: sequence-index resolves lagging shortsEl.index, prevents stale DOM meta/sub poisoning, and prevents index-0 ping-pong', () => {
  const winHub = createHub();
  const docHub = createHub();
  const jumps = [];

  // 1. Lagging shortsEl.index (still 0 while URL is sequence index 1) -> must skip to index 2, NOT index 1!
  let slide0Sub = true;
  const slide0 = {
    id: '0',
    data: {
      videoDetails: { videoId: 'PrevLow0000', viewCount: '4' },
    },
    querySelectorAll: () => (slide0Sub ? [{ getAttribute: () => '', subscribed: true }] : []),
    querySelector: () => (slide0Sub ? { getAttribute: () => '', subscribed: true } : null),
  };
  const slide1 = {
    id: '1',
    data: { reelWatchEndpoint: { videoId: 'CurLow00001' } },
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  const shortsEl = {
    index: 0,
    cowCarousel: true,
    getShortAtIndex: (idx) => idx >= 0 && idx < 10,
    carouselScrollToIndex(idx, beh) {
      jumps.push({ idx, beh });
      shortsEl.index = idx;
    },
    getActiveReelVideo(idx) {
      if (idx === 0) return slide0;
      if (idx === 1) return slide1;
      return null;
    },
    __data: {
      shortsProcessedSequence: [
        { command: { reelWatchEndpoint: { videoId: 'PrevLow0000' } } },
        { command: { reelWatchEndpoint: { videoId: 'CurLow00001' } } },
        { command: { reelWatchEndpoint: { videoId: 'GoodVid0002' } } },
      ],
    },
  };
  const win = {
    location: { pathname: '/shorts/GoodVid0002', href: 'https://www.youtube.com/shorts/GoodVid0002' },
    addEventListener: winHub.addEventListener,
    removeEventListener: winHub.removeEventListener,
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  const doc = {
    querySelector(sel) {
      if (sel === 'ytd-shorts') return shortsEl;
      if (sel.includes('is-active')) return slide0;
      return null;
    },
    getElementById: () => null,
    addEventListener: docHub.addEventListener,
    removeEventListener: docHub.removeEventListener,
  };
  const shortsMetaCache = new Map();
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, hideLowViewRecs: true, minRecViews: 1000 },
    stats: createStats(),
    natives: { setTimeout: win.setTimeout, clearTimeout: win.clearTimeout },
    shortsMetaCache,
    onShortsMetaParsed(obj, fb) {
      const m = extractShortsPlayerMeta(obj);
      const vid = m?.videoId || fb;
      if (vid && m) shortsMetaCache.set(vid, { ...m, videoId: vid });
    },
  };

  installDeferredShortsLowView(ctx);

  // Stale slide0 (PrevLow0000, 4 views) must NOT poison GoodVid0002 (not yet in cache) into skipping!
  assert.equal(jumps.length, 0, 'stale previous slide data must NOT poison GoodVid0002');
  assert.equal(shortsMetaCache.has('GoodVid0002'), false, 'GoodVid0002 must not inherit PrevLow0000 view count');

  // Now navigate to CurLow00001 (sequence index 1) while shortsEl.index is STILL lagging at 0 AND slide0 is subscribed!
  win.location.pathname = '/shorts/CurLow00001';
  shortsMetaCache.set('CurLow00001', { videoId: 'CurLow00001', views: 5, isLive: false, isSubscribed: false });
  winHub.emit('yt-navigate-finish');
  assert.deepEqual(jumps, [{ idx: 2, beh: 'instant' }], 'must resolve sequence index 1 -> target index 2 and ignore stale subscribed slide 0');

  // 2. Index-0 ping-pong prevention: scroll UP onto unsubscribed index 0 (low-view) -> flips to +1 -> index 1 (low-view) continues to 2 (NOT back to 0!)
  slide0Sub = false;
  winHub.emit('wheel', { deltaY: -120 });
  shortsEl.index = 0;
  win.location.pathname = '/shorts/PrevLow0000';
  shortsMetaCache.set('PrevLow0000', { videoId: 'PrevLow0000', views: 4, isLive: false, isSubscribed: false });
  winHub.emit('yt-navigate-finish');
  assert.deepEqual(jumps[jumps.length - 1], { idx: 1, beh: 'instant' }, 'at index 0 with dir=-1 must flip forward to 1');

  // Typing 'k' in a comment input must NOT flip direction back to -1!
  winHub.emit('keydown', { key: 'k', target: { tagName: 'INPUT' } });
  winHub.emit('keydown', { key: 'k', target: { tagName: 'DIV', isContentEditable: true } });

  // Index 1 is ALSO low-view -> must advance FORWARD to 2, never bounce back to 0!
  win.location.pathname = '/shorts/CurLow00001';
  winHub.emit('yt-navigate-finish');
  assert.deepEqual(jumps[jumps.length - 1], { idx: 2, beh: 'instant' }, 'after index-0 flip, next low-view Short must continue forward to 2');
});

test('shorts-low-view: retries cleanly on 0-height slide & disabled button, catches throwing handleNextButtonClick and falls back to goToNext', () => {
  const winHub = createHub();
  const docHub = createHub();
  const timers = [];
  let btnDisabled = true;
  let btnClicks = 0;
  let goToNextCalls = 0;
  let slideHeight = 0;

  const scroller = {
    scrollTop: 0,
    getBoundingClientRect: () => ({ top: 0, height: 800 }),
    scrollTo() {},
  };
  const slide1 = {
    id: '1',
    getBoundingClientRect: () => ({ top: 0, height: slideHeight }),
    scrollIntoView() { throw new Error('must not scrollIntoView on 0-height slide'); },
  };
  const shortsEl = {
    index: 0,
    shortsContainer: scroller,
    getActiveReelVideo: (idx) => (idx === 1 ? slide1 : null),
    handleNextButtonClick(ev) {
      // Simulate Polymer handler expecting Event arg
      ev.stopPropagation();
    },
    goToNext() {
      goToNextCalls += 1;
    },
  };
  let downBtn = {
    get disabled() { return btnDisabled; },
    getAttribute: () => (btnDisabled ? 'true' : 'false'),
    click() { btnClicks += 1; },
  };
  const win = {
    location: { pathname: '/shorts/ColdLow0001', href: 'https://www.youtube.com/shorts/ColdLow0001' },
    getComputedStyle: () => ({ scrollSnapAlign: 'start', scrollPaddingTop: '0px' }),
    addEventListener: winHub.addEventListener,
    removeEventListener: winHub.removeEventListener,
    setTimeout(fn) {
      timers.push(fn);
      return timers.length;
    },
    clearTimeout() {},
  };
  const doc = {
    querySelector(sel) {
      if (sel === 'ytd-shorts') return shortsEl;
      if (sel === '#navigation-button-down button') return downBtn;
      return null;
    },
    getElementById: () => null,
    addEventListener: docHub.addEventListener,
    removeEventListener: docHub.removeEventListener,
  };
  const stats = createStats();
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, hideLowViewRecs: true, minRecViews: 1000 },
    stats,
    natives: { setTimeout: win.setTimeout, clearTimeout: win.clearTimeout },
    shortsMetaCache: new Map([['ColdLow0001', { videoId: 'ColdLow0001', views: 1, isLive: false, isSubscribed: false }]]),
  };

  installDeferredShortsLowView(ctx);

  // Slide 1 height=0 AND down button disabled -> must NOT claim success or bump stats; schedules retry!
  assert.equal(btnClicks, 0);
  assert.equal(stats.payloadItemsTrimmed, 0);
  assert.equal(timers.length, 1, 'must schedule retry when slide is 0-height and button disabled');

  // Enable down button and run retry -> clicks real button cleanly!
  btnDisabled = false;
  timers.shift()();
  assert.equal(btnClicks, 1);
  assert.equal(stats.payloadItemsTrimmed, 1);

  // Now test throwing handleNextButtonClick fallback to goToNext when button is absent
  downBtn = null;
  win.location.pathname = '/shorts/ThrowLow002';
  ctx.shortsMetaCache.set('ThrowLow002', { videoId: 'ThrowLow002', views: 2, isLive: false, isSubscribed: false });
  assert.doesNotThrow(() => winHub.emit('yt-navigate-finish'));
  assert.equal(goToNextCalls, 1, 'must catch throwing handleNextButtonClick and fall back to goToNext');
});

test('bootstrap-deferred: early yt-navigate-start to /shorts synchronously installs shorts-low-view and captures nav intent', () => {
  const winHub = createHub();
  const docHub = createHub();
  const fakeWin = {
    location: { href: 'https://www.youtube.com/', pathname: '/', origin: 'https://www.youtube.com' },
    document: {
      readyState: 'interactive',
      documentElement: { setAttribute() {}, removeAttribute() {}, style: {} },
      head: { appendChild() {} },
      createElement: () => ({ setAttribute() {} }),
      addEventListener: docHub.addEventListener,
      removeEventListener: docHub.removeEventListener,
      querySelector: () => null,
      getElementById: () => null,
    },
    localStorage: {
      getItem: () => JSON.stringify({ configVersion: 17, enabled: true, cdnPreconnect: false, hideLowViewRecs: true, minRecViews: 1000 }),
      setItem() {},
    },
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    addEventListener: winHub.addEventListener,
    removeEventListener: winHub.removeEventListener,
    dispatchEvent() {},
    fetch: async () => ({ status: 200, async json() { return {}; } }),
  };
  fakeWin.top = fakeWin;

  bootHyperOpt(fakeWin, { skipDeferred: true });
  bootHyperOptDeferred(fakeWin, { eager: false });
  const boot = fakeWin[Symbol.for('ytho.boot.v1')];
  assert.equal(Boolean(boot.ctx.__ythoShortsLowViewHandle), false, 'not installed yet on cold Home');

  // Click Shorts from Home immediately (<3s after boot): yt-navigate-start must synchronously install & process nav!
  winHub.emit('yt-navigate-start', {
    detail: { url: '/shorts/EarlyLow001', endpoint: { reelWatchEndpoint: { videoId: 'EarlyLow001' } } },
  });
  assert.ok(boot.ctx.__ythoShortsLowViewHandle, 'shorts-low-view must install synchronously on yt-navigate-start to /shorts');
});
