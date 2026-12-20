import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { createWatchTurboFetchHandlers } from '../src/core/watch-turbo/fetch-handlers.js';
import { createIdleSchedulerBoost } from '../src/core/watch-turbo/idle-scheduler.js';
import { attachWatchTurboInteractions } from '../src/core/watch-turbo/interactions.js';
import { createWatchCommentsHelpers } from '../src/core/polymer-optimizer/watch-comments.js';
import { installMemoryReclaimer, mrPruneWatchSections } from '../src/core/memory-reclaimer.js';

const nextKey = (videoId) => `next:${videoId}::`;

function makeCtx(win, overrides = {}) {
  return {
    win,
    doc: win.document || {},
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {},
    useUnifiedFetch: false,
    ...overrides,
  };
}

test('fetch-handlers: opaque Request /youtubei/v1/next comments continuation is never hijacked by cached watch-next even during confirmed navW', async () => {
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=newVid12345' },
    Response: globalThis.Response,
    ReadableStream: globalThis.ReadableStream,
    queueMicrotask: globalThis.queueMicrotask,
  };
  const ctx = makeCtx(win);
  const stats = ctx.stats;
  const rec = { expiresAt: Date.now() + 60000, parsedObj: { contents: { twoColumnWatchNextResults: {} } } };
  const navTarget = { videoId: 'newVid12345', playlistId: null, playlistIndex: null, startTimeSecs: null };
  const rt = {
    dec: () => new TextDecoder(),
    nextC: new Map([[nextKey('newVid12345'), rec]]),
    nextF: new Map(),
    gwC: new Map(),
    gwF: new Map(),
    navW: { target: navTarget, ts: Date.now(), confirmed: true },
    wGen: 1,
    popUntil: 0,
    hiC: new Set(),
    hiS: new Set(),
    cap: {},
    capCtx: () => {},
    capFetch: () => {},
  };
  const scannerApi = { isLcFor: () => false, tapClone: () => {} };
  const hist = { invFeed: () => {}, invLikedOnly: () => {} };
  const boost = { boost: () => {} };

  let baseFetchCalls = 0;
  const baseFetch = () => {
    baseFetchCalls += 1;
    return Promise.resolve(
      new win.Response(
        JSON.stringify({ onResponseReceivedEndpoints: [{ reloadContinuationItemsCommand: { targetId: 'comments-section' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
  };

  const handleFetch = createWatchTurboFetchHandlers(ctx, rt, scannerApi, hist, boost, {});

  const commentsReq = new Request('https://www.youtube.com/youtubei/v1/next?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({
      context: { client: { clientName: 'WEB' } },
      continuation: 'COMMENTS_TOKEN_NEW_VIDEO',
    }),
  });

  const res1 = await handleFetch(
    commentsReq,
    undefined,
    'https://www.youtube.com/youtubei/v1/next?prettyPrint=false',
    baseFetch,
    null,
    [commentsReq]
  );

  assert.equal(baseFetchCalls, 1, 'baseFetch must be called for a continuation');
  const json1 = await res1.json();
  assert.ok(Array.isArray(json1.onResponseReceivedEndpoints), 'response must be the incoming next payload, not cached watch-next');
  assert.ok(!json1.contents, 'response must not be the cached watch-next JSON');
  assert.ok(rt.nextC.has(nextKey('newVid12345')), 'watch-next cache entry must remain');
  assert.ok(!rt.navW.claimedNext, 'navW.claimedNext must stay falsy');

  const watchReq = new Request('https://www.youtube.com/youtubei/v1/next?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({
      context: { client: { clientName: 'WEB' } },
      videoId: 'newVid12345',
    }),
  });

  const res2 = await handleFetch(
    watchReq,
    undefined,
    'https://www.youtube.com/youtubei/v1/next?prettyPrint=false',
    baseFetch,
    null,
    [watchReq]
  );

  assert.equal(baseFetchCalls, 1, 'baseFetch must not be called again for a non-continuation watch request');
  const json2 = await res2.json();
  assert.deepEqual(json2, { contents: { twoColumnWatchNextResults: {} } }, 'must hit the cached watch-next record');
  assert.equal(rt.navW.claimedNext, true, 'navW.claimedNext must be set after a real watch-next hit');
  assert.equal(stats.watchNextHits, 1);
});

