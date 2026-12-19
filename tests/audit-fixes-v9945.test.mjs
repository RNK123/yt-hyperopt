import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { createWatchTurboAuthContext } from '../src/core/watch-turbo/auth-context.js';
import { createShortsSequenceManager } from '../src/core/watch-turbo/shorts-sequence.js';
import { synthesizeColdSplitWatch } from '../src/core/watch-turbo/split-watch.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';
import { installDomWriteDedup } from '../src/core/dom-write-dedup.js';
import { createWatchCommentsHelpers } from '../src/core/polymer-optimizer/watch-comments.js';
import { cpIsShortsPath } from '../src/core/polymer-optimizer/cold-pages.js';
import { installTimerScheduler } from '../src/core/timer-scheduler.js';
import { getCachedExperimentFlagEntries } from '../src/core/ytcfg-patcher/flags.js';
import { installTitleAntiTranslate } from '../src/core/title-antitranslate.js';
import { installSponsorBlock } from '../src/core/sponsorblock.js';
import { tokenizeJs } from '../scripts/build/js-tokenizer.mjs';

test('watch-turbo auth-context: clearPoSeenHint removes unread localStorage key when poSeenInStorage === null', () => {
  const removed = [];
  const store = new Map([['__yt_hyperopt_po_seen_v1', '1']]);
  const win = {
    ytcfg: { data_: {}, get: () => undefined },
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com' },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => {
        removed.push(k);
        store.delete(k);
      },
    },
    console,
  };
  const doc = { cookie: '' };
  const auth = createWatchTurboAuthContext({ win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats() }, () => {});
  assert.equal(typeof auth.clearPoSeenHint, 'function');
  auth.clearPoSeenHint();
  assert.equal(removed.length, 1);
  assert.equal(store.size, 0);
  // Second call should be a no-op since poSeenInStorage is now false
  auth.clearPoSeenHint();
  assert.equal(removed.length, 1);
});

test('watch-turbo shorts-sequence: reset(true) aborts in-flight seededSeqFlight', () => {
  const win = {
    location: { href: 'https://www.youtube.com/shorts/abc', pathname: '/shorts/abc', origin: 'https://www.youtube.com' },
    ytcfg: { data_: {}, get: () => undefined },
    console,
  };
  const rt = {
    wGen: 1,
    cap: { reelSequenceUrl: 'https://www.youtube.com/youtubei/v1/reel/reel_watch_sequence' },
    apiUrl: (p) => `https://www.youtube.com/youtubei/v1/${p}`,
    nf: () => new Promise(() => {}),
    dec: new TextDecoder(),
    getAuthKey: () => 'u0',
    hasPoToken: () => true,
  };
  const boost = { record: () => {}, boost: () => {} };
  const deps = {
    buildShortsContext: (c) => c,
    extractShortsPathVideoId: () => 'abc',
    prefetchShorts: () => {},
  };
  const mgr = createShortsSequenceManager(
    { win, doc: {}, config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true }, stats: createStats() },
    rt,
    boost,
    deps
  );

  const mockController = {
    signal: { aborted: false },
    abort() {
      this.signal.aborted = true;
    },
  };
  mgr.prefetchSeededSequence({
    videoId: 'abc12345678',
    cleanSeqParams: 'SEQ_PARAMS_1',
    context: { client: { clientName: 'WEB' } },
    urgent: true,
    launchChannel: (_url, _body, _cache, flightMap, entry) => {
      entry.abortController = mockController;
      entry.promise = new Promise(() => {});
      flightMap.set(entry.videoId, entry);
    },
    buildShortsRecord: () => null,
  });

  assert.equal(mgr.seededSeqFlight.size, 1);
  assert.equal(mockController.signal.aborted, false);
  mgr.reset(true);
  assert.equal(mockController.signal.aborted, true);
  assert.equal(mgr.seededSeqFlight.size, 0);
});

