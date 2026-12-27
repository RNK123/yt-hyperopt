import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { createIdleSchedulerBoost } from '../src/core/watch-turbo/idle-scheduler.js';
import { startSplitWatchPrefetch } from '../src/core/watch-turbo/split-watch.js';
import { createWatchTurboFetchHandlers } from '../src/core/watch-turbo/fetch-handlers.js';
import { createShortsTurbo } from '../src/core/watch-turbo/shorts-turbo.js';
import { attachWatchTurboInteractions } from '../src/core/watch-turbo/interactions.js';
import { installPlayerShield } from '../src/core/player-shield.js';
import {
  inspectRecoverableErrorScreenDom,
  createBootErrorGuard,
  PS_ERROR_SCREEN_SEL,
} from '../src/core/player-shield/error-screen.js';

async function withMockNow(fn) {
  const origDateNow = Date.now;
  let now = 10000;
  Date.now = () => now;
  try {
    await fn(() => now, (ms) => { now += ms; });
  } finally {
    Date.now = origDateNow;
  }
}

function makeOpaquePostBody(bodyText) {
  const bytes = new TextEncoder().encode(bodyText);
  return {
    method: 'POST',
    body: 'opaque',
    headers: { 'content-type': 'application/json' },
    clone() {
      return { arrayBuffer: async () => bytes.buffer };
    },
    arrayBuffer: async () => bytes.buffer,
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('idle-scheduler: cold /watch page-data jobs use the cooperative MessageChannel uiHigh lane below priority threshold 4, while SPA /watch jobs use microtasks', async () => {
  await withMockNow(async (_getNow, advance) => {
    const microQueue = [];
    const mcQueue = [];
    const nativeJobs = [];
    let nativeSeq = 0;
    class FakeMessageChannel {
      constructor() {
        this.port1 = { onmessage: null, unref() {} };
        this.port2 = {
          postMessage: () => { mcQueue.push(this.port1); },
          unref() {},
        };
      }
    }
    const flushMc = () => {
      const pending = mcQueue.splice(0);
      for (const port of pending) port.onmessage?.({ data: 0 });
    };
    const nativeInstance = {
      addJob(fn, prio, delayMs) {
        const id = ++nativeSeq;
        nativeJobs.push({ id, fn, prio, delayMs });
        return id;
      },
      cancelJob() {},
      cancelAllJobs() {},
      setPriorityThreshold() {},
      clearPriorityThreshold() {},
    };
    const win = {
      location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=coldVid0001' },
      document: { readyState: 'complete' },
      yt: { scheduler: { instance: nativeInstance } },
      MessageChannel: FakeMessageChannel,
      performance: { now: () => 0 },
      addEventListener() {},
      queueMicrotask: (fn) => microQueue.push(fn),
    };
    const ctx = {
      win,
      config: { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true },
      stats: createStats(),
      natives: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
    };
    const boost = createIdleSchedulerBoost(ctx);
    boost.wrapYt();

    let coldHighCalls = 0;
    let coldHighId = 0;
    boost.runWithWatchPageDataUpdate(() => {
      coldHighId = nativeInstance.addJob(() => { coldHighCalls += 1; }, 3, 0);
    });
    assert.ok(coldHighId < 0, 'cold /watch page-data job must get a synthetic id');
    assert.equal(nativeJobs.length, 0, 'cold /watch page-data job must not be handed directly to the native scheduler');
    assert.equal(microQueue.length, 0, 'cold /watch page-data job must not concatenate onto a cold-boot microtask');
    assert.equal(mcQueue.length, 1, 'cold /watch page-data job must be queued to the cooperative MessageChannel slice');
    assert.equal(ctx.stats.schedulerJobsPromoted, 1);
    flushMc();
    assert.equal(coldHighCalls, 1, 'cooperative slice must run the cold /watch page-data job');

    let coldLowCalls = 0;
    let coldLowId = 0;
    boost.runWithWatchPageDataUpdate(() => {
      coldLowId = nativeInstance.addJob(() => { coldLowCalls += 1; }, 2, 0);
    });
    assert.ok(coldLowId < 0, 'priority-2 cold /watch page-data job must also be promoted');
    assert.equal(mcQueue.length, 1);
    flushMc();
    assert.equal(coldLowCalls, 1);

    // Cold-start player priority threshold (4) must still gate promotion.
    nativeInstance.setPriorityThreshold(4);
    let gatedCalls = 0;
    let gatedId = 0;
    boost.runWithWatchPageDataUpdate(() => {
      gatedId = nativeInstance.addJob(() => { gatedCalls += 1; }, 3, 0);
    });
    assert.ok(gatedId > 0, 'cold /watch job must stay native when setPriorityThreshold(4) is active');
    assert.equal(gatedCalls, 0);
    assert.equal(mcQueue.length, 0, 'gated cold /watch job must not be queued to the cooperative slice');

    boost.markNavStart();
    advance(10000);
    let spaCalls = 0;
    let spaId = 0;
    boost.runWithWatchPageDataUpdate(() => {
      spaId = nativeInstance.addJob(() => { spaCalls += 1; }, 3, 0);
    });
    assert.ok(spaId < 0);
    assert.equal(mcQueue.length, 0, 'SPA /watch page-data job must not use the cold MessageChannel lane');
    assert.equal(microQueue.length, 1, 'SPA /watch page-data job must still promote via microtask');
    for (const fn of microQueue.splice(0)) fn();
    assert.equal(spaCalls, 1);
  });
});

async function runSplitWatchPrefetch(playerBodyText, asBytes) {
  const ctx = {
    config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true },
    stats: createStats(),
  };
  const rt = {
    cap: { playerUrl: 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false', apiUrl: 'https://www.youtube.com/youtubei/v1/next?prettyPrint=false' },
    authHdr: () => ({ 'content-type': 'application/json' }),
    apiUrl: (ep) => `https://www.youtube.com/youtubei/v1/${ep}?prettyPrint=false`,
    wGen: 1,
    gwC: new Map(),
    gwF: new Map(),
    isStream: () => true,
    nf: async () => ({
      status: 200,
      text: async () => playerBodyText,
      arrayBuffer: async () => new TextEncoder().encode(playerBodyText).buffer,
    }),
    enc: () => new TextEncoder(),
  };
  const com = { emitGv() {} };
  const target = { videoId: 'splitVid0001' };
  const key = 'gw:splitVid0001';
  const rawPayloads = {
    context: { client: { clientName: 'WEB' } },
    playerRequest: { videoId: 'splitVid0001' },
    watchNextRequest: { videoId: 'splitVid0001' },
  };
  const entry = {};
  const opts = {
    priority: 'high',
    lowPriority: false,
    startGen: 1,
    abortController: new AbortController(),
    entry,
    releaseSlot() {},
    preloadedNextPromise: Promise.resolve({ status: 200, bodyText: '[{"responseContext":{},"response":{}}]' }),
  };
  // Exercise both the bytes and text branches of readSplitPlayerResponse.
  if (asBytes) {
    rt.nf = async () => ({ status: 200, arrayBuffer: async () => new TextEncoder().encode(playerBodyText).buffer });
  }
  await startSplitWatchPrefetch(ctx, rt, com, target, key, rawPayloads, opts);
  return { entry, rt };
}

test('split-watch: startSplitWatchPrefetch rejects ERROR/enforcement player payloads unless a status OK is present (bytes and text)', async () => {
  await withMockNow(async () => {
    for (const asBytes of [false, true]) {
      const label = asBytes ? 'bytes' : 'text';
      const errPlain = await runSplitWatchPrefetch('{"playabilityStatus":{"status":"ERROR"}}', asBytes);
      assert.equal(errPlain.entry.splitState.failed, true, `${label}: status ERROR without OK must be rejected`);
      assert.equal(errPlain.rt.gwC.size, 0, `${label}: rejected ERROR payload must not be cached`);

      const errSpaced = await runSplitWatchPrefetch(
        '{"playabilityStatus": {"status": "ERROR"}, "errorScreen": {}}',
        asBytes
      );
      assert.equal(errSpaced.entry.splitState.failed, true, `${label}: spaced status ERROR must be rejected`);
      assert.equal(errSpaced.rt.gwC.size, 0);

      const enf = await runSplitWatchPrefetch(
        '{"playabilityStatus":{"status":"ERROR","errorScreen":{"bkaEnforcementMessageViewModel":{}}}}',
        asBytes
      );
      assert.equal(enf.entry.splitState.failed, true, `${label}: bkaEnforcementMessageViewModel must be rejected`);
      assert.equal(enf.rt.gwC.size, 0);

      const okWithEnf = await runSplitWatchPrefetch(
        '{"playabilityStatus":{"status":"OK"},"errorScreen":{"enforcementMessageViewModel":{}}}',
        asBytes
      );
      assert.equal(okWithEnf.entry.splitState.failed, false, `${label}: status OK must not be rejected by an enforcement view model`);
      assert.equal(okWithEnf.rt.gwC.size, 1, `${label}: valid player payload must be cached`);
    }
  });
});

function makeFetchCtx(pathname) {
  const win = {
    location: { origin: 'https://www.youtube.com', pathname, href: `https://www.youtube.com${pathname}` },
    Response: globalThis.Response,
    ReadableStream: globalThis.ReadableStream,
    queueMicrotask: globalThis.queueMicrotask,
  };
  return {
    win,
    config: { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true, warpWatchPrefetch: true },
    stats: createStats(),
    useUnifiedFetch: false,
  };
}

test('fetch-handlers + shorts-turbo: poToken probe misses are only recorded when a parsed get_watch body has a playerRequest without poToken', async () => {
  await withMockNow(async () => {
    for (const [bodyText, expectMiss] of [
      ['{"context":{"client":{"clientName":"WEB"}}}', 0],
      ['{"context":{"client":{"clientName":"WEB"}},"playerRequest":{"videoId":"gwVid0001"}}', 1],
      ['not-json', 0],
    ]) {
      let misses = 0;
      let baseCalls = 0;
      const ctx = makeFetchCtx('/watch');
      const rt = {
        cap: {},
        capFetch() {},
        capCtx() {},
        capPoToken() {},
        capSts() {},
        dec: () => new TextDecoder(),
        gwC: new Map(),
        gwF: new Map(),
        nextC: new Map(),
        nextF: new Map(),
        navW: null,
        wGen: 1,
        ytSpecGw: new Map(),
        hasSpecNext: () => true,
        needsPoTokenCapture: () => true,
        notePoTokenProbeMiss: () => { misses += 1; },
      };
      const handleFetch = createWatchTurboFetchHandlers(
        ctx,
        rt,
        { isLcFor: () => false, tapClone: () => {} },
        { invFeed() {} },
        { boost() {} },
        {}
      );
      const baseFetch = () => {
        baseCalls += 1;
        return Promise.resolve({ status: 200 });
      };
      const url = 'https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false';
      const req = makeOpaquePostBody(bodyText);
      await handleFetch(req, undefined, url, baseFetch, null, [req]);
      await settle();
      assert.equal(misses, expectMiss, `get_watch body ${bodyText.slice(0, 24)}: probe miss count`);
      assert.equal(baseCalls, 1, 'baseFetch must still be called for the get_watch request');
    }

    // shorts-turbo player probe: a confirmed watch player hit only records a probe miss
    // when the opaque body parses AND lacks serviceIntegrityDimensions.poToken.
    for (const [bodyText, expectMiss] of [
      ['{"videoId":"gwVid0001"}', 1],
      ['{"videoId":"gwVid0001","serviceIntegrityDimensions":{"poToken":"tok"}}', 0],
      ['not-json', 0],
    ]) {
      let misses = 0;
      const ctx = makeFetchCtx('/watch');
      const pBytes = new TextEncoder().encode('{"playabilityStatus":{"status":"OK"}}');
      const gwRec = {
        videoId: 'gwVid0001',
        playlistId: null,
        playlistIndex: null,
        startTimeSecs: null,
        expiresAt: Date.now() + 60000,
        claimedPlayer: false,
        claimedNext: false,
        statusText: 'OK',
        contentType: 'application/json',
        splitChunks: { pBytes, pParsedObj: null },
      };
      const rt = {
        cap: {},
        capCtx() {},
        capPoToken() {},
        dec: () => new TextDecoder(),
        gwC: new Map([['gw:gwVid0001::', gwRec]]),
        gwF: new Map(),
        shC: new Map(),
        shF: new Map(),
        shPC: new Map(),
        shPF: new Map(),
        shIds: new Set(),
        shSeenPlayer: new Set(),
        navW: {
          confirmed: true,
          target: { videoId: 'gwVid0001', playlistId: null, playlistIndex: null, startTimeSecs: null },
          ts: Date.now(),
        },
        navS: null,
        wGen: 1,
        needsPoTokenCapture: () => true,
        getPoToken: () => null,
        notePoTokenProbeMiss: () => { misses += 1; },
      };
      const com = { emitGv() {}, tapClone() {} };
      const shorts = createShortsTurbo(ctx, rt, com, { boost() {} });
      const url = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
      const req = makeOpaquePostBody(bodyText);
      await shorts.handlePlayer(req, undefined, url, () => Promise.resolve({ status: 200 }), null, [req]);
      await settle();
      assert.equal(misses, expectMiss, `shorts player body ${bodyText.slice(0, 24)}: probe miss count`);
    }
  });
});

test('player-shield: installPlayerShield registers exactly one yt-navigate-finish listener; error-screen inspection avoids innerText reflow and boot guard coalesces MO bursts', async () => {
  await withMockNow(async () => {
    // 1. Exactly one yt-navigate-finish listener is installed on win.
    const shieldListeners = [];
    const shieldWin = {
      location: { href: 'https://www.youtube.com/watch?v=shieldVid01', search: '?v=shieldVid01', pathname: '/watch', origin: 'https://www.youtube.com' },
      addEventListener(type, fn) {
        shieldListeners.push({ type, fn });
      },
      removeEventListener() {},
    };
    const shieldDoc = { readyState: 'complete', addEventListener() {}, querySelector: () => null, getElementById: () => null };
    installPlayerShield({
      win: shieldWin,
      doc: shieldDoc,
      config: { ...DEFAULT_CONFIG },
      stats: createStats(),
      natives: {},
    });
    assert.equal(
      shieldListeners.filter((l) => l.type === 'yt-navigate-finish').length,
      1,
      'installPlayerShield must register only one yt-navigate-finish listener on win'
    );

    // 2. textContent is used before innerText (avoids forced layout), and matched
    //    requires a visible error screen.
    let innerTextReads = 0;
    const errEl = {
      isConnected: true,
      textContent: 'Video unavailable. Error 282054944',
      get innerText() {
        innerTextReads += 1;
        return '';
      },
      querySelector: (sel) => (sel.includes('button') ? {} : null),
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ width: 0, height: 0 }),
    };
    const doc = {
      querySelector: (sel) => (sel === PS_ERROR_SCREEN_SEL ? errEl : null),
    };
    const win = { getComputedStyle: () => ({ display: 'none' }) };
    const hidden = inspectRecoverableErrorScreenDom(doc, win);
    assert.equal(hidden.matched, false, 'hidden error screen with code must not be reported as matched');
    assert.equal(innerTextReads, 0, 'textContent must be read before innerText');

    errEl.getBoundingClientRect = () => ({ width: 640, height: 360 });
    win.getComputedStyle = () => ({ display: 'block' });
    const visible = inspectRecoverableErrorScreenDom(doc, win);
    assert.equal(visible.matched, true, 'visible error screen with code and control must be reported as matched');
    assert.equal(visible.errScreen, errEl);
    assert.equal(innerTextReads, 0, 'visible error screen must still avoid innerText');

    // 3. Boot error guard coalesces MutationObserver bursts into one microtask scan.
    const microtasks = [];
    const observers = [];
    class FakeMutationObserver {
      constructor(cb) {
        this.cb = cb;
        this.observations = [];
        observers.push(this);
      }
      observe(target, opts) {
        this.observations.push({ target, opts });
      }
      disconnect() {}
    }
    const flexy = { isConnected: true, hasAttribute: () => false };
    const bootDoc = {
      querySelector: (sel) => (sel === 'ytd-watch-flexy' ? flexy : null),
      getElementById: () => null,
    };
    const bootWin = {
      MutationObserver: FakeMutationObserver,
      queueMicrotask: (fn) => microtasks.push(fn),
      getComputedStyle: () => ({ display: 'block' }),
    };
    const guard = createBootErrorGuard(
      { win: bootWin, doc: bootDoc, stats: createStats(), natives: {} },
      { isActive: () => true, href: () => ({ watch: true }) }
    );
    guard.attachObs();
    const scanObservers = observers.filter((o) =>
      o.observations.some((ob) => ob.opts && ob.opts.childList === true && !ob.opts.attributes && !ob.opts.subtree)
    );
    assert.ok(scanObservers.length > 0, 'boot guard must install spine/finder childList observers');
    microtasks.length = 0;
    for (const obs of scanObservers) {
      obs.cb();
      obs.cb();
      obs.cb();
    }
    assert.equal(microtasks.length, 1, 'multiple MO callbacks must coalesce into a single queued boot scan');
    for (const fn of microtasks.splice(0)) fn();
    guard.dispose();
  });
});

