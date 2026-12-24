import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { CURRENT_CONFIG_VERSION, DEFAULT_CONFIG, migrateConfig } from '../src/core/config.js';
import { buildExperimentFlags, buildPlayerFlagOverrideMap } from '../src/core/ytcfg-patcher/flags.js';
import { createStats } from '../src/core/stats.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.resolve(__dirname, '../src/popup/schema.js');

function loadPopupToggleKeys() {
  const src = fs.readFileSync(SCHEMA_PATH, 'utf8');
  const sandbox = vm.createContext({});
  vm.runInContext(
    `${src}\nthis.__keys = [...ESSENTIAL_ITEMS.map((i) => i[0]), ...ADVANCED_GROUPS.flatMap((g) => g[3].map((i) => i[0]))];`,
    sandbox
  );
  return sandbox.__keys;
}

test('v17 defaults: confirmed-click launch, zero speculative prefetching, zero UI cheats, and strict low-RAM caps', () => {
  assert.equal(CURRENT_CONFIG_VERSION, 17);
  assert.equal(DEFAULT_CONFIG.warpWatchPrefetch, true);
  assert.equal(DEFAULT_CONFIG.warpBrowsePrefetch, true);
  assert.equal(DEFAULT_CONFIG.predictiveWatchUi, false);
  assert.equal(DEFAULT_CONFIG.maxInlinePreviewPlayers, 0);
  assert.equal(DEFAULT_CONFIG.keepPastBufferSeconds, 15);
  assert.equal(DEFAULT_CONFIG.elementPoolCap, 16);
  assert.equal(DEFAULT_CONFIG.imageOffloadMarginPx, 1200);
  assert.equal(DEFAULT_CONFIG.maxLiveChatMessages, 80);
  assert.equal(DEFAULT_CONFIG.maxInitialSidebarItems, 10);
  assert.equal(DEFAULT_CONFIG.domNodeResetThreshold, 38000);
  assert.equal(DEFAULT_CONFIG.jsHeapResetMB, 850);
  assert.equal(DEFAULT_CONFIG.spaNavResetThreshold, 55);

  // Legacy v16 storage upgrades confirmed-click flags back to true while keeping predictiveWatchUi=false and low-RAM caps
  const migratedFromV16 = migrateConfig({ configVersion: 16, warpWatchPrefetch: false, warpBrowsePrefetch: false, predictiveWatchUi: true });
  assert.equal(migratedFromV16.configVersion, 17);
  assert.equal(migratedFromV16.warpWatchPrefetch, true);
  assert.equal(migratedFromV16.warpBrowsePrefetch, true);
  assert.equal(migratedFromV16.predictiveWatchUi, false);

  // Popup exposes 21 genuine feature toggles (5 essential + 16 advanced) without fake predictiveWatchUi
  const popupKeys = loadPopupToggleKeys();
  assert.equal(popupKeys.length, 21);
  assert.equal(popupKeys.includes('predictiveWatchUi'), false);
  assert.equal(popupKeys.includes('disableAutoTranslateTitles'), true);
  assert.equal(popupKeys.includes('hideLowViewRecs'), true);
  assert.equal(popupKeys.includes('warpWatchPrefetch'), true);
  assert.equal(popupKeys.includes('warpBrowsePrefetch'), true);

  // Experiment & player flags bound YouTube's internal prefetch coordinator (2 for Shorts in-sequence), zero inline preview players, and cap past readbehind bloat
  const flags = buildExperimentFlags({ ...DEFAULT_CONFIG });
  const playerFlags = buildPlayerFlagOverrideMap({ ...DEFAULT_CONFIG });
  assert.equal(flags.prefetch_coordinator_max_inflight_requests, 2);
  assert.equal(flags.web_concurrent_inline_playback_max_players, 0);
  assert.equal(flags.web_logging_max_batch, 25);
  assert.equal(playerFlags.get('html5_min_readbehind_secs'), '10');
  assert.equal(playerFlags.get('html5_min_readbehind_cap_secs'), '15');
  assert.equal(playerFlags.get('web_prefetch_preload_video'), undefined);
  assert.equal(playerFlags.get('html5_preload_ads'), 'false');
});

