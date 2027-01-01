import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { synthesizeColdSplitWatch, claimSplitWatch } from '../src/core/watch-turbo/split-watch.js';
import { splitWatchBuildStreamResponse, splitWatchFallbackGetWatch } from '../src/core/watch-turbo/split-watch-framing.js';

function makeWin(overrides = {}) {
  return {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/watch?v=v' },
    navigator: { userAgent: 'Mozilla/5.0 Gecko/20100101 Firefox/161.0' },
    TextEncoder: globalThis.TextEncoder, TextDecoder: globalThis.TextDecoder,
    ReadableStream: globalThis.ReadableStream, Response: globalThis.Response,
    AbortController: globalThis.AbortController, queueMicrotask: globalThis.queueMicrotask,
    setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, ...overrides,
  };
}

function makeFakeTimers() {
  const timers = new Map();
  let nextId = 1;
  return {
    timers,
    setTimeout: (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    fireByMs: (ms) => {
      const entry = [...timers.entries()].find(([, t]) => t.ms === ms);
      if (!entry) throw new Error(`no timer ${ms}`);
      timers.delete(entry[0]);
      entry[1].fn();
    },
  };
}

function makeFakeRt(overrides = {}) {
  const enc = new TextEncoder();
  return {
    cap: {}, authHdr: () => ({}), apiUrl: (ep) => `https://www.youtube.com/youtubei/v1/${ep}`,
    enc: () => enc, wGen: 1, ytSpecGw: new Map(), splitNextBackoffUntil: 0,
    isLoggedIn: () => false, onShieldPrefetchClaimed: () => {}, gwC: new Map(), gwF: new Map(), ...overrides,
  };
}

function makeCtx(win, overrides = {}) {
  return {
    win, config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true },
    stats: createStats(), hasJsonParseHook: false, ...overrides,
  };
}

function makeSplitEntry(playerPromise, videoId = 'v1') {
  return {
    splitState: {
      videoId, abortController: new AbortController(), playerPromise,
      nextPromise: new Promise(() => {}), nextMeta: {}, gvOrigins: [],
      shieldPatched: false, failed: false, cancelled: false, done: false,
    },
  };
}

const COM = { emitGv: () => {}, isLcFor: () => false };
const BOOST = { boost: () => {} };

