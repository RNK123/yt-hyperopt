import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installWatchTurbo, extractBrowseTargetFromAnchor } from '../src/core/watch-turbo.js';
import { installYtcfgPatcher } from '../src/core/ytcfg-patcher.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BG_PATH = path.resolve(__dirname, '../extension/background.js');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function makeWatchTurboEnv({
  pathname = '/',
  userAgent = 'Mozilla/5.0 Firefox/140.0',
  readyState = 'complete',
  hasJsonParseHook = true,
  fetchImpl,
  configOverrides = {},
} = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const addMap = (m, t, fn) => {
    if (!m.has(t)) m.set(t, []);
    m.get(t).push(fn);
  };
  const emitDoc = (t, ev) => {
    for (const fn of docListeners.get(t) || []) fn(ev);
  };
  const emitWin = (t, ev) => {
    for (const fn of winListeners.get(t) || []) fn(ev);
  };

  const doc = {
    readyState,
    hidden: false,
    cookie: '',
    addEventListener: (t, fn) => addMap(docListeners, t, fn),
    removeEventListener: () => {},
    querySelector: () => null,
  };
  const win = {
    location: {
      origin: 'https://www.youtube.com',
      href: `https://www.youtube.com${pathname}`,
      pathname,
      search: '',
    },
    navigator: { userAgent, connection: { saveData: false } },
    ytcfg: {
      data_: {
        LOGGED_IN: false,
        INNERTUBE_API_KEY: 'test-key',
        INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.2026' } },
        EXPERIMENT_FLAGS: { web_streaming_watch: true },
      },
      d() { return this.data_; },
      get(k) { return this.data_[k]; },
    },
    addEventListener: (t, fn) => addMap(winListeners, t, fn),
    removeEventListener: () => {},
    fetch: fetchImpl,
    Response,
    ReadableStream,
    AbortController,
    TextDecoder,
    TextEncoder,
  };
  const config = { ...DEFAULT_CONFIG, warpWatchPrefetch: true, warpBrowsePrefetch: true, ...configOverrides };
  const stats = createStats();
  const natives = {
    fetch: fetchImpl,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  const ctx = {
    win,
    doc,
    config,
    stats,
    natives,
    useUnifiedFetch: false,
    hasJsonParseHook,
  };
  const wt = installWatchTurbo(ctx);
  return { win, doc, ctx, stats, wt, emitDoc, emitWin, docListeners };
}

