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

test('predictive-browse: zero multi-MB hiC RAM retention — explicit clicks and popstate always fetch fresh', async () => {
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

  await fetchBrowse('FEwhat_to_watch');
  await wait(15);
  await fetchBrowse('FEsubscriptions');
  await wait(15);
  const baseCalls = h.networkCalls.length;

  await fetchBrowse('FEwhat_to_watch');
  await fetchBrowse('FEsubscriptions');
  assert.equal(h.networkCalls.length, baseCalls + 2, 'Explicit browse clicks must fetch fresh without multi-MB hiC retention');

  h.emitWin('popstate', {});
  await fetchBrowse('FEwhat_to_watch');
  assert.equal(h.networkCalls.length, baseCalls + 3, 'popstate must not retain cloned multi-MB feed payloads in hiC');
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

test('predictive-browse: confirmed pointerdown fires urgent pf.browse on Home and Subscriptions when warpBrowsePrefetch is enabled', async () => {
  const h = makeWatchTurboHarness();
  await primeAuth(h);
  const callsAfterAuth = h.networkCalls.length;

  const homeAnchor = {
    href: 'https://www.youtube.com/',
    target: '',
    hasAttribute: () => false,
    closest: (sel) => (sel.includes('a') ? homeAnchor : null),
  };
  h.emitDoc('pointerdown', { button: 0, target: homeAnchor });
  assert.equal(h.networkCalls.length, callsAfterAuth + 1, 'confirmed pointerdown on Home fires urgent pf.browse');

  const chanAnchor = {
    href: 'https://www.youtube.com/feed/subscriptions',
    target: '',
    hasAttribute: () => false,
    closest: (sel) => (sel.includes('a') ? chanAnchor : null),
  };
  h.emitDoc('pointerdown', { button: 0, target: chanAnchor });
  assert.equal(h.networkCalls.length, callsAfterAuth + 2, 'confirmed pointerdown on Subscriptions fires urgent pf.browse');
});

test('predictive-browse: pointerover hover never triggers speculative /browse prefetch', async () => {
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

  const { anchor: chanA } = makeHoverAnchor('https://www.youtube.com/', { hostTag: 'ytd-topbar-logo-renderer' });
  h.emitDoc('pointerover', { pointerType: 'mouse', target: chanA });
  await wait(80);
  assert.equal(h.networkCalls.length, baseCalls, 'Hover pointerover must never fire speculative /browse');

  const { anchor: chanB } = makeHoverAnchor('https://www.youtube.com/feed/subscriptions', { hostTag: 'ytd-guide-entry-renderer' });
  h.emitDoc('pointerover', { pointerType: 'mouse', target: chanB });
  await wait(80);
  assert.equal(h.networkCalls.length, baseCalls);
});

test('predictive-browse: /watch playing never speculatively pre-warms Home FEwhat_to_watch in background', async () => {
  const h = makeWatchTurboHarness();
  await primeAuth(h);
  const baseCalls = h.networkCalls.length;

  h.doc.hidden = false;
  h.win.navigator.connection.saveData = false;
  h.emitDoc('playing', { target: { tagName: 'VIDEO', closest: () => null } });
  await wait(50);
  assert.equal(h.networkCalls.length, baseCalls, '/watch playing must fire 0 background FEwhat_to_watch requests');
});

test('predictive-browse: SPA Browse/Search yt-page-data-fetched injects zero speculative hero thumbnail preloads', () => {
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

  installPageLoadAccelerator({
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

  for (const fn of winListeners.get('yt-page-data-fetched') || []) {
    fn({ detail: { pageData: { response: browseResponse } } });
  }
  const preloadCount = appended.filter((el) => el.rel === 'preload' && el.as === 'image').length;
  assert.equal(preloadCount, 0, 'yt-page-data-fetched must not flood head with speculative hero thumbnail preloads');
});
