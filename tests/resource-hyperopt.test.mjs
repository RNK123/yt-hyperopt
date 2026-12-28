import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { bootHyperOpt } from '../src/core/bootstrap.js';
import { installTelemetryCollector } from '../src/core/telemetry-collector.js';
import { installYtcfgPatcher } from '../src/core/ytcfg-patcher.js';
import { installPolymerOptimizer } from '../src/core/polymer-optimizer.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';
import { startSplitWatchPrefetch } from '../src/core/watch-turbo/split-watch.js';
import { installMediaOptimizer } from '../src/core/media-optimizer.js';
import { installSpaHeapGuard } from '../src/core/spa-heap-guard.js';
import { createShieldDomRecovery } from '../src/core/player-shield/dom-recovery.js';
import { classifyTelemetryUrl } from '../src/core/telemetry-silencer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CONTENT_CSS = fs.readFileSync(path.join(ROOT, 'extension/content.css'), 'utf8');

test('content.css eliminates 2026 will-change layers, blur washes, FlashBang thumbnail filters, and pauses hidden-tab animations', () => {
  assert.ok(CONTENT_CSS.includes('yt-interaction'));
  assert.ok(CONTENT_CSS.includes('.ytSpecTouchFeedbackShapeFill'));
  assert.ok(CONTENT_CSS.includes('.ytSpecTouchFeedbackShapeStroke'));
  assert.ok(CONTENT_CSS.includes('.ytSpecTouchFeedbackShapeHoverEffect'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-noblur="1"] .contribYtLightShapeStaticWashLight {\n  bottom: 0 !important;\n  filter: none !important;\n  -webkit-mask-image: radial-gradient('));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-noblur="1"] .contribYtLightShapeDynamicWashLight {\n  filter: none !important;'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-noblur="1"] .player-container-background-image {\n  display: none !important;'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-fb="1"][data-ytho-fb-contrast="1"] :is(#movie_player, #shorts-player'));
  assert.ok(
    CONTENT_CSS.match(/html\[data-ytho-fb="1"\] \.reel-video-in-sequence-thumbnail[^{]*\{[^}]*opacity\s*:\s*var\(--ytho-fb-bright/i),
    'Shorts sequence thumbnail dims via opacity variable on FlashBang fast path'
  );
  assert.ok(CONTENT_CSS.includes('html[data-ytho-hidden="1"] :is(ytd-ghost-grid-renderer .ghost-card'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-hidden="1"][data-ytho-contain="1"]:not([data-ytho-scrolled="1"]) :is(ytd-watch-flexy :is(#below, #secondary)'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-notrans="1"] :is(yt-live-chat-text-message-renderer'));
});

test('ytcfg-patcher & telemetry-silencer cover 2026 telemetry, tracing, SW-AV1, and ad_status/get_midroll_info', () => {
  const data = {};
  const win = {
    ytcfg: {
      data_: data,
      d() { return data; },
      set(k, v) {
        if (typeof k === 'object' && k) Object.assign(data, k);
        else data[k] = v;
      },
      get(k) { return data[k]; },
    },
  };
  installYtcfgPatcher({ win, config: { ...DEFAULT_CONFIG }, stats: createStats() });
  win.ytcfg.set({
    EXPERIMENT_FLAGS: {},
    WEB_PLAYER_CONTEXT_CONFIGS: {
      CTX: { serializedExperimentFlags: 'csi_on_gel=true&networkless_logging=true&html5_allow_software_decoded_sdr_av1_for_live=true' },
    },
  });

  const ef = data.EXPERIMENT_FLAGS;
  assert.equal(ef.csi_on_gel, false);
  assert.equal(ef.networkless_logging, false);
  assert.equal(ef.web_tracing_max_spans_per_trace, 0);
  assert.equal(ef.kevlar_disable_background_prefetch, true);
  assert.equal(ef.enable_web_ketchup_hero_animation, false);

  const s = data.WEB_PLAYER_CONTEXT_CONFIGS.CTX.serializedExperimentFlags;
  assert.ok(s.includes('csi_on_gel=false'));
  assert.ok(s.includes('networkless_logging=false'));
  assert.ok(s.includes('html5_transfer_processing_logs_interval=600000'));
  assert.ok(s.includes('html5_allow_software_decoded_sdr_av1_for_live=false'));

  assert.equal(classifyTelemetryUrl('https://www.youtube.com/get_midroll_info?v=1'), 'empty204');
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/pagead/ad_status?v=1'), 'empty204');
});

test('polymer-optimizer hooks render() on yt-image/yt-thumbnail-view-model and sets decoding=async', () => {
  const registry = new Map();
  const win = {
    location: { pathname: '/watch' },
    customElements: {
      get: (n) => registry.get(n),
      define(n, c) { registry.set(n, c); },
    },
  };
  installPolymerOptimizer({ win, doc: { addEventListener() {} }, config: { ...DEFAULT_CONFIG }, stats: createStats() });

  const makeImg = () => {
    const attrs = new Map();
    return {
      tagName: 'IMG',
      complete: false,
      isConnected: true,
      decoding: '',
      loading: '',
      setAttribute(k, v) { attrs.set(k, v); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      parentElement: null,
    };
  };

  class YtImage {
    render() {
      this._img = makeImg();
      return this._img;
    }
    querySelector() { return this._img; }
  }
  class YtImgShadow {
    render() {
      this._img = makeImg();
      return this._img;
    }
    querySelector() { return this._img; }
  }

  win.customElements.define('yt-image', YtImage);
  win.customElements.define('yt-thumbnail-view-model', YtImgShadow);
  win.customElements.define('yt-img-shadow', YtImgShadow);

  const a = new YtImage();
  a.render();
  assert.equal(a._img.getAttribute('decoding'), 'async');

  const b = new YtImgShadow();
  b.render();
  assert.equal(b._img.getAttribute('decoding'), 'async');
});

test('memory-reclaimer prunes hidden pages when offloadOffscreenImages=false, releases stale globals, and trims performance entries', () => {
  let clearedPerf = false;
  const hiddenGrid = {
    data: {
      contents: Array.from({ length: 12 }, (_, i) => ({ richGridRow: { id: i } })),
    },
    splice(path, start, count) {
      this.data.contents.splice(start, count);
    },
  };
  const hiddenPage = {
    tagName: 'YTD-BROWSE',
    querySelectorAll: (sel) => (sel === 'ytd-rich-grid-renderer' ? [hiddenGrid] : []),
    querySelector: () => null,
  };
  const win = {
    location: { href: 'https://www.youtube.com/', pathname: '/' },
    ytInitialPlayerResponse: { streamingData: { formats: [1, 2, 3] } },
    ytInitialData: {
      topbar: { desktopTopbarRenderer: { logo: { topbarLogoRenderer: { iconImage: { iconType: 'YOUTUBE_PREMIUM_LOGO' } } } } },
      contents: { huge: 'payload' },
    },
    performance: {
      getEntriesByType: () => new Array(160),
      clearResourceTimings: () => { clearedPerf = true; },
      clearMarks: () => {},
      clearMeasures: () => {},
    },
    addEventListener() {},
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    documentElement: { setAttribute() {}, removeAttribute() {} },
    addEventListener() {},
    querySelectorAll: (sel) => (sel === 'ytd-page-manager > [hidden]' ? [hiddenPage] : []),
    getElementById: () => null,
  };
  const reclaimer = installMemoryReclaimer({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, offloadOffscreenImages: false },
    stats: createStats(),
    natives: { setTimeout: () => 1, clearTimeout() {} },
  });

  win.location.href = 'https://www.youtube.com/watch?v=abc';
  reclaimer.onNavigate();

  assert.equal(hiddenGrid.data.contents.length, 2);
  assert.equal(win.ytInitialPlayerResponse, null);
  assert.equal(win.ytInitialData.contents, undefined);
  assert.equal(win.ytInitialData.topbar.desktopTopbarRenderer.logo.topbarLogoRenderer.iconImage.iconType, 'YOUTUBE_PREMIUM_LOGO');
  // Performance resource entry trimming is throttled to every 3rd navigation
  reclaimer.onNavigate();
  reclaimer.onNavigate();
  assert.equal(clearedPerf, true);
});

test('split-watch uses zero-copy subarray views on a single Uint8Array and clears retained strings', async () => {
  const gwC = new Map();
  const gwF = new Map();
  const stats = createStats();
  const enc = new TextEncoder();
  const rt = {
    cap: { playerUrl: '/youtubei/v1/player', apiUrl: '/youtubei/v1/next' },
    nf: async (url) => {
      const body = String(url).includes('player') ? '{"videoDetails":{"videoId":"v1"}}' : '{"contents":{}}';
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
    gwC,
    gwF,
    wGen: 1,
    authHdr: () => ({}),
    apiUrl: (ep) => `/youtubei/v1/${ep}`,
    enc: () => enc,
  };
  const com = { emitGv() {}, isLcFor: () => false };
  const entry = { claimed: false, abortController: new AbortController() };

  const rec = await startSplitWatchPrefetch(
    { config: { ...DEFAULT_CONFIG, warpWatchPrefetch: true }, stats },
    rt,
    com,
    { videoId: 'v1' },
    'gw:v1:::',
    { context: {}, playerRequest: { videoId: 'v1' }, watchNextRequest: { videoId: 'v1' } },
    { urgent: true, startGen: 1, abortController: entry.abortController, entry, releaseSlot() {} }
  );

  assert.ok(rec);
  assert.equal(rec.chunk1Bytes.buffer, rec.bytes.buffer);
  assert.equal(rec.chunk2Bytes.buffer, rec.bytes.buffer);
  assert.equal(entry.splitState.playerRes, null);
});

test('media-optimizer persists HW AV1 probe in localStorage across tabs', async () => {
  const lsMap = new Map();
  let decodingCalls = 0;
  class MockMediaSource {
    static isTypeSupported() { return true; }
  }
  const win = {
    navigator: {
      userAgent: 'TestUA/1.0',
      mediaCapabilities: {
        decodingInfo: async (cfg) => {
          decodingCalls += 1;
          const isAv1 = cfg?.video?.contentType?.includes('av01');
          return { supported: true, smooth: !isAv1, powerEfficient: !isAv1 };
        },
      },
    },
    localStorage: {
      getItem: (k) => lsMap.get(k) ?? null,
      setItem: (k, v) => lsMap.set(k, v),
    },
    MediaSource: MockMediaSource,
    WeakRef,
  };
  installMediaOptimizer({
    win,
    doc: { querySelector: () => null, querySelectorAll: () => [] },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setInterval: () => 1, clearInterval() {} },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(decodingCalls, 2);
  assert.ok(lsMap.has('ytho:hw_av1_v2'));
  assert.equal(win.MediaSource.isTypeSupported('video/mp4; codecs="av01.0.08M.08"'), false);
});

test('bootstrap getStats and telemetry-collector prefer live getElementsByTagName(*) over querySelectorAll(*)', () => {
  let qsaStarCalls = 0;
  let gebtnCalls = 0;
  const doc = {
    readyState: 'complete',
    hidden: false,
    documentElement: { setAttribute() {}, removeAttribute() {} },
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: (sel) => { if (sel === '*') qsaStarCalls += 1; return []; },
    getElementsByTagName: (tag) => { if (tag === '*') gebtnCalls += 1; return { length: 123 }; },
  };
  const win = {
    document: doc,
    location: { href: 'https://www.youtube.com/', pathname: '/' },
    CustomEvent: class {},
    dispatchEvent() {},
    addEventListener() {},
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
  };
  win.top = {}; // subframe mode for lightweight getStats()
  const api = bootHyperOpt(win);
  assert.equal(api.getStats().domNodes, 123);
  assert.equal(qsaStarCalls, 0);
  assert.equal(gebtnCalls, 1);

  const tc = installTelemetryCollector({
    win,
    doc,
    stats: createStats(),
    natives: { setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {} },
  });
  tc.flush();
  assert.equal(qsaStarCalls, 0);
  assert.ok(gebtnCalls >= 1);
});

test('live-chat.js syncs data-ytho-hidden on visibilitychange and hints newly added chat images', async () => {
  const rootAttrs = new Map();
  const docListeners = new Map();
  let obsCb = null;
  const itemsContainer = { children: [], isConnected: true, parentNode: null };
  const doc = {
    hidden: false,
    documentElement: {
      setAttribute: (k, v) => rootAttrs.set(k, v),
      removeAttribute: (k) => rootAttrs.delete(k),
    },
    querySelector: (sel) => (sel.includes('#items') ? itemsContainer : null),
    addEventListener: (t, fn) => docListeners.set(t, fn),
  };
  const pendingTimers = [];
  const win = {
    document: doc,
    addEventListener() {},
    setTimeout: (fn, delay) => {
      const id = pendingTimers.length + 1;
      pendingTimers.push({ id, fn, delay, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const entry = pendingTimers.find((t) => t.id === id);
      if (entry) entry.cleared = true;
    },
    setInterval: () => 1,
    clearInterval() {},
    MutationObserver: class {
      constructor(cb) { obsCb = cb; }
      observe() {}
      disconnect() {}
    },
  };
  const code = fs.readFileSync(path.join(ROOT, 'extension/live-chat.js'), 'utf8');
  vm.runInNewContext(code, { ...win, globalThis: win, document: doc, window: win, MutationObserver: win.MutationObserver });

  doc.hidden = true;
  docListeners.get('visibilitychange')?.();
  assert.equal(rootAttrs.get('data-ytho-hidden'), '1');

  doc.hidden = false;
  docListeners.get('visibilitychange')?.();
  assert.equal(rootAttrs.has('data-ytho-hidden'), false);

  const chatImg = { nodeType: 1, tagName: 'IMG', decoding: 'auto', loading: 'auto' };
  obsCb([{ addedNodes: [chatImg] }]);
  assert.equal(chatImg.decoding, 'auto');
  for (const t of pendingTimers) {
    if (!t.cleared && t.delay === 50) t.fn();
  }
  assert.equal(chatImg.decoding, 'async');
  assert.equal(chatImg.loading, 'lazy');
});

test('player-shield dom-recovery ignores unrelated popup menu mutations while hiding interruption snackbars', async () => {
  let obsCb = null;
  let scanCalls = 0;
  const popupHost = {
    tagName: 'YTD-POPUP-CONTAINER',
    querySelectorAll: () => { scanCalls += 1; return []; },
  };
  const win = {
    MutationObserver: class {
      constructor(cb) { obsCb = cb; }
      observe() {}
      disconnect() {}
    },
  };
  const doc = {
    querySelector: (sel) => (sel === 'ytd-popup-container' ? popupHost : null),
    querySelectorAll: () => [],
  };
  const recovery = createShieldDomRecovery(
    { win, doc, stats: createStats() },
    { isOn: () => true, isActive: () => true, watch: () => ({}), vidState: () => ({}), getMode: () => 'param_first', isExh: () => false }
  );
  recovery.attachObs();
  scanCalls = 0;

  obsCb([{ target: { tagName: 'YTD-MENU-POPUP-RENDERER', className: '' }, addedNodes: [{ tagName: 'YTD-MENU-SERVICE-ITEM-RENDERER', className: '' }] }]);
  assert.equal(scanCalls, 0);

  obsCb([{ target: popupHost, addedNodes: [{ tagName: 'SNACKBAR-VIEW-MODEL', className: '' }] }]);
  await Promise.resolve();
  assert.equal(scanCalls, 1);
});
