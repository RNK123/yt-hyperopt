import test from 'node:test';
import assert from 'node:assert/strict';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeHarness() {
  const docListeners = new Map();
  const winListeners = new Map();
  const networkCalls = [];
  const config = { ...DEFAULT_CONFIG };
  const stats = createStats();

  const doc = {
    hidden: false,
    addEventListener: (ev, fn) => docListeners.set(ev, fn),
    removeEventListener: (ev) => docListeners.delete(ev),
  };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=curr0000001', origin: 'https://www.youtube.com', pathname: '/watch', search: '' },
    ytcfg: {
      data_: { LOGGED_IN: true, SESSION_INDEX: '0', DELEGATED_SESSION_ID: 'pageA', EXPERIMENT_FLAGS: { web_streaming_watch: true } },
      d() { return this.data_; },
    },
    Response: globalThis.Response,
    addEventListener: (ev, fn) => winListeners.set(ev, fn),
    removeEventListener: (ev) => winListeners.delete(ev),
  };

  const baseFetch = async (url, init) => {
    networkCalls.push({ url: typeof url === 'string' ? url : url.url, init });
    return new Response(JSON.stringify({ ok: true, ts: networkCalls.length }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  win.fetch = baseFetch;

  const handle = installWatchTurbo({
    win,
    doc,
    config,
    stats,
    natives: { setTimeout, clearTimeout, fetch: baseFetch },
    useUnifiedFetch: true,
    useUnifiedPointer: false,
  });

  return { win, doc, config, stats, docListeners, winListeners, networkCalls, baseFetch, handle };
}

async function primeAuth(h) {
  const authBody = JSON.stringify({ context: { client: { clientName: 'WEB' } } });
  h.handle.captureFromFetch('/youtubei/v1/next', {
    method: 'POST',
    headers: { Authorization: 'SAPISIDHASH xyz' },
    body: authBody,
  });
  await h.handle.handleFetch(
    '/youtubei/v1/next',
    { method: 'POST', headers: { Authorization: 'SAPISIDHASH xyz' }, body: authBody },
    '/youtubei/v1/next',
    h.baseFetch,
    h.win,
    ['/youtubei/v1/next', { method: 'POST', body: authBody }]
  );
  return h.networkCalls.length;
}

test('watch-turbo v9.8 popstate historyCache serves on popstate, bypasses normal nav, isolates accounts, and invalidates on mutation', async () => {
  const h = makeHarness();
  await primeAuth(h);

  // 1. Live /browse populates historyCache
  await h.handle.handleFetch('/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) }, '/youtubei/v1/browse', h.baseFetch, h.win, ['/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) }]);
  await wait(15);
  const callsAfterBrowse = h.networkCalls.length;

  // 2. Normal navigation (no popstate) bypasses historyCache when predictiveWatchUi is false
  h.config.predictiveWatchUi = false;
  h.handle.updateConfig();
  await h.handle.handleFetch('/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) }, '/youtubei/v1/browse', h.baseFetch, h.win, ['/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) }]);
  assert.equal(h.networkCalls.length, callsAfterBrowse + 1);
  await wait(15);

  // 2b. With predictiveWatchUi: true, explicit forward click hits historyCache (0 network calls)
  h.config.predictiveWatchUi = true;
  h.handle.updateConfig();
  const explicitHit = await h.handle.handleFetch('/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) }, '/youtubei/v1/browse', h.baseFetch, h.win, ['/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) }]);
  assert.equal(explicitHit.status, 200);
  assert.equal(h.networkCalls.length, callsAfterBrowse + 1);

  // 3. popstate hits historyCache (0 network calls)
  h.winListeners.get('popstate')({});
  const hit = await h.handle.handleFetch('/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) }, '/youtubei/v1/browse', h.baseFetch, h.win, ['/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) }]);
  assert.equal(hit.status, 200);
  assert.equal(h.networkCalls.length, callsAfterBrowse + 1);

  // 4. Account switch misses historyCache
  h.win.ytcfg.data_.SESSION_INDEX = '1';
  await h.handle.handleFetch('/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) }, '/youtubei/v1/browse', h.baseFetch, h.win, ['/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) }]);
  assert.equal(h.networkCalls.length, callsAfterBrowse + 2);

  // 5. Mutation invalidates historyCache
  await h.handle.handleFetch('/youtubei/v1/subscription/subscribe', { method: 'POST', body: '{}' }, '/youtubei/v1/subscription/subscribe', h.baseFetch, h.win, ['/youtubei/v1/subscription/subscribe', { method: 'POST', body: '{}' }]);
  h.winListeners.get('popstate')({});
  await h.handle.handleFetch('/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) }, '/youtubei/v1/browse', h.baseFetch, h.win, ['/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FEwhat_to_watch' }) }]);
  assert.equal(h.networkCalls.length, callsAfterBrowse + 4);
});

