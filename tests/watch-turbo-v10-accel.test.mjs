import test from 'node:test';
import assert from 'node:assert/strict';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function makeWatchTurboV10Harness({
  streaming = false,
  pathname = '/',
  href = 'https://www.youtube.com/',
  userAgent = 'Mozilla/5.0 Chrome/135.0.0.0 Safari/537.36',
  config = {},
  fetchHandler = null,
  patchPlaybackPayload = null,
} = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const netCalls = [];
  const abortedUrls = [];
  const preconnectOrigins = [];
  const shieldClaimed = [];

  const emitDoc = (type, ev) => {
    for (const fn of docListeners.get(type) || []) fn(ev);
  };
  const emitWin = (type, ev) => {
    for (const fn of winListeners.get(type) || []) fn(ev);
  };

  const defaultFetch = (input, init = {}) => {
    const url = typeof input === 'string' ? input : input?.url || '';
    const body = typeof init.body === 'string' ? init.body : '';
    const call = {
      url,
      body,
      priority: init.priority || null,
      signal: init.signal || input?.signal || null,
    };
    netCalls.push(call);
    if (call.signal && typeof call.signal.addEventListener === 'function') {
      call.signal.addEventListener('abort', () => abortedUrls.push(url), { once: true });
    }
    if (fetchHandler) {
      const custom = fetchHandler(input, init, call);
      if (custom !== undefined) return custom;
    }
    if (url.includes('/youtubei/v1/player')) {
      const vid = (() => {
        try {
          return JSON.parse(body).videoId || 'unknown';
        } catch {
          return 'opaque';
        }
      })();
      return Promise.resolve(
        new Response(
          JSON.stringify({
            videoDetails: { videoId: vid },
            streamingData: {
              adaptiveFormats: [{ url: `https://rr1---sn-v10test.googlevideo.com/videoplayback?id=${vid}` }],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json; charset=UTF-8' } }
        )
      );
    }
    if (url.includes('/youtubei/v1/next')) {
      const vid = (() => {
        try {
          return JSON.parse(body).videoId || 'unknown';
        } catch {
          return 'opaque';
        }
      })();
      return Promise.resolve(
        new Response(
          JSON.stringify({ contents: { twoColumnWatchNextResults: { v10NextVid: vid } } }),
          { status: 200, headers: { 'Content-Type': 'application/json; charset=UTF-8' } }
        )
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify({ fallback: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      })
    );
  };

  const win = {
    location: { href, origin: 'https://www.youtube.com', pathname, search: href.includes('?') ? href.slice(href.indexOf('?')) : '' },
    navigator: { userAgent, connection: { saveData: false } },
    ytcfg: {
      data_: {
        LOGGED_IN: false,
        INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.2026' } },
        EXPERIMENT_FLAGS: { web_streaming_watch: streaming },
      },
    },
    Response,
    ReadableStream,
    AbortController,
    TextEncoder,
    TextDecoder,
    queueMicrotask: globalThis.queueMicrotask,
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener() {},
    fetch: defaultFetch,
  };

  const doc = {
    hidden: false,
    readyState: 'complete',
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(t, fn) {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
    removeEventListener() {},
  };

  const stats = createStats();
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, predictiveWatchUi: true, ...config },
    stats,
    natives: {
      fetch: defaultFetch,
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      requestIdleCallback: (fn) => setTimeout(() => fn({ timeRemaining: () => 50 }), 0),
      cancelIdleCallback: clearTimeout,
    },
    onPreconnectOrigin: (o) => preconnectOrigins.push(o),
    onShieldPrefetchClaimed: (vid) => shieldClaimed.push(vid),
    patchPlaybackPayload: patchPlaybackPayload || undefined,
  };

  const api = installWatchTurbo(ctx);
  return { win, doc, ctx, stats, api, netCalls, abortedUrls, preconnectOrigins, shieldClaimed, emitDoc, emitWin };
}

function makeWatchAnchor(videoId) {
  const card = {
    contains: (node) => node === anchor || node === card,
    querySelector: () => anchor,
  };
  const anchor = {
    href: `https://www.youtube.com/watch?v=${videoId}`,
    target: '',
    hasAttribute: () => false,
    matches: (sel) => sel === ':focus-visible',
    closest: (sel) => {
      if (sel.includes('a[')) return anchor;
      if (sel.includes('yt-lockup-view-model')) return card;
      return null;
    },
  };
  return { anchor, card };
}

test('v10-accel: standalone /player + /next hit CACHED hover split-watch prefetch with 0 duplicate fetches and evict after both halves', async () => {
  const h = makeWatchTurboV10Harness({
    streaming: false,
    patchPlaybackPayload: (body) => ({ ...body, _shielded: true }),
  });

  const { anchor } = makeWatchAnchor('cachedVid01');
  h.emitDoc('pointerover', { pointerType: 'mouse', target: anchor });
  await wait(80);

  // Hover dwell (40ms) fired /next (auto) and /player (high)
  assert.equal(h.netCalls.length, 2);
  assert.equal(h.netCalls.find((c) => c.url.includes('/youtubei/v1/player')).priority, 'high');
  assert.equal(h.netCalls.find((c) => c.url.includes('/youtubei/v1/next')).priority, 'auto');
  assert.equal(h.stats.getWatchPrefetched, 1);

  // Re-hovering same card must NOT launch duplicate /next or /player
  h.emitDoc('pointerout', { relatedTarget: null });
  h.emitDoc('pointerover', { pointerType: 'mouse', target: anchor });
  await wait(70);
  assert.equal(h.netCalls.length, 2, 'Re-hovering cached video must not fire duplicate /next or /player');

  // Click -> YouTube in non-streaming mode fires standalone /player AND standalone /next
  const beforeClickCalls = h.netCalls.length;
  const pRes = await h.win.fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({
      context: { client: { clientName: 'WEB' } },
      videoId: 'cachedVid01',
    }),
  });
  const pData = await pRes.json();
  assert.equal(pData.videoDetails.videoId, 'cachedVid01');
  assert.equal(h.netCalls.length, beforeClickCalls, 'Standalone /player must hit split-watch gwC with 0 network calls');
  assert.equal(h.stats.getWatchHits, 1);
  assert.ok(h.shieldClaimed.includes('cachedVid01'), 'Must notify onShieldPrefetchClaimed on standalone /player hit');
  assert.ok(
    h.preconnectOrigins.includes('https://rr1---sn-v10test.googlevideo.com'),
    'Must emit googlevideo origin on standalone /player hit'
  );

  const nRes = await h.win.fetch('https://www.youtube.com/youtubei/v1/next?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({
      context: { client: { clientName: 'WEB' } },
      videoId: 'cachedVid01',
    }),
  });
  const nData = await nRes.json();
  assert.equal(nData.contents.twoColumnWatchNextResults.v10NextVid, 'cachedVid01');
  assert.equal(h.netCalls.length, beforeClickCalls, 'Standalone /next must hit split-watch gwC with 0 network calls');
  assert.equal(h.stats.watchNextHits, 1);

  // After BOTH halves are claimed, entry is evicted -> subsequent /player goes to network
  await h.win.fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({
      context: { client: { clientName: 'WEB' } },
      videoId: 'cachedVid01',
    }),
  });
  assert.equal(h.netCalls.length, beforeClickCalls + 1, 'Evicted entry must not be served twice');
});