// L1: poToken capture on freshNav.confirmed fast path when poToken is null, bounded by 3 probe misses
test('L1: needsPoTokenCapture probes opaque /get_watch on freshNav hit when poToken is null and stops after 3 misses', async () => {
  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url: String(url), init });
    if (String(url).includes('/player')) {
      return new Response(JSON.stringify({ videoDetails: { videoId: 'vidL1a00001' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ contents: {} }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const { win, stats, emitDoc, emitWin } = makeWatchTurboEnv({ fetchImpl });

  const makeAnchor = (vid) => ({
    href: `https://www.youtube.com/watch?v=${vid}`,
    closest: (sel) => (sel === 'a[href]' ? makeAnchor(vid) : null),
  });
  const a1 = { href: 'https://www.youtube.com/watch?v=vidL1a00001' };
  a1.closest = (sel) => (sel === 'a[href]' ? a1 : null);

  // Trigger pointerdown -> prefetch /player without poToken initially
  emitDoc('pointerdown', { button: 0, target: a1 });
  await wait(25);
  const firstPlayerBody = JSON.parse(fetchCalls.find((c) => c.url.includes('/player')).init.body);
  assert.equal(firstPlayerBody.serviceIntegrityDimensions, undefined);

  // Confirmed yt-navigate-start + opaque /get_watch WITH poToken -> captures poToken in background
  emitWin('yt-navigate-start', {
    detail: { url: '/watch?v=vidL1a00001', endpoint: { watchEndpoint: { videoId: 'vidL1a00001' } } },
  });
  let cloneCount1 = 0;
  const reqWithPo = new Request('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({
      playerRequest: { videoId: 'vidL1a00001', serviceIntegrityDimensions: { poToken: 'tok_captured_1' } },
      watchNextRequest: { videoId: 'vidL1a00001' },
    }),
  });
  const origClone = reqWithPo.clone.bind(reqWithPo);
  reqWithPo.clone = () => {
    cloneCount1 += 1;
    return origClone();
  };
  const hitRes = await win.fetch(reqWithPo);
  assert.equal(hitRes.status, 200);
  await wait(25);
  assert.equal(cloneCount1, 1, 'Must background-clone once to capture initial null poToken');
  assert.equal(stats.getWatchHits, 1);

  // Next video click MUST include captured poToken and NOT clone opaque request
  const a2 = { href: 'https://www.youtube.com/watch?v=vidL1b00002' };
  a2.closest = (sel) => (sel === 'a[href]' ? a2 : null);
  emitDoc('pointerdown', { button: 0, target: a2 });
  await wait(25);
  const secondPlayerCall = fetchCalls.filter((c) => c.url.includes('/player'))[1];
  const secondPlayerBody = JSON.parse(secondPlayerCall.init.body);
  assert.deepEqual(secondPlayerBody.serviceIntegrityDimensions, { poToken: 'tok_captured_1' });

  emitWin('yt-navigate-start', {
    detail: { url: '/watch?v=vidL1b00002', endpoint: { watchEndpoint: { videoId: 'vidL1b00002' } } },
  });
  let cloneCount2 = 0;
  const req2 = {
    url: 'https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false',
    method: 'POST',
    body: {},
    clone() {
      cloneCount2 += 1;
      throw new Error('Must not clone when poToken is already fresh');
    },
  };
  const hitRes2 = await win.fetch(req2);
  assert.equal(hitRes2.status, 200);
  assert.equal(cloneCount2, 0);

  // Miss cap test: fresh env with no poToken in opaque requests stops probing after 3 misses
  const envMiss = makeWatchTurboEnv({ fetchImpl });
  let missClones = 0;
  for (let i = 1; i <= 4; i++) {
    const vid = `missPo0000${i}`;
    const anc = { href: `https://www.youtube.com/watch?v=${vid}` };
    anc.closest = (sel) => (sel === 'a[href]' ? anc : null);
    envMiss.emitDoc('pointerdown', { button: 0, target: anc });
    await wait(20);
    envMiss.emitWin('yt-navigate-start', {
      detail: { url: `/watch?v=${vid}`, endpoint: { watchEndpoint: { videoId: vid } } },
    });
    const r = new Request('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false', {
      method: 'POST',
      body: JSON.stringify({ playerRequest: { videoId: vid }, watchNextRequest: { videoId: vid } }),
    });
    const oc = r.clone.bind(r);
    r.clone = () => {
      missClones += 1;
      return oc();
    };
    await envMiss.win.fetch(r);
    await wait(20);
  }
  assert.equal(missClones, 3, 'Must stop probing for absent poToken after 3 misses');
});

