import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DEFAULT_CONFIG, CURRENT_CONFIG_VERSION, migrateConfig } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installWatchTurbo, extractBrowseTargetFromAnchor } from '../src/core/watch-turbo.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';
import { installPolymerOptimizer } from '../src/core/polymer-optimizer.js';

function createBaseEnv({
  href = 'https://www.youtube.com/watch?v=liveStream1',
  loggedIn = true,
  cookie = 'SAPISID=test_sapisid_cookie',
  userAgent = 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
  withSubtle = true,
  hasJsonParseHook = true,
  extraYtcfg = null,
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
    ...(extraYtcfg || {}),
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

  // 1. Simulate YouTube's native PrefetchCoordinator speculative /get_watch for vidNative111 on Firefox:
  //    must split into parallel /player + /next (never buffered /get_watch) while deduplicating pointerdown
  const specReq = new Request('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({
      context: { client: { clientName: 'WEB' } },
      playerRequest: { videoId: 'vidNative111' },
      watchNextRequest: { videoId: 'vidNative111' },
    }),
  });
  await env.win.fetch(specReq);
  assert.equal(calls.length, 2, 'Firefox speculative PrefetchCoordinator /get_watch splits into /player + /next');
  assert.ok(calls.some((c) => c.url.includes('/youtubei/v1/player')));
  assert.ok(calls.some((c) => c.url.includes('/youtubei/v1/next')));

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
  assert.equal(calls.length, 2, 'Pointerdown must skip duplicate split-watch when native PrefetchCoordinator just fetched the video');

  // 2. Cold split-watch on vidSplit1234 uses zero-copy arrayBuffer() for /next when hasJsonParseHook=true
  const abBeforeCold = nextArrayBufCalled;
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
  assert.equal(nextArrayBufCalled, abBeforeCold + 1, 'splitWatchFetchNext should use zero-copy arrayBuffer()');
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

test('config v12 -> v15 migration restores warpHydrationBoost, re-enables fastFullscreen, and strips retired flags', () => {
  assert.equal(CURRENT_CONFIG_VERSION, 15);
  assert.equal(DEFAULT_CONFIG.warpHydrationBoost, true);
  assert.equal('boostIdleCallbacks' in DEFAULT_CONFIG, false);
  assert.equal(DEFAULT_CONFIG.fastFullscreen, true);
  const migrated = migrateConfig({
    configVersion: 12,
    warpHydrationBoost: false,
    fastFullscreen: false,
    apiResponseCache: true,
    fastPointerNavigation: true,
    warpCommentsPrefetch: true,
    boostIdleCallbacks: true,
  });
  assert.equal(migrated.configVersion, 15);
  assert.equal(migrated.warpHydrationBoost, true);
  assert.equal(migrated.fastFullscreen, true);
  assert.equal('apiResponseCache' in migrated, false);
  assert.equal('fastPointerNavigation' in migrated, false);
  assert.equal('warpCommentsPrefetch' in migrated, false);
  assert.equal('boostIdleCallbacks' in migrated, false);

  // v13/v14 -> v15 re-enables fastFullscreen=true for fast fullscreen transitions
  const migrated13 = migrateConfig({ configVersion: 13, fastFullscreen: false });
  assert.equal(migrated13.configVersion, 15);
  assert.equal(migrated13.fastFullscreen, true);

  const migrated14 = migrateConfig({ configVersion: 14, fastFullscreen: false });
  assert.equal(migrated14.configVersion, 15);
  assert.equal(migrated14.fastFullscreen, true);

  // Explicit opt-out on v15 is preserved
  const optOut15 = migrateConfig({ configVersion: 15, fastFullscreen: false });
  assert.equal(optOut15.configVersion, 15);
  assert.equal(optOut15.fastFullscreen, false);
});

