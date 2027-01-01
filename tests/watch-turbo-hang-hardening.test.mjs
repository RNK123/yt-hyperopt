import test from 'node:test';
import assert from 'node:assert/strict';

import {
  cancelStreamState,
  readRequestBodyJson,
  wtWaitFlightWithTimeoutAndAbort,
} from '../src/core/watch-turbo/body-utils.js';
import { createWatchTurboPrefetcher } from '../src/core/watch-turbo/prefetch.js';
import { createWatchNextHandler } from '../src/core/watch-turbo/watch-next-handler.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeRuntime(overrides = {}) {
  return {
    wGen: 1, actPf: 0, nextC: new Map(), nextF: new Map(), nextAbortControllers: new Map(),
    gwC: new Map(), gwF: new Map(), brC: new Map(), brF: new Map(), srC: new Map(), srF: new Map(),
    hiC: new Map(), cap: { context: { client: 'WEB' } }, capCtx() {}, capFetch: () => {},
    navW: null, popUntil: 0, authKey: () => 'auth', authHdr: () => ({}),
    ctx: () => ({ client: 'WEB' }), apiUrl: (name) => `https://www.youtube.com/youtubei/v1/${name}`,
    canStart: () => true, nf: () => Promise.resolve(null), enc: () => encoder, dec: () => decoder,
    curVid: () => null, abortHover: () => {}, ...overrides,
  };
}

const makeHist = () => ({ invFeed: () => {}, tap: (res) => res, recText: () => {}, lookup: () => null });
const makeBoost = () => ({ boost: () => {} });

function textResponse(text, status = 200) {
  return {
    status, statusText: 'OK', headers: { get: () => 'application/json; charset=UTF-8' },
    text: async () => text, arrayBuffer: async () => new TextEncoder().encode(text).buffer,
    body: new ReadableStream(),
  };
}

// ---------------------------------------------------------------------------
// 1. body-utils: wtWaitFlightWithTimeoutAndAbort / cancelStreamState / readRequestBodyJson
// ---------------------------------------------------------------------------

test('wtWaitFlightWithTimeoutAndAbort: never-resolving promise times out with TimeoutError and aborts controller', async () => {
  const ac = new AbortController();
  let abortedAt = null;
  const onAbort = () => { abortedAt = Date.now(); };
  ac.signal.addEventListener('abort', onAbort);

  const start = Date.now();
  await assert.rejects(
    wtWaitFlightWithTimeoutAndAbort(new Promise(() => {}), null, ac, 25),
    (err) => {
      assert.equal(err.name, 'TimeoutError');
      return true;
    }
  );
  const elapsed = Date.now() - start;
  assert.equal(ac.signal.aborted, true, 'abortController must be aborted on timeout');
  assert.ok(abortedAt !== null && abortedAt - start < 1000, 'abort must happen near timeout');
  assert.ok(elapsed < 1000, `timeout should fire quickly, took ${elapsed}ms`);
});

test('wtWaitFlightWithTimeoutAndAbort: pre-aborted signal rejects AbortError immediately without waiting timeout', async () => {
  const ac = new AbortController();
  const reqAc = new AbortController();
  reqAc.abort();

  const start = Date.now();
  await assert.rejects(
    wtWaitFlightWithTimeoutAndAbort(new Promise(() => {}), reqAc.signal, ac, 5000),
    (err) => {
      assert.equal(err.name, 'AbortError');
      return true;
    }
  );
  assert.ok(Date.now() - start < 200, 'must reject immediately for pre-aborted signal');
  assert.equal(ac.signal.aborted, true, 'downstream abortController must be aborted');
});

test('wtWaitFlightWithTimeoutAndAbort: signal aborted later rejects AbortError before timeout', async () => {
  const ac = new AbortController();
  const reqAc = new AbortController();

  const p = wtWaitFlightWithTimeoutAndAbort(new Promise(() => {}), reqAc.signal, ac, 5000);
  setTimeout(() => reqAc.abort(), 15);

  const start = Date.now();
  await assert.rejects(p, (err) => {
    assert.equal(err.name, 'AbortError');
    return true;
  });
  assert.ok(Date.now() - start < 1000, 'abort must reject well before the 5s timeout');
  assert.equal(ac.signal.aborted, true);
});