test('idle-scheduler: markNavStart rehomes pending watch-UI slice jobs back to YouTube native scheduler instead of silently dropping them, and cancelJob forwards to native cancelJob', () => {
  const nativeJobs = [];
  let nativeIdSeq = 0;
  const cancelledNativeIds = [];

  const nativeInstance = {
    addJob(fn, prio, delayMs) {
      const id = ++nativeIdSeq;
      nativeJobs.push({ id, fn, prio, delayMs });
      return id;
    },
    cancelJob(id) {
      cancelledNativeIds.push(id);
    },
    cancelAllJobs() {},
    setPriorityThreshold() {},
    clearPriorityThreshold() {},
  };

  const mcPorts = [];
  let mcQueue = [];
  class FakeMessageChannel {
    constructor() {
      this.port1 = { onmessage: null, unref() {} };
      this.port2 = {
        postMessage: () => {
          mcQueue.push(this.port1);
        },
      };
      mcPorts.push(this);
    }
  }

  const flushMc = () => {
    const pending = mcQueue;
    mcQueue = [];
    for (const port of pending) {
      if (typeof port.onmessage === 'function') port.onmessage({ data: 0 });
    }
  };

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', pathname: '/watch' },
    document: { readyState: 'complete' },
    yt: { scheduler: { instance: nativeInstance } },
    MessageChannel: FakeMessageChannel,
    performance: { now: () => Date.now() },
    addEventListener: () => {},
    queueMicrotask: globalThis.queueMicrotask,
  };

  const ctx = makeCtx(win, { natives: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout } });
  win.yt = win.yt || {};
  win.yt.scheduler = { instance: nativeInstance };

  const boost = createIdleSchedulerBoost(ctx);
  boost.wrapYt();

  let jobARan = 0;
  let jobBRan = 0;
  let jobAId = 0;
  let jobBId = 0;

  assert.equal(nativeJobs.length, 0, 'no native jobs recorded initially');

  boost.runWithWatchUiUpdate(() => {
    jobAId = nativeInstance.addJob(() => { jobARan += 1; }, 3, 0);
    jobBId = nativeInstance.addJob(() => { jobBRan += 1; }, 1, 0);
  });

  assert.ok(jobAId < 0, 'jobA must receive a negative synthetic id');
  assert.ok(jobBId < 0, 'jobB must receive a negative synthetic id');
  assert.equal(nativeJobs.length, 0, 'jobs must not have been handed to the native scheduler yet');

  boost.markNavStart();

  flushMc();
  assert.equal(jobARan, 0, 'jobA must not run via MessageChannel after markNavStart');
  assert.equal(jobBRan, 0, 'jobB must not run via MessageChannel after markNavStart');

  assert.equal(nativeJobs.length, 2, 'both jobs must be rehomed into nativeJobs');
  const rehomedA = nativeJobs.find((j) => j.prio === 3);
  const rehomedB = nativeJobs.find((j) => j.prio === 1);
  assert.ok(rehomedA, 'jobA rehomed with priority 3');
  assert.ok(rehomedB, 'jobB rehomed with priority 1');
  assert.equal(rehomedA.delayMs, 0);
  assert.equal(rehomedB.delayMs, 0);

  nativeInstance.cancelJob(jobAId);
  assert.ok(cancelledNativeIds.includes(rehomedA.id), 'cancelJob on synthetic id must forward to the native id');

  rehomedB.fn();
  assert.equal(jobBRan, 1, 'rehomed native callback for jobB must run once');

  const nativeJobsBeforeCancelAll = nativeJobs.length;
  let cancelAllCalled = 0;
  const origCancelAll = nativeInstance.cancelAllJobs;
  nativeInstance.cancelAllJobs = function () {
    cancelAllCalled += 1;
    return origCancelAll.apply(this, arguments);
  };

  boost.runWithWatchUiUpdate(() => {
    nativeInstance.addJob(() => {}, 3, 0);
    nativeInstance.addJob(() => {}, 1, 0);
  });
  assert.ok(nativeInstance.cancelAllJobs);
  nativeInstance.cancelAllJobs();
  assert.equal(cancelAllCalled, 1);
  assert.equal(nativeJobs.length, nativeJobsBeforeCancelAll, 'cancelAllJobs must drop queued jobs without rehoming them');
});

