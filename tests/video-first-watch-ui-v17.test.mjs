import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { createIdleSchedulerBoost } from '../src/core/watch-turbo/idle-scheduler.js';
import { installDeferredWatchUi } from '../src/core/polymer-optimizer/watch-ui.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { createPageLoadWarmups } from '../src/core/page-load-accelerator/warmups.js';

test('v17 video-first scheduling: watch UI jobs yield while video is loading, then flush immediately on markNavPlaying(true)', () => {
  const microtasks = [];
  const rafQueue = [];
  const timers = [];
  let clearPriorityThresholdCalls = 0;
  let videoReadyCallbacks = 0;

  const win = {
    location: { pathname: '/watch' },
    queueMicrotask(fn) {
      microtasks.push(fn);
    },
    requestAnimationFrame(fn) {
      rafQueue.push(fn);
      return rafQueue.length;
    },
    yt: {
      scheduler: {
        instance: {
          addJob(fn) {
            fn();
            return 1;
          },
          clearPriorityThreshold() {
            clearPriorityThresholdCalls += 1;
          },
        },
      },
    },
    addEventListener() {},
  };
  const doc = {
    querySelector: () => ({ readyState: 1, paused: false, currentTime: 0 }),
  };

  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      setTimeout(fn, ms) {
        const id = timers.length + 1;
        timers.push({ id, fn, ms, cleared: false });
        return id;
      },
      clearTimeout(id) {
        const t = timers.find((x) => x.id === id);
        if (t) t.cleared = true;
      },
    },
    onWatchVideoReady() {
      videoReadyCallbacks += 1;
    },
  };

  const boost = createIdleSchedulerBoost(ctx);
  boost.wrapYt();
  boost.markNavStart();

  assert.equal(boost.isVideoLoading(), true);

  let uiJobRan = 0;
  let routeJobRan = 0;

  // Surrounding watch UI job must yield while video is loading
  boost.runWithWatchUiUpdate(() => {
    win.yt.scheduler.instance.addJob(() => {
      uiJobRan += 1;
    }, 2, 0);
  });
  assert.equal(microtasks.length, 0, 'watch UI job must NOT run ahead of video startup via microtask');
  assert.equal(uiJobRan, 0);

  // Critical page-manager routing job still promotes immediately
  boost.runWithWatchPageDataUpdate(() => {
    win.yt.scheduler.instance.addJob(() => {
      routeJobRan += 1;
    }, 2, 0);
  });
  assert.equal(microtasks.length, 1, 'critical page-manager routing must still promote via microtask');
  microtasks.shift()();
  assert.equal(routeJobRan, 1);
  assert.equal(uiJobRan, 0);

  // Once <video> reaches loadeddata/playing, scheduler clears priority threshold and flushes parked UI on next rAF
  boost.markNavPlaying(true);
  assert.equal(clearPriorityThresholdCalls, 1);
  assert.equal(videoReadyCallbacks, 1);
  assert.equal(boost.isVideoLoading(), false);
  assert.equal(rafQueue.length, 1);
  rafQueue.shift()();
  assert.equal(uiJobRan, 1, 'parked watch UI job must flush immediately once video playback starts');
});

test('v17 video-first scheduling: 450ms safety cap flushes parked watch UI even if video remains paused/age-gated', () => {
  const timers = [];
  const win = {
    location: { pathname: '/watch' },
    queueMicrotask() {},
    requestAnimationFrame() {
      return 1;
    },
    yt: {
      scheduler: {
        instance: {
          addJob(fn) {
            fn();
            return 1;
          },
        },
      },
    },
    addEventListener() {},
  };
  const ctx = {
    win,
    doc: { querySelector: () => ({ readyState: 0, paused: true, currentTime: 0 }) },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      setTimeout(fn, ms) {
        const id = timers.length + 1;
        timers.push({ id, fn, ms, cleared: false });
        return id;
      },
      clearTimeout(id) {
        const t = timers.find((x) => x.id === id);
        if (t) t.cleared = true;
      },
    },
  };

  const boost = createIdleSchedulerBoost(ctx);
  boost.wrapYt();
  boost.markNavStart();

  let uiJobRan = 0;
  boost.runWithWatchUiUpdate(() => {
    win.yt.scheduler.instance.addJob(() => {
      uiJobRan += 1;
    }, 1, 0);
  });
  assert.equal(uiJobRan, 0);

  const guardTimer = timers.find((t) => t.ms === 450 && !t.cleared);
  assert.ok(guardTimer, 'expected 450ms video-guard safety timer for parked watch UI');
  guardTimer.fn();
  assert.equal(uiJobRan, 1, '450ms safety cap flushes parked watch UI directly');
});

