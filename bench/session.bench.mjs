import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

import { DEFAULT_CONFIG, loadConfig } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { patchSerializedPlayerFlags } from '../src/core/ytcfg-patcher.js';
import { trimBrowseOrSearchPayload, trimWatchNextPayload } from '../src/core/payload-trimmer.js';
import { cleanPlayerResponseObject } from '../src/core/player-shield.js';
import { classifyTelemetryUrl } from '../src/core/telemetry-silencer.js';
import {
  extractBrowseTargetFromAnchor,
  extractShortsId,
  extractWatchTargetFromAnchor,
  installWatchTurbo,
} from '../src/core/watch-turbo.js';
import { findActiveSegment } from '../src/core/sponsorblock.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';
import { installFlashbangDefender } from '../src/core/flashbang-defender.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// ---------------------------------------------------------------------------
// Realistic Fixtures
// ---------------------------------------------------------------------------
function makeSerializedFlags(count = 1500) {
  const parts = [];
  for (let i = 0; i < count; i++) {
    parts.push(`flag_perf_test_${i}=${i % 2 === 0 ? 'true' : 'false'}`);
  }
  parts.push('web_player_enable_featured_product_banner_exclusives_on_desktop=true');
  parts.push('html5_log_rebuffer_events=5');
  parts.push('web_gel_timeout_cap=false');
  return parts.join('&');
}

function makeBrowsePayload(withAds) {
  const contents = [];
  for (let i = 0; i < 320; i++) {
    if (withAds && i % 16 === 0) {
      contents.push({
        richItemRenderer: {
          content: {
            adSlotRenderer: {
              adSlotMetadata: { slotId: `ad_${i}` },
              fulfillmentContent: { fulfilledLayout: { inFeedAdLayoutRenderer: { id: `infeed_${i}` } } },
            },
          },
        },
      });
    } else {
      contents.push({
        richItemRenderer: {
          content: {
            videoRenderer: {
              videoId: `vid_${String(i).padStart(7, '0')}`,
              title: { runs: [{ text: `Realistic YouTube Video Title Number ${i} with Extra Metadata Padding` }] },
              ownerText: { runs: [{ text: `Creator Channel ${i % 40}` }] },
              viewCountText: { simpleText: `${(i + 1) * 1234} views` },
              publishedTimeText: { simpleText: `${(i % 11) + 1} days ago` },
              thumbnail: {
                thumbnails: [
                  { url: `https://i.ytimg.com/vi/vid_${String(i).padStart(7, '0')}/hq720.jpg`, width: 720, height: 404 },
                ],
              },
              descriptionSnippet: {
                runs: [{ text: 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. '.repeat(12) }],
              },
            },
          },
        },
      });
    }
  }
  return JSON.stringify({
    responseContext: { serviceTrackingParams: [{ service: 'GFEEDBACK', params: [{ key: 'e', value: '12345' }] }] },
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{ tabRenderer: { content: { richGridRenderer: { contents } } } }],
      },
    },
  });
}

function makeWatchNextPayload() {
  const results = [];
  for (let i = 0; i < 40; i++) {
    results.push({
      compactVideoRenderer: {
        videoId: `rel_${String(i).padStart(7, '0')}`,
        title: { simpleText: `Related Sidebar Video #${i} - Deep Dive Technical Walkthrough` },
        longBylineText: { runs: [{ text: `Tech Channel ${i % 10}` }] },
        viewCountText: { simpleText: `${(i + 1) * 9876} views` },
        thumbnail: {
          thumbnails: [{ url: `https://i.ytimg.com/vi/rel_${String(i).padStart(7, '0')}/hqdefault.jpg`, width: 336, height: 188 }],
        },
      },
    });
  }
  return JSON.stringify({
    contents: {
      twoColumnWatchNextResults: {
        results: {
          results: {
            contents: [
              { videoPrimaryInfoRenderer: { title: { runs: [{ text: 'Main Watch Video Title' }] } } },
              { itemSectionRenderer: { contents: [{ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: 'Eg0SC2RRdzR3OVdnWGNRGAYyJSIRIgt' } } } }] } },
            ],
          },
        },
        secondaryResults: { secondaryResults: { results } },
      },
    },
    pageVisualEffects: [{ cinematicContainerRenderer: { presentationStyle: 'CINEMATIC_CONTAINER_PRESENTATION_STYLE_DYNAMIC_BLURRED' } }],
  });
}

