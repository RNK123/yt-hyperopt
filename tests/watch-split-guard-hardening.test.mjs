import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { synthesizeColdSplitWatch } from '../src/core/watch-turbo/split-watch.js';
import { splitWatchBuildStreamResponse, splitWatchFallbackGetWatch } from '../src/core/watch-turbo/split-watch-framing.js';
import { createWatchCommentGuard } from '../src/core/watch-comment-guard.js';
import { installSpaHeapGuard } from '../src/core/spa-heap-guard.js';

function makeWin(overrides = {}) {
  return {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/watch?v=v' },
    navigator: { userAgent: 'Mozilla/5.0 Gecko/20100101 Firefox/161.0' },
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: globalThis.TextDecoder,
    ReadableStream: globalThis.ReadableStream,
    Response: globalThis.Response,
    queueMicrotask: globalThis.queueMicrotask,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    ...overrides,
  };
}

function makeFakeTimers() {
  const timers = new Map();
  let nextId = 1;
  return {
    timers,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
  };
}

test('synthesizeColdSplitWatch: hanging /player times out and falls back to baseFetch once', async () => {
  const win = makeWin();
  const ctx = { win, config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true }, stats: createStats() };
  let baseCalls = 0;
  let playerAborted = false;
  let resolvePlayer = null;
  const rt = {
    cap: {},
    authHdr: () => ({}),
    apiUrl: (ep) => `https://www.youtube.com/youtubei/v1/${ep}`,
    enc: () => new TextEncoder(),
    wGen: 1,
    ytSpecGw: new Map(),
    splitNextBackoffUntil: 0,
    isLoggedIn: () => false,
    nf: (url, opts) => {
      if (url.includes('/player')) {
        opts?.signal?.addEventListener?.('abort', () => { playerAborted = true; });
        return new Promise((resolve) => { resolvePlayer = resolve; });
      }
      return Promise.resolve({ status: 404 });
    },
    gwC: new Map(),
    gwF: new Map(),
  };
  const com = { emitGv: () => {}, isLcFor: () => false };
  const boost = { boost: () => {} };
  const parsed = {
    context: { client: { clientName: 'WEB' } },
    playerRequest: { videoId: 'v' },
    watchNextRequest: { videoId: 'v' },
  };
  const baseFetch = async () => {
    baseCalls += 1;
    return new Response('fallback-body', { status: 200 });
  };
  const t0 = Date.now();
  const res = await synthesizeColdSplitWatch(ctx, rt, com, boost, parsed, {}, {}, null, baseFetch, null, []);
  assert.equal(baseCalls, 1);
  assert.equal(await res.text(), 'fallback-body');
  assert.equal(playerAborted, true);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 4000 && elapsed < 7000, `expected ~4.5s timeout, got ${elapsed}ms`);
  resolvePlayer?.({ status: 200 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(baseCalls, 1, 'late player resolution must not trigger a second fallback');
});

test('splitWatchBuildStreamResponse: hanging prefetched nextPromise is bounded and timer cleaned', async () => {
  const fake = makeFakeTimers();
  const win = makeWin({ setTimeout: fake.setTimeout, clearTimeout: fake.clearTimeout });
  const rt = { enc: () => new TextEncoder(), markSplitNextFailed: () => {}, ytSpecGw: new Map() };
  let fallbackCalls = 0;
  const hangingNext = new Promise(() => {});
  const res = splitWatchBuildStreamResponse(
    win,
    { win },
    rt,
    { emitGv: () => {} },
    'v',
    '{"playabilityStatus":{"status":"OK"}}',
    hangingNext,
    null,
    {
      reqSignal: null,
      abortController: new AbortController(),
      shieldPatched: false,
      gvOrigins: [],
      fallbackGetWatchFn: () => {
        fallbackCalls += 1;
        return Promise.resolve(null);
      },
    }
  );
  const reader = res.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  const capEntry = [...fake.timers.entries()].find(([, t]) => t.ms >= 5000);
  assert.ok(capEntry, 'global stream cap timer must exist');
  assert.equal(capEntry[1].ms, 6000);
  fake.clearTimeout(capEntry[0]);
  capEntry[1].fn();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fallbackCalls, 1);
  await assert.rejects(
    () => reader.read(),
    (err) => err && err.name === 'AbortError'
  );
  assert.equal(fake.timers.size, 0, 'no timer must remain after stream terminates');
});