test('wtWaitFlightWithTimeoutAndAbort: success before timeout resolves and does not abort late', async () => {
  const ac = new AbortController();
  const result = await wtWaitFlightWithTimeoutAndAbort(
    Promise.resolve({ ok: true }),
    null,
    ac,
    30
  );
  assert.deepEqual(result, { ok: true });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(ac.signal.aborted, false, 'timer must be cleared after success (no late abort)');
});

test('cancelStreamState: calls onDone, cancels reader, and aborts abortController', async () => {
  let onDoneCalls = 0;
  let readerCancelCalls = 0;
  const ac = new AbortController();
  const st = {
    onDone: () => { onDoneCalls += 1; },
    reader: {
      cancel: () => {
        readerCancelCalls += 1;
        return Promise.resolve();
      },
    },
    abortController: ac,
    chunks: [new Uint8Array([1, 2, 3])],
    controller: {},
  };

  cancelStreamState(st);

  assert.equal(onDoneCalls, 1);
  assert.ok(readerCancelCalls >= 1, 'reader.cancel must be called');
  assert.equal(ac.signal.aborted, true);
  assert.equal(st.cancelled, true);
  assert.equal(st.onDone, null);
  assert.equal(st.abortController, null);
  assert.equal(st.chunks.length, 0);
});

test('readRequestBodyJson: hanging cloned.arrayBuffer() resolves null after ~450ms and cancels cloned body', async () => {
  let cancelCalls = 0;
  const cloned = {
    arrayBuffer: () => new Promise(() => {}),
    body: {
      cancel: () => {
        cancelCalls += 1;
        return Promise.resolve();
      },
    },
  };
  const input = {
    body: {},
    clone: () => cloned,
    headers: null,
  };

  const start = Date.now();
  const result = await readRequestBodyJson({}, () => decoder, input, undefined);
  const elapsed = Date.now() - start;

  assert.equal(result, null);
  assert.ok(elapsed >= 350, `expected timeout around 450ms, got ${elapsed}ms`);
  assert.ok(elapsed < 1500, `should resolve under 1.5s, got ${elapsed}ms`);
  assert.equal(cancelCalls, 1, 'cloned.body.cancel must be called on timeout');
});

// ---------------------------------------------------------------------------
// 2. prefetch: runWatchTextPrefetch hangs (body never resolves) and non-200 cancel
// ---------------------------------------------------------------------------

test('prefetch: hanging /next body aborts at timeout, decrements actPf and cleans flight maps', async () => {
  let bodyCancelled = false;
  let capturedSignal = null;
  const rt = makeRuntime({
    nf: (url, opts) => {
      capturedSignal = opts.signal;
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
          opts.signal.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
      });
    },
  });
  const config = { enabled: true, warpWatchPrefetch: true, trimWatchPayload: false };
  const stats = { watchNextPrefetched: 0 };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=curVid' },
    AbortController: globalThis.AbortController,
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 40)),
    clearTimeout: (id) => clearTimeout(id),
  };
  const scannerApi = { emitGv: () => {} };

  const pf = createWatchTurboPrefetcher({ win, config, stats, hasJsonParseHook: false }, rt, scannerApi);
  pf.next({ videoId: 'vidHang01', playlistId: null, playlistIndex: null });

  const key = 'next:vidHang01::';
  assert.equal(rt.actPf, 1, 'actPf incremented while prefetch in flight');
  assert.equal(rt.nextF.has(key), true, 'flight registered');
  assert.ok(rt.nextAbortControllers.get(key), 'abortController registered on rt');

  await new Promise((r) => setTimeout(r, 500));

  assert.equal(rt.actPf, 0, 'actPf must return to 0 after timeout cleanup');
  assert.equal(rt.nextF.has(key), false, 'nextF flight must be cleaned');
  assert.equal(rt.nextAbortControllers.has(key), false, 'nextAbortControllers entry cleaned');
  assert.equal(capturedSignal.aborted, true, 'prefetch abortController must be aborted at timeout');
  assert.equal(stats.watchNextPrefetched, 0, 'nothing stored');
  assert.equal(bodyCancelled, false, 'hanging 200 body rejected via abort, not cancelled before abort check');
});