function makePlayerResponseObj() {
  return {
    playabilityStatus: { status: 'OK' },
    videoDetails: { videoId: 'dQw4w9WgXcQ', title: 'Test Video', lengthSeconds: '600' },
    adPlacements: [{ adPlacementRenderer: { config: { adPlacementConfig: { kind: 'AD_PLACEMENT_KIND_START' } } } }],
    adSlots: [{ adSlotRenderer: { adSlotMetadata: { slotId: 'slot1' } } }],
    playerAds: [{ playerLegacyDesktopWatchAdsRenderer: {} }],
    streamingData: {
      adaptiveFormats: Array.from({ length: 24 }, (_, i) => ({
        itag: 137 + i,
        url: `https://rr${(i % 4) + 1}---sn-4g5e6nsz.googlevideo.com/videoplayback?id=${i}&mime=video/mp4`,
        mimeType: 'video/mp4; codecs="avc1.640028"',
        bitrate: 1000000 + i * 50000,
      })),
    },
  };
}

function sessionMatchSimple(el, sel) {
  if (!sel) return false;
  const sp = sel.lastIndexOf(' ');
  if (sp !== -1) {
    const tail = sel.slice(sp + 1).trim();
    const head = sel.slice(0, sp).trim();
    if (!sessionMatchSimple(el, tail)) return false;
    let p = el.parentElement;
    while (p) {
      if (sessionMatchSimple(p, head)) return true;
      p = p.parentElement;
    }
    return false;
  }
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
  return el.tagName === sel.toUpperCase();
}

function makeFakeImgTree(count = 200) {
  const makeEl = (tag, id = '', cls = '', parent = null) => {
    const attrs = new Map();
    const clsSet = new Set(cls ? cls.split(/\s+/) : []);
    const el = {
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
      closest(selector) {
        const parts = selector.split(',');
        let cur = el;
        while (cur) {
          for (let i = 0; i < parts.length; i++) {
            if (sessionMatchSimple(cur, parts[i].trim())) return cur;
          }
          cur = cur.parentElement;
        }
        return null;
      },
    };
    return el;
  };
  const app = makeEl('ytd-app');
  const grid = makeEl('ytd-rich-grid-renderer', '', '', app);
  const imgs = [];
  for (let i = 0; i < count; i++) {
    const item = makeEl('ytd-rich-item-renderer', '', '', grid);
    const thumb = makeEl('ytd-thumbnail', '', '', item);
    const img = makeEl('img', '', 'yt-core-image', thumb);
    img.setAttribute('src', `https://i.ytimg.com/vi/vid_${String(i).padStart(7, '0')}/hqdefault.jpg`);
    imgs.push(img);
  }
  return { app, imgs };
}

function makeMinimalDomWin() {
  const rootAttrs = new Map();
  const rootProps = new Map();
  const docEl = {
    tagName: 'HTML',
    setAttribute: (k, v) => rootAttrs.set(k, String(v)),
    removeAttribute: (k) => rootAttrs.delete(k),
    getAttribute: (k) => (rootAttrs.has(k) ? rootAttrs.get(k) : null),
    style: { setProperty: (k, v) => rootProps.set(k, v) },
    appendChild() {},
  };
  const doc = {
    documentElement: docEl,
    head: { appendChild() {}, querySelectorAll: () => [] },
    body: { appendChild() {} },
    hidden: false,
    readyState: 'complete',
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    createElement: (tag) => ({ tagName: tag.toUpperCase(), style: {}, setAttribute() {}, appendChild() {}, addEventListener() {} }),
  };
  const win = {
    document: doc,
    location: {
      href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      origin: 'https://www.youtube.com',
      pathname: '/watch',
      search: '?v=dQw4w9WgXcQ',
    },
    navigator: { userAgent: 'Mozilla/5.0 Chrome/130.0.0.0' },
    performance,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    requestIdleCallback: () => 1,
    cancelIdleCallback() {},
    fetch: () => Promise.resolve({ ok: true, status: 200, clone() { return this; }, text: async () => '{}', json: async () => ({}) }),
    URL,
    URLSearchParams,
    Headers,
    Response,
    Request,
    AbortController,
    TextEncoder,
    TextDecoder,
    CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    Event: class Event { constructor(t) { this.type = t; } },
  };
  win.window = win;
  win.self = win;
  win.top = win;
  return { win, doc };
}

