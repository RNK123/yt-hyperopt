import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createColdLoadPreloader } from '../src/core/page-load-accelerator/cold-preload.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { installTimerScheduler } from '../src/core/timer-scheduler.js';
import { sanitizeConfig, DEFAULT_CONFIG } from '../src/core/config.js';
import { installFlashbangDefender } from '../src/core/flashbang-defender.js';
import { minifyJs } from '../scripts/build/js-minifier.mjs';
import { computeBootDeferredBridge } from '../scripts/build.mjs';
import { runAutoUpdate, installFirefoxXpiAtomic } from '../scripts/auto-update.mjs';

test('cold-preload: preloadWatchPoster does not skip video B when video A poster is in <head>', () => {
  const appended = [];
  const head = {
    children: [
      {
        rel: 'preload',
        as: 'image',
        href: 'https://i.ytimg.com/vi/VID_A/hqdefault.jpg',
        getAttribute(k) {
          if (k === 'rel') return 'preload';
          if (k === 'as') return 'image';
          if (k === 'href') return this.href;
          return null;
        },
      },
    ],
    appendChild(el) {
      this.children.push(el);
      appended.push(el);
    },
  };
  const doc = {
    readyState: 'loading',
    head,
    documentElement: head,
    createElement(tag) {
      return {
        tagName: tag.toUpperCase(),
        rel: '',
        as: '',
        href: '',
        attrs: {},
        setAttribute(k, v) { this.attrs[k] = v; if (k === 'href') this.href = v; },
        getAttribute(k) { return this.attrs[k] ?? (k === 'rel' ? this.rel : k === 'as' ? this.as : k === 'href' ? this.href : null); },
      };
    },
    querySelector() { return null; },
  };
  const win = {
    devicePixelRatio: 1,
    innerWidth: 1000,
    location: { pathname: '/watch', search: '?v=VID_B', origin: 'https://www.youtube.com' },
    navigator: { connection: { saveData: false } },
  };
  const preloader = createColdLoadPreloader({
    win,
    doc,
    config: { enabled: true, cdnPreconnect: true, instantWatchPaint: true },
    stats: { preconnectsInjected: 0 },
    canPreload: () => true,
    injectPreloadLink(url) {
      const link = doc.createElement('link');
      link.rel = 'preload';
      link.as = 'image';
      link.href = url;
      head.appendChild(link);
      return link;
    },
    preloadedUrls: new Set(),
  });

  // VID_A already present -> skipped
  const resA = preloader.preloadWatchPoster({
    videoDetails: {
      videoId: 'VID_A',
      thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/VID_A/hqdefault.jpg', width: 480 }] },
    },
  });
  assert.equal(resA, false);
  assert.equal(appended.length, 0);

  // VID_B MUST NOT be skipped because of VID_A
  const resB = preloader.preloadWatchPoster({
    videoDetails: {
      videoId: 'VID_B',
      thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/VID_B/hqdefault.jpg', width: 480 }] },
    },
  });
  assert.equal(resB, true);
  assert.equal(appended.length, 1);
  assert.ok(appended[0].href.includes('/vi/VID_B/'));

  // Without videoId, generic i.ytimg.com/vi/ match still skips
  const resNoId = preloader.preloadWatchPoster({
    videoDetails: {
      thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/VID_C/hqdefault.jpg', width: 480 }] },
    },
  });
  assert.equal(resNoId, false);
});