// L2 + L4 + L11: split-watch priorities, zero-copy chunk1, same-turn yield, skip string-trim when hasJsonParseHook, speculative stat guard
test('L2/L4/L11: split-watch deprioritizes /next, skips string-trim with hasJsonParseHook, and guards speculative splitFastPaths', async () => {
  const fetchCalls = [];
  let textCalledOnNext = false;
  let nextAttempts = 0;
  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url: String(url), priority: init?.priority });
    if (String(url).includes('/player')) {
      return new Response(JSON.stringify({ videoDetails: { videoId: 'splitL20001' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (String(url).includes('/next')) {
      nextAttempts += 1;
      if (nextAttempts === 1) {
        return new Response('err', { status: 500 });
      }
      const res = new Response(JSON.stringify({ contents: { ok: true } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
      const origText = res.text.bind(res);
      res.text = () => {
        textCalledOnNext = true;
        return origText();
      };
      return res;
    }
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const { win, stats, emitDoc } = makeWatchTurboEnv({ fetchImpl, hasJsonParseHook: true });

  // 1. Urgent pointerdown -> /player high, /next auto; claim mid-flight while /next retries with auto; hasJsonParseHook skips res.text()
  const a1 = { href: 'https://www.youtube.com/watch?v=splitL20001' };
  a1.closest = (sel) => (sel === 'a[href]' ? a1 : null);
  emitDoc('pointerdown', { button: 0, target: a1 });

  const claimRes = await win.fetch('/youtubei/v1/get_watch?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({
      context: { client: { clientName: 'WEB' } },
      playerRequest: { videoId: 'splitL20001' },
      watchNextRequest: { videoId: 'splitL20001' },
    }),
  });
  const bodyArr = JSON.parse(await claimRes.text());
  assert.equal(bodyArr.length, 2);
  assert.equal(bodyArr[0].playerResponse.videoDetails.videoId, 'splitL20001');
  assert.equal(bodyArr[1].watchNextResponse.contents.ok, true);

  const playerCall = fetchCalls.find((c) => c.url.includes('/player'));
  const nextCalls = fetchCalls.filter((c) => c.url.includes('/next'));
  assert.equal(playerCall.priority, 'high');
  assert.equal(nextCalls[0].priority, 'auto', 'Urgent pointerdown /next must use auto priority (not starved at low)');
  assert.equal(nextCalls[1].priority, 'auto', 'Retry /next must use auto priority');
  assert.equal(textCalledOnNext, false, 'Must use arrayBuffer() instead of text()+string-trim when hasJsonParseHook is true');
  assert.equal(stats.getWatchSplitFastPaths, 1);

  // 2. Speculative cold split-watch (opaque Request, no navW/navPending) must NOT increment getWatchSplitFastPaths
  const specReq = new Request('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({
      context: { client: { clientName: 'WEB' } },
      playerRequest: { videoId: 'specVid0001' },
      watchNextRequest: { videoId: 'specVid0001' },
    }),
  });
  const specRes = await win.fetch(specReq);
  const specArr = JSON.parse(await specRes.text());
  assert.equal(specArr.length, 2);
  assert.equal(stats.getWatchSplitFastPaths, 1, 'Speculative split-watch must not inflate getWatchSplitFastPaths');
});