test('watch-comments: small or header-only comments reload cancels an active comment slice pump from a previous batch', () => {
  const rafQueue = [];
  const timeouts = [];
  const listeners = new Map();
  let appendEvents = 0;

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=videoA0001' },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    requestAnimationFrame: (fn) => {
      rafQueue.push(fn);
      return rafQueue.length;
    },
    cancelAnimationFrame: () => {},
    CustomEvent: class {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
  };

  const emit = (type, detail, target) => {
    const ev = { type, detail, target: target || win };
    for (const fn of listeners.get(type) || []) fn(ev);
  };

  const doc = {
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  const ctx = makeCtx(win, {
    doc,
    natives: {
      requestAnimationFrame: (fn) => {
        rafQueue.push(fn);
        return rafQueue.length;
      },
      cancelAnimationFrame: () => {},
      setTimeout: (fn, ms) => {
        timeouts.push({ fn, ms });
        return timeouts.length;
      },
      clearTimeout: () => {},
    },
  });

  const deps = {
    wrapMethod: () => {},
    markWrapped: (fn) => fn,
    markOwn: () => {},
    hasOwnMarker: () => false,
    setSidebarInitialCount: () => {},
  };

  const helpers = createWatchCommentsHelpers(ctx, deps);

  const section = {
    dispatchEvent(ev) {
      if (ev.type === 'yt-action' && ev.detail?.actionName === 'yt-append-continuation-items-action') {
        appendEvents += 1;
      }
      return true;
    },
    isConnected: true,
  };

  const makeItems = () => Array.from({ length: 10 }, (_, i) => ({ commentThreadRenderer: { id: i } }));
  const cmd1 = {
    targetId: 'comments-section',
    slot: 'RELOAD_CONTINUATION_SLOT_BODY',
    continuationItems: makeItems(),
  };

  emit(
    'yt-action',
    {
      actionName: 'yt-reload-continuation-items-command',
      args: [{ reloadContinuationItemsCommand: cmd1 }],
    },
    section
  );

  assert.equal(cmd1.continuationItems.length, 4, 'initial reload must slice to 4 items');
  assert.ok(rafQueue.length > 0, 'a slice pump must be queued via rAF');

  // Same-video HEADER reload arriving after BODY in the same /next response must NOT drop BODY slices
  emit(
    'yt-action',
    {
      actionName: 'yt-reload-continuation-items-command',
      args: [
        {
          reloadContinuationItemsCommand: {
            targetId: 'comments-section',
            slot: 'RELOAD_CONTINUATION_SLOT_HEADER',
            continuationItems: [{ commentsHeaderRenderer: {} }],
          },
        },
      ],
    },
    section
  );

  while (rafQueue.length > 0) {
    const fn = rafQueue.shift();
    fn(0);
  }

  assert.ok(appendEvents > 0, 'same-video header reload must not cancel active body slice pump');

  // Cross-video HEADER reload (videoId changed) MUST cancel stale slice pump
  appendEvents = 0;
  emit(
    'yt-action',
    {
      actionName: 'yt-reload-continuation-items-command',
      args: [
        {
          reloadContinuationItemsCommand: {
            targetId: 'comments-section',
            slot: 'RELOAD_CONTINUATION_SLOT_BODY',
            continuationItems: makeItems(),
          },
        },
      ],
    },
    section
  );
  assert.ok(rafQueue.length > 0);
  win.location.href = 'https://www.youtube.com/watch?v=vidB0000002';
  emit(
    'yt-action',
    {
      actionName: 'yt-reload-continuation-items-command',
      args: [
        {
          reloadContinuationItemsCommand: {
            targetId: 'comments-section',
            slot: 'RELOAD_CONTINUATION_SLOT_HEADER',
            continuationItems: [{ commentsHeaderRenderer: {} }],
          },
        },
      ],
    },
    section
  );
  while (rafQueue.length > 0) rafQueue.shift()(0);
  assert.equal(appendEvents, 0, 'cross-video header reload must cancel stale slice pump');

  // Also test a small (2-comment) body reload cancelling an active slice pump
  emit(
    'yt-action',
    {
      actionName: 'yt-reload-continuation-items-command',
      args: [
        {
          reloadContinuationItemsCommand: {
            targetId: 'comments-section',
            slot: 'RELOAD_CONTINUATION_SLOT_BODY',
            continuationItems: makeItems(),
          },
        },
      ],
    },
    section
  );
  assert.ok(rafQueue.length > 0);
  emit(
    'yt-action',
    {
      actionName: 'yt-reload-continuation-items-command',
      args: [
        {
          reloadContinuationItemsCommand: {
            targetId: 'comments-section',
            slot: 'RELOAD_CONTINUATION_SLOT_BODY',
            continuationItems: [{ commentThreadRenderer: { id: 'b1' } }, { commentThreadRenderer: { id: 'b2' } }],
          },
        },
      ],
    },
    section
  );
  while (rafQueue.length > 0) rafQueue.shift()(0);
  assert.equal(appendEvents, 0, 'small body reload (<=4 items) must cancel stale slice pump');
});