test('page-load-accelerator: preserves preKey in updateConfig and avoids duplicate preconnects', () => {
  const links = [];
  const head = {
    children: [],
    appendChild(el) {
      this.children.push(el);
      links.push(el);
    },
    querySelectorAll() { return []; },
  };
  const doc = {
    readyState: 'interactive',
    head,
    documentElement: head,
    createElement(tag) {
      return { tagName: tag.toUpperCase(), rel: '', href: '', crossOrigin: '', remove() {} };
    },
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  const win = {
    location: { pathname: '/watch', origin: 'https://www.youtube.com' },
    navigator: { connection: { saveData: false } },
    addEventListener() {},
    removeEventListener() {},
  };
  const config = { enabled: true, cdnPreconnect: true, instantWatchPaint: false, cleanMenus: false };
  const stats = { preconnectsInjected: 0 };
  const pla = installPageLoadAccelerator({ win, doc, config, stats });
  const initialCount = links.filter((l) => l.rel === 'preconnect').length;
  assert.ok(initialCount >= 1);

  pla.updateConfig(new Set(['cdnPreconnect']));
  const afterCount = links.filter((l) => l.rel === 'preconnect').length;
  assert.equal(afterCount, initialCount);
});

test('timer-scheduler: bucketedIntervals Set isolates bucketed ticks and clears cleanly', () => {
  const nativeIntervals = new Map();
  let nextNativeId = 1;
  let nowMs = 0;
  const win = {
    performance: { now: () => nowMs },
    setInterval(fn, delay) {
      const id = nextNativeId++;
      nativeIntervals.set(id, { fn, delay });
      return id;
    },
    clearInterval(id) {
      nativeIntervals.delete(id);
    },
    setTimeout(fn) { return nextNativeId++; },
    clearTimeout() {},
    addEventListener() {},
    removeEventListener() {},
  };
  const doc = {
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
  };
  const config = { enabled: true, timerScheduler: true, backgroundIntervalFloorMs: 1000 };
  const stats = { bucketedIntervalsActive: 0, backgroundTimersThrottled: 0 };
  const natives = {
    setInterval: win.setInterval,
    clearInterval: win.clearInterval,
    setTimeout: win.setTimeout,
    clearTimeout: win.clearTimeout,
  };
  installTimerScheduler({ win, doc, config, stats, natives });

  let bucketedHits = 0;
  let fastHits = 0;
  const bId = win.setInterval(() => { bucketedHits += 1; }, 1000);
  const fId = win.setInterval(() => { fastHits += 1; }, 100);
  assert.equal(stats.bucketedIntervalsActive, 1);

  // Master ticker runs only bucketed intervals
  nowMs = 1000;
  for (const rec of nativeIntervals.values()) {
    if (rec.delay === 1000) rec.fn();
  }
  assert.equal(bucketedHits, 1);
  assert.equal(fastHits, 0);

  win.clearInterval(bId);
  assert.equal(stats.bucketedIntervalsActive, 0);
  win.clearInterval(fId);
});

test('config: sanitizeConfig returns fresh defaults and deduplicates valid categories', () => {
  const a = sanitizeConfig(null);
  const b = sanitizeConfig(undefined);
  assert.notEqual(a.sponsorBlockCategories, b.sponsorBlockCategories);
  assert.deepEqual(a.sponsorBlockCategories, DEFAULT_CONFIG.sponsorBlockCategories);

  const filtered = sanitizeConfig({ sponsorBlockCategories: ['sponsor', 'sponsor', 'invalid', 'intro'] });
  assert.deepEqual(filtered.sponsorBlockCategories, ['sponsor', 'intro']);
});

test('js-minifier: preserves side effects after expression-body arrows and strips trailing parens comma', () => {
  const wrapped = minifyJs('(function(){const a=[()=>1,sideEffect()];return a;})();');
  assert.ok(wrapped.includes('sideEffect()'), `expected sideEffect() to survive: ${wrapped}`);

  const stripped = minifyJs('foo(a,b,);');
  assert.equal(stripped, 'foo(a,b);');
});

test('build: computeBootDeferredBridge succeeds cleanly', () => {
  const bridge = computeBootDeferredBridge();
  assert.ok(Array.isArray(bridge));
});

test('auto-update: rejects cross-origin download URL and cleans up temp file on error', async () => {
  const fakeFetch = async (url) => {
    if (url.endsWith('update-meta.json')) {
      return {
        ok: true,
        async json() {
          return {
            version: '9.9.9',
            firefox: { url: 'https://evil.example/malicious.xpi', sha256: '' },
          };
        },
      };
    }
    throw new Error('Unexpected fetch: ' + url);
  };
  await assert.rejects(
    () =>
      runAutoUpdate({
        metaUrl: 'https://updates.example/update-meta.json',
        browser: 'firefox',
        firefoxProfiles: [os.tmpdir()],
        fetchImpl: fakeFetch,
      }),
    /Refused cross-origin download URL/
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytho-xpi-test-'));
  try {
    // Passing invalid xpiBuffer (undefined) causes writeFileSync to throw; no .tmp-* should remain
    assert.throws(() => installFirefoxXpiAtomic(tmpDir, undefined, 'test@example'));
    const extDir = path.join(tmpDir, 'extensions');
    const leftover = fs.existsSync(extDir) ? fs.readdirSync(extDir).filter((n) => n.includes('.tmp-')) : [];
    assert.deepEqual(leftover, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('read-telemetry: enforces MAX_SNAPPY_UNCOMPRESSED and bounds checks before Buffer.allocUnsafe', () => {
  const src = fs.readFileSync(new URL('../scripts/read-telemetry.mjs', import.meta.url), 'utf8');
  assert.ok(src.includes('MAX_SNAPPY_UNCOMPRESSED'));
  assert.ok(src.includes('Snappy literal out of bounds'));
  assert.ok(src.includes('Snappy copy out of bounds'));
  const guardIdx = src.indexOf('MAX_SNAPPY_UNCOMPRESSED');
  const allocIdx = src.indexOf('Buffer.allocUnsafe(targetLen)');
  assert.ok(guardIdx > 0 && allocIdx > guardIdx);
});

test('flashbang-defender: skips retry timers when document is hidden', () => {
  let scheduledTimeouts = 0;
  let scheduledRafs = 0;
  const doc = {
    hidden: true,
    documentElement: { setAttribute() {}, removeAttribute() {}, style: { setProperty() {} } },
    head: { appendChild() {} },
    body: { appendChild() {} },
    createElement() { return { style: { setProperty() {} }, setAttribute() {}, addEventListener() {}, appendChild() {} }; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    removeEventListener() {},
  };
  const win = {
    location: { pathname: '/watch', search: '?v=abc' },
    setTimeout() { scheduledTimeouts += 1; return 1; },
    clearTimeout() {},
    requestAnimationFrame() { scheduledRafs += 1; return 1; },
    cancelAnimationFrame() {},
    addEventListener() {},
    removeEventListener() {},
  };
  const handle = installFlashbangDefender({
    win,
    doc,
    config: { enabled: true, flashbangDefender: true, flashbangBrightness: 60, flashbangContrast: 100 },
    stats: {},
  });
  assert.equal(scheduledTimeouts, 0);
  assert.equal(scheduledRafs, 0);
  handle?.destroy?.();
});
