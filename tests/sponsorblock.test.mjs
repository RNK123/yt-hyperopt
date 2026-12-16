import test from 'node:test';
import assert from 'node:assert/strict';
import { computeHashPrefix, findActiveSegment, installSponsorBlock } from '../src/core/sponsorblock.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

test('sponsorblock computes 4-char sha256 prefix, skips active segment, and supports undo', async () => {
  const prefix = await computeHashPrefix('dQw4w9WgXcQ', globalThis.crypto.subtle);
  assert.equal(prefix.length, 4);
  assert.match(prefix, /^[0-9a-f]{4}$/);

  const segs = [
    { UUID: 'u1', category: 'sponsor', actionType: 'skip', segment: [10, 25] },
  ];
  assert.equal(findActiveSegment(segs, 12, new Set())?.UUID, 'u1');
  assert.equal(findActiveSegment(segs, 12, new Set(['u1'])), null);

  const listeners = new Map();
  const video = {
    currentTime: 12,
    duration: 120,
    paused: false,
    playbackRate: 1,
    addEventListener: (t, fn) => listeners.set(t, fn),
  };

  const appended = [];
  const doc = {
    getElementById: () => null,
    querySelector: (sel) => {
      if (sel === 'video.html5-main-video') return video;
      if (sel === '.ytp-progress-list') return { appendChild: (el) => appended.push(el) };
      if (sel === '.html5-video-player') return { appendChild: (el) => appended.push(el) };
      return null;
    },
    createElement: (tag) => ({
      tagName: tag.toUpperCase(),
      style: {},
      children: [],
      appendChild(c) { this.children.push(c); },
      addEventListener() {},
    }),
  };

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', pathname: '/watch' },
    crypto: globalThis.crypto,
    addEventListener: () => {},
  };

  const natives = {
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => [{ videoID: 'dQw4w9WgXcQ', segments: segs }],
    }),
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };

  const stats = createStats();
  installSponsorBlock({ win, doc, config: { ...DEFAULT_CONFIG }, stats, natives });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(video.currentTime, 25);
  assert.equal(stats.sponsorsSkipped, 1);
  assert.equal(stats.sponsorSecondsSaved, 15);
  assert.ok(appended.length >= 1);

  // Keyframe-snap anti-loop: seeking event while still near segment does NOT double-skip
  listeners.get('seeking')?.();
  assert.equal(stats.sponsorsSkipped, 1);

  // Rewinding well before segment start re-arms auto-skip
  video.currentTime = 2;
  listeners.get('timeupdate')?.();
  video.currentTime = 12;
  listeners.get('timeupdate')?.();
  assert.equal(stats.sponsorsSkipped, 2);
});

test('sponsorblock defers cold lookup until DOMContentLoaded and rejects speculative prefetch for non-active videos', async () => {
  const listeners = new Map();
  let fetchCount = 0;
  const doc = {
    readyState: 'loading',
    addEventListener: (ev, fn) => listeners.set(ev, fn),
    removeEventListener: (ev) => listeners.delete(ev),
    querySelector: () => null,
  };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=sbCold00001', pathname: '/watch', search: '?v=sbCold00001' },
    crypto: globalThis.crypto,
    addEventListener: () => {},
  };
  const config = { enabled: true, sponsorBlock: true, sponsorBlockCategories: ['sponsor'] };
  const stats = createStats();
  const natives = {
    setTimeout,
    clearTimeout,
    fetch: async () => {
      fetchCount += 1;
      return { ok: false, status: 404 };
    },
  };
  const sb = installSponsorBlock({ win, doc, config, stats, natives });

  // Cold load while readyState === 'loading' should NOT fetch yet
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetchCount, 0);

  // Speculative prefetch for a non-active video is strictly ignored
  sb.prefetchForVideo('sbPrefetch1');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetchCount, 0);

  // Firing DOMContentLoaded unblocks lookup for the active video only
  doc.readyState = 'interactive';
  listeners.get('DOMContentLoaded')?.();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetchCount, 1);

  // Calling prefetchForVideo for the active video deduplicates cleanly
  sb.prefetchForVideo('sbCold00001');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetchCount, 1);
});