test('watch-comments: wrapped/cloned handleReloadContinuationItemsCommand after yt-action does not cancel comments slice pump', () => {
  const rafQueue = [];
  const listeners = new Map();
  const appendedItems = [];

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=t5uK5nuz2p0', pathname: '/watch' },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    CustomEvent: class {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
  };

  const emit = (type, detail, target) => {
    const ev = { type, detail, target: target || win };
    for (const fn of listeners.get(type) || []) fn(ev);
  };

  const doc = { querySelector: () => null, querySelectorAll: () => [] };
  const ctx = makeCtx(win, {
    doc,
    natives: {
      requestAnimationFrame: (fn) => {
        rafQueue.push(fn);
        return rafQueue.length;
      },
      cancelAnimationFrame: () => {},
      setTimeout: (fn) => { fn(); return 1; },
      clearTimeout: () => {},
    },
  });

  const deps = {
    wrapMethod: (target, method, factory) => {
      if (typeof target[method] === 'function') {
        target[method] = factory(target[method]);
      }
    },
    markWrapped: (fn) => fn,
    markOwn: () => {},
    hasOwnMarker: () => false,
    setSidebarInitialCount: () => {},
  };

  const helpers = createWatchCommentsHelpers(ctx, deps);
  const proto = {
    handleReloadContinuationItemsCommand(arg) { return arg; },
    handleAppendContinuationItemsAction(arg) { return arg; },
    setInitialItemsOnDataChanged() {},
    numberOfGhostCommentsChanged() {},
  };
  helpers.applyItemSectionProto(proto);

  const section = Object.create(proto);
  section.isConnected = true;
  section.closest = (sel) => (sel.includes('ytd-comments') ? {} : null);
  section.dispatchEvent = (ev) => {
    if (ev.type === 'yt-action' && ev.detail?.actionName === 'yt-append-continuation-items-action') {
      const items = ev.detail.args?.[0]?.appendContinuationItemsAction?.continuationItems || [];
      appendedItems.push(...items);
    }
    return true;
  };

  const items = Array.from({ length: 20 }, (_, i) => ({ commentThreadRenderer: { id: i } }));
  items.push({ continuationItemRenderer: { token: 'next-page' } });
  const cmd = {
    targetId: 'engagement-panel-comments-section',
    slot: 'RELOAD_CONTINUATION_SLOT_BODY',
    continuationItems: items,
  };
  const arg0 = { reloadContinuationItemsCommand: cmd };

  // 1. Capture-phase yt-action slices cmd to 4 items and schedules rAF pump
  emit('yt-action', { actionName: 'yt-reload-continuation-items-command', args: [arg0] }, section);
  assert.equal(cmd.continuationItems.length, 4, 'yt-action must slice initial batch to 4 comments');
  assert.ok(rafQueue.length > 0, 'slice pump must be queued');

  // 2. YouTube then invokes handleReloadContinuationItemsCommand with a shallow-cloned wrapper
  //    whose outer object lacks __ythoSliced but carries the sliced continuationItems array
  section.handleReloadContinuationItemsCommand({
    reloadContinuationItemsCommand: {
      targetId: cmd.targetId,
      slot: cmd.slot,
      continuationItems: cmd.continuationItems,
    },
  });

  // 3. Drain rAF pump: all 16 remaining comments + continuationItemRenderer must arrive
  while (rafQueue.length > 0) {
    const fn = rafQueue.shift();
    fn(0);
  }
  assert.equal(appendedItems.length, 17, 'all 16 remaining comments + 1 continuationItemRenderer must be pumped');
  assert.ok(appendedItems[appendedItems.length - 1]?.continuationItemRenderer, 'trailing continuationItemRenderer must be preserved');
});

test('watch-comments: same-video reload without comment threads must not cancel an active comments slice pump', () => {
  const rafQueue = [];
  const listeners = new Map();
  const appendedItems = [];

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=sameVid0001', pathname: '/watch' },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    CustomEvent: class {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
  };

  const emit = (type, detail, target) => {
    const ev = { type, detail, target: target || win };
    for (const fn of listeners.get(type) || []) fn(ev);
  };

  const doc = { querySelector: () => null, querySelectorAll: () => [] };
  const ctx = makeCtx(win, {
    doc,
    natives: {
      requestAnimationFrame: (fn) => {
        rafQueue.push(fn);
        return rafQueue.length;
      },
      cancelAnimationFrame: () => {},
      setTimeout: (fn) => { fn(); return 1; },
      clearTimeout: () => {},
    },
  });

  const deps = {
    wrapMethod: (target, method, factory) => {
      if (typeof target[method] === 'function') target[method] = factory(target[method]);
    },
    markWrapped: (fn) => fn,
    markOwn: () => {},
    hasOwnMarker: () => false,
    setSidebarInitialCount: () => {},
  };

  const helpers = createWatchCommentsHelpers(ctx, deps);
  const proto = {
    handleReloadContinuationItemsCommand(arg) { return arg; },
    handleAppendContinuationItemsAction(arg) { return arg; },
    setInitialItemsOnDataChanged() {},
    numberOfGhostCommentsChanged() {},
  };
  helpers.applyItemSectionProto(proto);

  const section = Object.create(proto);
  section.isConnected = true;
  section.closest = (sel) => (sel.includes('ytd-comments') ? {} : null);
  section.dispatchEvent = (ev) => {
    if (ev.type === 'yt-action' && ev.detail?.actionName === 'yt-append-continuation-items-action') {
      appendedItems.push(...(ev.detail.args?.[0]?.appendContinuationItemsAction?.continuationItems || []));
    }
    return true;
  };

  const items = Array.from({ length: 12 }, (_, i) => ({ commentThreadRenderer: { id: i } }));
  const cmd = { targetId: 'comments-section', slot: 'RELOAD_CONTINUATION_SLOT_BODY', continuationItems: items };
  emit('yt-action', { actionName: 'yt-reload-continuation-items-command', args: [{ reloadContinuationItemsCommand: cmd }] }, section);
  assert.equal(cmd.continuationItems.length, 4);
  assert.ok(rafQueue.length > 0, 'slice pump must be queued');

  // Same-video reload carrying only a spinner placeholder (no comment threads): the list we
  // are still filling stays mounted, so the pump must survive and deliver every queued thread.
  emit(
    'yt-action',
    {
      actionName: 'yt-reload-continuation-items-command',
      args: [{ reloadContinuationItemsCommand: { targetId: 'comments-section', slot: 'RELOAD_CONTINUATION_SLOT_BODY', continuationItems: [{ continuationItemRenderer: { token: 'spinner' } }] } }],
    },
    section
  );
  while (rafQueue.length > 0) rafQueue.shift()(0);
  assert.equal(appendedItems.length, 8, 'all 8 queued threads must still be pumped after a thread-less same-video reload');

  // A same-video reload that DOES carry comment threads replaces the list and must cancel.
  appendedItems.length = 0;
  const cmd2 = { targetId: 'comments-section', slot: 'RELOAD_CONTINUATION_SLOT_BODY', continuationItems: Array.from({ length: 12 }, (_, i) => ({ commentThreadRenderer: { id: 100 + i } })) };
  emit('yt-action', { actionName: 'yt-reload-continuation-items-command', args: [{ reloadContinuationItemsCommand: cmd2 }] }, section);
  assert.ok(rafQueue.length > 0);
  emit(
    'yt-action',
    {
      actionName: 'yt-reload-continuation-items-command',
      args: [{ reloadContinuationItemsCommand: { targetId: 'comments-section', slot: 'RELOAD_CONTINUATION_SLOT_BODY', continuationItems: [{ commentThreadRenderer: { id: 'replacement' } }] } }],
    },
    section
  );
  while (rafQueue.length > 0) rafQueue.shift()(0);
  assert.equal(appendedItems.length, 0, 'a reload carrying comment threads replaces the list and must cancel the stale pump');
});

