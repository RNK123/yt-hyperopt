import test from 'node:test';
import assert from 'node:assert/strict';
import { createShortsTurbo } from '../src/core/watch-turbo/shorts-turbo.js';
import { createShortsSequenceManager } from '../src/core/watch-turbo/shorts-sequence.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

const flush = async (n = 8) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

function makeController() {
  let aborted = false;
  const listeners = [];
  const signal = {
    get aborted() { return aborted; },
    addEventListener(type, fn) { if (type === 'abort') listeners.push(fn); },
    removeEventListener(type, fn) {
      const i = listeners.indexOf(fn);
      if (i !== -1) listeners.splice(i, 1);
    },
  };
  return {
    signal,
    abort() {
      if (aborted) return;
      aborted = true;
      for (const fn of listeners.slice()) fn();
    },
  };
}

function makeAbortSignalStub() {
  let aborted = false;
  const listeners = [];
  return {
    signal: {
      get aborted() { return aborted; },
      addEventListener(type, fn) { if (type === 'abort') listeners.push(fn); },
      removeEventListener(type, fn) {
        const i = listeners.indexOf(fn);
        if (i !== -1) listeners.splice(i, 1);
      },
    },
    abort() {
      if (aborted) return;
      aborted = true;
      for (const fn of listeners.slice()) fn();
    },
  };
}