test('sponsorblock precisionTimer skips active segment without ReferenceError when not ad-showing', async () => {
  const listeners = new Map();
  const player = {
    isConnected: true,
    classList: { contains: () => false },
    appendChild: () => {},
  };
  const video = {
    currentTime: 9.95,
    duration: 120,
    paused: false,
    playbackRate: 1,
    addEventListener: (t, fn) => listeners.set(t, fn),
    removeEventListener: () => {},
  };
  const doc = {
    getElementById: () => null,
    querySelector: (sel) => {
      if (sel === '#movie_player') return player;
      if (sel === '#movie_player video.html5-main-video') return video;
      return null;
    },
    createElement: () => ({ style: {}, appendChild() {}, addEventListener() {} }),
  };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=precSkip01', pathname: '/watch' },
    crypto: globalThis.crypto,
    addEventListener: () => {},
  };
  const stats = createStats();
  installSponsorBlock({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats,
    natives: {
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => [{
          videoID: 'precSkip01',
          segments: [{ UUID: 'u-prec', category: 'sponsor', actionType: 'skip', segment: [10, 20] }],
        }],
      }),
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    },
  });

  await new Promise((r) => setTimeout(r, 15));
  video.currentTime = 10.1;
  await new Promise((r) => setTimeout(r, 105));
  assert.equal(video.currentTime, 20);
  assert.equal(stats.sponsorsSkipped, 1);
});

test('sponsorblock renders markers into full-width .ytp-progress-bar (not per-chapter .ytp-progress-list), layers shorter segments on top, and clamps right edge', async () => {
  const barAppends = [];
  const chapterListAppends = [];
  let currentBar = null;

  const progressBar = {
    appendChild(el) {
      el.isConnected = true;
      el.parentElement = progressBar;
      el.remove = () => { el.isConnected = false; if (currentBar === el) currentBar = null; };
      currentBar = el;
      barAppends.push(el);
    },
  };
  const firstChapterList = {
    appendChild(el) { chapterListAppends.push(el); },
  };
  const player = {
    isConnected: true,
    classList: { contains: () => false },
    getVideoData: () => ({ video_id: 'chapVid0001' }),
    querySelector: (sel) => {
      if (sel === '.ytp-progress-bar') return progressBar;
      if (sel === '.ytp-progress-list') return firstChapterList;
      return null;
    },
  };
  const video = {
    isConnected: true,
    readyState: 0, // paused/unstarted video should still render markers!
    paused: true,
    duration: 1000,
    currentTime: 0,
    playbackRate: 1,
    addEventListener() {},
    removeEventListener() {},
  };
  const doc = {
    getElementById: (id) => (id === 'yt-hyperopt-sb-bar' ? currentBar : null),
    querySelector: (sel) => {
      if (sel === '#movie_player') return player;
      if (sel === '#movie_player video.html5-main-video') return video;
      return null;
    },
    createElement: (tag) => ({
      tagName: tag.toUpperCase(),
      style: {},
      children: [],
      appendChild(c) { this.children.push(c); },
      addEventListener() {},
    }),
  };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=chapVid0001', pathname: '/watch' },
    crypto: globalThis.crypto,
    addEventListener: () => {},
  };

  installSponsorBlock({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => [{
          videoID: 'chapVid0001',
          segments: [
            { UUID: 'short-inside', category: 'selfpromo', actionType: 'skip', segment: [120, 140] },
            { UUID: 'long-outer', category: 'sponsor', actionType: 'skip', segment: [100, 300] },
            { UUID: 'edge-outro', category: 'outro', actionType: 'skip', segment: [1005, 1020] },
          ],
        }],
      }),
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    },
  });

  await new Promise((r) => setTimeout(r, 25));
  assert.equal(barAppends.length, 1, 'Must render into full-width .ytp-progress-bar');
  assert.equal(chapterListAppends.length, 0, 'Must NOT render into per-chapter .ytp-progress-list when .ytp-progress-bar exists');
  assert.match(currentBar.style.cssText, /z-index:40/);
  assert.equal(currentBar.children.length, 3);
  // Longest segment rendered first (underneath), shorter overlapping segment rendered after (on top)
  assert.match(currentBar.children[0].style.cssText, /#00d400/);
  assert.match(currentBar.children[1].style.cssText, /#ffff00/);
  // End-of-video segment clamped within 0..100% (left: 99.700%, width: 0.300%)
  assert.match(currentBar.children[2].style.cssText, /left:99\.700%;width:0\.300%;min-width:2px/);
});