test('memory-reclaimer: same-video nav-start never splices the live comments list, cross-video still trims it', () => {
  const makeSection = () => {
    const el = {
      data: { contents: Array.from({ length: 8 }, (_, i) => ({ commentThreadRenderer: { id: i } })) },
      spliceCalls: [],
      splice(path, start, count) {
        this.spliceCalls.push([path, start, count]);
        this.data.contents.splice(start, count);
      },
    };
    return el;
  };

  const commentsSection = makeSection();
  const page = {
    querySelector: (sel) => (sel === 'ytd-comments ytd-item-section-renderer' ? commentsSection : null),
  };

  mrPruneWatchSections({}, {}, page, 2, 4, 2, 4, { allowComments: false });
  assert.equal(commentsSection.spliceCalls.length, 0, 'live comments list must never be spliced on a same-video nav start');
  assert.equal(commentsSection.data.contents.length, 8);

  mrPruneWatchSections({}, {}, page, 2, 4, 2, 4, { allowComments: true });
  assert.equal(commentsSection.spliceCalls.length, 1, 'cross-video nav start may trim the stale comments list');
  assert.equal(commentsSection.data.contents.length, 2);
});

test('watch-comments: comment slice pump aborts if videoId in win.location.href changes before pump fires (even without yt-navigate-start) and cancels on popstate', () => {
  const rafQueue = [];
  const timeouts = [];
  const listeners = new Map();
  let appendEvents = 0;

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=oldVid00001' },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    CustomEvent: class {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
  };

  const emit = (type, detail, target) => {
    const ev = { type, detail, target: target || win };
    for (const fn of listeners.get(type) || []) fn(ev);
  };

  const doc = { querySelector: () => null, querySelectorAll: () => [] };

  const ctx = makeCtx(win, {
    doc,
    natives: {
      requestAnimationFrame: (fn) => {
        rafQueue.push(fn);
        return rafQueue.length;
      },
      cancelAnimationFrame: () => {},
      setTimeout: (fn, ms) => {
        timeouts.push({ fn, ms });
        return timeouts.length;
      },
      clearTimeout: () => {},
    },
  });

  const deps = {
    wrapMethod: () => {},
    markWrapped: (fn) => fn,
    markOwn: () => {},
    hasOwnMarker: () => false,
    setSidebarInitialCount: () => {},
  };

  createWatchCommentsHelpers(ctx, deps);

  const section = {
    dispatchEvent(ev) {
      if (ev.type === 'yt-action' && ev.detail?.actionName === 'yt-append-continuation-items-action') {
        appendEvents += 1;
      }
      return true;
    },
    isConnected: true,
  };

  const makeItems = () => Array.from({ length: 10 }, (_, i) => ({ commentThreadRenderer: { id: i } }));

  emit(
    'yt-action',
    {
      actionName: 'yt-reload-continuation-items-command',
      args: [
        {
          reloadContinuationItemsCommand: {
            targetId: 'comments-section',
            slot: 'RELOAD_CONTINUATION_SLOT_BODY',
            continuationItems: makeItems(),
          },
        },
      ],
    },
    section
  );

  assert.ok(rafQueue.length > 0);

  win.location.href = 'https://www.youtube.com/watch?v=newVid00002';

  while (rafQueue.length > 0) {
    const fn = rafQueue.shift();
    fn(0);
  }

  assert.equal(appendEvents, 0, 'href change alone must abort the stale pump');

  win.location.href = 'https://www.youtube.com/watch?v=oldVid00001';

  emit(
    'yt-action',
    {
      actionName: 'yt-reload-continuation-items-command',
      args: [
        {
          reloadContinuationItemsCommand: {
            targetId: 'comments-section',
            slot: 'RELOAD_CONTINUATION_SLOT_BODY',
            continuationItems: makeItems(),
          },
        },
      ],
    },
    section
  );

  assert.ok(rafQueue.length > 0);

  emit('popstate', {}, win);

  while (rafQueue.length > 0) {
    const fn = rafQueue.shift();
    fn(0);
  }

  assert.equal(appendEvents, 0, 'popstate must cancel the pending pump');
});