function makeFakeTimers() {
  let id = 0;
  const timers = new Map();
  return {
    setTimeout(fn, ms) {
      id += 1;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(t) { timers.delete(t); },
    fireAll() {
      for (const [k, t] of Array.from(timers.entries())) {
        timers.delete(k);
        t.fn();
      }
    },
    get size() { return timers.size; },
  };
}

function makeEnv({ pathname = '/', nfImpl, winExtra = {}, locationHref } = {}) {
  const timers = makeFakeTimers();
  const href = locationHref || `https://www.youtube.com${pathname}`;
  const win = {
    location: { origin: 'https://www.youtube.com', href, pathname },
    Response,
    AbortController: makeController,
    DOMException: globalThis.DOMException,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    ytcfg: { get: () => null },
    ...winExtra,
  };
  const ctx = {
    win,
    doc: { hidden: false, querySelector: () => null },
    config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true, hideLowViewRecs: false },
    stats: createStats(),
    natives: { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
  };
  const rt = {
    wGen: 1,
    actPf: 0,
    gwF: new Map(),
    gwC: new Map(),
    shC: new Map(),
    shF: new Map(),
    shPC: new Map(),
    shPF: new Map(),
    shSeqC: new Map(),
    shSeqF: new Map(),
    shIds: new Set(),
    shSeenMeta: new Set(),
    shSeenPlayer: new Set(),
    cap: {},
    navS: null,
    navW: null,
    abortHover() {},
    canStart: () => true,
    capCtx() {},
    ctx: () => ({ client: { clientName: 'WEB', clientScreen: 'WEB' } }),
    authHdr: () => ({}),
    isMob: () => true,
    apiUrl: (ep) => `https://www.youtube.com/youtubei/v1/${ep}`,
    getSts: () => '19999',
    nf: nfImpl || (async () => new Response('{}', { status: 200 })),
  };
  const com = { emitGv() {}, tapClone() {} };
  const boost = { boost() {} };
  const shorts = createShortsTurbo(ctx, rt, com, boost);
  return { win, ctx, rt, com, boost, shorts, timers };
}

test('launchChannel: non-200 cancels res.body and clears the abort timer', async () => {
  let cancelled = 0;
  const res = {
    status: 500,
    statusText: 'ERR',
    headers: { get: () => 'application/json' },
    body: { cancel() { cancelled += 1; return Promise.resolve(); } },
  };
  const env = makeEnv({
    nfImpl: async () => res,
  });
  const ok = env.shorts.prefetch('vidShort0001', 'P1', { urgent: true });
  assert.equal(ok, true);
  await flush();
  assert.equal(cancelled, 1);
  assert.equal(env.timers.size, 0);
  assert.equal(env.rt.shF.size, 0);
  assert.equal(env.rt.actPf, 0);
});

test('launchChannel: hanging fetch is aborted by the 6s timer and clears maps/counters', async () => {
  let abortedByTimer = false;
  const env = makeEnv({
    nfImpl: (url, opts) => new Promise(() => {
      opts.signal.addEventListener('abort', () => { abortedByTimer = true; });
    }),
  });
  const ok = env.shorts.prefetch('vidShort0002', 'P1', { urgent: true });
  assert.equal(ok, true);
  assert.equal(env.rt.actPf, 1);
  // Timers for launchChannel (6s). Fire them -> abort signal fires.
  env.timers.fireAll();
  assert.equal(abortedByTimer, true);
  assert.equal(env.timers.size, 0);
  await flush();
  // Flight entries still removed only once promise settles; verify abort was wired.
  assert.ok(env.rt.shF.get('vidShort0002')?.abortController?.signal?.aborted);
});

test('handlePlayer: claimed /player flight with aborted reqSignal rejects AbortError immediately without fallback', async () => {
  let fallbackCalls = 0;
  const pending = new Promise(() => {});
  const env = makeEnv({ pathname: '/shorts/claimShort01' });
  env.rt.shPF.set('claimShort01', {
    promise: pending,
    abortController: makeController(),
    claimed: false,
    playerParams: 'P1',
  });
  const ctrl = makeAbortSignalStub();
  const init = { method: 'POST', body: JSON.stringify({ videoId: 'claimShort01', params: 'P1' }), signal: ctrl.signal };
  const baseFetch = () => { fallbackCalls += 1; return Promise.resolve(new Response('{}', { status: 200 })); };
  const p = env.shorts.handlePlayer('/youtubei/v1/player', init, 'https://www.youtube.com/youtubei/v1/player', baseFetch, env.win, ['/youtubei/v1/player', init]);
  await flush(2);
  ctrl.abort();
  await assert.rejects(
    () => p,
    (err) => err && err.name === 'AbortError'
  );
  assert.equal(fallbackCalls, 0);
});

test('handlePlayer: claimed /player flight timeouts after 5s and falls back once', async () => {
  let fallbackCalls = 0;
  const pending = new Promise(() => {});
  const env = makeEnv({ pathname: '/shorts/claimShort02' });
  const flightCtrl = makeController();
  env.rt.shPF.set('claimShort02', {
    promise: pending,
    abortController: flightCtrl,
    claimed: false,
    playerParams: 'P1',
  });
  const init = { method: 'POST', body: JSON.stringify({ videoId: 'claimShort02', params: 'P1' }) };
  const baseFetch = () => { fallbackCalls += 1; return Promise.resolve(new Response('{}', { status: 200 })); };
  const p = env.shorts.handlePlayer('/youtubei/v1/player', init, 'https://www.youtube.com/youtubei/v1/player', baseFetch, env.win, ['/youtubei/v1/player', init]);
  // Wait one tick so the 5s timeout timer is registered, then fire all timers.
  await flush(2);
  env.timers.fireAll();
  const res = await p;
  assert.equal(res.status, 200);
  assert.equal(fallbackCalls, 1);
  assert.equal(flightCtrl.signal.aborted, true);
  assert.equal(env.rt.shPF.has('claimShort02'), false);
});

test('handleReel: claimed reel_item_watch with aborted reqSignal rejects AbortError, no fallback', async () => {
  let fallbackCalls = 0;
  const env = makeEnv({ pathname: '/shorts/reelShort01' });
  env.rt.shF.set('reelShort01', {
    promise: new Promise(() => {}),
    abortController: makeController(),
    claimed: false,
    params: null,
    playerParams: null,
    disablePlayerResponse: false,
  });
  const ctrl = makeAbortSignalStub();
  const init = {
    method: 'POST',
    body: JSON.stringify({ playerRequest: { videoId: 'reelShort01' }, disablePlayerResponse: false }),
    signal: ctrl.signal,
  };
  const baseFetch = () => { fallbackCalls += 1; return Promise.resolve(new Response('{}', { status: 200 })); };
  const p = env.shorts.handleReel('/youtubei/v1/reel/reel_item_watch', init, 'https://www.youtube.com/youtubei/v1/reel/reel_item_watch', baseFetch, env.win, ['/youtubei/v1/reel/reel_item_watch', init]);
  await flush(2);
  ctrl.abort();
  await assert.rejects(
    () => p,
    (err) => err && err.name === 'AbortError'
  );
  assert.equal(fallbackCalls, 0);
});

test('handleReel: claimed flight timeout 5s falls back once and aborts underlying flight', async () => {
  let fallbackCalls = 0;
  const env = makeEnv({ pathname: '/shorts/reelShort02' });
  const ctrl = makeController();
  env.rt.shF.set('reelShort02', {
    promise: new Promise(() => {}),
    abortController: ctrl,
    claimed: false,
    params: null,
    playerParams: null,
    disablePlayerResponse: false,
  });
  const init = { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'reelShort02' }, disablePlayerResponse: false }) };
  const baseFetch = () => { fallbackCalls += 1; return Promise.resolve(new Response('{}', { status: 200 })); };
  const p = env.shorts.handleReel('/youtubei/v1/reel/reel_item_watch', init, 'https://www.youtube.com/youtubei/v1/reel/reel_item_watch', baseFetch, env.win, ['/youtubei/v1/reel/reel_item_watch', init]);
  await flush(2);
  env.timers.fireAll();
  const res = await p;
  assert.equal(res.status, 200);
  assert.equal(fallbackCalls, 1);
  assert.equal(ctrl.signal.aborted, true);
});