// L2 regression: aborting reqSignal while deferNextTimer is pending must error the stream (no hang)
test('L2 regression: aborting reqSignal during deferNextTimer macrotask yield errors synthetic stream cleanly', async () => {
  const scheduled = [];
  const fetchImpl = async (url) => {
    if (String(url).includes('/player')) {
      return new Response(JSON.stringify({ videoDetails: { videoId: 'abortDefer1' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ contents: { ok: true } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const { win, ctx } = makeWatchTurboEnv({ fetchImpl, hasJsonParseHook: true });
  ctx.natives.setTimeout = (fn, ms) => {
    const id = scheduled.length + 1;
    scheduled.push({ id, fn, ms, cleared: false });
    return id;
  };
  ctx.natives.clearTimeout = (id) => {
    const t = scheduled.find((x) => x.id === id);
    if (t) t.cleared = true;
  };

  const microtasks = [];
  win.queueMicrotask = (fn) => microtasks.push(fn);

  const reqAc = new AbortController();
  const res = await win.fetch('/youtubei/v1/get_watch?prettyPrint=false', {
    method: 'POST',
    signal: reqAc.signal,
    body: JSON.stringify({
      context: { client: { clientName: 'WEB' } },
      playerRequest: { videoId: 'abortDefer1' },
      watchNextRequest: { videoId: 'abortDefer1' },
    }),
  });
  // Wait enough microtask ticks so nextPromise validates via .catch().then() and queues microtask chunk 2
  for (let i = 0; i < 20 && microtasks.length === 0; i += 1) await Promise.resolve();
  assert.equal(scheduled.length, 0, 'Split-watch must not schedule setTimeout(0) macrotasks');
  assert.equal(microtasks.length, 1, 'Chunk 2 delivery should be queued via queueMicrotask');

  // Abort while queued microtask is pending -> must error stream and ignore queued chunk 2
  reqAc.abort(new Error('user_nav_cancelled'));
  microtasks[0]();

  const reader = res.body.getReader();
  let streamErrored = false;
  try {
    while (true) {
      const { done } = await reader.read();
      if (done) break;
    }
  } catch (err) {
    streamErrored = err?.message === 'user_nav_cancelled';
  }
  assert.equal(streamErrored, true, 'Stream must error with abort reason instead of hanging');
});

// L3: handleSearchFetch supports opaque Request bodies + AbortController & raw bytes in prefetchSearch
test('L3: handleSearchFetch hits srC, in-flight srF (with AbortController), and popstate hiC for opaque Request bodies', async () => {
  let resolveSlowSearch = null;
  let abortedSignals = 0;
  let searchNetworkCalls = 0;
  const fetchImpl = async (url, init) => {
    const u = typeof url === 'string' ? url : url.url;
    if (u.includes('/search')) {
      searchNetworkCalls += 1;
      const sig = init?.signal || (typeof url === 'object' ? url?.signal : null);
      if (sig) {
        sig.addEventListener('abort', () => {
          abortedSignals += 1;
        });
      }
      const rawBody = typeof init?.body === 'string' ? init.body : await url.clone().text();
      const parsed = JSON.parse(rawBody);
      if (parsed.query === 'slow-abort') {
        return new Promise((resolve) => {
          resolveSlowSearch = () =>
            resolve(new Response(JSON.stringify({ query: 'slow-abort' }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        });
      }
      return new Response(JSON.stringify({ contents: { q: parsed.query } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const { win, stats, emitDoc, emitWin } = makeWatchTurboEnv({ fetchImpl, hasJsonParseHook: true });

  // 1. Enter on search input prefetches 'rust lang', then opaque Request hits srC
  const inp = {
    name: 'search_query',
    value: 'rust lang',
    closest: (sel) => (sel.includes('searchbox') ? {} : null),
  };
  emitDoc('keydown', { key: 'Enter', target: inp });
  await wait(25);
  assert.equal(searchNetworkCalls, 1);

  const opaqueSearchReq = new Request('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({ query: 'rust lang' }),
  });
  const res1 = await win.fetch(opaqueSearchReq);
  const data1 = await res1.json();
  assert.equal(data1.contents.q, 'rust lang');
  assert.equal(searchNetworkCalls, 1, 'Opaque search Request must hit prefetched cache without duplicate fetch');
  assert.equal(stats.browseHits, 1);

  // 2. popstate back-nav opaque search Request fetches fresh network response (zero multi-MB hiC buffering)
  emitWin('popstate', {});
  const opaqueBackReq = new Request('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({ query: 'rust lang' }),
  });
  const resBack = await win.fetch(opaqueBackReq);
  const dataBack = await resBack.json();
  assert.equal(dataBack.contents.q, 'rust lang');
  assert.equal(searchNetworkCalls, 2, 'popstate opaque search must fetch fresh without stale hiC');
  assert.equal(stats.browseHits, 1);

  // 3. In-flight search abort propagates to prefetch AbortController
  const inpSlow = { name: 'search_query', value: 'slow-abort', closest: () => ({}) };
  emitDoc('keydown', { key: 'Enter', target: inpSlow });
  const reqAc = new AbortController();
  const opaqueSlowReq = new Request('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({ query: 'slow-abort' }),
    signal: reqAc.signal,
  });
  const pSlow = win.fetch(opaqueSlowReq);
  const pSlowHandled = pSlow.catch((err) => err);
  await wait(10);
  reqAc.abort();
  await wait(10);
  assert.equal(abortedSignals, 1, 'Aborting consumer search Request must abort in-flight prefetch');
  resolveSlowSearch?.();
  const slowErr = await pSlowHandled;
  assert.equal(slowErr?.name, 'AbortError');
});

// L5: ytcfg.set(obj) invokes onAuthConfigReady AFTER origSet stores config
test('L5: ytcfg.set(obj) invokes ctx.onAuthConfigReady after origSet persists LOGGED_IN and USER_SESSION_ID', () => {
  const store = {};
  const ytcfg = {
    data_: store,
    d() { return store; },
    get(k) { return store[k]; },
    set(a, b) {
      if (a && typeof a === 'object') Object.assign(store, a);
      else store[a] = b;
    },
  };
  let observedLoggedIn = null;
  let observedUid = null;
  const win = { ytcfg };
  const ctx = {
    win,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    onAuthConfigReady: () => {
      observedLoggedIn = win.ytcfg.get('LOGGED_IN');
      observedUid = win.ytcfg.get('USER_SESSION_ID');
    },
  };
  installYtcfgPatcher(ctx);
  win.ytcfg.set({ LOGGED_IN: true, USER_SESSION_ID: 'uid_999' });
  assert.equal(observedLoggedIn, true);
  assert.equal(observedUid, 'uid_999');
});

// L6: capture listeners attach immediately at document_start + yt-navigate-start preserves prevNavB on /@handle
test('L6: watch-turbo attaches pointerdown immediately before DOMContentLoaded and preserves prevNavB on /@handle nav', async () => {
  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url: String(url), init });
    return new Response(JSON.stringify({ header: { ok: true } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const { win, stats, emitDoc, emitWin, docListeners } = makeWatchTurboEnv({
    readyState: 'loading',
    fetchImpl,
  });

  // Pointerdown listener must already be attached while readyState === 'loading'
  assert.ok((docListeners.get('pointerdown') || []).length >= 1);

  // Pointerdown on /@Handle channel link sets navB and prefetches browse
  const chanAnchor = {
    href: 'https://www.youtube.com/@CoolCreator',
    data: {
      navigationEndpoint: {
        browseEndpoint: { browseId: 'UCcool123', canonicalBaseUrl: '/@CoolCreator' },
      },
    },
  };
  chanAnchor.closest = (sel) => (sel === 'a[href]' ? chanAnchor : null);

  emitDoc('pointerdown', { button: 0, target: chanAnchor });
  await wait(25);
  assert.equal(fetchCalls.length, 1);

  // Sparse yt-navigate-start to /@CoolCreator (no browseEndpoint) must preserve prevNavB -> zero-clone fast path!
  emitWin('yt-navigate-start', { detail: { url: '/@CoolCreator' } });
  let cloneCalled = false;
  const opaqueBrowseReq = {
    url: 'https://www.youtube.com/youtubei/v1/browse?prettyPrint=false',
    method: 'POST',
    body: {},
    clone() {
      cloneCalled = true;
      throw new Error('Should hit preserved prevNavB without cloning');
    },
  };
  const res = await win.fetch(opaqueBrowseReq);
  assert.equal(res.status, 200);
  assert.equal(cloneCalled, false);
  assert.equal(stats.browseHits, 1);
});

// L8: page-load-accelerator static preconnects, cssUrl intent preload, O(1) isAssetAlreadyLoaded, existing ytInitialPlayerResponse + hlsManifestUrl
test('L8: page-load-accelerator skips querySelectorAll/ResourceTiming on loading, warms existing ytInitialPlayerResponse & hlsManifestUrl', () => {
  const appended = [];
  let qsaCalls = 0;
  let perfCalls = 0;
  const doc = {
    readyState: 'loading',
    scripts: [],
    head: { appendChild: (el) => appended.push(el) },
    createElement: (tag) => ({ tag, setAttribute() {}, addEventListener() {} }),
    addEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => {
      qsaCalls += 1;
      return [];
    },
  };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=live1234567', origin: 'https://www.youtube.com', pathname: '/watch' },
    ytInitialPlayerResponse: {
      streamingData: { hlsManifestUrl: 'https://rr2---sn-live.googlevideo.com/manifest.m3u8' },
    },
    ytcfg: {
      get: (k) =>
        k === 'WEB_PLAYER_CONTEXT_CONFIGS'
          ? {
              WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH: {
                jsUrl: '/s/player/deadbeef/base.js',
                cssUrl: '/s/player/deadbeef/www-player.css',
              },
            }
          : undefined,
    },
    performance: {
      getEntriesByType: () => {
        perfCalls += 1;
        return [];
      },
    },
    addEventListener: () => {},
  };
  const acc = installPageLoadAccelerator({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
    useUnifiedFetch: true,
  });

  // Already-existing ytInitialPlayerResponse with hlsManifestUrl must be warmed immediately
  assert.ok(appended.some((el) => el.rel === 'preconnect' && el.href === 'https://rr2---sn-live.googlevideo.com'));

  // warmPlayerAssetsForIntent preloads both base.js and www-player.css without calling querySelectorAll or ResourceTiming while loading
  acc.warmPlayerAssetsForIntent();
  const preloads = appended.filter((el) => el.rel === 'preload').map((el) => el.href);
  assert.deepEqual(preloads, ['/s/player/deadbeef/base.js', '/s/player/deadbeef/www-player.css']);
  assert.equal(qsaCalls, 0, 'Must not call querySelectorAll when doc.scripts and querySelector are available');
  assert.equal(perfCalls, 0, 'Must not scan performance.getEntriesByType while doc.readyState is loading');
});

// L9: Shorts prefetch AbortController on nav-away + yt-lockup-view-model channel link extraction
test('L9: Shorts prefetches abort on nav-away and extractBrowseTargetFromAnchor supports yt-lockup-view-model channel links', async () => {
  let abortedCount = 0;
  const fetchImpl = (url, init) => {
    if (init?.signal) {
      init.signal.addEventListener('abort', () => {
        abortedCount += 1;
      });
    }
    return new Promise(() => {}); // stays pending until aborted
  };
  const { emitDoc, emitWin } = makeWatchTurboEnv({ pathname: '/shorts/curShort001', fetchImpl });

  const shortAnchor = { href: 'https://www.youtube.com/shorts/nxtShort002' };
  shortAnchor.closest = (sel) => (sel === 'a[href]' ? shortAnchor : null);
  emitDoc('pointerdown', { button: 0, target: shortAnchor });
  await wait(10);

  // Navigate away from Shorts -> must abort unclaimed Shorts in-flight fetches (reel + player)
  emitWin('yt-navigate-start', { detail: { url: '/watch?v=regularVid1' } });
  assert.ok(abortedCount >= 1, 'Navigating away from Shorts must abort unclaimed Shorts prefetches');

  // yt-lockup-view-model channel link extraction
  const lockupHost = {
    data: {
      metadata: {
        lockupMetadataViewModel: {
          image: {
            decoratedAvatarViewModel: {
              rendererContext: {
                commandContext: {
                  onTap: {
                    innertubeCommand: {
                      browseEndpoint: {
                        browseId: 'UClockupChan99',
                        canonicalBaseUrl: '/@LockupCreator',
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
  const lockupAnchor = {
    href: 'https://www.youtube.com/@LockupCreator',
    closest: (sel) => (sel.includes('yt-lockup-view-model') ? lockupHost : null),
  };
  const extracted = extractBrowseTargetFromAnchor(lockupAnchor, 'https://www.youtube.com');
  assert.deepEqual(extracted, { browseId: 'UClockupChan99' });
});

// L10: background.js tabs.onUpdated early return, SB 8s timeout, and L2 burst coalescing
test('L10: background.js early-returns tabs.onUpdated when !autoDiscardEnabled, aborts hung SB fetch, and coalesces burst L2 writes', async () => {
  const code =
    fs.readFileSync(path.resolve(__dirname, '../src/background/caches.js'), 'utf8') +
    '\n' +
    fs.readFileSync(BG_PATH, 'utf8');
  let onUpdatedCb = null;
  let onMessageCb = null;
  let urlCtorCalls = 0;
  let sessionSetCalls = 0;
  let sbAbortCount = 0;
  const scheduledTimeouts = [];

  const sandbox = {
    URL: class TrackedURL extends URL {
      constructor(...a) {
        urlCtorCalls += 1;
        super(...a);
      }
    },
    TextEncoder,
    Uint8Array,
    crypto: globalThis.crypto,
    AbortController,
    setTimeout: (fn, ms) => {
      const id = scheduledTimeouts.length + 1;
      scheduledTimeouts.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const t = scheduledTimeouts.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    fetch: (url, init) => {
      if (String(url).includes('hang')) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            sbAbortCount += 1;
            reject(new Error('aborted'));
          });
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => [],
      });
    },
    chrome: {
      storage: {
        local: { get: async () => ({ ytHyperOptConfig: { enabled: true, autoDiscardBackgroundTabs: false } }), set: async () => {} },
        session: {
          get: async () => ({ ytHyperOptBgInit: { autoDiscardEnabled: false } }),
          set: async () => {
            sessionSetCalls += 1;
          },
        },
        onChanged: { addListener() {} },
      },
      tabs: {
        onActivated: { addListener() {} },
        onUpdated: { addListener: (fn) => { onUpdatedCb = fn; } },
        onRemoved: { addListener() {} },
      },
      runtime: {
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
        onMessage: { addListener: (fn) => { onMessageCb = fn; } },
      },
      alarms: { onAlarm: { addListener() {} } },
      commands: { onCommand: { addListener() {} } },
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);
  await wait(20);

  // 1. tabs.onUpdated early-returns without invoking URL constructor when !autoDiscardEnabled
  urlCtorCalls = 0;
  onUpdatedCb(1, { status: 'complete' }, { url: 'https://example.com/page' });
  onUpdatedCb(2, { audible: true }, { url: 'https://www.youtube.com/watch?v=abc' });
  assert.equal(urlCtorCalls, 0, 'tabs.onUpdated must early-return without new URL() when autoDiscardEnabled is false');

  // 2. Burst SponsorBlock L2 writes coalesce (2 rapid fetches -> 1 immediate L2 write + 1 trailing timer)
  const sendMsg = (msg) => new Promise((resolve) => onMessageCb(msg, {}, resolve));
  await sendMsg({ type: 'SB_FETCH_SEGMENTS', videoId: 'burstVid001', categories: ['sponsor'] });
  await sendMsg({ type: 'SB_FETCH_SEGMENTS', videoId: 'burstVid002', categories: ['sponsor'] });
  await wait(10);
  assert.equal(sessionSetCalls, 1, 'Second rapid SB miss within 500ms must coalesce into trailing L2 write');
  const trailingTimer = scheduledTimeouts.find((t) => t.ms === 500 && !t.cleared);
  assert.ok(trailingTimer, 'Trailing 500ms Chromium SW L2 write timer must be scheduled');
  trailingTimer.fn();
  await wait(10);
  assert.equal(sessionSetCalls, 2);

  // 3. Hung SponsorBlock fetch is aborted by 8000ms timeout
  const origFetch = sandbox.fetch;
  sandbox.fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        sbAbortCount += 1;
        reject(new Error('timeout abort'));
      });
    });
  const hungPromise = sendMsg({ type: 'SB_FETCH_SEGMENTS', videoId: 'hungVid0001', categories: ['sponsor'] });
  await wait(15);
  const timeout8s = scheduledTimeouts.find((t) => t.ms === 8000 && !t.cleared);
  assert.ok(timeout8s, '8000ms timeout must be armed on SponsorBlock fetch');
  timeout8s.fn();
  const hungRes = await hungPromise;
  assert.equal(sbAbortCount, 1);
  assert.equal(hungRes.ok, false);
  sandbox.fetch = origFetch;
});