// ---------------------------------------------------------------------------
// Session Scenario Runner (10-minute YouTube session)
// ---------------------------------------------------------------------------
export async function run() {
  const coreBundlePath = path.join(ROOT, 'dist', 'chromium-extension', 'core.js');
  const coreSource = fs.existsSync(coreBundlePath) ? fs.readFileSync(coreBundlePath, 'utf8') : null;
  const bgSource =
    fs.readFileSync(path.join(ROOT, 'src', 'background', 'caches.js'), 'utf8') +
    '\n' +
    fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');

  const cfg = { ...DEFAULT_CONFIG };
  const serializedFlags = makeSerializedFlags(1500);
  const flagOverrides = {
    web_player_enable_featured_product_banner_exclusives_on_desktop: 'false',
    html5_log_rebuffer_events: '0',
    web_gel_timeout_cap: 'true',
  };

  const browseAds = makeBrowsePayload(true);
  const browseClean = makeBrowsePayload(false);
  const watchNextJson = makeWatchNextPayload();
  const playerTemplates = Array.from({ length: 8 }, () => JSON.stringify(makePlayerResponseObj()));

  const telemetryUrls = [
    'https://www.youtube.com/api/stats/qoe?docid=abc&cpn=123',
    'https://www.youtube.com/youtubei/v1/log_event?alt=json',
    'https://www.youtube.com/ptracking?video_id=dQw4w9WgXcQ',
    'https://www.youtube.com/generate_204',
    'https://www.youtube.com/youtubei/v1/next?prettyPrint=false',
    'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
    'https://rr1---sn-4g5e6nsz.googlevideo.com/videoplayback?id=1',
    'https://play.google.com/log?format=json',
    'https://www.youtube.com/pagead/adview?ai=123',
    'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
  ];

  const hoverAnchors = [
    { href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s', getAttribute: (k) => (k === 'href' ? '/watch?v=dQw4w9WgXcQ&t=42s' : null) },
    { href: 'https://www.youtube.com/watch?v=9bZkp7q19f0', getAttribute: (k) => (k === 'href' ? '/watch?v=9bZkp7q19f0' : null) },
    { href: 'https://www.youtube.com/feed/subscriptions', getAttribute: (k) => (k === 'href' ? '/feed/subscriptions' : null) },
    { href: 'https://www.youtube.com/@GoogleDevelopers/videos', getAttribute: (k) => (k === 'href' ? '/@GoogleDevelopers/videos' : null) },
    { href: 'https://www.youtube.com/shorts/AbCdEfGhIjK', getAttribute: (k) => (k === 'href' ? '/shorts/AbCdEfGhIjK' : null) },
  ];

  const sbSegments = Array.from({ length: 30 }, (_, i) => ({
    UUID: `sb-uuid-${i}`,
    category: i % 2 === 0 ? 'sponsor' : 'selfpromo',
    segment: [15 + i * 28, 27 + i * 28],
  }));
  const sbSkipped = new Set(['sb-uuid-0', 'sb-uuid-1']);

  // Pre-build MemoryReclaimer, FlashbangDefender, WatchTurbo instances
  const { imgs } = makeFakeImgTree(200);
  const offEntries = imgs.map((target) => ({ target, isIntersecting: false }));
  const onEntries = imgs.map((target) => ({ target, isIntersecting: true }));

  const categories = [];
  const measureCat = async (name, calls, fn) => {
    const t0 = performance.now();
    await fn();
    const ms = performance.now() - t0;
    categories.push({ name, calls, ms });
  };

  // 1. Cold page load (1x): vm.createContext prepared outside timed region, document_start readyState='loading'
  {
    const { win, doc } = makeMinimalDomWin();
    const dclListeners = [];
    doc.readyState = 'loading';
    doc.addEventListener = (type, fn) => { if (type === 'DOMContentLoaded') dclListeners.push(fn); };
    const ctx = coreSource ? vm.createContext(win) : null;
    await measureCat('cold_page_load', 1, () => {
      if (coreSource) {
        new vm.Script(coreSource, { filename: 'core.js' }).runInContext(ctx);
      }
      doc.readyState = 'interactive';
      for (let i = 0; i < dclListeners.length; i++) dclListeners[i]();
      loadConfig(win.localStorage);
      createStats();
      patchSerializedPlayerFlags(serializedFlags, flagOverrides);
    });
  }

  // 2. 6 /browse|/search 1 MB trims (half with ads)
  await measureCat('browse_search_trim', 6, () => {
    for (let i = 0; i < 6; i++) {
      trimBrowseOrSearchPayload(i % 2 === 0 ? browseAds : browseClean, cfg);
    }
  });

  // 3. 8 /next trims + 8 /player cleans
  await measureCat('next_and_player', 16, () => {
    for (let i = 0; i < 8; i++) {
      trimWatchNextPayload(watchNextJson, cfg);
      cleanPlayerResponseObject(JSON.parse(playerTemplates[i]), 'param_first', true);
    }
  });

  // 4. 10 SPA navigations through fetch-handlers
  await measureCat('spa_nav_fetch', 10, async () => {
    const { win, doc } = makeMinimalDomWin();
    const stats = createStats();
    const natives = {
      fetch: win.fetch,
      setTimeout: win.setTimeout,
      clearTimeout: win.clearTimeout,
      setInterval: win.setInterval,
      clearInterval: win.clearInterval,
      requestIdleCallback: win.requestIdleCallback,
      cancelIdleCallback: win.cancelIdleCallback,
    };
    installWatchTurbo({ win, doc, config: { ...cfg }, stats, natives });
    for (let i = 0; i < 10; i++) {
      const url = i % 2 === 0
        ? `https://www.youtube.com/youtubei/v1/next?prettyPrint=false&i=${i}`
        : `https://www.youtube.com/youtubei/v1/browse?prettyPrint=false&i=${i}`;
      await win.fetch(url, { method: 'POST', body: JSON.stringify({ videoId: `vid_${i}` }) });
    }
  });

  // 5. 300 hover/prefetch decisions
  await measureCat('hover_prefetch', 300, () => {
    for (let i = 0; i < 300; i++) {
      const a = hoverAnchors[i % hoverAnchors.length];
      extractWatchTargetFromAnchor(a, 'https://www.youtube.com');
      extractBrowseTargetFromAnchor(a, 'https://www.youtube.com');
      extractShortsId(a.href, 'https://www.youtube.com');
    }
  });

  // 6. 400 telemetry URL classifications
  await measureCat('telemetry_classify', 400, () => {
    for (let i = 0; i < 400; i++) {
      classifyTelemetryUrl(telemetryUrls[i % telemetryUrls.length], 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    }
  });

  // 7. 2400 SponsorBlock 4 Hz ticks (10 min)
  await measureCat('sponsorblock_ticks', 2400, () => {
    for (let i = 0; i < 2400; i++) {
      findActiveSegment(sbSegments, i * 0.25, sbSkipped, null);
    }
  });

  // 8. 20 memory-reclaimer passes over 200 imgs
  await measureCat('memory_reclaimer', 20, () => {
    let ioCb = null;
    const { win, doc } = makeMinimalDomWin();
    win.IntersectionObserver = class {
      constructor(cb) { ioCb = cb; }
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    const stats = createStats();
    const natives = { setTimeout: win.setTimeout, clearTimeout: win.clearTimeout };
    const rec = installMemoryReclaimer({ win, doc, config: { ...cfg }, stats, natives });
    rec.onNavigate?.();
    for (let i = 0; i < 20; i++) {
      ioCb(offEntries);
      ioCb(onEntries);
    }
  });

  // 9. 600 flashbang samples
  await measureCat('flashbang_samples', 600, () => {
    const { win, doc } = makeMinimalDomWin();
    const fbCfg = { ...cfg };
    const stats = createStats();
    const natives = { setTimeout: win.setTimeout, clearTimeout: win.clearTimeout };
    const fb = installFlashbangDefender({ win, doc, config: fbCfg, stats, natives });
    for (let i = 0; i < 600; i++) {
      fbCfg.flashbangBrightness = 30 + (i % 60);
      fbCfg.flashbangContrast = 90 + (i % 30);
      fb.updateConfig?.(['flashbangBrightness', 'flashbangContrast']);
    }
  });

  // 10. 1 SW cold start + 50 messages
  await measureCat('sw_cold_start_msgs', 51, () => {
    let msgListener = null;
    const store = new Map();
    const chromeStub = {
      runtime: {
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
        onSuspend: { addListener() {} },
        onMessage: { addListener(fn) { msgListener = fn; } },
        getManifest: () => ({ version: '9.8.0' }),
      },
      storage: {
        local: {
          get: (_k, cb) => { if (cb) cb(Object.fromEntries(store)); return Promise.resolve(Object.fromEntries(store)); },
          set: (obj, cb) => { for (const [k, v] of Object.entries(obj)) store.set(k, v); if (cb) cb(); return Promise.resolve(); },
        },
        session: {
          get: (_k, cb) => { if (cb) cb({}); return Promise.resolve({}); },
          set: (_o, cb) => { if (cb) cb(); return Promise.resolve(); },
        },
      },
      tabs: {
        onUpdated: { addListener() {} },
        onRemoved: { addListener() {} },
        onActivated: { addListener() {} },
        query: (_q, cb) => { if (cb) cb([]); return Promise.resolve([]); },
      },
      alarms: {
        create() {},
        onAlarm: { addListener() {} },
      },
      declarativeNetRequest: {
        updateEnabledRulesets: () => Promise.resolve(),
      },
    };
    const swCtx = vm.createContext({
      chrome: chromeStub,
      self: {},
      console,
      setTimeout: () => 1,
      clearTimeout() {},
      Date,
      Map,
      Set,
      Promise,
      URL,
      JSON,
      Math,
      Object,
      Array,
      Number,
      String,
      Boolean,
      importScripts() {},
    });
    swCtx.self = swCtx;
    new vm.Script(bgSource, { filename: 'background.js' }).runInContext(swCtx);
    if (msgListener) {
      for (let i = 0; i < 50; i++) {
        const msg = i % 3 === 0
          ? { type: 'TELEMETRY_INGEST', payload: { videoId: `vid_${i}`, metrics: { watchNavMs: 85 + (i % 40) } } }
          : i % 3 === 1
            ? { type: 'TELEMETRY_GET_REPORT' }
            : { type: 'SB_FETCH_SEGMENTS', videoId: `vid_${i}`, categories: ['sponsor', 'selfpromo'] };
        msgListener(msg, { tab: { id: 1, url: 'https://www.youtube.com/watch?v=abc' } }, () => {});
      }
    }
  });

  const totalMs = categories.reduce((sum, c) => sum + c.ms, 0);
  return { totalMs, categories };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // Run 3 warmup + 5 measured sessions and report median per category and median total
  const runs = 5;
  await run();
  const totals = [];
  const catSamples = new Map();
  for (let r = 0; r < runs; r++) {
    const res = await run();
    totals.push(res.totalMs);
    for (const c of res.categories) {
      let arr = catSamples.get(c.name);
      if (!arr) { arr = []; catSamples.set(c.name, arr); }
      arr.push(c.ms);
    }
  }
  totals.sort((a, b) => a - b);
  const mid = runs >> 1;
  console.log('\n10-Minute YouTube Session Benchmark (median of 5 runs):');
  console.log('-------------------------------------------------------------');
  for (const [name, arr] of catSamples.entries()) {
    arr.sort((a, b) => a - b);
    console.log(`${name.padEnd(24)} | ${arr[mid].toFixed(3).padStart(9)} ms`);
  }
  console.log('-------------------------------------------------------------');
  console.log(`${'TOTAL SESSION CPU'.padEnd(24)} | ${totals[mid].toFixed(3).padStart(9)} ms`);
  console.log('-------------------------------------------------------------');
}