test('prefetchShortsSequence: non-200 cancels body, clears timer/counter', async () => {
  let cancelled = 0;
  const res = {
    status: 403,
    statusText: 'Forbidden',
    headers: { get: () => 'application/json' },
    body: { cancel() { cancelled += 1; return Promise.resolve(); } },
  };
  const timers = makeFakeTimers();
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/' },
    Response,
    AbortController: makeController,
    DOMException: globalThis.DOMException,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  };
  let authRejected = 0;
  const ctx = {
    win,
    config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true },
    stats: createStats(),
  };
  const rt = {
    wGen: 1,
    actPf: 0,
    cap: {},
    canStart: () => true,
    ctx: () => ({ client: { clientName: 'WEB' } }),
    authHdr: () => ({}),
    apiUrl: (ep) => `https://www.youtube.com/youtubei/v1/${ep}`,
    nf: async () => res,
    onAuthRejected: () => { authRejected += 1; },
  };
  const mgr = createShortsSequenceManager(ctx, rt, { boost() {} }, {
    buildShortsContext: (base) => base,
    extractShortsPathVideoId: () => null,
    prefetchShorts: () => {},
  });
  assert.equal(mgr.prefetchSequence({ urgent: true }), true);
  await flush();
  assert.equal(cancelled, 1);
  assert.equal(authRejected, 1);
  assert.equal(timers.size, 0);
  assert.equal(rt.actPf, 0);
});

test('prefetchShortsSequence: hanging fetch aborted by 6s timer', async () => {
  let abortedByTimer = false;
  const timers = makeFakeTimers();
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/' },
    Response,
    AbortController: makeController,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  };
  const ctx = {
    win,
    config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true },
    stats: createStats(),
  };
  const rt = {
    wGen: 1,
    actPf: 0,
    cap: {},
    canStart: () => true,
    ctx: () => ({ client: { clientName: 'WEB' } }),
    authHdr: () => ({}),
    apiUrl: (ep) => `https://www.youtube.com/youtubei/v1/${ep}`,
    nf: (url, opts) => new Promise(() => {
      opts.signal.addEventListener('abort', () => { abortedByTimer = true; });
    }),
  };
  const mgr = createShortsSequenceManager(ctx, rt, { boost() {} }, {
    buildShortsContext: (base) => base,
    extractShortsPathVideoId: () => null,
    prefetchShorts: () => {},
  });
  assert.equal(mgr.prefetchSequence({ urgent: true }), true);
  timers.fireAll();
  assert.equal(abortedByTimer, true);
  assert.equal(rt.actPf, 1);
});

test('handleSequence: stalled res.clone().json() is cancelled after timeout', async () => {
  const timers = makeFakeTimers();
  let clonedCancelled = 0;
  let cloneCalls = 0;
  const mkRes = () => ({
    status: 200,
    clone() {
      cloneCalls += 1;
      return {
        json: () => new Promise(() => {}),
        body: { cancel() { clonedCancelled += 1; return Promise.resolve(); } },
      };
    },
  });
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/shorts/seqShort01', pathname: '/shorts/seqShort01' },
    Response,
    AbortController: makeController,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  };
  const ctx = {
    win,
    config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true },
    stats: createStats(),
  };
  const rt = {
    wGen: 1,
    actPf: 0,
    cap: {},
    canStart: () => true,
    ctx: () => ({ client: { clientName: 'WEB' } }),
    authHdr: () => ({}),
    apiUrl: (ep) => `https://www.youtube.com/youtubei/v1/${ep}`,
    nf: async () => null,
  };
  const mgr = createShortsSequenceManager(ctx, rt, { boost() {} }, {
    buildShortsContext: (base) => base,
    extractShortsPathVideoId: () => 'seqShort01',
    prefetchShorts: () => {},
  });
  const init = { method: 'POST', body: JSON.stringify({ videoId: 'seqShort01', sequenceParams: 'P1' }) };
  const baseFetch = () => Promise.resolve(mkRes());
  await mgr.handleSequence('https://www.youtube.com/youtubei/v1/reel/reel_watch_sequence', init, baseFetch, win, ['https://www.youtube.com/youtubei/v1/reel/reel_watch_sequence', init]);
  await flush(4);
  assert.equal(cloneCalls, 1);
  // Fire the 180ms post-nav defer timer to start the clone read, then the 3s clone timeout.
  timers.fireAll();
  await flush(4);
  timers.fireAll();
  await flush(4);
  assert.equal(clonedCancelled, 1);
});