test('watch-turbo split-watch: does not invoke lazy claimNext when validation fails', () => {
  let claimed = false;
  let baseFetchCalled = false;
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=abc', origin: 'https://www.youtube.com' },
    ytcfg: { data_: { INNERTUBE_CLIENT_VERSION: '2.20260101.00.00' } },
    console,
  };
  const rt = {
    nf: () => Promise.resolve(new Response('{}')),
    getAuthKey: () => 'u0',
    hasPoToken: () => true,
    isSplitWatchBlocked: () => false,
  };
  const config = { ...DEFAULT_CONFIG, enabled: true, turboWatch: true, splitWatch: true };
  const stats = createStats();
  const baseFetch = () => {
    baseFetchCalled = true;
    return Promise.resolve({ ok: true, status: 200 });
  };
  // Invalid parsed body (missing playerRequest.videoId) should fail validation before calling claimNext
  const res = synthesizeColdSplitWatch(
    { win, config, stats },
    rt,
    {}, // com
    {}, // boost
    {}, // parsed (missing playerRequest.videoId)
    'https://www.youtube.com/youtubei/v1/player',
    { method: 'POST', body: '{}' },
    null, // reqSignal
    baseFetch,
    null, // thisArg
    [], // args
    false, // isSpeculative
    () => {
      claimed = true;
      return Promise.resolve(null);
    }
  );
  assert.ok(res);
  assert.equal(baseFetchCalled, true);
  assert.equal(claimed, false);
});

test('memory-reclaimer: #inline-preview-player seeked does not clear nav pause window and scroll scan obeys cooldown', () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const scheduledTimeouts = [];
  let now = 10000;
  const origDateNow = Date.now;
  Date.now = () => now;
  try {
    let contentsQueries = 0;
    let imgScans = 0;
    let activeImgCount = 5;
    const activePage = {
      childElementCount: 2,
      scrollHeight: 1200,
      querySelector: (sel) => {
        if (sel === '#contents') {
          contentsQueries += 1;
          return { childElementCount: 10 };
        }
        return null;
      },
      querySelectorAll: () => [],
      getElementsByTagName: (tag) => {
        if (tag === 'img') {
          imgScans += 1;
          return new Array(activeImgCount);
        }
        return [];
      },
    };
    const previewContainer = { hidden: false, isConnected: true, getAttribute: () => null, style: {} };
    const previewEl = {
      paused: false,
      srcObject: null,
      getAttribute: (k) => (k === 'src' ? 'blob:preview' : null),
      removeAttribute: () => {},
      pause: () => {},
      load: () => {},
      closest: (sel) => (sel === '#inline-preview-player' ? previewContainer : null),
    };
    const doc = {
      hidden: false,
      readyState: 'complete',
      fullscreenElement: null,
      addEventListener: (type, fn) => {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
      removeEventListener: () => {},
      getElementById: (id) => (id === 'inline-preview-player' ? previewContainer : null),
      querySelectorAll: (sel) => (sel === '#inline-preview-player video' ? [previewEl] : []),
      querySelector: (sel) => (sel === 'ytd-page-manager > :not([hidden])' ? activePage : null),
    };
    const win = {
      location: { href: 'https://www.youtube.com/', pathname: '/' },
      addEventListener: (type, fn) => {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      },
      removeEventListener: () => {},
      requestAnimationFrame: (cb) => cb(),
      setTimeout: (fn, delay) => {
        const id = scheduledTimeouts.length + 1;
        scheduledTimeouts.push({ id, fn, delay });
        return id;
      },
      clearTimeout: () => {},
      console,
    };
    const natives = {
      setTimeout: win.setTimeout,
      clearTimeout: () => {},
      setInterval: () => 1,
      clearInterval: () => {},
      requestAnimationFrame: (cb) => cb(),
      requestIdleCallback: null,
      cancelIdleCallback: null,
    };
    const stats = createStats();
    const config = { ...DEFAULT_CONFIG, enabled: true, maxInlinePreviewPlayers: 0, offloadOffscreenImages: false };
    const reclaimer = installMemoryReclaimer({ win, doc, config, stats, natives });

    // Trigger yt-navigate-start to enter 1500ms nav pause window (until 11500)
    for (const fn of winListeners.get('yt-navigate-start') || []) fn();

    // Dispatch seeked from #inline-preview-player — must NOT clear nav pause window
    const previewVideo = {
      closest: (sel) => (sel === '#inline-preview-player' ? previewContainer : null),
    };
    for (const fn of docListeners.get('seeked') || []) {
      fn({ target: previewVideo });
    }

    // Still inside nav pause window: purgeNow() -> cleanPreviewPlayers() must be blocked
    now = 10500;
    reclaimer.purgeNow();
    assert.equal(stats.previewPlayersCleaned, 0, 'preview seeked must not clear yt-navigate-start pause window');

    // Past nav pause window: cleanPreviewPlayers() now cleans the preview video
    now = 12000;
    reclaimer.purgeNow();
    assert.equal(stats.previewPlayersCleaned, 1);

    // Scroll reclaim cooldown: first scroll scans #contents and img
    const flushScrollTimers = () => {
      const pending = scheduledTimeouts.splice(0, scheduledTimeouts.length).filter((t) => t.delay === 1500);
      for (const t of pending) t.fn();
    };
    const scrollListeners = winListeners.get('scroll') || [];
    assert.ok(scrollListeners.length > 0, 'scroll listener should be registered');
    for (const fn of scrollListeners) fn();
    now += 1500;
    flushScrollTimers();
    assert.equal(contentsQueries, 1);
    assert.equal(imgScans, 1);

    // Second scroll within 8000ms cooldown must skip #contents/img scan
    now += 2000;
    for (const fn of scrollListeners) fn();
    now += 1500;
    flushScrollTimers();
    assert.equal(contentsQueries, 1, 'scroll reclaim should skip #contents query during cooldown');
    assert.equal(imgScans, 1, 'scroll reclaim should skip img scan during cooldown');

    // After cooldown expires, changed img count triggers a new scan
    now += 9000;
    activeImgCount = 8;
    for (const fn of scrollListeners) fn();
    now += 1500;
    flushScrollTimers();
    assert.equal(contentsQueries, 2);
    assert.equal(imgScans, 2);
  } finally {
    Date.now = origDateNow;
  }
});

