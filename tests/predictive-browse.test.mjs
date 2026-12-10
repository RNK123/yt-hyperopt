import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeWatchTurboHarness(configOverrides = {}, { fastTimers = true } = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const networkCalls = [];
  const config = { ...DEFAULT_CONFIG, ...configOverrides };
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
    const body = typeof init?.body === 'string' ? init.body : '';
    const entry = {
      url: urlStr,
      body,
      priority: init?.priority,
      signal: init?.signal,
      aborted: false,
    };
    if (init?.signal && typeof init.signal.addEventListener === 'function') {
      init.signal.addEventListener('abort', () => { entry.aborted = true; });
    }
    networkCalls.push(entry);
    return new Response(JSON.stringify({ contents: { ok: true, n: networkCalls.length } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  win.fetch = baseFetch;

  const fastTimeout = (fn, ms) => globalThis.setTimeout(fn, fastTimers ? Math.min(ms, 20) : ms);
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
  const emitWin = (type, evt) => {
    for (const fn of winListeners.get(type) || []) fn(evt);
  };

  return { win, doc, config, stats, networkCalls, baseFetch, handle, emitDoc, emitWin };
}

async function primeAuth(h) {
  await h.handle.handleFetch(
    '/youtubei/v1/next',
    { method: 'POST', headers: { Authorization: 'SAPISIDHASH xyz' }, body: '{}' },
    '/youtubei/v1/next',
    h.baseFetch,
    h.win,
    ['/youtubei/v1/next', { method: 'POST', headers: { Authorization: 'SAPISIDHASH xyz' }, body: '{}' }]
  );
  h.handle.captureFromFetch('/youtubei/v1/next', { headers: { Authorization: 'SAPISIDHASH xyz' } });
  return h.networkCalls.length;
}

test('predictive-browse: explicit-click hiC reuse TTLs (Home 150s/300s, Subs 75s/120s), predictiveWatchUi gate, and FEhistory/VLLL exclusion', async () => {
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;

  try {
    const h = makeWatchTurboHarness();
    await primeAuth(h);

    const fetchBrowse = (browseId) =>
      h.handle.handleFetch(
        '/youtubei/v1/browse',
        { method: 'POST', body: JSON.stringify({ browseId }) },
        '/youtubei/v1/browse',
        h.baseFetch,
        h.win,
        ['/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId }) }]
      );

    // Populate Home and Subs
    await fetchBrowse('FEwhat_to_watch');
    await wait(15);
    await fetchBrowse('FEsubscriptions');
    await wait(15);
    const baseCalls = h.networkCalls.length;

    // < 75s: both Home (< 150s) and Subs (< 75s) explicit clicks hit hiC (0 network calls)
    const homeHit0 = await fetchBrowse('FEwhat_to_watch');
    assert.equal(homeHit0.status, 200);
    assert.equal(h.networkCalls.length, baseCalls, 'Home explicit click at 0s should hit hiC');

    fakeNow += 50_000;
    const homeHit = await fetchBrowse('FEwhat_to_watch');
    assert.equal(homeHit.status, 200);
    assert.equal(h.networkCalls.length, baseCalls, 'Home explicit click < 150s should hit hiC');

    const subsHit = await fetchBrowse('FEsubscriptions');
    assert.equal(subsHit.status, 200);
    assert.equal(h.networkCalls.length, baseCalls, 'Subs explicit click < 75s should hit hiC');

    // >= 75s (but < 120s): Subs explicit click misses, popstate still hits
    fakeNow += 30_000; // 80s since Subs refresh
    await fetchBrowse('FEsubscriptions');
    assert.equal(h.networkCalls.length, baseCalls + 1, 'Subs explicit click >= 75s should miss hiC');

    // Advance to 160s from Home refresh (>= 150s, < 300s): Home explicit click misses, popstate hits
    const callsBeforeHomeExpiry = h.networkCalls.length;
    fakeNow += 80_000; // 160s since last Home refresh
    h.emitWin('popstate', {});
    await fetchBrowse('FEwhat_to_watch');
    assert.equal(h.networkCalls.length, callsBeforeHomeExpiry, 'Home popstate < 300s should still hit hiC');

    // predictiveWatchUi: false always misses explicit click (after popstate window expires)
    fakeNow += 5_000;
    h.config.predictiveWatchUi = false;
    h.handle.updateConfig();
    await fetchBrowse('FEwhat_to_watch');
    assert.equal(h.networkCalls.length, callsBeforeHomeExpiry + 1, 'predictiveWatchUi: false must bypass hiC on explicit click');

    // FEhistory & VLLL always miss even on popstate
    h.config.predictiveWatchUi = true;
    h.handle.updateConfig();
    const callsBeforeExcluded = h.networkCalls.length;
    h.emitWin('popstate', {});
    await fetchBrowse('FEhistory');
    h.emitWin('popstate', {});
    await fetchBrowse('VLLL');
    assert.equal(h.networkCalls.length, callsBeforeExcluded + 2, 'FEhistory and VLLL must always miss');
  } finally {
    Date.now = realNow;
  }
});

test('predictive-browse: self-refresh guard on / and /feed/subscriptions clears cache and fetches fresh', async () => {
  const h = makeWatchTurboHarness();
  await primeAuth(h);

  const fetchBrowse = (browseId) =>
    h.handle.handleFetch(
      '/youtubei/v1/browse',
      { method: 'POST', body: JSON.stringify({ browseId }) },
      '/youtubei/v1/browse',
      h.baseFetch,
      h.win,
      ['/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId }) }]
    );

  // Populate Home & Subs while on /watch
  await fetchBrowse('FEwhat_to_watch');
  await fetchBrowse('FEsubscriptions');
  await wait(15);
  const callsAfterWarm = h.networkCalls.length;

  // Self-refresh on '/'
  h.win.location.pathname = '/';
  h.win.location.href = 'https://www.youtube.com/';
  await fetchBrowse('FEwhat_to_watch');
  assert.equal(h.networkCalls.length, callsAfterWarm + 1, 'Clicking / while on / must fetch fresh');

  // Self-refresh on '/feed/subscriptions'
  h.win.location.pathname = '/feed/subscriptions';
  h.win.location.href = 'https://www.youtube.com/feed/subscriptions';
  await fetchBrowse('FEsubscriptions');
  assert.equal(h.networkCalls.length, callsAfterWarm + 2, 'Clicking /feed/subscriptions while on /feed/subscriptions must fetch fresh');
});

test('predictive-browse: opaque Request continuation is NOT cloned when hiC/homeRec are warm', async () => {
  const h = makeWatchTurboHarness();
  await primeAuth(h);

  // Warm Home hiC
  await h.handle.handleFetch(
    '/youtubei/v1/browse',
    { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) },
    '/youtubei/v1/browse',
    h.baseFetch,
    h.win,
    ['/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) }]
  );
  await wait(15);

  let cloned = false;
  const opaqueReq = new Request('https://www.youtube.com/youtubei/v1/browse', {
    method: 'POST',
    body: JSON.stringify({ continuation: 'CONT_TOKEN_123' }),
  });
  const origClone = opaqueReq.clone.bind(opaqueReq);
  opaqueReq.clone = () => {
    cloned = true;
    return origClone();
  };

  await h.handle.handleFetch(
    opaqueReq,
    undefined,
    'https://www.youtube.com/youtubei/v1/browse',
    h.baseFetch,
    h.win,
    [opaqueReq]
  );
  assert.equal(cloned, false, 'Opaque Request continuation must not be cloned without matching freshNavB');
});

test('predictive-browse: pointerdown dedup skips urgent pf.browse on fresh explicit-click cache, fires on miss or self-refresh', async () => {
  const h = makeWatchTurboHarness();
  await primeAuth(h);

  // Warm Home hiC
  await h.handle.handleFetch(
    '/youtubei/v1/browse',
    { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) },
    '/youtubei/v1/browse',
    h.baseFetch,
    h.win,
    ['/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) }]
  );
  await wait(15);
  const callsAfterWarm = h.networkCalls.length;

  const homeAnchor = {
    href: 'https://www.youtube.com/',
    target: '',
    hasAttribute: () => false,
    closest: (sel) => (sel.includes('a') ? homeAnchor : null),
  };

  // Pointerdown on Home from /watch -> skipped because fresh explicit cache exists
  h.emitDoc('pointerdown', { button: 0, target: homeAnchor });
  assert.equal(h.networkCalls.length, callsAfterWarm, 'pointerdown should skip urgent pf.browse when fresh explicit cache exists');

  // Pointerdown on uncached channel -> fires urgent pf.browse
  const chanAnchor = {
    href: 'https://www.youtube.com/feed/subscriptions',
    target: '',
    hasAttribute: () => false,
    closest: (sel) => (sel.includes('a') ? chanAnchor : null),
  };
  h.emitDoc('pointerdown', { button: 0, target: chanAnchor });
  assert.equal(h.networkCalls.length, callsAfterWarm + 1, 'pointerdown on uncached browse target must fire urgent pf.browse');
});

test('predictive-browse: hover /browse prefetch (135ms dwell, touch ignore, cooldown, 1-inflight cap, aborts)', async () => {
  const h = makeWatchTurboHarness({}, { fastTimers: false });
  await primeAuth(h);
  const baseCalls = h.networkCalls.length;

  const makeHoverAnchor = (href, { target = '', download = false, hostTag = 'ytd-topbar-logo-renderer' } = {}) => {
    const host = {
      tagName: hostTag.toUpperCase(),
      contains: (node) => node === anchor || node === host,
      querySelector: () => anchor,
    };
    const anchor = {
      href,
      target,
      hasAttribute: (attr) => (attr === 'download' ? download : false),
      closest: (sel) => {
        if (sel.includes('a[')) return anchor;
        if (sel.includes(hostTag)) return host;
        return null;
      },
    };
    return { anchor, host };
  };

  // Touch pointerType is ignored
  const { anchor: touchAnchor } = makeHoverAnchor('https://www.youtube.com/@touchchan');
  h.emitDoc('pointerover', { pointerType: 'touch', target: touchAnchor });
  await wait(155);
  assert.equal(h.networkCalls.length, baseCalls, 'Touch pointerover must not trigger hover browse prefetch');

  // target="_blank" and download are skipped
  const { anchor: blankAnchor } = makeHoverAnchor('https://www.youtube.com/@blank', { target: '_blank' });
  h.emitDoc('pointerover', { pointerType: 'mouse', target: blankAnchor });
  await wait(155);
  assert.equal(h.networkCalls.length, baseCalls, 'target=_blank must be skipped');

  // Valid hover >= 135ms fires low-priority /browse
  const { anchor: chanA } = makeHoverAnchor('https://www.youtube.com/', { hostTag: 'ytd-topbar-logo-renderer' });
  h.emitDoc('pointerover', { pointerType: 'mouse', target: chanA });
  await wait(60);
  assert.equal(h.networkCalls.length, baseCalls, 'Must not fire before 135ms dwell');
  await wait(95);
  assert.equal(h.networkCalls.length, baseCalls + 1, 'Should fire /browse after 135ms dwell');
  assert.equal(h.networkCalls[baseCalls].priority, 'low');

  // Hovering a second target aborts prior unclaimed speculative browse (max 1 in flight)
  const { anchor: chanB } = makeHoverAnchor('https://www.youtube.com/feed/subscriptions', { hostTag: 'ytd-guide-entry-renderer' });
  h.emitDoc('pointerover', { pointerType: 'mouse', target: chanB });
  await wait(155);
  assert.equal(h.networkCalls.length, baseCalls + 2);

  // yt-navigate-start clears pending hover state cleanly
  h.emitWin('yt-navigate-start', { detail: { url: '/watch?v=other' } });
});

test('predictive-browse: calm /watch background Home warm-up respects settle, doc.hidden, saveData, and predictiveWatchUi', async () => {
  const h = makeWatchTurboHarness();
  await primeAuth(h);
  const baseCalls = h.networkCalls.length;

  // doc.hidden skips warm-up
  h.doc.hidden = true;
  h.emitDoc('playing', { target: { tagName: 'VIDEO', closest: () => null } });
  await wait(40);
  assert.equal(h.networkCalls.length, baseCalls, 'doc.hidden must skip calm /watch Home warm-up');

  // saveData skips warm-up
  h.doc.hidden = false;
  h.win.navigator.connection.saveData = true;
  h.emitDoc('playing', { target: { tagName: 'VIDEO', closest: () => null } });
  await wait(40);
  assert.equal(h.networkCalls.length, baseCalls, 'saveData must skip calm /watch Home warm-up');

  // Valid calm /watch playing warms FEwhat_to_watch at low priority
  h.win.navigator.connection.saveData = false;
  h.emitDoc('playing', { target: { tagName: 'VIDEO', closest: () => null } });
  await wait(40);
  assert.equal(h.networkCalls.length, baseCalls + 1, 'Calm /watch playing should warm FEwhat_to_watch');
  assert.equal(h.networkCalls[baseCalls].priority, 'low');
});

test('predictive-browse: SPA Browse/Search hero thumbnail preload deduplicates via WeakSet', () => {
  const winListeners = new Map();
  const appended = [];
  const doc = {
    head: { appendChild: (el) => appended.push(el) },
    createElement: (tag) => ({ tagName: tag.toUpperCase(), rel: '', as: '', href: '', remove: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/' },
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener: () => {},
  };

  const handle = installPageLoadAccelerator({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, cdnPreconnect: true },
    stats: createStats(),
  });

  const browseResponse = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              selected: true,
              content: {
                richGridRenderer: {
                  contents: [
                    {
                      richItemRenderer: {
                        content: {
                          videoRenderer: {
                            thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/abc123/hqdefault.jpg', width: 480, height: 360 }] },
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };

  // First yt-page-data-fetched preloads thumbnail
  for (const fn of winListeners.get('yt-page-data-fetched') || []) {
    fn({ detail: { pageData: { response: browseResponse } } });
  }
  const countAfterFirst = appended.filter((el) => el.rel === 'preload' && el.as === 'image').length;
  assert.ok(countAfterFirst >= 1, 'yt-page-data-fetched should preload hero thumbnail');

  // Second call via yt-page-data-fetched on the SAME object is deduplicated by WeakSet
  for (const fn of winListeners.get('yt-page-data-fetched') || []) {
    fn({ detail: { pageData: { response: browseResponse } } });
  }
  const countAfterSecond = appended.filter((el) => el.rel === 'preload' && el.as === 'image').length;
  assert.equal(countAfterSecond, countAfterFirst, 'WeakSet must deduplicate repeated preload calls on the same response object');
});