test('v17 watch-ui: isolates player primary at priority 4 while keeping secondary/metadata at priority 3 until video is ready', () => {
  let videoLoading = true;
  let heroPaintedCalls = 0;
  const defs = new Map();
  const ce = {
    define(name, ctor) {
      defs.set(name, ctor);
    },
    get(name) {
      return defs.get(name);
    },
  };

  const ctx = {
    win: { location: { pathname: '/watch' }, customElements: ce, addEventListener() {} },
    doc: { hidden: false, readyState: 'loading', addEventListener() {} },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
    isVideoLoading: () => videoLoading,
    runWithWatchUiUpdate: (fn) => fn(),
    runWithWatchPageDataUpdate: (fn) => fn(),
    onWatchHeroUiPainted: () => {
      heroPaintedCalls += 1;
    },
  };

  installDeferredWatchUi(ctx);

  function Flexy() {
    this.stampDom = {
      primary: { id: 'primary', renderPriority: 2 },
      watchMetadata: { id: 'watch-metadata', renderPriority: 1 },
      secondary: { id: 'secondary', renderPriority: 1 },
      related: { id: 'related', renderPriority: 2 },
    };
  }
  Flexy.prototype = {
    rendererStamperApplyChangeRecord_(prop) {
      return this.stampDom[prop]?.renderPriority;
    },
  };
  ce.define('ytd-watch-flexy', Flexy);

  const el = new Flexy();
  const prioPrimary = el.rendererStamperApplyChangeRecord_('primary', 'primary', { path: 'primary', value: {} });
  const prioMeta = el.rendererStamperApplyChangeRecord_('watchMetadata', 'watch-metadata', { path: 'watchMetadata', value: {} });
  const prioSec = el.rendererStamperApplyChangeRecord_('secondary', 'secondary', { path: 'secondary', value: {} });
  const prioRel = el.rendererStamperApplyChangeRecord_('related', 'related', { path: 'related', value: {} });

  assert.equal(prioPrimary, 4, 'primary container stays at priority 4');
  assert.equal(prioMeta, 3, 'watchMetadata yields at priority 3 while video is loading');
  assert.equal(prioSec, 3, 'secondary yields at priority 3 while video is loading');
  assert.equal(prioRel, 3, 'related yields at priority 3 while video is loading');

  // Hero painted callback stays deferred while video is loading, then fires when video becomes ready
  assert.equal(heroPaintedCalls, 0, 'offscreen ytd-app chrome must not wake before video starts');

  videoLoading = false;
  ctx.onWatchVideoReady();
  assert.equal(heroPaintedCalls, 1, 'deferred watch hero callback flushes as soon as video is ready');

  // After video is ready, watch UI templates promote to priority 4
  assert.equal(el.rendererStamperApplyChangeRecord_('watchMetadata', 'watch-metadata', { path: 'watchMetadata', value: {} }), 4);
  assert.equal(el.rendererStamperApplyChangeRecord_('secondary', 'secondary', { path: 'secondary', value: {} }), 4);
});

test('v17 Home -> Watch SPA: isVideoLoading returns true before <video> mounts when watch nav is active', () => {
  const ctx = {
    win: { location: { pathname: '/' }, addEventListener() {} },
    doc: { querySelector: () => null },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
    isWatchNavActive: () => true,
  };
  const boost = createIdleSchedulerBoost(ctx);
  boost.markNavStart();
  assert.equal(boost.isVideoLoading(), true);
  boost.markNavPlaying(true);
  assert.equal(boost.isVideoLoading(), false);
});

test('v17 Firefox split-watch runs on get_watch even when warpWatchPrefetch is disabled', async () => {
  const calls = [];
  const win = {
    navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0', connection: { saveData: false } },
    location: { href: 'https://www.youtube.com/watch?v=ffVid000001', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=ffVid000001' },
    ytcfg: {
      data_: {
        EXPERIMENT_FLAGS: { web_streaming_watch: true },
        INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.2026' } },
        INNERTUBE_API_KEY: 'FF_KEY',
        LOGGED_IN: false,
      },
    },
    Response,
    ReadableStream,
    AbortController,
    TextDecoder,
    TextEncoder,
    queueMicrotask,
    addEventListener() {},
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };

  installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, warpWatchPrefetch: false },
    stats: createStats(),
    natives: {
      fetch: async (url) => {
        const u = String(url);
        calls.push(u);
        if (u.includes('/youtubei/v1/player')) {
          return new Response(JSON.stringify({ videoDetails: { videoId: 'ffVid000001' } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ contents: { twoColumnWatchNextResults: {} } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      setTimeout,
      clearTimeout,
    },
  });

  const res = await win.fetch('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({
      context: { client: { clientName: 'WEB' } },
      playerRequest: { videoId: 'ffVid000001' },
      watchNextRequest: { videoId: 'ffVid000001' },
    }),
  });
  const text = await res.text();
  assert.equal(res.status, 200);
  assert.equal(text.includes('ffVid000001'), true);
  assert.equal(calls.some((u) => u.includes('/youtubei/v1/player?')), true, 'Firefox must split get_watch into /player');
  assert.equal(calls.some((u) => u.includes('/youtubei/v1/next?')), true, 'Firefox must split get_watch into /next');
});

test('v17 pre-DCL googlevideo preconnect warms both video and audio CDN origins (max 2)', () => {
  const preconnected = [];
  const ctx = {
    win: {
      location: { origin: 'https://www.youtube.com', pathname: '/watch' },
      navigator: { connection: { saveData: false } },
    },
    doc: {
      readyState: 'loading',
      head: { appendChild() {} },
      createElement: () => ({ rel: '', href: '', setAttribute() {}, addEventListener() {} }),
      querySelectorAll: () => [],
      addEventListener() {},
    },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { fetch: () => Promise.resolve({ ok: true }), setTimeout, clearTimeout },
  };
  const warmups = createPageLoadWarmups(ctx, (origin) => {
    preconnected.push(origin);
  });

  warmups.warmMediaFromResp({
    streamingData: {
      adaptiveFormats: [
        { url: 'https://rr1---sn-video.googlevideo.com/videoplayback?id=1', height: 720, mimeType: 'video/webm' },
        { url: 'https://rr2---sn-audio.googlevideo.com/videoplayback?id=2', mimeType: 'audio/webm' },
        { url: 'https://rr3---sn-extra.googlevideo.com/videoplayback?id=3', height: 1080, mimeType: 'video/webm' },
      ],
    },
  });
  assert.deepEqual(preconnected, [
    'https://rr1---sn-video.googlevideo.com',
    'https://rr2---sn-audio.googlevideo.com',
  ]);
});