test('splitWatchFallbackGetWatch: hanging res.text() times out, cancels body, cleans timer', async () => {
  const fake = makeFakeTimers();
  const ctx = { win: makeWin({ setTimeout: fake.setTimeout, clearTimeout: fake.clearTimeout }) };
  let bodyCancelled = false;
  const res = {
    status: 200,
    body: {
      cancel: () => {
        bodyCancelled = true;
        return Promise.resolve();
      },
    },
    text: () => new Promise(() => {}),
  };
  const pending = splitWatchFallbackGetWatch(ctx, {}, createStats(), async () => res, null, [], null);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(fake.timers.size, 1);
  const [[, timer]] = [...fake.timers.entries()];
  assert.equal(timer.ms, 4500);
  timer.fn();
  const out = await pending;
  assert.equal(out, null);
  assert.equal(bodyCancelled, true);
  assert.equal(fake.timers.size, 0);
});

test('guardColdNextFetch: hanging clone.text() times out, cancels clone, calls callBase once', async () => {
  const fake = makeFakeTimers();
  const winListeners = new Map();
  const win = makeWin({
    setTimeout: fake.setTimeout,
    clearTimeout: fake.clearTimeout,
    addEventListener: (type, fn) => {
      const arr = winListeners.get(type) || [];
      arr.push(fn);
      winListeners.set(type, arr);
    },
  });
  const guard = createWatchCommentGuard({ win });
  for (const fn of winListeners.get('yt-navigate-start') || []) {
    fn({ detail: { url: '/watch?v=v2' } });
  }
  let baseCalls = 0;
  let cloneCancelled = false;
  const input = {
    method: 'POST',
    body: {},
    signal: { aborted: false, addEventListener: () => {}, removeEventListener: () => {} },
    clone: () => ({
      text: () => new Promise(() => {}),
      body: {
        cancel: () => {
          cloneCancelled = true;
          return Promise.resolve();
        },
      },
    }),
  };
  const baseFetch = async () => {
    baseCalls += 1;
    return 'base-result';
  };
  const pending = guard.guardColdNextFetch(input, {}, baseFetch, null, null);
  assert.equal(fake.timers.size, 1);
  const [[, timer]] = [...fake.timers.entries()];
  assert.equal(timer.ms, 450);
  timer.fn();
  const out = await pending;
  assert.equal(out, 'base-result');
  assert.equal(baseCalls, 1);
  assert.equal(cloneCancelled, true);
  assert.equal(fake.timers.size, 0);
});

test('spa-heap-guard: untrusted click ignored, trusted click still triggers assign', () => {
  const listeners = new Map();
  const assigned = [];
  const win = {
    location: {
      href: 'https://www.youtube.com/watch?v=111',
      origin: 'https://www.youtube.com',
      pathname: '/watch',
      search: '?v=111',
      assign: (u) => assigned.push(u),
    },
    addEventListener: () => {},
  };
  const doc = {
    addEventListener: (type, fn) => listeners.set(type, fn),
    querySelector: () => null,
    getElementsByTagName: () => ({ length: 40000 }),
  };
  const stats = createStats();
  stats.spaNavCount = 20;
  const config = { ...DEFAULT_CONFIG, spaNavResetThreshold: 12 };
  installSpaHeapGuard({ win, doc, config, stats, natives: { setTimeout: () => 1 } }, null);
  const clickHandler = listeners.get('click');
  let prevented = false;
  const makeEvent = (isTrusted) => ({
    isTrusted,
    defaultPrevented: false,
    button: 0,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    preventDefault: () => { prevented = true; },
    stopImmediatePropagation: () => {},
    target: {
      closest: () => ({
        href: 'https://www.youtube.com/watch?v=222',
        target: '',
        hasAttribute: () => false,
      }),
    },
  });
  clickHandler(makeEvent(false));
  assert.equal(prevented, false);
  assert.equal(assigned.length, 0);
  assert.equal(stats.hardResetsTriggered, 0);
  clickHandler(makeEvent(true));
  assert.equal(prevented, true);
  assert.equal(assigned.length, 1);
  assert.equal(assigned[0], 'https://www.youtube.com/watch?v=222');
  assert.equal(stats.hardResetsTriggered, 1);
});