test('dom-write-dedup: HyperResizeObserver delivers _pendingFallback in both _flushDebounce and _deliverNow', () => {
  const win = {
    location: { href: 'https://www.youtube.com/' },
    ResizeObserver: class NativeRO {
      constructor(cb) {
        this.cb = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    requestAnimationFrame: (cb) => {
      cb();
      return 1;
    },
    setTimeout: (fn) => {
      fn();
      return 1;
    },
    clearTimeout: () => {},
    console,
  };
  const doc = {
    hidden: false,
    addEventListener: () => {},
  };
  const natives = {
    setTimeout: (fn) => 1,
    clearTimeout: () => {},
    requestAnimationFrame: (cb) => {
      cb();
      return 1;
    },
  };
  const config = { ...DEFAULT_CONFIG, enabled: true, domWriteDedup: true };
  installDomWriteDedup({ win, doc, config, stats: createStats(), natives });

  const delivered = [];
  const ro = new win.ResizeObserver((entries) => {
    delivered.push(entries);
  });
  const fallbackEntry = [{ target: { id: 'fb' }, contentRect: { width: 10, height: 10 } }];

  // Test _flushDebounce when BOTH _pendingEntries (non-empty Map) AND _pendingFallback are set
  const pendingEntry = { target: { id: 'e1' }, contentRect: { width: 20, height: 20 } };
  ro._pendingEntries = new Map([[pendingEntry.target, pendingEntry]]);
  ro._pendingFallback = fallbackEntry;
  ro._debounceTimer = null;
  ro._flushDebounce();
  assert.equal(delivered.length, 2, '_flushDebounce must deliver both _pendingFallback and _pendingEntries');
  assert.deepEqual(delivered[0], fallbackEntry);
  assert.deepEqual(delivered[1], [pendingEntry]);

  // Test _deliverNow(entries) when _pendingFallback is set
  const beforeLen = delivered.length;
  const freshEntries = [{ target: { id: 'e2' }, contentRect: { width: 30, height: 30 } }];
  ro._pendingEntries = null;
  ro._pendingFallback = fallbackEntry;
  ro._deliverNow(freshEntries);
  assert.equal(delivered.length, beforeLen + 2, '_deliverNow must deliver _pendingFallback then entries');
  assert.deepEqual(delivered[beforeLen], fallbackEntry);
  assert.deepEqual(delivered[beforeLen + 1], freshEntries);
});

test('cold-pages: cpIsShortsPath does not treat /@channel/shorts as a Shorts player path', () => {
  assert.equal(cpIsShortsPath('/@somechannel/shorts'), false);
  assert.equal(cpIsShortsPath('/@somechannel/shorts/'), false);
  assert.equal(cpIsShortsPath('/shorts'), true);
  assert.equal(cpIsShortsPath('/shorts/abc123'), true);
});

test('watch-comments: shouldCancelSliceOnReload ignores non-comment RELOAD_CONTINUATION_SLOT_BODY', () => {
  const winListeners = new Map();
  const rafQueue = [];
  const dispatched = [];
  class MockCustomEvent {
    constructor(type, init) {
      this.type = type;
      this.detail = init?.detail;
    }
  }
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=vid12345678', pathname: '/watch' },
    CustomEvent: MockCustomEvent,
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener: () => {},
    requestAnimationFrame: (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    cancelAnimationFrame: (id) => {
      if (id > 0 && id <= rafQueue.length) rafQueue[id - 1] = null;
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
    console,
  };
  const doc = {
    addEventListener: () => {},
    querySelector: () => null,
  };
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true },
    natives: {
      requestAnimationFrame: win.requestAnimationFrame,
      cancelAnimationFrame: win.cancelAnimationFrame,
      setTimeout: win.setTimeout,
      clearTimeout: win.clearTimeout,
    },
  };
  createWatchCommentsHelpers(ctx, {
    wrapMethod: () => {},
    markWrapped: (fn) => fn,
    markOwn: () => {},
    hasOwnMarker: () => false,
    setSidebarInitialCount: () => {},
  });

  const actionHandlers = winListeners.get('yt-action') || [];
  assert.ok(actionHandlers.length > 0, 'yt-action listener must be registered');
  const fireAction = (target, cmd) => {
    for (const fn of actionHandlers) {
      fn({
        target,
        detail: {
          actionName: 'yt-reload-continuation-items-command',
          args: [{ reloadContinuationItemsCommand: cmd }],
        },
      });
    }
  };

  const commentsTarget = {
    isConnected: true,
    closest: (sel) => (sel.includes('comments') ? {} : null),
    dispatchEvent: (ev) => dispatched.push(ev),
  };
  const nonCommentsTarget = {
    isConnected: true,
    closest: () => null,
    dispatchEvent: (ev) => dispatched.push(ev),
  };

  // Start an active comment slice (10 items > headSize 4)
  const items = Array.from({ length: 10 }, (_, i) => ({ commentThreadRenderer: { id: `c${i}` } }));
  fireAction(commentsTarget, {
    targetId: 'comments-section',
    slot: 'RELOAD_CONTINUATION_SLOT_BODY',
    continuationItems: items,
  });
  assert.equal(rafQueue.filter(Boolean).length, 1, 'comment slice pump should be scheduled');

  // Non-comment RELOAD_CONTINUATION_SLOT_BODY must NOT cancel the active comment slice
  fireAction(nonCommentsTarget, {
    targetId: 'watch-next-feed',
    slot: 'RELOAD_CONTINUATION_SLOT_BODY',
    continuationItems: [{ compactVideoRenderer: { videoId: 'other' } }],
  });
  const firstPump = rafQueue.shift();
  assert.equal(typeof firstPump, 'function', 'non-comment reload must not cancel active comment slice');
  firstPump();
  assert.equal(dispatched.length, 1, 'active comment slice should dispatch its next chunk');
  assert.equal(rafQueue.filter(Boolean).length, 1, 'remaining comment slice should stay scheduled');

  // Comment target reload (or commentThreadRenderer payload) MUST cancel the active comment slice
  fireAction(commentsTarget, {
    targetId: 'comments-section',
    slot: 'RELOAD_CONTINUATION_SLOT_BODY',
    continuationItems: [{ commentThreadRenderer: { id: 'new' } }],
  });
  assert.equal(rafQueue.filter(Boolean).length, 0, 'comment reload must cancel active comment slice');
});

test('timer-scheduler: rebalanceIntervals does not push nearly-due timers forward on unthrottle', () => {
  const docListeners = new Map();
  let now = 10000;
  const origDateNow = Date.now;
  Date.now = () => now;
  try {
    let nextId = 1;
    let masterTickFn = null;
    const win = {
      setTimeout: () => nextId++,
      clearTimeout: () => {},
      setInterval: (fn) => {
        masterTickFn = fn;
        return nextId++;
      },
      clearInterval: () => {},
      console,
    };
    const doc = {
      hidden: true,
      readyState: 'complete',
      addEventListener: (t, fn) => docListeners.set(t, fn),
    };
    const natives = {
      setTimeout: win.setTimeout,
      clearTimeout: win.clearTimeout,
      setInterval: win.setInterval,
      clearInterval: win.clearInterval,
      requestAnimationFrame: null,
    };
    const stats = createStats();
    installTimerScheduler({ win, doc, config: { ...DEFAULT_CONFIG, enabled: true, timerScheduler: true }, stats, natives });

    let runs = 0;
    win.setInterval(() => { runs++; }, 1000);
    assert.equal(stats.bucketedIntervalsActive, 1);
    assert.equal(typeof masterTickFn, 'function');

    // Advance 900ms (only 100ms remaining until due), then unthrottle via visibilitychange
    now += 900;
    doc.hidden = false;
    docListeners.get('visibilitychange')();
    assert.equal(stats.bucketedIntervalsActive, 1);
    assert.equal(runs, 0);

    // Advance 100ms: timer must fire on schedule (<= 100ms left, NOT reset to +1000ms)
    now += 100;
    masterTickFn();
    assert.equal(runs, 1, 'rebalanceIntervals must not push nearly-due nextRun forward to +1000ms');
  } finally {
    Date.now = origDateNow;
  }
});

test('ytcfg-patcher/flags: ytcfgFlagsSignature distinguishes undefined (12) vs 10', () => {
  const base = {
    enabled: true,
    patchYtcfg: true,
    disableAmbientMode: true,
    silenceTelemetry: true,
    reduceBlurFilters: true,
    disableHeavyTransitions: true,
    maxInlinePreviewPlayers: 0,
  };
  const eUndef = getCachedExperimentFlagEntries({ ...base, maxInitialSidebarItems: undefined });
  const e12 = getCachedExperimentFlagEntries({ ...base, maxInitialSidebarItems: 12 });
  const e10 = getCachedExperimentFlagEntries({ ...base, maxInitialSidebarItems: 10 });
  // undefined defaults to 12 so it should share the same cached entries reference as 12
  assert.equal(eUndef, e12);
  // 10 must NOT collide with undefined/12
  assert.notEqual(eUndef, e10);
});

test('extension/bridge.js: rejects invalid/oversized payloads, strips unknown keys, and clamps ints on yt-hyperopt:config-updated', async () => {
  const bridgeSrc = fs.readFileSync(new URL('../extension/bridge.js', import.meta.url), 'utf8');
  const winListeners = new Map();
  const storageWrites = [];
  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com' },
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener: () => {},
    console,
  };
  const doc = {
    documentElement: { setAttribute: () => {}, getAttribute: () => null },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  };
  const chrome = {
    runtime: {
      sendMessage: () => Promise.resolve({ ok: true }),
      onMessage: { addListener: () => {} },
    },
    storage: {
      local: {
        get: () => Promise.resolve({}),
        set: (obj) => {
          storageWrites.push(obj);
          return Promise.resolve();
        },
      },
      onChanged: { addListener: () => {} },
    },
  };
  const sandbox = {
    window: win,
    document: doc,
    chrome,
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Math,
    Set,
    Map,
    Promise,
    Date,
    console,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(bridgeSrc, sandbox);
  const handlers = winListeners.get('yt-hyperopt:config-updated') || [];
  assert.ok(handlers.length > 0, 'bridge should listen for yt-hyperopt:config-updated');

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };

  // Non-plain object / array should be ignored
  for (const fn of handlers) fn({ detail: ['bad'] });
  for (const fn of handlers) fn({ detail: 'not-an-object' });
  // Oversized JSON string payload (> 16384 bytes) should be ignored
  for (const fn of handlers) fn({ detail: JSON.stringify({ enabled: true, pad: 'x'.repeat(20000) }) });
  // Object exceeding MAX_CONFIG_KEYS (> 80) should be ignored
  const manyKeys = {};
  for (let i = 0; i < 100; i++) manyKeys[`k${i}`] = true;
  for (const fn of handlers) fn({ detail: manyKeys });
  await flushMicrotasks();
  assert.equal(storageWrites.length, 0, 'invalid/non-plain/oversized payloads must not write to storage.local');

  // Valid payload should strip unknown keys, clamp ints, and sanitize sponsorBlockCategories & codecPolicy
  for (const fn of handlers) {
    fn({
      detail: {
        enabled: true,
        backgroundIntervalFloorMs: 50,
        maxInitialSidebarItems: 999,
        flashbangBrightness: 10,
        unknownEvilKey: 'drop-me',
        sponsorBlockCategories: ['sponsor', 'fake_cat', 'sponsor', 'intro'],
        codecPolicy: 'blockAV1',
      },
    });
  }
  await flushMicrotasks();
  assert.equal(storageWrites.length, 1);
  const saved = storageWrites[0].ytHyperOptConfig;
  assert.equal(saved.enabled, true);
  assert.equal(saved.backgroundIntervalFloorMs, 250);
  assert.equal(saved.maxInitialSidebarItems, 40);
  assert.equal(saved.flashbangBrightness, 20);
  assert.equal('unknownEvilKey' in saved, false);
  assert.deepEqual(Array.from(saved.sponsorBlockCategories), ['sponsor', 'intro']);
  assert.equal(saved.codecPolicy, 'blockAV1');

  // Invalid codecPolicy must be dropped
  for (const fn of handlers) fn({ detail: { enabled: false, codecPolicy: 'bogus_codec' } });
  await flushMicrotasks();
  assert.equal(storageWrites.length, 2);
  assert.equal('codecPolicy' in storageWrites[1].ytHyperOptConfig, false);
});

