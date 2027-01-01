import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { createBrowseSearchHandlers } from '../src/core/watch-turbo/browse-search-handler.js';
import { makeAbortError } from '../src/core/dom-helpers.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeHarness(configOverrides = {}, responseFactory = null, { fastTimers = true } = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const networkCalls = [];
  const config = { ...DEFAULT_CONFIG, warpBrowsePrefetch: true, ...configOverrides };
  const stats = createStats();

  const doc = {
    hidden: false,
    head: { appendChild: () => {} },
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
    removeEventListener: () => {},
    querySelector: (sel) => (sel.includes('video') ? { readyState: 3, paused: false, isConnected: true } : null),
    querySelectorAll: () => [],
    getElementById: () => null,
  };

  const win = {
    location: {
      href: 'https://www.youtube.com/watch?v=vidPred01',
      origin: 'https://www.youtube.com',
      pathname: '/watch',
      search: '?v=vidPred01',
    },
    navigator: { connection: { saveData: false } },
    ytcfg: {
      data_: {
        LOGGED_IN: true,
        SESSION_INDEX: '0',
        INNERTUBE_CONTEXT: {
          client: {
            clientName: 'WEB',
            clientScreen: 'WATCH',
            mainAppWebInfo: { graftUrl: '/watch?v=vidPred01' },
          },
        },
        EXPERIMENT_FLAGS: { web_streaming_watch: true },
      },
      d() { return this.data_; },
    },
    Response: globalThis.Response,
    Request: globalThis.Request,
    AbortController: globalThis.AbortController,
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener: () => {},
  };

  const baseFetch = async (url, init) => {
    const urlStr = typeof url === 'string' ? url : url.url;
    const entry = { url: urlStr, body: typeof init?.body === 'string' ? init.body : '', signal: init?.signal, aborted: false };
    if (init?.signal && typeof init.signal.addEventListener === 'function') {
      init.signal.addEventListener('abort', () => { entry.aborted = true; });
    }
    networkCalls.push(entry);
    if (urlStr.includes('/youtubei/v1/next')) {
      return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (typeof responseFactory === 'function') {
      const r = responseFactory(urlStr, init);
      if (r) return r;
    }
    return new Response(JSON.stringify({ contents: { ok: true, n: networkCalls.length } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  win.fetch = baseFetch;

  const fastTimeout = (fn, ms) => globalThis.setTimeout(fn, fastTimers ? Math.min(ms, 40) : ms);
  win.setTimeout = fastTimeout;
  win.clearTimeout = globalThis.clearTimeout;

  const handle = installWatchTurbo({
    win,
    doc,
    config,
    stats,
    natives: { setTimeout: fastTimeout, clearTimeout: globalThis.clearTimeout, fetch: baseFetch },
    useUnifiedFetch: true,
    useUnifiedPointer: false,
  });

  const emitDoc = (type, evt) => {
    for (const fn of docListeners.get(type) || []) fn(evt);
  };

  const primeAuth = async () => {
    await handle.handleFetch(
      '/youtubei/v1/next',
      { method: 'POST', headers: { Authorization: 'SAPISIDHASH xyz' }, body: '{}' },
      '/youtubei/v1/next',
      baseFetch,
      win,
      ['/youtubei/v1/next', { method: 'POST', headers: { Authorization: 'SAPISIDHASH xyz' }, body: '{}' }]
    );
    handle.captureFromFetch('/youtubei/v1/next', { headers: { Authorization: 'SAPISIDHASH xyz' } });
  };

  return { win, doc, config, stats, networkCalls, baseFetch, handle, emitDoc, primeAuth };
}

function homeAnchor() {
  const anchor = {
    href: 'https://www.youtube.com/',
    target: '',
    hasAttribute: () => false,
    closest: (sel) => (sel.includes('a') ? anchor : null),
  };
  return anchor;
}

test('predictive-browse hang: non-200 /browse prefetch cancels body', async () => {
  let cancelCalls = 0;
  const h = makeHarness({}, (url) => {
    if (url.includes('/browse')) {
      return Promise.resolve({
        status: 404,
        statusText: 'Not Found',
        headers: { get: () => 'application/json' },
        body: { cancel: () => { cancelCalls += 1; return Promise.resolve(); } },
        text: async () => 'nope',
        arrayBuffer: async () => new Uint8Array().buffer,
      });
    }
    return null;
  });
  await h.primeAuth();
  const anchor = homeAnchor();
  h.emitDoc('pointerdown', { button: 0, target: anchor });
  await wait(80);
  assert.ok(cancelCalls >= 1, 'non-200 response body must be cancelled');
});

test('predictive-browse hang: hanging /browse body aborts at timer and cancels body', async () => {
  let bodyCancelled = false;
  let capturedSignal = null;
  const h = makeHarness({}, (url, init) => {
    if (url.includes('/browse')) {
      capturedSignal = init?.signal;
      return Promise.resolve({
        status: 200,
        statusText: 'OK',
        headers: { get: () => 'application/json' },
        body: {
          cancel: () => {
            bodyCancelled = true;
            return Promise.resolve();
          },
        },
        text: () => new Promise((_, reject) => {
          if (init?.signal) {
            init.signal.addEventListener('abort', () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }
        }),
        arrayBuffer: () => new Promise(() => {}),
      });
    }
    return null;
  });
  await h.primeAuth();
  const anchor = homeAnchor();
  h.emitDoc('pointerdown', { button: 0, target: anchor });
  await wait(200);
  assert.ok(capturedSignal && capturedSignal.aborted, 'prefetch abortController must be aborted at timer');
  assert.equal(bodyCancelled, true, 'hanging body must be cancelled after abort');
});

// ---------------------------------------------------------------------------
// browse-search-handler
// ---------------------------------------------------------------------------
function makeRuntime() {
  return {
    wGen: 1, actPf: 0, nextC: new Map(), nextF: new Map(), nextAbortControllers: new Map(),
    gwC: new Map(), gwF: new Map(), brC: new Map(), brF: new Map(), srC: new Map(), srF: new Map(),
    hiC: new Map(), cap: { context: { client: 'WEB' } }, capCtx() {}, capFetch: () => {},
    navW: null, navB: null, navS: null, popUntil: 0, authKey: () => 'auth', authHdr: () => ({}),
    ctx: () => ({ client: 'WEB' }), apiUrl: (name) => `https://www.youtube.com/youtubei/v1/${name}`,
    canStart: () => true, nf: () => Promise.resolve(null), enc: () => new TextEncoder(), dec: () => new TextDecoder(),
    curVid: () => null, abortHover: () => {},
  };
}

function makeWin() {
  return { location: { href: 'https://www.youtube.com/watch?v=x', origin: 'https://www.youtube.com', pathname: '/watch' }, Response: globalThis.Response };
}

function makeHist() {
  return { invFeed: () => {}, tap: (res) => res, recText: () => {}, lookup: () => null };
}

test('browse-search-handler: blocked /browse flight + aborted reqSignal rejects AbortError without fallback', async () => {
  const win = makeWin();
  const config = { warpBrowsePrefetch: true, trimWatchPayload: false };
  const stats = { browseHits: 0 };
  const ctx = { win, config, stats, hasJsonParseHook: true };
  const rt = makeRuntime();
  const hist = makeHist();
  const { handleBrowse } = createBrowseSearchHandlers(ctx, rt, hist);

  const browseId = 'FEwhat_to_watch';
  const ac = new AbortController();
  rt.brF.set(browseId, { promise: new Promise(() => {}), claimed: false, abortController: ac });

  const reqAc = new AbortController();
  reqAc.abort();
  const init = { method: 'POST', body: JSON.stringify({ browseId }), signal: reqAc.signal };
  const url = 'https://www.youtube.com/youtubei/v1/browse';
  let baseFetchCalls = 0;
  const baseFetch = async () => { baseFetchCalls += 1; return new Response(JSON.stringify({ fresh: true }), { status: 200 }); };

  await assert.rejects(
    handleBrowse(url, init, url, baseFetch, undefined, [url, init]),
    (err) => err && err.name === 'AbortError'
  );
  assert.equal(baseFetchCalls, 0, 'aborted request must not fallback');
});

test('browse-search-handler: blocked /browse flight rejecting falls back to baseFetch once', async () => {
  const win = makeWin();
  const config = { warpBrowsePrefetch: true, trimWatchPayload: false };
  const stats = { browseHits: 0 };
  const ctx = { win, config, stats, hasJsonParseHook: true };
  const rt = makeRuntime();
  const hist = makeHist();
  const { handleBrowse } = createBrowseSearchHandlers(ctx, rt, hist);

  const browseId = 'FEwhat_to_watch';
  const ac = new AbortController();
  rt.brF.set(browseId, { promise: Promise.reject(new Error('boom')), claimed: false, abortController: ac });

  const init = { method: 'POST', body: JSON.stringify({ browseId }) };
  const url = 'https://www.youtube.com/youtubei/v1/browse';
  let baseFetchCalls = 0;
  const baseFetch = async () => { baseFetchCalls += 1; return new Response(JSON.stringify({ fresh: true }), { status: 200 }); };

  const res = await handleBrowse(url, init, url, baseFetch, undefined, [url, init]);
  assert.equal(baseFetchCalls, 1, 'fallback must call baseFetch exactly once');
  assert.equal(res.status, 200);
});

test('browse-search-handler: successful claimed /browse flight returns cached response', async () => {
  const win = makeWin();
  const config = { warpBrowsePrefetch: true, trimWatchPayload: false };
  const stats = { browseHits: 0 };
  const ctx = { win, config, stats, hasJsonParseHook: true };
  const rt = makeRuntime();
  const hist = makeHist();
  const { handleBrowse } = createBrowseSearchHandlers(ctx, rt, hist);

  const browseId = 'FEwhat_to_watch';
  const rec = { bodyText: '{"ok":true}', status: 200, statusText: 'OK', contentType: 'application/json', expiresAt: Date.now() + 1000 };
  const ac = new AbortController();
  rt.brF.set(browseId, { promise: Promise.resolve(rec), claimed: false, abortController: ac });

  const init = { method: 'POST', body: JSON.stringify({ browseId }) };
  const url = 'https://www.youtube.com/youtubei/v1/browse';
  const baseFetch = async () => new Response(JSON.stringify({ fresh: true }), { status: 200 });

  const res = await handleBrowse(url, init, url, baseFetch, undefined, [url, init]);
  assert.equal(res.status, 200);
});

test('browse-search-handler: blocked /search flight + aborted reqSignal rejects AbortError without fallback', async () => {
  const win = makeWin();
  const config = { warpBrowsePrefetch: true, trimWatchPayload: false };
  const stats = { browseHits: 0 };
  const ctx = { win, config, stats, hasJsonParseHook: true };
  const rt = makeRuntime();
  const hist = makeHist();
  const { handleSearch } = createBrowseSearchHandlers(ctx, rt, hist);

  const q = 'cats';
  const authKey = 'auth';
  const sKey = `${q}::${authKey}`;
  const ac = new AbortController();
  rt.srF.set(sKey, { promise: new Promise(() => {}), claimed: false, abortController: ac });

  const reqAc = new AbortController();
  reqAc.abort();
  const init = { method: 'POST', body: JSON.stringify({ query: q }), signal: reqAc.signal };
  const url = 'https://www.youtube.com/youtubei/v1/search';
  let baseFetchCalls = 0;
  const baseFetch = async () => { baseFetchCalls += 1; return new Response(JSON.stringify({ fresh: true }), { status: 200 }); };

  await assert.rejects(
    handleSearch(url, init, url, baseFetch, undefined, [url, init]),
    (err) => err && err.name === 'AbortError'
  );
  assert.equal(baseFetchCalls, 0, 'aborted request must not fallback');
});

test('browse-search-handler: blocked /search flight rejecting falls back to baseFetch once', async () => {
  const win = makeWin();
  const config = { warpBrowsePrefetch: true, trimWatchPayload: false };
  const stats = { browseHits: 0 };
  const ctx = { win, config, stats, hasJsonParseHook: true };
  const rt = makeRuntime();
  const hist = makeHist();
  const { handleSearch } = createBrowseSearchHandlers(ctx, rt, hist);

  const q = 'cats';
  const authKey = 'auth';
  const sKey = `${q}::${authKey}`;
  const ac = new AbortController();
  rt.srF.set(sKey, { promise: Promise.reject(new Error('boom')), claimed: false, abortController: ac });

  const init = { method: 'POST', body: JSON.stringify({ query: q }) };
  const url = 'https://www.youtube.com/youtubei/v1/search';
  let baseFetchCalls = 0;
  const baseFetch = async () => { baseFetchCalls += 1; return new Response(JSON.stringify({ fresh: true }), { status: 200 }); };

  const res = await handleSearch(url, init, url, baseFetch, undefined, [url, init]);
  assert.equal(baseFetchCalls, 1, 'fallback must call baseFetch exactly once');
  assert.equal(res.status, 200);
});