test('prefetch: non-200 /next response cancels body and cleans state', async () => {
  let cancelCalls = 0;
  const rt = makeRuntime({
    nf: () => Promise.resolve({
      status: 404,
      statusText: 'Not Found',
      headers: { get: () => 'text/plain' },
      body: {
        cancel: () => {
          cancelCalls += 1;
          return Promise.resolve();
        },
      },
      text: async () => 'nope',
    }),
  });
  const config = { enabled: true, warpWatchPrefetch: true, trimWatchPayload: false };
  const stats = { watchNextPrefetched: 0 };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=curVid' },
    AbortController: globalThis.AbortController,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  const pf = createWatchTurboPrefetcher({ win, config, stats, hasJsonParseHook: false }, rt, { emitGv: () => {} });
  pf.next({ videoId: 'vid404', playlistId: null, playlistIndex: null });

  await new Promise((r) => setTimeout(r, 30));

  assert.equal(cancelCalls, 1, 'non-200 response body must be cancelled');
  assert.equal(rt.actPf, 0);
  assert.equal(rt.nextF.size, 0);
  assert.equal(rt.nextAbortControllers.size, 0);
  assert.equal(stats.watchNextPrefetched, 0);
});

// ---------------------------------------------------------------------------
// 3. watch-next-handler: wrapped nextF never resolves
// ---------------------------------------------------------------------------

function makeNextHandler(rt) {
  const ctx = {
    win: { Response: globalThis.Response },
    config: { warpWatchPrefetch: true, trimWatchPayload: false },
    stats: { watchNextHits: 0 },
    hasJsonParseHook: true,
  };
  return createWatchNextHandler(ctx, rt, { isLcFor: () => false }, makeHist(), makeBoost());
}

function makeNextInit(signal) {
  return {
    method: 'POST',
    body: JSON.stringify({ videoId: 'vidA', context: { client: 'WEB' } }),
    ...(signal ? { signal } : {}),
  };
}

test('watch-next-handler: never-resolving nextF rejects AbortError immediately when reqSignal aborts', async () => {
  const rt = makeRuntime();
  rt.nextF.set('next:vidA::', new Promise(() => {}));
  rt.nextAbortControllers.set('next:vidA::', new AbortController());
  const { handleWatchNextFetch } = makeNextHandler(rt);

  const reqAc = new AbortController();
  reqAc.abort();
  const init = makeNextInit(reqAc.signal);
  let baseFetchCalls = 0;
  const baseFetch = async () => {
    baseFetchCalls += 1;
    return textResponse('{"fresh":true}');
  };
  const url = 'https://www.youtube.com/youtubei/v1/next';

  const start = Date.now();
  await assert.rejects(
    handleWatchNextFetch(url, init, url, baseFetch, undefined, [url, init]),
    (err) => {
      assert.equal(err.name, 'AbortError');
      return true;
    }
  );
  assert.ok(Date.now() - start < 300, 'must reject immediately without waiting 5s timeout');
  assert.equal(baseFetchCalls, 0, 'aborted request must not fallback to baseFetch');
});

test('watch-next-handler: never-resolving nextF falls back to baseFetch once after timeout', async () => {
  const rt = makeRuntime();
  rt.nextF.set('next:vidA::', new Promise(() => {}));
  rt.nextAbortControllers.set('next:vidA::', new AbortController());
  const { handleWatchNextFetch } = makeNextHandler(rt);

  const init = makeNextInit(null);
  let baseFetchCalls = 0;
  const baseFetch = async () => {
    baseFetchCalls += 1;
    return textResponse('{"fresh":true}');
  };
  const url = 'https://www.youtube.com/youtubei/v1/next';

  const res = await handleWatchNextFetch(url, init, url, baseFetch, undefined, [url, init]);
  assert.equal(baseFetchCalls, 1, 'fallback must call baseFetch exactly once after timeout');
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '{"fresh":true}');
});