test('title-antitranslate: applies transient failure cooldown on HTTP 500 and guards recycled feed card savedText', async () => {
  let fetchCalls = 0;
  const cardEl = {
    tagName: 'A',
    isConnected: true,
    textContent: 'Translated A',
    getAttribute: (k) => (k === 'href' ? '/watch?v=aaaaaaaaaaa' : null),
    hasAttribute: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
  };
  let cardId = 'aaaaaaaaaaa';
  let returnCard = false;
  let fetchMode = '500';
  const win = {
    location: { href: 'https://www.youtube.com/', pathname: '/', hostname: 'www.youtube.com' },
    fetch: async () => {
      fetchCalls += 1;
      if (fetchMode === '500') {
        return { ok: false, status: 500, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ title: cardId === 'aaaaaaaaaaa' ? 'Original A' : 'Original B' }),
      };
    },
    console,
  };
  const doc = {
    hidden: false,
    readyState: 'complete',
    addEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: (sel) => {
      if (returnCard && sel.includes('a#video-title')) return [cardEl];
      return [];
    },
  };
  const natives = {
    fetch: win.fetch,
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  const stats = createStats();
  const config = { ...DEFAULT_CONFIG, enabled: true, disableAutoTranslateTitles: true };
  const tat = installTitleAntiTranslate({ win, doc, config, stats, natives });

  // Two lookups for the same videoId after HTTP 500 must only fetch once (failCache cooldown)
  const r1 = await tat.fetchOriginalTitle('dQw4w9WgXcQ');
  const r2 = await tat.fetchOriginalTitle('dQw4w9WgXcQ');
  assert.equal(r1, null);
  assert.equal(r2, null);
  assert.equal(fetchCalls, 1, 'transient HTTP 500 cooldown must suppress duplicate fetch');

  // Recycled feed card: after writing 'Original A', recycling cardEl for video B while text is still 'Original A'
  // must NOT save 'Original A' as savedText (so revertAll must not overwrite video B back to 'Original A').
  const flush = () => new Promise((r) => setTimeout(r, 10));
  fetchMode = 'ok';
  returnCard = true;
  tat.scanNow();
  await flush();
  assert.equal(cardEl.textContent, 'Original A');

  cardId = 'bbbbbbbbbbb';
  cardEl.getAttribute = (k) => (k === 'href' ? '/watch?v=bbbbbbbbbbb' : null);
  tat.scanNow();
  await flush();
  assert.equal(cardEl.textContent, 'Original B');

  tat.revertAll();
  assert.equal(cardEl.textContent, 'Original B', 'recycled card revert must not restore previous video lastWrittenTitle');
});