test('watch-turbo v9.8 explicit Search Enter/submit prefetches /search, serves 0ms hit, and rejects params/continuation/non-Enter', async () => {
  const h = makeHarness();
  const callsAfterAuth = await primeAuth(h);

  const searchInput = {
    name: 'search_query',
    value: '  javascript  ',
    closest: (sel) => (sel.includes('form') ? { querySelector: () => searchInput } : null),
  };

  // Non-Enter keydown does NOT prefetch
  h.docListeners.get('keydown')({ key: 'a', target: searchInput });
  assert.equal(h.networkCalls.length, callsAfterAuth);

  // Enter inside search_query prefetches /youtubei/v1/search
  h.docListeners.get('keydown')({ key: 'Enter', target: searchInput });
  await wait(15);
  assert.equal(h.networkCalls.length, callsAfterAuth + 1);
  assert.ok(h.networkCalls[callsAfterAuth].url.includes('/youtubei/v1/search'));

  // Params/continuation must bypass searchPrefetchCache
  await h.handle.handleFetch('/youtubei/v1/search', { method: 'POST', body: JSON.stringify({ query: 'javascript', params: 'FILTER' }) }, '/youtubei/v1/search', h.baseFetch, h.win, ['/youtubei/v1/search', { method: 'POST', body: '{}' }]);
  assert.equal(h.networkCalls.length, callsAfterAuth + 2);

  // Matching query serves 0ms hit
  const hit = await h.handle.handleFetch('/youtubei/v1/search', { method: 'POST', body: JSON.stringify({ query: 'javascript' }) }, '/youtubei/v1/search', h.baseFetch, h.win, ['/youtubei/v1/search', { method: 'POST', body: '{}' }]);
  assert.equal(hit.status, 200);
  assert.equal(h.networkCalls.length, callsAfterAuth + 2);
});

test('watch-turbo v9.8 touchstart, :focus-visible focusin, and a#logo prefetch', async () => {
  const h = makeHarness();
  const callsAfterAuth = await primeAuth(h);

  // touchstart on a#logo (/) prefetches FEwhat_to_watch
  const logoAnchor = { href: 'https://www.youtube.com/', target: '', hasAttribute: () => false };
  h.docListeners.get('touchstart')({ touches: [{}], target: { closest: (sel) => (sel === 'a[href]' ? logoAnchor : null) } });
  await wait(15);
  assert.equal(h.networkCalls.length, callsAfterAuth + 1);

  // :focus-visible focusin prefetches after 120ms
  const vidAnchor = {
    href: 'https://www.youtube.com/watch?v=focusVid001',
    matches: (sel) => sel === ':focus-visible',
    closest: (sel) => (sel === 'a[href]' ? vidAnchor : null),
  };
  h.docListeners.get('focusin')({ target: vidAnchor });
  await wait(140);
  assert.equal(h.networkCalls.length, callsAfterAuth + 2);
});