test('claimSplitWatch: hanging split player + reqSignal abort rejects AbortError immediately without fallback', async () => {
  const ctx = makeCtx(makeWin());
  const rt = makeFakeRt();
  const entry = makeSplitEntry(new Promise(() => {}));
  const abortController = entry.splitState.abortController;
  let baseCalls = 0;
  const baseFetch = async () => { baseCalls += 1; return new Response('direct', { status: 200 }); };
  const reqCtrl = new AbortController();
  const pending = claimSplitWatch(ctx, rt, COM, entry, 'k', reqCtrl.signal, baseFetch, null, [], 'v1', (rec) => rec);
  let settled = false;
  pending.then(() => { settled = true; }, () => { settled = true; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(settled, false);
  const t0 = Date.now();
  reqCtrl.abort();
  await assert.rejects(() => pending, (err) => err && err.name === 'AbortError');
  assert.ok(Date.now() - t0 < 250, 'abort must be immediate');
  assert.equal(baseCalls, 0, 'aborted request must not launch fallback');
  assert.equal(abortController.signal.aborted, true);
  assert.equal(entry.splitState.cancelled, true);
});

test('synthesizeColdSplitWatch: hanging player + reqSignal abort rejects AbortError without baseFetch', async () => {
  const ctx = makeCtx(makeWin());
  const rt = makeFakeRt({ nf: () => new Promise(() => {}) });
  const parsed = {
    context: { client: { clientName: 'WEB' } },
    playerRequest: { videoId: 'v2' }, watchNextRequest: { videoId: 'v2' },
  };
  let baseCalls = 0;
  const baseFetch = async () => { baseCalls += 1; return new Response('direct', { status: 200 }); };
  const reqCtrl = new AbortController();
  const pending = synthesizeColdSplitWatch(ctx, rt, COM, BOOST, parsed, {}, {}, reqCtrl.signal, baseFetch, null, [], false, null);
  await new Promise((r) => setTimeout(r, 20));
  const t0 = Date.now();
  reqCtrl.abort();
  await assert.rejects(() => pending, (err) => err && err.name === 'AbortError');
  assert.ok(Date.now() - t0 < 250, 'synthesize abort must resolve immediately');
  assert.equal(baseCalls, 0);
});

test('claimSplitWatch: hanging split player without abort falls back to direct fetch once after ~4.5s', async () => {
  const ctx = makeCtx(makeWin());
  const rt = makeFakeRt();
  const entry = makeSplitEntry(new Promise(() => {}), 'v3');
  const abortController = entry.splitState.abortController;
  let baseCalls = 0;
  const baseFetch = async () => { baseCalls += 1; return new Response('direct-ok', { status: 200 }); };
  const t0 = Date.now();
  const res = await claimSplitWatch(ctx, rt, COM, entry, 'k3', null, baseFetch, null, [], 'v3', (rec) => rec);
  const elapsed = Date.now() - t0;
  assert.equal(baseCalls, 1);
  assert.equal(await res.text(), 'direct-ok');
  assert.equal(abortController.signal.aborted, true);
  assert.ok(elapsed >= 4000 && elapsed < 6500, `expected ~4.5s timeout, got ${elapsed}ms`);
});

test('splitWatchBuildStreamResponse: hanging fallback is aborted by 4.5s fbCtrl timer, reader cleaned, no timer leaks', async () => {
  const fake = makeFakeTimers();
  const win = makeWin({ setTimeout: fake.setTimeout, clearTimeout: fake.clearTimeout });
  const rt = { enc: () => new TextEncoder(), markSplitNextFailed: () => {}, ytSpecGw: new Map() };
  let fbSignal = null;
  let fbCalled = 0;
  const res = splitWatchBuildStreamResponse(
    win, { win }, rt, COM, 'v4', '{"playabilityStatus":{"status":"OK"}}', new Promise(() => {}), null,
    {
      reqSignal: null, abortController: new AbortController(), shieldPatched: false, gvOrigins: [],
      fallbackGetWatchFn: (signal) => { fbCalled += 1; fbSignal = signal; return new Promise(() => {}); },
    }
  );
  const reader = res.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  fake.fireByMs(6000);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fbCalled, 1, 'fallback starts after next cap');
  assert.ok(fbSignal, 'fallback receives fbCtrl signal');
  assert.equal(fbSignal.aborted, false);
  const pendingRead = reader.read();
  fake.fireByMs(4500);
  await assert.rejects(() => pendingRead, (err) => err && err.name === 'AbortError');
  assert.equal(fbSignal.aborted, true, 'fbCtrl aborted on fallback timeout');
  assert.equal(fake.timers.size, 0, 'all timers cleaned after fallback timeout');
});

test('splitWatchFallbackGetWatch: hanging baseFetch is bounded by fbCtrl timer and external signal abort cleans up', async () => {
  const fake = makeFakeTimers();
  const win = makeWin({ setTimeout: fake.setTimeout, clearTimeout: fake.clearTimeout });
  const ctx = { win };
  let baseCalls = 0;
  const hangingBase = () => { baseCalls += 1; return new Promise(() => {}); };
  const pending = splitWatchFallbackGetWatch(ctx, {}, createStats(), hangingBase, null, [], null, null);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(baseCalls, 1);
  assert.equal(fake.timers.size, 1);
  const [[, timer]] = [...fake.timers.entries()];
  assert.equal(timer.ms, 4500);
  timer.fn();
  assert.equal(await pending, null);
  assert.equal(fake.timers.size, 0);
  const ext = new AbortController();
  let bodyCancelled = false;
  const res = {
    status: 200,
    body: { cancel: () => { bodyCancelled = true; return Promise.resolve(); } },
    text: () => new Promise(() => {}),
  };
  const pending2 = splitWatchFallbackGetWatch(ctx, {}, createStats(), async () => res, null, [], null, ext.signal);
  await new Promise((r) => setTimeout(r, 10));
  ext.abort();
  assert.equal(await pending2, null);
  assert.equal(bodyCancelled, true);
  assert.equal(fake.timers.size, 0);
});

test('synthesizeColdSplitWatch: normal player+next success still streams both framed JSON parts', async () => {
  const ctx = makeCtx(makeWin());
  const playerJson = JSON.stringify({ playabilityStatus: { status: 'OK' }, streamingData: {} });
  const nextJson = JSON.stringify({ contents: { twoColumnWatchNextResults: {} } });
  const rt = makeFakeRt({
    nf: async (url) => url.includes('/player')
      ? new Response(playerJson, { status: 200 })
      : new Response(nextJson, { status: 200 }),
  });
  const parsed = {
    context: { client: { clientName: 'WEB' } },
    playerRequest: { videoId: 'v5' }, watchNextRequest: { videoId: 'v5' },
  };
  let baseCalls = 0;
  const baseFetch = async () => { baseCalls += 1; return new Response('unexpected', { status: 500 }); };
  const res = await synthesizeColdSplitWatch(ctx, rt, COM, BOOST, parsed, {}, {}, null, baseFetch, null, [], false, null);
  assert.equal(baseCalls, 0);
  assert.equal(res.status, 200);
  const parsedOut = JSON.parse(await res.text());
  assert.equal(Array.isArray(parsedOut), true);
  assert.equal(parsedOut.length, 2);
  assert.equal(parsedOut[0].playerResponse.playabilityStatus.status, 'OK');
  assert.ok(parsedOut[1].watchNextResponse.contents.twoColumnWatchNextResults);
});
