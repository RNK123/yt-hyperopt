import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DEFAULT_CONFIG, CURRENT_CONFIG_VERSION, migrateConfig } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';

function createBaseEnv({
  href = 'https://www.youtube.com/watch?v=liveStream1',
  loggedIn = true,
  cookie = 'SAPISID=test_sapisid_cookie',
  userAgent = 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
  withSubtle = true,
  hasJsonParseHook = true,
  fetchHandler,
} = {}) {
  const urlObj = new URL(href);
  const winListeners = new Map();
  const docListeners = new Map();
  const addL = (map, type, fn) => {
    if (!map.has(type)) map.set(type, new Set());
    map.get(type).add(fn);
  };
  const emitL = (map, type, ev) => {
    for (const fn of map.get(type) || []) fn(ev);
  };

  const ytcfgStore = {
    LOGGED_IN: loggedIn,
    SESSION_INDEX: '0',
    INNERTUBE_API_KEY: 'KEY',
    INNERTUBE_CLIENT_NAME: 'WEB',
    INNERTUBE_CONTEXT_CLIENT_NAME: 1,
    INNERTUBE_CONTEXT_CLIENT_VERSION: '2.20261209.00.00',
    INNERTUBE_CONTEXT: {
      client: {
        clientName: 'WEB',
        clientScreen: 'WATCH',
        mainAppWebInfo: { graftUrl: urlObj.pathname + urlObj.search },
      },
    },
    EXPERIMENT_FLAGS: { web_streaming_watch: true },
  };

  const doc = {
    readyState: 'complete',
    hidden: false,
    cookie,
    addEventListener: (t, fn) => addL(docListeners, t, fn),
    removeEventListener: (t, fn) => docListeners.get(t)?.delete(fn),
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  const win = {
    location: {
      href: urlObj.href,
      origin: urlObj.origin,
      pathname: urlObj.pathname,
      search: urlObj.search,
      hostname: urlObj.hostname,
    },
    navigator: { userAgent, connection: { saveData: false } },
    document: doc,
    ytcfg: {
      get: (k) => ytcfgStore[k],
      d: () => ytcfgStore,
    },
    Response,
    Request,
    ReadableStream,
    AbortController,
    TextDecoder,
    TextEncoder,
    DOMException,
    crypto: withSubtle
      ? {
          subtle: {
            async digest(alg, data) {
              assert.equal(alg, 'SHA-1');
              const hash = createHash('sha1').update(Buffer.from(data)).digest();
              return hash.buffer.slice(hash.byteOffset, hash.byteOffset + hash.byteLength);
            },
          },
        }
      : undefined,
    fetch: fetchHandler,
    addEventListener: (t, fn) => addL(winListeners, t, fn),
    removeEventListener: (t, fn) => winListeners.get(t)?.delete(fn),
  };

  const config = { ...DEFAULT_CONFIG };
  const stats = createStats();
  const ctx = {
    win,
    doc,
    config,
    stats,
    hasJsonParseHook,
    natives: {
      fetch: fetchHandler,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      requestIdleCallback: null,
      cancelIdleCallback: null,
    },
  };

  const turbo = installWatchTurbo(ctx);
  return {
    win,
    doc,
    ctx,
    config,
    stats,
    turbo,
    emitWin: (t, ev) => emitL(winListeners, t, ev),
    emitDoc: (t, ev) => emitL(docListeners, t, ev),
  };
}

function makeLogoAnchor(href = 'https://www.youtube.com/') {
  const anchor = {
    href,
    tagName: 'A',
    target: '',
    hasAttribute: () => false,
    getAttribute: (k) => (k === 'href' ? '/' : null),
    closest(sel) {
      if (sel.includes('a[href]')) return anchor;
      return null;
    },
  };
  return anchor;
}

test('live stream -> Home logo click: refreshes stale SAPISIDHASH before /browse and streams raw Response without JSON re-serialization', async () => {
  const calls = [];
  let resolveBrowseFetch;
  let textCalled = 0;

  const env = createBaseEnv({
    href: 'https://www.youtube.com/live/liveVid9999',
    fetchHandler: (url, init) => {
      calls.push({ url: String(url), headers: init?.headers || {}, body: init?.body || null });
      return new Promise((resolve) => {
        resolveBrowseFetch = resolve;
      });
    },
  });

  // Wait for initial DOM-ready SAPISID auth generation
  await new Promise((r) => setTimeout(r, 20));

  // Simulate staying on a live stream for 25 minutes (expired SAPISIDHASH)
  const origDateNow = Date.now;
  let fakeNow = origDateNow() + 25 * 60 * 1000;
  Date.now = () => fakeNow;
  try {
    const logo = makeLogoAnchor('https://www.youtube.com/');
    const textChild = { nodeType: 3, parentElement: logo };

    // Pointerdown on a Text node inside a#logo
    env.emitDoc('pointerdown', {
      target: textChild,
      button: 0,
      isTrusted: true,
      pointerType: 'mouse',
      clientX: 40,
      clientY: 20,
    });

    // Wait for local WebCrypto SHA-1 refresh (~1ms) to complete and fire /browse
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls.length, 1, 'Expected exactly 1 urgent /browse prefetch after fresh SAPISID refresh');
    assert.ok(calls[0].url.includes('/youtubei/v1/browse'));

    // Verify /live/ graftUrl was rewritten to '/'
    const sentBody = JSON.parse(calls[0].body);
    assert.equal(sentBody.browseId, 'FEwhat_to_watch');
    assert.equal(sentBody.context.client.clientScreen, 'BROWSE');
    assert.equal(sentBody.context.client.mainAppWebInfo.graftUrl, '/');

    // Verify SAPISIDHASH timestamp is fresh (~fakeNow/1000), NOT 25 min old
    const authHdr = calls[0].headers.authorization || '';
    const m = authHdr.match(/SAPISIDHASH (\d+)_/);
    assert.ok(m, `Expected fresh SAPISIDHASH header, got: ${authHdr}`);
    assert.ok(Math.abs(Number(m[1]) - Math.floor(fakeNow / 1000)) <= 2);

    // YouTube's click triggers fetch('/youtubei/v1/browse') while our prefetch is in flight
    const ytBrowsePromise = env.win.fetch('/youtubei/v1/browse?prettyPrint=false', {
      method: 'POST',
      body: JSON.stringify({ browseId: 'FEwhat_to_watch', context: {} }),
    });

    const rawBody = JSON.stringify({
      contents: { twoColumnBrowseResultsRenderer: { tabs: [] } },
    });
    const fakeRes = new Response(rawBody, {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    const origText = fakeRes.text.bind(fakeRes);
    fakeRes.text = () => {
      textCalled += 1;
      return origText();
    };
    resolveBrowseFetch(fakeRes);

    const claimedRes = await ytBrowsePromise;
    assert.equal(claimedRes, fakeRes, 'Claimed in-flight /browse with hasJsonParseHook must return raw Response directly');
    assert.equal(textCalled, 0, 'Must NOT call res.text() / JSON.stringify() on claimed in-flight /browse');
    assert.equal(env.stats.browseHits, 1);
  } finally {
    Date.now = origDateNow;
  }
});

test('live stream -> Home logo click: never fires doomed stale-auth prefetch or blocks real /browse when auth refresh is unavailable', async () => {
  const calls = [];
  const env = createBaseEnv({
    href: 'https://www.youtube.com/watch?v=liveStream2',
    cookie: '', // No SAPISID cookie -> refreshSapisidAuth returns null
    withSubtle: false,
    fetchHandler: (url, init) => {
      calls.push({ url: String(url), headers: init?.headers || {}, body: init?.body || null });
      return Promise.resolve(
        new Response('{"contents":{}}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    },
  });

  // Capture an initial auth header from when the stream opened
  env.turbo.captureHeaders([['authorization', 'SAPISIDHASH 1000_old']]);

  // Simulate 15 minutes elapsed on live stream (expired auth, no cookie/subtle to refresh)
  const origDateNow = Date.now;
  Date.now = () => origDateNow() + 15 * 60 * 1000;
  try {
    const logo = makeLogoAnchor('https://www.youtube.com/');
    env.emitDoc('pointerdown', {
      target: logo,
      button: 0,
      isTrusted: true,
      pointerType: 'mouse',
      clientX: 40,
      clientY: 20,
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(calls.length, 0, 'Must NOT fire /browse with expired SAPISIDHASH when refresh is unavailable');

    // YouTube's real /browse fetch must run immediately on the first RTT (no blocked stale brF!)
    const res = await env.win.fetch('/youtubei/v1/browse?prettyPrint=false', {
      method: 'POST',
      headers: { authorization: 'SAPISIDHASH 9999_fresh_yt' },
      body: JSON.stringify({ browseId: 'FEwhat_to_watch', context: {} }),
    });
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers.authorization, 'SAPISIDHASH 9999_fresh_yt');
  } finally {
    Date.now = origDateNow;
  }
});

test('native PrefetchCoordinator dedup + Firefox split-watch zero-copy /next Uint8Array path', async () => {
  const calls = [];
  let nextTextCalled = 0;
  let nextArrayBufCalled = 0;

  const env = createBaseEnv({
    href: 'https://www.youtube.com/',
    loggedIn: false,
    fetchHandler: (url, init) => {
      const u = String(url);
      calls.push({ url: u, body: init?.body || null });
      if (u.includes('/youtubei/v1/player')) {
        return Promise.resolve(
          new Response(JSON.stringify({ videoDetails: { videoId: 'vidSplit1234' }, playabilityStatus: { status: 'OK' } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        );
      }
      if (u.includes('/youtubei/v1/next')) {
        const res = new Response(
          JSON.stringify({ contents: { twoColumnWatchNextResults: { results: { results: { contents: [] } } } } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
        const origText = res.text.bind(res);
        const origAb = res.arrayBuffer.bind(res);
        res.text = () => {
          nextTextCalled += 1;
          return origText();
        };
        res.arrayBuffer = () => {
          nextArrayBufCalled += 1;
          return origAb();
        };
        return Promise.resolve(res);
      }
      return Promise.resolve(
        new Response('[{"playerResponse":{}},{"watchNextResponse":{}}]', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    },
  });

  // 1. Simulate YouTube's native PrefetchCoordinator speculative /get_watch for vidNative111
  const specReq = new Request('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({
      context: { client: { clientName: 'WEB' } },
      playerRequest: { videoId: 'vidNative111' },
      watchNextRequest: { videoId: 'vidNative111' },
    }),
  });
  await env.win.fetch(specReq);
  assert.equal(calls.length, 1);

  // Pointerdown on vidNative111 must NOT fire a duplicate /player + /next
  const nativeAnchor = {
    href: 'https://www.youtube.com/watch?v=vidNative111',
    tagName: 'A',
    target: '',
    hasAttribute: () => false,
    getAttribute: (k) => (k === 'href' ? '/watch?v=vidNative111' : null),
    closest(sel) {
      return sel.includes('a[href]') ? nativeAnchor : null;
    },
  };
  env.emitDoc('pointerdown', {
    target: nativeAnchor,
    button: 0,
    isTrusted: true,
    pointerType: 'mouse',
    clientX: 100,
    clientY: 100,
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(calls.length, 1, 'Pointerdown must skip duplicate split-watch when native PrefetchCoordinator just fetched the video');

  // 2. Cold split-watch on vidSplit1234 uses zero-copy arrayBuffer() for /next when hasJsonParseHook=true
  const coldRes = await env.win.fetch('/youtubei/v1/get_watch?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({
      context: { client: { clientName: 'WEB' } },
      playerRequest: { videoId: 'vidSplit1234' },
      watchNextRequest: { videoId: 'vidSplit1234' },
    }),
  });
  const parsed = JSON.parse(await coldRes.text());
  assert.equal(Array.isArray(parsed), true);
  assert.equal(parsed[0].playerResponse.videoDetails.videoId, 'vidSplit1234');
  assert.ok(parsed[1].watchNextResponse.contents.twoColumnWatchNextResults);
  assert.equal(nextArrayBufCalled, 1, 'splitWatchFetchNext should use zero-copy arrayBuffer()');
  assert.equal(nextTextCalled, 0, 'splitWatchFetchNext must not call res.text() when hasJsonParseHook=true');
});

test('memory-reclaimer yt-navigate-finish does not treat Event object as scanAfter=true', () => {
  const winListeners = new Map();
  let observedCount = 0;
  let scannedImgSrcCount = 0;

  const visiblePage = {
    querySelectorAll(sel) {
      if (sel === 'img[src]') {
        scannedImgSrcCount += 1;
        return [{ tagName: 'IMG', getAttribute: () => 'https://i.ytimg.com/vi/a/hqdefault.jpg' }];
      }
      return [];
    },
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    documentElement: { setAttribute() {}, removeAttribute() {} },
    addEventListener() {},
    querySelectorAll(sel) {
      if (sel === 'ytd-page-manager > :not([hidden])') return [visiblePage];
      return [];
    },
  };
  const win = {
    location: { pathname: '/' },
    document: doc,
    IntersectionObserver: class {
      observe() { observedCount += 1; }
      unobserve() {}
      disconnect() {}
    },
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, new Set());
      winListeners.get(t).add(fn);
    },
  };

  installMemoryReclaimer({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      setTimeout: () => 1,
      clearTimeout() {},
      requestIdleCallback: null,
      cancelIdleCallback: null,
    },
  });

  // Fire yt-navigate-finish with a truthy Event object (no prior yt-navigate-start pause)
  for (const fn of winListeners.get('yt-navigate-finish') || []) {
    fn({ type: 'yt-navigate-finish' });
  }
  assert.equal(scannedImgSrcCount, 0, 'yt-navigate-finish must NOT run full img[src] DOM scan');
  assert.equal(observedCount, 0);
});

test('config v12 -> v13 migration restores warpHydrationBoost without re-enabling speculative flags', () => {
  assert.equal(CURRENT_CONFIG_VERSION, 13);
  assert.equal(DEFAULT_CONFIG.warpHydrationBoost, true);
  assert.equal(DEFAULT_CONFIG.boostIdleCallbacks, false);
  const migrated = migrateConfig({
    configVersion: 12,
    warpHydrationBoost: false,
    apiResponseCache: false,
    fastPointerNavigation: false,
    warpCommentsPrefetch: false,
  });
  assert.equal(migrated.configVersion, 13);
  assert.equal(migrated.warpHydrationBoost, true);
  assert.equal(migrated.apiResponseCache, false);
  assert.equal(migrated.fastPointerNavigation, false);
  assert.equal(migrated.warpCommentsPrefetch, false);
  assert.equal(migrated.boostIdleCallbacks, false);
});