test('sponsorblock hides markers during ad-showing and restores after ad ends or bar detachment', async () => {
  const listeners = new Map();
  let adActive = true;
  let currentBar = null;
  let appendCount = 0;

  const progressBar = {
    appendChild(el) {
      appendCount += 1;
      el.isConnected = true;
      el.parentElement = progressBar;
      el.remove = () => { el.isConnected = false; if (currentBar === el) currentBar = null; };
      currentBar = el;
    },
  };
  const player = {
    isConnected: true,
    classList: { contains: (cls) => cls === 'ad-showing' && adActive },
    getVideoData: () => ({ video_id: 'adRestore01' }),
    querySelector: (sel) => (sel === '.ytp-progress-bar' ? progressBar : null),
  };
  const video = {
    isConnected: true,
    readyState: 4,
    paused: false,
    duration: 15, // ad duration
    currentTime: 2,
    playbackRate: 1,
    addEventListener: (t, fn) => listeners.set(t, fn),
    removeEventListener: () => {},
  };
  const doc = {
    getElementById: (id) => (id === 'yt-hyperopt-sb-bar' ? currentBar : null),
    querySelector: (sel) => {
      if (sel === '#movie_player') return player;
      if (sel === '#movie_player video.html5-main-video') return video;
      return null;
    },
    createElement: (tag) => ({
      tagName: tag.toUpperCase(),
      style: {},
      children: [],
      appendChild(c) { this.children.push(c); },
      addEventListener() {},
    }),
  };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=adRestore01', pathname: '/watch' },
    crypto: globalThis.crypto,
    addEventListener: () => {},
  };

  installSponsorBlock({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => [{
          videoID: 'adRestore01',
          segments: [{ UUID: 'u-ad', category: 'sponsor', actionType: 'skip', segment: [100, 120] }],
        }],
      }),
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    },
  });

  await new Promise((r) => setTimeout(r, 25));
  assert.equal(currentBar, null, 'Must not render markers while ad-showing is active');

  // Ad ends, real video duration arrives
  adActive = false;
  video.duration = 600;
  listeners.get('durationchange')?.();
  assert.ok(currentBar && currentBar.isConnected, 'Markers must render once ad ends');
  const countAfterRender = appendCount;

  // Mid-roll ad starts -> durationchange hides bar
  adActive = true;
  video.duration = 15;
  video.currentTime = 0;
  listeners.get('durationchange')?.();
  assert.equal(currentBar, null, 'Mid-roll ad must hide marker bar');

  // Mid-roll ad ends -> timeupdate restores bar automatically
  adActive = false;
  video.duration = 600;
  video.currentTime = 10;
  listeners.get('timeupdate')?.();
  assert.ok(currentBar && currentBar.isConnected, 'Markers must restore after mid-roll ad ends');
  assert.equal(appendCount, countAfterRender + 1);

  // If YouTube detaches the bar -> next timeupdate restores it
  currentBar.isConnected = false;
  video.currentTime = 11;
  listeners.get('timeupdate')?.();
  assert.ok(currentBar && currentBar.isConnected, 'Detached marker bar must be restored on timeupdate');
  assert.equal(appendCount, countAfterRender + 2);
});