test('memory-reclaimer: yt-page-data-fetched and yt-navigate-finish cancel pending navStartPruneTimer so a fast cached watch nav never prunes the new video', () => {
  const winListeners = new Map();
  const docListeners = new Map();
  const scheduled = [];
  const cleared = new Set();

  const add = (map) => (type, fn) => {
    if (!map.has(type)) map.set(type, []);
    map.get(type).push(fn);
  };

  const emit = (map, type, ev = {}) => {
    for (const fn of map.get(type) || []) fn(ev);
  };

  const natives = {
    setTimeout: (fn, ms) => {
      const id = scheduled.length + 1;
      scheduled.push({ id, fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      if (id !== null && id !== undefined) cleared.add(id);
    },
    requestIdleCallback: (fn) => {
      const id = 1000 + scheduled.length;
      scheduled.push({ id, fn, ms: 0 });
      return id;
    },
    cancelIdleCallback: (id) => {
      if (id !== null && id !== undefined) cleared.add(id);
    },
  };

  const doc = {
    documentElement: { setAttribute() {}, removeAttribute() {} },
    readyState: 'complete',
    hidden: false,
    addEventListener: add(docListeners),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const win = {
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=curVid00001' },
    addEventListener: add(winListeners),
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  };
  installMemoryReclaimer({ win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });
  scheduled.length = 0;
  cleared.clear();

  emit(winListeners, 'yt-navigate-start', {
    detail: { url: '/watch?v=nextVid1234', endpoint: { watchEndpoint: { videoId: 'nextVid1234' } } },
  });
  const t1 = scheduled.find((t) => t.ms === 0 && !cleared.has(t.id));
  assert.ok(t1, 'Watch -> Watch nav-start schedules 0ms prune timer');
  emit(winListeners, 'yt-page-data-fetched', {});
  assert.ok(cleared.has(t1.id), 'yt-page-data-fetched must cancel pending navStartPruneTimer');

  emit(winListeners, 'yt-navigate-start', {
    detail: { url: '/watch?v=nextVid5678', endpoint: { watchEndpoint: { videoId: 'nextVid5678' } } },
  });
  const t2 = scheduled.find((t) => t.id > t1.id && t.ms === 0 && !cleared.has(t.id));
  assert.ok(t2, 'Second Watch -> Watch nav-start schedules 0ms prune timer');
  emit(winListeners, 'yt-navigate-finish', {});
  assert.ok(cleared.has(t2.id), 'yt-navigate-finish must cancel pending navStartPruneTimer');
});

test('interactions: unconfirmed pointerdown does not call boost.markNavStart; confirmed click does', () => {
  const docListeners = new Map();
  const doc = {
    readyState: 'complete',
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    querySelector: () => null,
  };
  const win = {
    location: { origin: 'https://www.youtube.com', pathname: '/watch', href: 'https://www.youtube.com/watch?v=oldVid00001' },
    addEventListener() {},
  };
  let markNavStartCalls = 0;
  const boost = {
    markNavStart() { markNavStartCalls += 1; },
    boost() {},
    wrapYt() {},
  };
  const rt = {
    navW: null,
    clrNav() { rt.navW = null; },
    setPend() {},
    warmKnownGv() {},
    isStream: () => false,
    isMob: () => false,
    enc: () => null,
    navVid: () => 'newVid12345',
    abortHover() {},
  };
  const pf = { getWatch() {}, next() {}, browse() {}, shorts() {} };
  attachWatchTurboInteractions({ win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats() }, rt, pf, boost);

  const anchor = {
    tagName: 'A',
    href: 'https://www.youtube.com/watch?v=newVid12345',
    target: '',
    getAttribute: (k) => (k === 'href' ? 'https://www.youtube.com/watch?v=newVid12345' : null),
    hasAttribute: (k) => k === 'href',
    closest: () => null,
    contains: () => false,
  };

  for (const fn of docListeners.get('pointerdown') || []) {
    fn({ button: 0, target: anchor });
  }
  assert.equal(markNavStartCalls, 0, 'unconfirmed pointerdown must not call boost.markNavStart()');
  assert.equal(rt.navW?.confirmed, false);

  for (const fn of docListeners.get('click') || []) {
    fn({ button: 0, target: anchor });
  }
  assert.equal(markNavStartCalls, 1, 'confirmed click must call boost.markNavStart()');
  assert.equal(rt.navW?.confirmed, true);
});

test('watch-comments + content.css: uses compositor-only Shorts panel slide, defers mid-slide expander reflows, and skips Shorts comment slicing', async () => {
  const fs = await import('node:fs');
  const contentCss = fs.readFileSync(new URL('../extension/content.css', import.meta.url), 'utf8');
  assert.equal(
    /#anchored-panel[^{]*\{[^}]*transition-duration\s*:\s*0s/i.test(contentCss),
    false,
    'Shorts #anchored-panel slide animation must not be disabled'
  );
  assert.match(
    contentCss,
    /#anchored-panel\s*\{[^}]*translate\s*:\s*calc\(100%\s*\+\s*98px\)\s+0/i,
    'Shorts #anchored-panel must slide using compositor-only translate'
  );
  assert.match(
    contentCss,
    /ytd-reel-video-renderer:not\(\[small-screen-squeezeback\]\)/i,
    'Shorts squeezeback variant must not be translated off-center'
  );
  assert.equal(
    /ytd-shorts\)\s+ytd-engagement-panel-section-list-renderer\[visibility="ENGAGEMENT_PANEL_VISIBILITY_HIDDEN"\]/i.test(contentCss),
    false,
    'ytd-shorts engagement panels must not get content-visibility: hidden (causes blanking/reflow on slide)'
  );
  // Regression guard: [extract-overlay] centers .reel-video-in-sequence-thumbnail with margin: auto
  // and #error-screen with right: calc(50% - var(--ytd-shorts-player-width) / 2).
  assert.equal(
    /\.reel-video-in-sequence-thumbnail[^{]*\{[^}]*margin-left\s*:\s*0/i.test(contentCss),
    false,
    '.reel-video-in-sequence-thumbnail must NOT override margin-left: auto (breaks [extract-overlay] centering and shows duplicate video on left)'
  );
  assert.match(
    contentCss,
    /ytd-shorts\[extract-overlay\]:not\(\[small-screen-persistent-panel\]\)\s+#error-screen\s*\{[^}]*right\s*:\s*calc\(50%\s*-\s*var\(--ytd-shorts-player-width\)\s*\/\s*2\)/i,
    '#error-screen must preserve [extract-overlay] horizontal centering'
  );
  assert.equal(
    /ytd-shorts:not\(\[small-screen-persistent-panel\]\)\s+#anchored-panel\s*\{[^}]*will-change\s*:\s*translate/i.test(contentCss),
    false,
    'Hidden #anchored-panel must not permanently promote a GPU layer via will-change: translate'
  );

  const winListeners = new Map();
  const docListeners = new Map();
  const rafQueue = [];
  const timerQueue = [];
  let timerSeq = 0;

  const win = {
    location: { href: 'https://www.youtube.com/shorts/animShort01', pathname: '/shorts/animShort01' },
    addEventListener(type, fn) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener() {},
    requestAnimationFrame(fn) {
      rafQueue.push(fn);
      return rafQueue.length;
    },
    cancelAnimationFrame() {},
    setTimeout(fn, ms) {
      const id = ++timerSeq;
      timerQueue.push({ id, fn, ms });
      return id;
    },
    clearTimeout() {},
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
  };
  const doc = {
    addEventListener(type, fn) {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
    removeEventListener() {},
    querySelector: () => null,
  };

  const helpers = createWatchCommentsHelpers(
    {
      win,
      doc,
      config: { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true },
      natives: {
        requestAnimationFrame: win.requestAnimationFrame,
        cancelAnimationFrame: win.cancelAnimationFrame,
        setTimeout: win.setTimeout,
        clearTimeout: win.clearTimeout,
      },
    },
    {
      wrapMethod(target, method, build) {
        const orig = target[method];
        if (typeof orig === 'function') target[method] = build(orig);
      },
      markWrapped: (fn) => fn,
      markOwn() {},
      hasOwnMarker: () => false,
      setSidebarInitialCount() {},
    }
  );

  // Trigger Shorts panel open animation via yt-action (not only DOM event)
  for (const fn of winListeners.get('yt-action') || []) {
    fn({
      target: doc,
      detail: { actionName: 'yt-engagement-panel-visible-changed', args: [{}] },
    });
  }

  let expanderCalls = 0;
  const expanderProto = {
    calculateCanCollapse() { expanderCalls += 1; },
  };
  helpers.applyExpanderProto(expanderProto);
  const expanderInst = Object.create(expanderProto);
  expanderInst.isConnected = true;
  expanderInst.closest = (sel) => (sel.includes('ytd-comments') ? {} : null);
  expanderInst.calculateCanCollapse();
  // Drain the initial rAF so flushPendingExpanders sees the active slide window and defers via timer
  while (rafQueue.length > 0) rafQueue.shift()(0);
  assert.equal(expanderCalls, 0, 'Expander reflow must defer during Shorts panel slide animation');
  assert.equal(timerQueue.length, 1, 'Deferred expander timer must be scheduled');

  const items = Array.from({ length: 10 }, (_, i) => ({ commentThreadRenderer: { id: `sc-${i}` } }));
  items.push({ continuationItemRenderer: { token: 'NEXT_SHORTS_C' } });
  const cmd = {
    targetId: 'engagement-panel-comments-section',
    slot: 'RELOAD_CONTINUATION_SLOT_BODY',
    continuationItems: items,
  };
  for (const fn of winListeners.get('yt-action') || []) {
    fn({
      target: { isConnected: true, closest: () => null },
      detail: {
        actionName: 'yt-reload-continuation-items-command',
        args: [{ reloadContinuationItemsCommand: cmd }],
      },
    });
  }
  assert.equal(
    cmd.continuationItems.length,
    11,
    'Shorts comments reload must pass through unsliced so YouTube native incremental renderer runs without append storms'
  );

  // Simulate slide animation completion
  await new Promise((r) => setTimeout(r, 360));
  while (timerQueue.length > 0 || rafQueue.length > 0) {
    while (timerQueue.length > 0) timerQueue.shift().fn();
    while (rafQueue.length > 0) rafQueue.shift()(0);
  }
  assert.equal(expanderCalls, 1, 'Deferred expander reflow must flush after slide completes');
});

test('fetch-handlers: in-flight /youtubei/v1/next comments continuation from Video A is aborted when navigating to Video B without aborting Video B', async () => {
  let resolveFetchA = null;
  let resolveFetchB = null;
  let bodyCancelledA = false;
  const win = {
    location: {
      origin: 'https://www.youtube.com',
      pathname: '/watch',
      href: 'https://www.youtube.com/watch?v=vidOldAAAAA',
    },
    Response,
    Request,
    Headers,
    AbortController,
    DOMException,
    TextDecoder,
  };
  const rt = {
    cap: { context: { client: { clientName: 'WEB' } }, apiUrl: null },
    nextC: new Map(),
    nextF: new Map(),
    gwC: new Map(),
    gwF: new Map(),
    hiC: new Map(),
    navW: null,
    navPending: false,
    popUntil: 0,
    watchNextContAborters: new Set(),
    abortWatchNextConts(keepVid = null) {
      const entries = Array.from(rt.watchNextContAborters);
      for (const entry of entries) {
        if (keepVid && entry.startVid === keepVid) continue;
        rt.watchNextContAborters.delete(entry);
        entry.abort();
      }
    },
    capCtx() {},
    capFetch() {},
    dec: () => new TextDecoder(),
  };
  const handleFetch = createWatchTurboFetchHandlers(
    makeCtx(win),
    rt,
    { isLcFor: () => false },
    { invFeed() {} },
    { boost() {} },
    {}
  );

  const baseFetchA = () =>
    new Promise((resolve) => {
      resolveFetchA = () =>
        resolve({
          status: 200,
          body: {
            cancel: () => {
              bodyCancelledA = true;
              return Promise.resolve();
            },
          },
        });
    });

  const baseFetchB = () =>
    new Promise((resolve) => {
      resolveFetchB = () => resolve({ status: 200, ok: true });
    });

  const url = 'https://www.youtube.com/youtubei/v1/next?prettyPrint=false';
  const initA = { method: 'POST', body: JSON.stringify({ continuation: 'COMMENTS_TOKEN_VIDEO_A' }) };
  const pendingA = handleFetch(url, initA, url, baseFetchA, win, [url, initA]);

  // Simulate navigating from Video A to Video B, starting Video B's continuation, then firing selective abort
  win.location.href = 'https://www.youtube.com/watch?v=vidNewBBBBB';
  const initB = { method: 'POST', body: JSON.stringify({ continuation: 'COMMENTS_TOKEN_VIDEO_B' }) };
  const pendingB = handleFetch(url, initB, url, baseFetchB, win, [url, initB]);

  rt.abortWatchNextConts('vidNewBBBBB');

  await assert.rejects(pendingA, (err) => err && err.name === 'AbortError');
  resolveFetchA?.();
  resolveFetchB?.();
  const resB = await pendingB;
  assert.equal(resB.status, 200, 'Video B continuation must survive selective abort for Video B');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(bodyCancelledA, true, 'late stale /next response stream must be cancelled');
});