test('interactions: Shorts hover prefetch respects the 260ms scroll quiet window and sync scrollY guard', async () => {
  await withMockNow(async (_getNow, advance) => {
    const winListeners = new Map();
    const docListeners = new Map();
    const timers = [];
    let timerSeq = 0;
    const win = {
      location: { origin: 'https://www.youtube.com', pathname: '/feed/subscriptions', href: 'https://www.youtube.com/feed/subscriptions' },
      scrollY: 0,
      addEventListener(type, fn) {
        const list = winListeners.get(type) || [];
        list.push(fn);
        winListeners.set(type, list);
      },
      setTimeout(fn, ms) {
        const id = ++timerSeq;
        timers.push({ id, fn, ms });
        return id;
      },
      clearTimeout() {},
    };
    const doc = {
      readyState: 'complete',
      addEventListener(type, fn) {
        const list = docListeners.get(type) || [];
        list.push(fn);
        docListeners.set(type, list);
      },
      querySelector: () => null,
    };
    const emit = (map, type, ev = {}) => {
      for (const fn of map.get(type) || []) fn(ev);
    };
    const shortsCalls = [];
    const anchor = {
      tagName: 'A',
      href: 'https://www.youtube.com/shorts/shortVid123',
      closest: (sel) => (sel.includes('a[href*="/shorts"]') ? anchor : null),
      contains: () => false,
    };
    const pointerOver = () => emit(docListeners, 'pointerover', { pointerType: 'mouse', buttons: 0, target: anchor });
    const ctx = {
      win,
      doc,
      config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true },
      stats: createStats(),
      natives: { setTimeout: win.setTimeout, clearTimeout: win.clearTimeout },
    };
    const rt = { pfShortsSeq() {}, navVid: () => '' };
    const pf = { shorts: (target, _p, opts) => shortsCalls.push({ videoId: target.videoId, opts }) };
    attachWatchTurboInteractions(ctx, rt, pf, { markNavStart() {} });

    // Baseline: steady scrollY schedules the 100ms hover prefetch.
    pointerOver();
    assert.equal(timers.length, 1, 'steady hover must schedule one 100ms timer');
    assert.equal(timers[0].ms, 100, 'hover prefetch timer must be 100ms');
    timers.shift().fn();
    assert.equal(shortsCalls.length, 1);
    assert.equal(shortsCalls[0].videoId, 'shortVid123');
    assert.equal(shortsCalls[0].opts.lowPriority, true);

    // Scroll event opens a 260ms quiet window and cancels hover.
    emit(winListeners, 'scroll');
    pointerOver();
    assert.equal(timers.length, 0, 'pointerover inside the scroll quiet window must not schedule a hover timer');
    advance(300);

    // Unsent scroll (scrollY changed without a scroll event) must also suppress hover.
    win.scrollY = 120;
    pointerOver();
    assert.equal(timers.length, 0, 'scrollY drift must suppress hover prefetch and re-arm the quiet window');
    advance(300);

    // A scroll event syncs scrollY and re-opens the quiet window; after it expires, hover works again.
    emit(winListeners, 'scroll');
    advance(300);
    pointerOver();
    assert.equal(timers.length, 1, 'hover must resume after the quiet window elapses');
    const pending = timers.shift();
    emit(winListeners, 'wheel');
    pending.fn();
    assert.equal(shortsCalls.length, 1, 'wheel during hover delay must abort the pending hover prefetch');
  });
});
