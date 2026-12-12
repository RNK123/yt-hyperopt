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