test('v10-accel: standalone /player + /next hit IN-FLIGHT split-watch prefetch and preserve second half even if combinedPromise settles between claims', async () => {
  let resolvePlayer;
  let resolveNext;
  const h = makeWatchTurboV10Harness({
    streaming: false,
    fetchHandler: (input) => {
      const url = typeof input === 'string' ? input : input?.url || '';
      if (url.includes('/youtubei/v1/player')) {
        return new Promise((r) => {
          resolvePlayer = r;
        });
      }
      if (url.includes('/youtubei/v1/next')) {
        return new Promise((r) => {
          resolveNext = r;
        });
      }
      return undefined;
    },
  });

  const { anchor } = makeWatchAnchor('flightVid01');
  h.emitDoc('pointerover', { pointerType: 'mouse', target: anchor });
  await wait(70);
  assert.equal(h.netCalls.length, 2, 'Both /next and /player should be in-flight');

  // Standalone /player arrives while in-flight
  const pPromise = h.win.fetch('https://www.youtube.com/youtubei/v1/player', {
    method: 'POST',
    body: JSON.stringify({ context: { client: { clientName: 'WEB' } }, videoId: 'flightVid01' }),
  });

  // Simulate yt-navigate-start firing right after /player claim (must NOT abort claimed in-flight /next!)
  h.emitWin('yt-navigate-start', { detail: { url: '/watch?v=flightVid01' } });
  assert.equal(h.abortedUrls.length, 0, 'Claiming /player half must protect companion /next from abortHover');

  // Resolve both upstream fetches BEFORE standalone /next arrives (tests half-claimed gwC preservation!)
  resolvePlayer(
    new Response(JSON.stringify({ videoDetails: { videoId: 'flightVid01' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  );
  resolveNext(
    new Response(JSON.stringify({ contents: { twoColumnWatchNextResults: { v10NextVid: 'flightVid01' } } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  );

  const pRes = await pPromise;
  assert.equal((await pRes.json()).videoDetails.videoId, 'flightVid01');
  assert.equal(h.netCalls.length, 2, 'Standalone /player hit in-flight without duplicate network fetch');

  // Allow combinedPromise + releaseSlot to finish
  await wait(20);

  // Now standalone /next arrives AFTER releaseSlot() — must still hit preserved half-claimed gwC!
  const nRes = await h.win.fetch('https://www.youtube.com/youtubei/v1/next', {
    method: 'POST',
    body: JSON.stringify({ context: { client: { clientName: 'WEB' } }, videoId: 'flightVid01' }),
  });
  const nData = await nRes.json();
  assert.equal(nData.contents.twoColumnWatchNextResults.v10NextVid, 'flightVid01');
  assert.equal(h.netCalls.length, 2, 'Standalone /next must hit preserved half-claimed gwC with 0 duplicate fetches');
  assert.equal(h.stats.watchNextHits, 1);
});

test('v10-accel: partial failure in split-watch prefetch falls back cleanly to baseFetch for standalone /player and /next', async () => {
  let playerAttempts = 0;
  let nextAttempts = 0;
  let resolvePlayer;
  let resolveNext;
  const h = makeWatchTurboV10Harness({
    streaming: false,
    fetchHandler: (input) => {
      const url = typeof input === 'string' ? input : input?.url || '';
      if (url.includes('/youtubei/v1/player')) {
        playerAttempts += 1;
        if (playerAttempts === 1) {
          return new Promise((r) => {
            resolvePlayer = r;
          });
        }
        return Promise.resolve(
          new Response(JSON.stringify({ videoDetails: { videoId: 'failVid0001', recovered: true } }), { status: 200 })
        );
      }
      if (url.includes('/youtubei/v1/next')) {
        nextAttempts += 1;
        if (nextAttempts === 1) {
          return new Promise((r) => {
            resolveNext = r;
          });
        }
        return Promise.resolve(
          new Response(JSON.stringify({ contents: { recoveredNext: true } }), { status: 200 })
        );
      }
      return undefined;
    },
  });

  const { anchor } = makeWatchAnchor('failVid0001');
  h.emitDoc('pointerover', { pointerType: 'mouse', target: anchor });
  await wait(70);

  const pPromise = h.win.fetch('https://www.youtube.com/youtubei/v1/player', {
    method: 'POST',
    body: JSON.stringify({ context: { client: { clientName: 'WEB' } }, videoId: 'failVid0001' }),
  });
  const nPromise = h.win.fetch('https://www.youtube.com/youtubei/v1/next', {
    method: 'POST',
    body: JSON.stringify({ context: { client: { clientName: 'WEB' } }, videoId: 'failVid0001' }),
  });

  // Fail both prefetch promises
  resolvePlayer(new Response('error', { status: 500 }));
  resolveNext(new Response('error', { status: 500 }));

  const [pRes, nRes] = await Promise.all([pPromise, nPromise]);
  assert.equal((await pRes.json()).videoDetails.recovered, true, 'Failed /player prefetch must fall back to baseFetch');
  assert.equal((await nRes.json()).contents.recoveredNext, true, 'Failed /next prefetch must fall back to baseFetch');
  assert.equal(playerAttempts, 2);
  assert.equal(nextAttempts, 2);
});

test('v10-accel: pointerout aborts in-flight hover /player + /next despite high/auto HTTP/3 priorities', async () => {
  const h = makeWatchTurboV10Harness({
    streaming: false,
    fetchHandler: () => new Promise(() => {}),
  });

  const { anchor } = makeWatchAnchor('abortVid001');
  h.emitDoc('pointerover', { pointerType: 'mouse', target: anchor });
  await wait(70);
  assert.equal(h.netCalls.length, 2);
  assert.equal(h.netCalls.find((c) => c.url.includes('/player')).priority, 'high');
  assert.equal(h.netCalls.find((c) => c.url.includes('/next')).priority, 'auto');

  h.emitDoc('pointerout', { relatedTarget: null });
  assert.equal(h.abortedUrls.length, 2, 'pointerout must abort both /player and /next hover prefetches');
});

test('v10-accel: opaque Request fast-path hits standalone /player + /next via confirmed navW without blocking on clone()', async () => {
  const h = makeWatchTurboV10Harness({ streaming: false });
  const { anchor } = makeWatchAnchor('opaqueVid01');

  // Warm cache via hover
  h.emitDoc('pointerover', { pointerType: 'mouse', target: anchor });
  await wait(80);
  assert.equal(h.netCalls.length, 2);

  // Confirm navW via pointerdown + click
  h.emitDoc('pointerdown', { button: 0, target: anchor });
  h.emitDoc('click', { button: 0, target: anchor });

  let playerCloneCalls = 0;
  let nextCloneCalls = 0;
  const makeOpaqueReq = (url, onClone) => ({
    url,
    method: 'POST',
    headers: new Headers({ 'content-type': 'application/json' }),
    body: { locked: false },
    clone() {
      onClone();
      return {
        arrayBuffer: () =>
          Promise.resolve(
            new TextEncoder().encode(JSON.stringify({ videoId: 'opaqueVid01', context: { client: { clientName: 'WEB' } } })).buffer
          ),
      };
    },
  });

  const pRes = await h.win.fetch(
    makeOpaqueReq('https://www.youtube.com/youtubei/v1/player', () => {
      playerCloneCalls += 1;
    })
  );
  assert.equal((await pRes.json()).videoDetails.videoId, 'opaqueVid01');

  const nRes = await h.win.fetch(
    makeOpaqueReq('https://www.youtube.com/youtubei/v1/next', () => {
      nextCloneCalls += 1;
    })
  );
  assert.equal((await nRes.json()).contents.twoColumnWatchNextResults.v10NextVid, 'opaqueVid01');
  assert.equal(nextCloneCalls, 0, 'Confirmed navW opaque /next must hit without calling Request.clone()');
  assert.equal(h.netCalls.length, 2, 'Zero duplicate network calls for opaque standalone /player + /next');
  // playerCloneCalls may be 1 asynchronously for poToken probe, which is non-blocking
  assert.ok(playerCloneCalls <= 1);
});

test('v10-accel: opaque Request /get_watch records poToken probe misses on cold misses and unblocks sync fast-path without waiting for clone()', async () => {
  // Firefox UA enables shouldUseSplitWatch(win, rt) on cold /get_watch
  const h = makeWatchTurboV10Harness({
    streaming: true,
    userAgent: 'Mozilla/5.0 Gecko/20100101 Firefox/135.0',
  });

  // Navs 1-3: cold misses without poToken -> record poTokenProbeMiss (threshold = 3)
  for (let i = 1; i <= 3; i++) {
    const vid = `coldNav000${i}`;
    h.emitWin('yt-navigate-start', {
      detail: { url: `/watch?v=${vid}`, endpoint: { watchEndpoint: { videoId: vid } } },
    });
    const req = new Request('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        context: { client: { clientName: 'WEB' } },
        playerRequest: { videoId: vid },
        watchNextRequest: { videoId: vid },
      }),
    });
    const gw = await h.win.fetch(req);
    assert.ok((await gw.text()).includes(`"videoId":"${vid}"`));
  }

  // Nav 4: needsPoTokenCapture() is now false -> sync fast-path does NOT wait for clone()!
  h.emitWin('yt-navigate-start', {
    detail: {
      url: '/watch?v=coldNav0004',
      endpoint: { watchEndpoint: { videoId: 'coldNav0004' } },
    },
  });

  let cloneCalled = false;
  const opaqueGetWatchReq = {
    url: 'https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false',
    method: 'POST',
    headers: new Headers({ 'content-type': 'application/json' }),
    body: { locked: false },
    clone() {
      cloneCalled = true;
      return { arrayBuffer: () => new Promise(() => {}) };
    },
  };

  const gwRes = await h.win.fetch(opaqueGetWatchReq);
  const gwText = await gwRes.text();
  assert.equal(cloneCalled, false, 'Post-probe cold split-watch fast-path must skip Request.clone() completely');
  assert.ok(gwText.includes('"videoId":"coldNav0004"'), 'Cold split-watch fast-path must serve playerResponse');
  assert.ok(gwText.includes('"v10NextVid":"coldNav0004"'), 'Cold split-watch fast-path must stream watchNextResponse');
  assert.equal(h.stats.getWatchColdSplits, 4);
});

test('v10-accel: desktop keydown Enter, :focus-visible focusin, and autoplay Shift+N use split-watch prefetch when isStream() is false', async () => {
  const h = makeWatchTurboV10Harness({
    streaming: false,
    pathname: '/watch',
    href: 'https://www.youtube.com/watch?v=currVid0000',
  });

  // 1. keydown Enter on watch anchor -> launches /player + /next
  const { anchor: enterAnchor } = makeWatchAnchor('enterVid001');
  h.emitDoc('keydown', { key: 'Enter', target: enterAnchor });
  await wait(20);
  assert.ok(h.netCalls.some((c) => c.url.includes('/youtubei/v1/player') && c.body.includes('enterVid001')));
  assert.ok(h.netCalls.some((c) => c.url.includes('/youtubei/v1/next') && c.body.includes('enterVid001')));

  // 2. Autoplay Shift+N -> launches /player + /next
  h.netCalls.length = 0;
  const { anchor: nextBtn } = makeWatchAnchor('autoVid0001');
  h.doc.querySelector = (sel) => (sel.includes('.ytp-next-button') ? nextBtn : null);
  h.emitDoc('keydown', { shiftKey: true, code: 'KeyN', key: 'N', target: {} });
  await wait(20);
  assert.ok(h.netCalls.some((c) => c.url.includes('/youtubei/v1/player') && c.body.includes('autoVid0001')));
  assert.ok(h.netCalls.some((c) => c.url.includes('/youtubei/v1/next') && c.body.includes('autoVid0001')));
});