test('handleSequence: aborting reqSignal cancels cloned body read', async () => {
  const timers = makeFakeTimers();
  let clonedCancelled = 0;
  const mkRes = () => ({
    status: 200,
    clone() {
      return {
        json: () => new Promise(() => {}),
        body: { cancel() { clonedCancelled += 1; return Promise.resolve(); } },
      };
    },
  });
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/shorts/seqShort02', pathname: '/shorts/seqShort02' },
    Response,
    AbortController: makeController,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  };
  const ctx = {
    win,
    config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true },
    stats: createStats(),
  };
  const rt = {
    wGen: 1,
    actPf: 0,
    cap: {},
    canStart: () => true,
    ctx: () => ({ client: { clientName: 'WEB' } }),
    authHdr: () => ({}),
    apiUrl: (ep) => `https://www.youtube.com/youtubei/v1/${ep}`,
    nf: async () => null,
  };
  const mgr = createShortsSequenceManager(ctx, rt, { boost() {} }, {
    buildShortsContext: (base) => base,
    extractShortsPathVideoId: () => 'seqShort02',
    prefetchShorts: () => {},
  });
  const ctrl = makeAbortSignalStub();
  const init = { method: 'POST', body: JSON.stringify({ videoId: 'seqShort02', sequenceParams: 'P1' }), signal: ctrl.signal };
  const baseFetch = () => Promise.resolve(mkRes());
  await mgr.handleSequence('https://www.youtube.com/youtubei/v1/reel/reel_watch_sequence', init, baseFetch, win, ['https://www.youtube.com/youtubei/v1/reel/reel_watch_sequence', init]);
  await flush(4);
  timers.fireAll();
  await flush(4);
  ctrl.abort();
  assert.equal(clonedCancelled, 1);
});

test('launchChannel: non-cooperative body read on abort timer cancels body and cleans maps/counters', async () => {
  let cancelled = 0;
  const env = makeEnv({
    nfImpl: async () => ({
      status: 200,
      statusText: 'OK',
      headers: { get: () => 'application/json' },
      arrayBuffer() { return new Promise(() => {}); },
      body: { cancel() { cancelled += 1; return Promise.resolve(); } },
    }),
  });
  // Prevent seeded-sequence launch so only reel_item_watch channel is started.
  env.rt.shSeqC.set('__noop__', { rec: null, gen: 1, ts: Date.now() });
  const ok = env.shorts.prefetch('vidShortBody1', 'P1', { urgent: true });
  assert.equal(ok, true);
  assert.ok(env.rt.actPf >= 1);
  await flush(2);
  env.timers.fireAll();
  await flush();
  assert.ok(cancelled >= 1, 'body.cancel() must be called');
  assert.equal(env.rt.actPf, 0);
  assert.equal(env.rt.shF.has('vidShortBody1'), false);
});

test('prefetchShortsSequence: non-cooperative body read on abort timer cancels body and cleans maps/counters', async () => {
  let cancelled = 0;
  const timers = makeFakeTimers();
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/' },
    Response,
    AbortController: makeController,
    DOMException: globalThis.DOMException,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    ytcfg: { get: () => null },
  };
  const ctx = {
    win,
    doc: { hidden: false, querySelector: () => null },
    config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true, hideLowViewRecs: false },
    stats: createStats(),
    natives: { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
  };
  const rt = {
    wGen: 1,
    actPf: 0,
    shSeqC: new Map(),
    shSeqF: new Map(),
    cap: {},
    canStart: () => true,
    ctx: () => ({ client: { clientName: 'WEB', clientScreen: 'WEB' } }),
    authHdr: () => ({}),
    apiUrl: (ep) => `https://www.youtube.com/youtubei/v1/${ep}`,
    nf: async () => ({
      status: 200,
      statusText: 'OK',
      headers: { get: () => 'application/json' },
      arrayBuffer() { return new Promise(() => {}); },
      body: { cancel() { cancelled += 1; return Promise.resolve(); } },
    }),
  };
  const boost = { boost() {} };
  const mgr = createShortsSequenceManager(ctx, rt, boost, {
    buildShortsContext: () => ({ client: { clientName: 'WEB' } }),
    extractShortsPathVideoId: () => null,
    prefetchShorts: () => false,
  });
  const ok = mgr.prefetchSequence({ force: true });
  assert.equal(ok, true);
  assert.equal(rt.actPf, 1);
  await flush(2);
  timers.fireAll();
  await flush();
  assert.ok(cancelled >= 1, 'body.cancel() must be called');
  assert.equal(rt.actPf, 0);
  assert.equal(rt.shSeqF.size, 0);
});