test('sponsorblock: skips detached video (isConnected === false)', async () => {
  let seeked = false;
  let scheduledFn = null;
  let scheduledDelay = null;
  const video = {
    isConnected: true,
    paused: false,
    readyState: 4,
    duration: 100,
    playbackRate: 1,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  Object.defineProperty(video, 'currentTime', {
    get: () => 8,
    set: () => { seeked = true; },
  });
  const doc = {
    hidden: false,
    readyState: 'complete',
    querySelector: (sel) => (sel === 'video' ? video : null),
    getElementById: () => null,
    addEventListener: () => {},
  };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=test1234567' },
    crypto: globalThis.crypto,
    addEventListener: () => {},
    console,
  };
  const natives = {
    setTimeout: (fn, ms) => {
      if (ms >= 10 && ms < 5000) {
        scheduledFn = fn;
        scheduledDelay = ms;
      }
      return 1;
    },
    clearTimeout: () => {},
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => [
        {
          videoID: 'test1234567',
          segments: [{ category: 'sponsor', actionType: 'skip', segment: [10, 20], UUID: 'seg-1' }],
        },
      ],
    }),
  };
  const config = { ...DEFAULT_CONFIG, enabled: true, sponsorBlock: true };
  installSponsorBlock({ win, doc, config, stats: createStats(), natives });

  // Wait for async hash prefix + fetch + segment processing + precision timer scheduling
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(typeof scheduledFn, 'function', `expected precision timer callback to be scheduled (delay=${scheduledDelay})`);

  video.isConnected = false;
  scheduledFn();
  assert.equal(seeked, false, 'detached video must not be seeked by precision skip callback');
});

test('js-tokenizer: handles return\\n/regex/ ASI cleanly', () => {
  const tokens = tokenizeJs('function f() {\n  return\n  /abc/g;\n}');
  const regexTok = tokens.find((t) => t.type === 'regex');
  assert.ok(regexTok, 'expected regex token after return\\n');
  assert.equal(regexTok.value, '/abc/g');
});