test('v17 runtime: DEFAULT_CONFIG triggers 0 speculative prefetches (hover/focus/touch/autoplay/sequence), 0 fake DOM overlays, and aborts cancelled pointerdown', async () => {
  const winListeners = new Map();
  const docListeners = new Map();
  const netCalls = [];
  const domAttrs = new Map();

  const win = {
    navigator: { userAgent: 'Mozilla/5.0 Chrome/135.0', connection: { saveData: false } },
    location: { href: 'https://www.youtube.com/watch?v=activeVid01', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=activeVid01' },
    ytcfg: {
      data_: {
        EXPERIMENT_FLAGS: { web_streaming_watch: true },
        INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.2026' } },
        INNERTUBE_API_KEY: 'KEY_V17',
        LOGGED_IN: false,
      },
    },
    Response,
    ReadableStream,
    AbortController,
    TextDecoder,
    TextEncoder,
    queueMicrotask,
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    documentElement: {
      setAttribute(k, v) { domAttrs.set(k, v); },
      removeAttribute(k) { domAttrs.delete(k); },
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(t, fn) {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
  };

  installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      fetch: async (url, init) => {
        netCalls.push({ url: String(url), signal: init?.signal || null });
        return new Response(JSON.stringify({ entries: [{ command: { reelWatchEndpoint: { videoId: 'shortSeq001' } } }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      setTimeout,
      clearTimeout,
    },
  });

  const watchAnchor = {
    href: 'https://www.youtube.com/watch?v=nextVid0002',
    target: '',
    hasAttribute: () => false,
    closest(sel) {
      return sel.includes('a[href]') ? watchAnchor : null;
    },
  };
  const browseAnchor = {
    href: 'https://www.youtube.com/@SomeChannel',
    target: '',
    hasAttribute: () => false,
    closest(sel) {
      return sel.includes('a[href]') ? browseAnchor : null;
    },
  };

  // Speculative gestures (hover, focus, touch, playing, near-end timeupdate) must trigger 0 requests
  for (const fn of docListeners.get('pointerover') || []) fn({ pointerType: 'mouse', target: watchAnchor });
  for (const fn of docListeners.get('pointerover') || []) fn({ pointerType: 'mouse', target: browseAnchor });
  for (const fn of docListeners.get('focusin') || []) fn({ target: watchAnchor });
  for (const fn of docListeners.get('touchstart') || []) fn({ target: watchAnchor });
  for (const fn of docListeners.get('playing') || []) fn({ target: { tagName: 'VIDEO', closest: () => null } });
  for (const fn of docListeners.get('timeupdate') || []) {
    fn({ target: { tagName: 'VIDEO', duration: 120, currentTime: 112, paused: false, seeking: false } });
  }
  await new Promise((r) => setTimeout(r, 90));

  assert.equal(netCalls.length, 0, 'Speculative hover/focus/touch/playing/near-end must trigger 0 network requests');
  assert.equal(domAttrs.size, 0, 'Must never set fake optimistic UI attributes');

  // Confirmed pointerdown initiates immediate click-launch, and pointercancel aborts it cleanly
  for (const fn of docListeners.get('pointerdown') || []) fn({ button: 0, target: watchAnchor });
  assert.equal(netCalls.length, 1, 'Confirmed pointerdown launches target video fetch immediately');
  assert.equal(
    netCalls[0].url.includes('/youtubei/v1/get_watch') ||
      netCalls[0].url.includes('/youtubei/v1/player') ||
      netCalls[0].url.includes('/youtubei/v1/next'),
    true
  );
  for (const fn of docListeners.get('pointercancel') || []) fn({});
  assert.equal(netCalls[0].signal?.aborted, true, 'pointercancel must immediately abort unclaimed click-launch fetch');

  // Real reel_watch_sequence request returns genuine upstream JSON (never fake "{}") and triggers 0 background sequence prefetches
  const beforeSeq = netCalls.length;
  win.location.pathname = '/shorts/shortCurr01';
  win.location.href = 'https://www.youtube.com/shorts/shortCurr01';
  const seqRes = await win.fetch('https://www.youtube.com/youtubei/v1/reel/reel_watch_sequence?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({ sequenceParams: 'SEQ_1' }),
  });
  const seqJson = await seqRes.json();
  assert.equal(seqJson.entries.length, 1, 'reel_watch_sequence must return real sequence entries, never fake "{}"');
  assert.equal(netCalls.length, beforeSeq + 1, 'reel_watch_sequence must not trigger background upcoming Shorts prefetches');
});

test('v16 memory-reclaimer: caps ResourceTiming buffer at 40, stops inline preview video, and releases hydrated ytInitialData after load', () => {
  const winListeners = new Map();
  const docListeners = new Map();
  const timeouts = [];
  let resourceBufferCap = null;
  let inlinePaused = 0;
  let inlineLoaded = 0;

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=memVid00001', pathname: '/watch' },
    ytInitialData: { contents: { hugeTree: true } },
    ytInitialPlayerResponse: { hugePlayer: true },
    performance: {
      setResourceTimingBufferSize(n) { resourceBufferCap = n; },
      getEntriesByType: () => [],
      clearResourceTimings() {},
    },
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
  };
  const doc = {
    readyState: 'interactive',
    hidden: false,
    querySelector: (sel) => (sel.includes('ytd-watch-metadata') ? {} : null),
    querySelectorAll: () => [],
    addEventListener(t, fn) {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
  };

  installMemoryReclaimer({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: (fn, ms) => {
        timeouts.push({ fn, ms });
        return timeouts.length;
      },
      clearTimeout: () => {},
    },
  });

  assert.equal(resourceBufferCap, 40, 'Must cap browser ResourceTiming buffer at 40 entries');

  // Inline preview video is immediately stopped when maxInlinePreviewPlayers === 0
  const previewVideo = {
    tagName: 'VIDEO',
    src: 'blob:https://www.youtube.com/preview-1',
    closest: (sel) => (sel.includes('#inline-preview-player') ? {} : null),
    pause() { inlinePaused += 1; },
    removeAttribute(attr) { if (attr === 'src') this.src = ''; },
    load() { inlineLoaded += 1; },
  };
  for (const fn of docListeners.get('playing') || []) fn({ target: previewVideo });
  assert.equal(inlinePaused, 1);
  assert.equal(previewVideo.src, '');
  assert.equal(inlineLoaded, 1);

  // Hydrated ytInitialData & ytInitialPlayerResponse are released 2500ms after window load
  doc.readyState = 'complete';
  for (const fn of winListeners.get('load') || []) fn();
  const bootReleaseTimer = timeouts.find((t) => t.ms === 2500);
  assert.ok(bootReleaseTimer, 'Expected 2500ms post-load release timer for ytInitialData');
  bootReleaseTimer.fn();
  const idleFallback = timeouts[timeouts.length - 1];
  if (idleFallback && idleFallback !== bootReleaseTimer) idleFallback.fn();
  assert.equal(win.ytInitialData, null);
  assert.equal(win.ytInitialPlayerResponse, null);
});