test('FEsubscriptions click with USER_SESSION_ID + EOM_VISITOR_DATA computes _u SAPISIDHASH and serves single-RTT hit', async () => {
  const calls = [];
  const uid = 'session_uid_987654';
  const cookieVal = 'sapisid_cookie_xyz';
  const env = createBaseEnv({
    href: 'https://www.youtube.com/',
    cookie: `SAPISID=${cookieVal}; __Secure-3PAPISID=${cookieVal}`,
    extraYtcfg: {
      USER_SESSION_ID: uid,
      EOM_VISITOR_DATA: 'eom_vis_123',
      VISITOR_DATA: 'legacy_vis_456',
      SESSION_INDEX: undefined,
    },
    fetchHandler: (url, init) => {
      calls.push({ url: String(url), headers: init?.headers || {}, body: init?.body || null, signal: init?.signal });
      return Promise.resolve(
        new Response('{"contents":{"twoColumnBrowseResultsRenderer":{"tabs":[]}}}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    },
  });

  await new Promise((r) => setTimeout(r, 20));

  // Click outer ytd-guide-entry-renderer padding (closestAnchor falls back to a#endpoint[href])
  const subsAnchor = {
    href: 'https://www.youtube.com/feed/subscriptions',
    tagName: 'A',
    target: '',
    hasAttribute: () => false,
    getAttribute: (k) => (k === 'href' ? '/feed/subscriptions' : null),
    closest: (sel) => (sel.includes('a[href]') ? subsAnchor : null),
  };
  const guideWrapper = {
    tagName: 'YTD-GUIDE-ENTRY-RENDERER',
    querySelector: (sel) => (sel.includes('a#endpoint') ? subsAnchor : null),
    closest: (sel) => (sel.includes('ytd-guide-entry-renderer') ? guideWrapper : null),
  };

  env.emitDoc('pointerdown', {
    target: guideWrapper,
    button: 0,
    isTrusted: true,
    pointerType: 'mouse',
    clientX: 60,
    clientY: 220,
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.length, 1, 'Expected single urgent FEsubscriptions prefetch');
  const auth = calls[0].headers.authorization || '';
  const m = auth.match(/SAPISIDHASH (\d+)_([0-9a-f]{40})_u/);
  assert.ok(m, `Expected _u SAPISIDHASH token, got: ${auth}`);
  const expectedHash = createHash('sha1')
    .update(`${uid} ${m[1]} ${cookieVal} https://www.youtube.com`)
    .digest('hex');
  assert.equal(m[2], expectedHash, 'SHA-1 digest must match YouTube xsL(USER_SESSION_ID) format');
  assert.ok(auth.includes(`SAPISID3PHASH ${m[1]}_${expectedHash}_u`), 'SAPISID3PHASH must also include _u');
  assert.equal(calls[0].headers['x-goog-eom-visitor-id'], 'eom_vis_123');
  assert.equal(calls[0].headers['x-goog-visitor-id'], undefined, 'Must omit x-goog-visitor-id when EOM header is set');
  assert.equal(calls[0].headers['x-goog-authuser'], '0', 'Logged-in requests must default x-goog-authuser to 0');

  // Real YouTube /browse call consumes prefetched response with 0 extra network calls
  const res = await env.win.fetch('/youtubei/v1/browse?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({ browseId: 'FEsubscriptions', context: {} }),
  });
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(env.stats.browseHits, 1);
});

test('generated auth 401/403 triggers immediate backoff so next FEsubscriptions click never double-RTTs, and real capture restores prefetch', async () => {
  const calls = [];
  let mode = 'reject_generated';
  const env = createBaseEnv({
    href: 'https://www.youtube.com/',
    cookie: 'SAPISID=bad_cookie',
    extraYtcfg: { USER_SESSION_ID: 'uid_1' },
    fetchHandler: (url, init) => {
      calls.push({ url: String(url), headers: init?.headers || {}, body: init?.body || null });
      const auth = init?.headers?.authorization || '';
      if (mode === 'reject_generated' && !auth.includes('REAL_YT_AUTH')) {
        return Promise.resolve(new Response('Unauthorized', { status: 401 }));
      }
      return Promise.resolve(
        new Response('{"contents":{}}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    },
  });

  await new Promise((r) => setTimeout(r, 20));
  const subsAnchor = makeLogoAnchor('https://www.youtube.com/feed/subscriptions');

  // 1st click: generated auth fails with 401 -> backoff engages
  env.emitDoc('pointerdown', {
    target: subsAnchor,
    button: 0,
    isTrusted: true,
    pointerType: 'mouse',
    clientX: 40,
    clientY: 200,
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.length, 1);

  // 2nd click while backed off: must NOT fire a doomed generated-auth prefetch
  env.emitDoc('pointerdown', {
    target: subsAnchor,
    button: 0,
    isTrusted: true,
    pointerType: 'mouse',
    clientX: 40,
    clientY: 200,
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.length, 1, 'Must not fire prefetch during generated-auth rejection backoff');

  // Real YouTube request carries valid Authorization -> captured immediately and clears backoff
  const realRes = await env.win.fetch('/youtubei/v1/browse?prettyPrint=false', {
    method: 'POST',
    headers: { authorization: 'SAPISIDHASH 9999_REAL_YT_AUTH_u', 'x-goog-authuser': '0' },
    body: JSON.stringify({ browseId: 'FEsubscriptions', context: {} }),
  });
  assert.equal(realRes.status, 200);
  assert.equal(calls.length, 2);

  // Subsequent click uses the captured real YouTube auth header and hits in 1 RTT
  const histAnchor = makeLogoAnchor('https://www.youtube.com/feed/history');
  env.emitDoc('pointerdown', {
    target: histAnchor,
    button: 0,
    isTrusted: true,
    pointerType: 'mouse',
    clientX: 40,
    clientY: 260,
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.length, 3);
  assert.equal(calls[2].headers.authorization, 'SAPISIDHASH 9999_REAL_YT_AUTH_u');
});

test('in-flight FEsubscriptions prefetch aborts immediately when YouTube request signal aborts', async () => {
  let prefetchedSignal = null;
  let callCount = 0;
  const env = createBaseEnv({
    href: 'https://www.youtube.com/',
    loggedIn: false,
    fetchHandler: (_url, init) => {
      callCount += 1;
      if (callCount === 1) {
        prefetchedSignal = init?.signal || null;
        return new Promise(() => {}); // Simulate slow/hanging network
      }
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    },
  });

  const subsAnchor = makeLogoAnchor('https://www.youtube.com/feed/subscriptions');
  env.emitDoc('pointerdown', {
    target: subsAnchor,
    button: 0,
    isTrusted: true,
    pointerType: 'mouse',
    clientX: 40,
    clientY: 200,
  });
  assert.equal(callCount, 1);
  assert.ok(prefetchedSignal, 'prefetchBrowse must attach an AbortSignal');

  const ytAc = new AbortController();
  const ytFetchPromise = env.win.fetch('/youtubei/v1/browse?prettyPrint=false', {
    method: 'POST',
    signal: ytAc.signal,
    body: JSON.stringify({ browseId: 'FEsubscriptions', context: {} }),
  });
  ytAc.abort();

  await assert.rejects(ytFetchPromise, /Abort/);
  assert.equal(prefetchedSignal.aborted, true, 'Aborting YouTube browse fetch must abort the underlying prefetch');
});

test('polymer-optimizer: channel avatars do not consume feedThumbCount or downgrade above-the-fold video thumbnails', () => {
  const registry = new Map();
  const win = {
    location: { pathname: '/feed/subscriptions' },
    customElements: {
      get: (n) => registry.get(n),
      define(name, ctor) {
        registry.set(name, ctor);
      },
    },
    addEventListener() {},
  };
  const doc = { readyState: 'loading', addEventListener() {} };
  installPolymerOptimizer({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
  });

  class FakeAvatar {
    render() {}
  }
  class FakeThumb {
    render() {}
  }
  win.customElements.define('yt-img-shadow', FakeAvatar);
  win.customElements.define('yt-thumbnail-view-model', FakeThumb);

  // Render 12 sidebar/channel avatars first
  for (let i = 0; i < 12; i++) {
    const img = { tagName: 'IMG', complete: false, setAttribute(k, v) { this[k] = v; } };
    const host = Object.assign(new FakeAvatar(), { isConnected: true, firstElementChild: img });
    host.render();
    assert.equal(img.decoding, 'async');
    assert.notEqual(img.fetchPriority, 'high', 'Avatars must not steal fetchpriority=high');
  }

  // First 4 video thumbnails must still get fetchpriority=high and NOT loading=lazy
  for (let i = 0; i < 4; i++) {
    const img = { tagName: 'IMG', complete: false, setAttribute(k, v) { this[k] = v; } };
    const host = Object.assign(new FakeThumb(), { isConnected: true, firstElementChild: img });
    host.render();
    assert.equal(img.fetchPriority, 'high', `Video thumb #${i} must keep fetchpriority=high`);
    assert.equal(img.loading, undefined, `Video thumb #${i} must not be lazy`);
  }
});

test('aborted speculative PrefetchCoordinator clears ytSpecGw and split-watch /player uses zero-copy arrayBuffer with byte-level googlevideo scan', async () => {
  const calls = [];
  const preconnects = [];
  let playerTextCalled = 0;
  let playerAbCalled = 0;
  let resolvePlayer;
  const env = createBaseEnv({
    href: 'https://www.youtube.com/',
    loggedIn: false,
    fetchHandler: (url, init) => {
      const u = String(url);
      calls.push({ url: u, signal: init?.signal || null });
      if (u.includes('/youtubei/v1/player')) {
        return new Promise((resolve) => {
          const buildRes = () => {
            const res = new Response(
              JSON.stringify({
                videoDetails: { videoId: 'vidAbort001' },
                streamingData: {
                  serverAbrStreamingUrl: 'https://rr4---sn-fast.googlevideo.com/videoplayback?id=1',
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
            const origText = res.text.bind(res);
            const origAb = res.arrayBuffer.bind(res);
            res.text = () => { playerTextCalled += 1; return origText(); };
            res.arrayBuffer = () => { playerAbCalled += 1; return origAb(); };
            return res;
          };
          if (calls.filter((c) => c.url.includes('/player')).length === 1) {
            resolvePlayer = () => resolve(buildRes());
          } else {
            resolve(buildRes());
          }
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({ contents: { twoColumnWatchNextResults: {} } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    },
  });
  env.ctx.onPreconnectOrigin = (o) => preconnects.push(o);

  // 1. Speculative PrefetchCoordinator request gets aborted before completion -> must clear ytSpecGw
  const ac = new AbortController();
  const specReq = new Request('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false', {
    method: 'POST',
    signal: ac.signal,
    body: JSON.stringify({
      context: { client: { clientName: 'WEB' } },
      playerRequest: { videoId: 'vidAbort001' },
      watchNextRequest: { videoId: 'vidAbort001' },
    }),
  });
  const specPromise = env.win.fetch(specReq).catch(() => null);
  await new Promise((r) => setTimeout(r, 10));
  ac.abort();
  resolvePlayer?.();
  await specPromise;

  const callsBeforeClick = calls.length;
  // 2. Subsequent pointerdown on vidAbort001 must NOT be blocked by aborted ytSpecGw, and must use zero-copy /player arrayBuffer + emit googlevideo origin
  const anchor = {
    href: 'https://www.youtube.com/watch?v=vidAbort001',
    tagName: 'A',
    target: '',
    hasAttribute: () => false,
    getAttribute: (k) => (k === 'href' ? '/watch?v=vidAbort001' : null),
    closest: (sel) => (sel.includes('a[href]') ? anchor : null),
  };
  env.emitDoc('pointerdown', {
    target: anchor,
    button: 0,
    isTrusted: true,
    pointerType: 'mouse',
    clientX: 40,
    clientY: 40,
  });
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(calls.length > callsBeforeClick, 'Aborted speculative hover must not poison urgent pointerdown split-watch');
  assert.ok(playerAbCalled >= 1, 'Split-watch /player must use zero-copy arrayBuffer()');
  assert.equal(playerTextCalled, 0, 'Split-watch /player must not decode full text() when arrayBuffer() is available');
  assert.ok(preconnects.includes('https://rr4---sn-fast.googlevideo.com'), 'Byte-level scanner must emit googlevideo origin');
});

test('preloadSpaThumbs preloads top 4 Subscriptions List/Grid thumbnails and cleans up on yt-navigate-start', () => {
  const headChildren = [];
  const winListeners = new Map();
  const doc = {
    readyState: 'complete',
    head: {
      appendChild(el) {
        el.remove = () => {
          const idx = headChildren.indexOf(el);
          if (idx !== -1) headChildren.splice(idx, 1);
        };
        headChildren.push(el);
        return el;
      },
    },
    createElement: (tag) => ({ tagName: tag.toUpperCase(), setAttribute(k, v) { this[k] = v; } }),
    addEventListener() {},
  };
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/' },
    devicePixelRatio: 1,
    navigator: { connection: { saveData: false } },
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, new Set());
      winListeners.get(t).add(fn);
    },
  };
  const acc = installPageLoadAccelerator(
    {
      win,
      doc,
      config: { ...DEFAULT_CONFIG },
      stats: createStats(),
      natives: { setTimeout, clearTimeout, fetch: async () => ({}) },
      useUnifiedFetch: true,
      useUnifiedPointer: true,
    },
    () => null
  );

  const mkThumb = (id) => ({
    videoRenderer: {
      thumbnail: {
        thumbnails: [
          { url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, width: 360 },
          { url: `https://i.ytimg.com/vi/${id}/hq720.jpg`, width: 720 },
        ],
      },
    },
  });
  // Subscriptions List view structure: sectionListRenderer -> itemSectionRenderer -> shelfRenderer -> expandedShelfContentsRenderer
  const subsListData = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              selected: true,
              content: {
                sectionListRenderer: {
                  contents: [
                    {
                      itemSectionRenderer: {
                        contents: [
                          {
                            shelfRenderer: {
                              content: {
                                expandedShelfContentsRenderer: {
                                  items: [mkThumb('s1'), mkThumb('s2'), mkThumb('s3'), mkThumb('s4'), mkThumb('s5')],
                                },
                              },
                            },
                          },
                        ],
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

  const count = acc.preloadSpaThumbs(subsListData);
  assert.equal(count, 4);
  const preloads = headChildren.filter((el) => el.rel === 'preload' && el.as === 'image');
  assert.equal(preloads.length, 4);
  assert.ok(preloads.every((el) => el.fetchPriority === 'high' && el.href.includes('hq720.jpg')));

  for (const fn of winListeners.get('yt-navigate-start') || []) fn();
  assert.equal(headChildren.filter((el) => el.rel === 'preload').length, 0, 'SPA preload links must be removed on yt-navigate-start');
});

test('extractBrowseTargetFromAnchor extracts /@handle channel browseId from ytd-channel-name runs and __data guide host', () => {
  const chanHost = {
    data: {
      channelName: {
        runs: [
          {
            navigationEndpoint: {
              browseEndpoint: { browseId: 'UCAuUUnT6oDeKwE6v1NGQxug', canonicalBaseUrl: '/@TED' },
            },
          },
        ],
      },
    },
  };
  const chanAnchor = {
    href: 'https://www.youtube.com/@TED',
    closest: (sel) => (sel.includes('ytd-channel-name') ? chanHost : null),
  };
  assert.deepEqual(extractBrowseTargetFromAnchor(chanAnchor, 'https://www.youtube.com'), {
    browseId: 'UCAuUUnT6oDeKwE6v1NGQxug',
  });

  const guideHost = {
    __data: {
      data: {
        navigationEndpoint: {
          browseEndpoint: { browseId: 'FEsubscriptions', params: 'MAE%3D' },
        },
      },
    },
  };
  const guideAnchor = {
    href: 'https://www.youtube.com/feed/subscriptions',
    closest: (sel) => (sel.includes('ytd-guide-entry-renderer') ? guideHost : null),
  };
  assert.deepEqual(extractBrowseTargetFromAnchor(guideAnchor, 'https://www.youtube.com'), {
    browseId: 'FEsubscriptions',
    params: 'MAE%3D',
  });
});
