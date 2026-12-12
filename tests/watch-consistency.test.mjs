import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installNetPipeline } from '../src/core/net-pipeline.js';
import { installPlayerShield } from '../src/core/player-shield.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';

function createWatchTestEnv({
  href = 'https://www.youtube.com/',
  userAgent = 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
  loggedIn = true,
  userSessionId = 'uid_42',
  readyState = 'complete',
  cookie = 'SAPISID=sapi_secret; __Secure-1PAPISID=sapi1p_secret',
  fetchHandler,
} = {}) {
  const winListeners = new Map();
  const docListeners = new Map();
  const ytcfgStore = {
    LOGGED_IN: loggedIn,
    SESSION_INDEX: '0',
    INNERTUBE_API_KEY: 'TEST_KEY',
    INNERTUBE_CLIENT_NAME: 'WEB',
    INNERTUBE_CONTEXT_CLIENT_NAME: 1,
    INNERTUBE_CONTEXT_CLIENT_VERSION: '2.20261209.00.00',
    VISITOR_DATA: 'VIS_DATA_1',
    INNERTUBE_CONTEXT: {
      client: {
        clientName: 'WEB',
        clientVersion: '2.20261209.00.00',
        clientScreen: 'BROWSE',
        mainAppWebInfo: { graftUrl: '/' },
      },
    },
    EXPERIMENT_FLAGS: { web_streaming_watch: true },
  };
  if (userSessionId !== undefined) ytcfgStore.USER_SESSION_ID = userSessionId;

  const u = new URL(href);
  const doc = {
    readyState,
    hidden: false,
    cookie,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    getElementById() {
      return null;
    },
  };

  const nativeFetch = fetchHandler;
  const win = {
    location: { href: u.href, origin: u.origin, pathname: u.pathname, search: u.search, hostname: u.hostname },
    navigator: { userAgent, connection: { saveData: false } },
    document: doc,
    fetch: nativeFetch,
    Response,
    Request,
    Headers,
    ReadableStream,
    AbortController,
    TextEncoder,
    TextDecoder,
    DOMException,
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    crypto: { subtle: crypto.webcrypto.subtle },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    ytcfg: {
      get: (k) => ytcfgStore[k],
      set: (k, v) => {
        if (typeof k === 'object' && k) Object.assign(ytcfgStore, k);
        else ytcfgStore[k] = v;
      },
      data_: ytcfgStore,
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
  };
  win.top = win;

  const config = { ...DEFAULT_CONFIG, warpWatchPrefetch: true, warpBrowsePrefetch: true };
  const stats = createStats();
  const natives = {
    fetch: nativeFetch,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestIdleCallback: null,
    cancelIdleCallback: null,
  };
  const ctx = {
    win,
    doc,
    config,
    stats,
    natives,
    useUnifiedFetch: true,
    useUnifiedPointer: true,
    hasJsonParseHook: true,
    onPreconnectOrigin() {},
    onPoTokenCaptured: null,
    patchPlaybackPayload: null,
    onShieldPrefetchClaimed: null,
    isWatchNavActive: null,
    isShortsNavActive: null,
  };

  const emitWin = (type, detail) => {
    for (const fn of winListeners.get(type) || []) fn({ type, detail });
  };
  const emitDoc = (type, ev) => {
    for (const fn of docListeners.get(type) || []) fn({ type, ...ev });
  };

  return { win, doc, ctx, config, stats, ytcfgStore, emitWin, emitDoc };
}

function makeWatchAnchor(href) {
  const anchor = {
    tagName: 'A',
    href,
    target: '',
    getAttribute: (name) => (name === 'href' ? href : null),
    hasAttribute: () => false,
    closest: (sel) => (sel.includes('a[href]') ? anchor : null),
  };
  return anchor;
}

test('net-pipeline keeps hyperUnifiedFetch outermost so post-boot fetch Proxy (uBlock json-prune) cannot buffer split /get_watch streams', async () => {
  let releaseNext;
  const nativeCalls = [];
  const proxy1Calls = [];
  const proxy2Calls = [];

  const nativeFetch = (input) => {
    const url = typeof input === 'string' ? input : input.url;
    nativeCalls.push(url);
    return Promise.resolve(new Response(JSON.stringify({ ok: true, url }), { status: 200 }));
  };

  const win = { fetch: nativeFetch };
  const watchTurbo = {
    handleFetch(input, init, urlStr, baseFetch, thisArg, args, ep) {
      if (ep === 'get_watch') {
        const enc = new TextEncoder();
        const stream = new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(enc.encode('[{"playerResponse":{"videoDetails":{"videoId":"vidFast1"}}}') );
            new Promise((resolve) => {
              releaseNext = resolve;
            }).then(() => {
              ctrl.enqueue(enc.encode(',{"watchNextResponse":{"contents":{}}}]'));
              ctrl.close();
            });
          },
        });
        return Promise.resolve(new Response(stream, { status: 200 }));
      }
      return baseFetch.call(thisArg, input, init);
    },
  };

  installNetPipeline({ win, natives: { fetch: nativeFetch } }, { watchTurbo });

  // Simulate uBlock Origin json-prune-fetch-response wrapping window.fetch AFTER yt-hyperopt
  win.fetch = new Proxy(win.fetch, {
    apply(target, thisArg, args) {
      const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
      proxy1Calls.push(url);
      // If this ran on /get_watch, res.text() would block until releaseNext()!
      return Reflect.apply(target, thisArg, args).then(async (res) => {
        if (url.includes('/get_watch')) {
          const full = await res.text();
          return new Response(full, { status: res.status });
        }
        return res;
      });
    },
  });

  // Second post-boot wrapper to verify LIFO chaining without dropping proxy1 or recursing
  win.fetch = new Proxy(win.fetch, {
    apply(target, thisArg, args) {
      const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
      proxy2Calls.push(url);
      return Reflect.apply(target, thisArg, args);
    },
  });

  // 1. /get_watch split stream MUST deliver Chunk 1 immediately BEFORE releaseNext()
  const gwRes = await win.fetch('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false', {
    method: 'POST',
    body: '{}',
  });
  const reader = gwRes.body.getReader();
  const chunk1 = await reader.read();
  assert.equal(chunk1.done, false);
  assert.ok(new TextDecoder().decode(chunk1.value).includes('vidFast1'), 'Chunk 1 must arrive while /next is still pending');
  assert.equal(proxy1Calls.length, 0, 'Post-boot fetch Proxy must not intercept/buffer synthetic split /get_watch');
  assert.equal(proxy2Calls.length, 0);

  releaseNext();
  const chunk2 = await reader.read();
  assert.ok(new TextDecoder().decode(chunk2.value).includes('watchNextResponse'));
  const doneChunk = await reader.read();
  assert.equal(doneChunk.done, true);

  // 2. Non-intercepted /player and generic fetches MUST still pass through proxy2 -> proxy1 -> nativeFetch
  const pRes = await win.fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    body: '{}',
  });
  assert.equal(pRes.status, 200);
  assert.deepEqual(proxy2Calls, ['https://www.youtube.com/youtubei/v1/player?prettyPrint=false']);
  assert.deepEqual(proxy1Calls, ['https://www.youtube.com/youtubei/v1/player?prettyPrint=false']);
  assert.equal(nativeCalls.length, 1);

  // 3. Async post-boot wrapper must never infinite-recurse
  const origForAsync = win.fetch;
  let asyncCalls = 0;
  win.fetch = async function asyncWrapper(input, init) {
    asyncCalls += 1;
    await Promise.resolve();
    return origForAsync.call(this, input, init);
  };
  const otherRes = await win.fetch('https://www.youtube.com/other-path');
  assert.equal(otherRes.status, 200);
  assert.equal(asyncCalls, 1, 'Async post-boot fetch wrapper must run once with zero recursion');
});

test('hyperShieldStringify + freshNav shortcut continuously capture poToken and getApiUrl strips stale ?t=&id= params', async () => {
  const sent = [];
  const env = createWatchTestEnv({
    fetchHandler: (url, init) => {
      const urlStr = typeof url === 'string' ? url : url.url;
      sent.push({ url: urlStr, body: typeof init?.body === 'string' ? init.body : null });
      if (urlStr.includes('/youtubei/v1/player')) {
        return Promise.resolve(
          new Response(JSON.stringify({ playabilityStatus: { status: 'OK' }, videoDetails: { videoId: 'v1' } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ contents: { twoColumnWatchNextResults: {} } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    },
  });

  const shield = installPlayerShield(env.ctx);
  env.ctx.patchPlaybackPayload = (p, o) => shield.patchPayload(p, o);
  env.ctx.onShieldPrefetchClaimed = (v) => shield.markPrefetchClaimed(v);
  const turbo = installWatchTurbo(env.ctx);
  env.ctx.onPoTokenCaptured = (sid) => turbo.capturePoToken(sid);
  installNetPipeline(env.ctx, { watchTurbo: turbo, playerShield: shield });

  await new Promise((r) => setTimeout(r, 20));

  // Pollute rt.cap.playerUrl via a Shorts/preview /player fetch carrying stale &t= and &id=
  await env.win.fetch(
    'https://www.youtube.com/youtubei/v1/player?key=CAPTURED_KEY&prettyPrint=false&t=staleToken99&id=OLD_SHORT_ID&cpn=OLD_CPN',
    { method: 'POST', body: JSON.stringify({ videoId: 'OLD_SHORT_ID', context: env.ytcfgStore.INNERTUBE_CONTEXT }) }
  );

  // Synchronous poToken capture through outbound /player fetch boundary (without global JSON.stringify wrapper)
  await env.win.fetch('https://www.youtube.com/youtubei/v1/player?key=CAPTURED_KEY&prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({
      context: env.ytcfgStore.INNERTUBE_CONTEXT,
      playerRequest: {
        videoId: 'anyVid11111',
        playbackContext: { contentPlaybackContext: {} },
        serviceIntegrityDimensions: { poToken: 'SYNC_PO_TOKEN_V1' },
      },
    }),
  });

  sent.length = 0;
  const anchor1 = makeWatchAnchor('https://www.youtube.com/watch?v=nextVid2222');
  env.emitDoc('pointerdown', {
    target: anchor1,
    button: 0,
    isTrusted: true,
    pointerType: 'mouse',
    clientX: 100,
    clientY: 100,
  });

  await new Promise((r) => setTimeout(r, 20));
  const playerReq = sent.find((r) => r.url.includes('/youtubei/v1/player'));
  assert.ok(playerReq, 'Expected split-watch /player prefetch on pointerdown');
  assert.equal(
    playerReq.url,
    'https://www.youtube.com/youtubei/v1/player?key=CAPTURED_KEY&prettyPrint=false',
    'Captured playerUrl must strip per-request t=, id=, and cpn= params'
  );
  const parsedPlayer = JSON.parse(playerReq.body);
  assert.equal(parsedPlayer.serviceIntegrityDimensions?.poToken, 'SYNC_PO_TOKEN_V1');

  // Simulate aging poToken (> 5 min) and confirm freshNav shortcut still refreshes poToken asynchronously
  const origNow = Date.now;
  Date.now = () => origNow() + 320_000;
  try {
    env.emitDoc('click', { target: anchor1, button: 0, isTrusted: true });
    const ytReq = new Request('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        context: env.ytcfgStore.INNERTUBE_CONTEXT,
        playerRequest: {
          videoId: 'nextVid2222',
          serviceIntegrityDimensions: { poToken: 'FRESH_PO_TOKEN_V2' },
        },
        watchNextRequest: { videoId: 'nextVid2222' },
      }),
    });
    const res = await env.win.fetch(ytReq);
    assert.equal(res.status, 200);
    // Allow non-blocking async tap to finish
    await new Promise((r) => setTimeout(r, 20));

    // Next video prefetch must carry the refreshed poToken!
    sent.length = 0;
    const anchor2 = makeWatchAnchor('https://www.youtube.com/watch?v=thirdVid333');
    env.emitDoc('pointerdown', {
      target: anchor2,
      button: 0,
      isTrusted: true,
      pointerType: 'mouse',
      clientX: 120,
      clientY: 120,
    });
    await new Promise((r) => setTimeout(r, 20));
    const playerReq2 = sent.find((r) => r.url.includes('/youtubei/v1/player'));
    assert.ok(playerReq2, 'Expected second split-watch /player prefetch');
    assert.equal(JSON.parse(playerReq2.body).serviceIntegrityDimensions?.poToken, 'FRESH_PO_TOKEN_V2');
  } finally {
    Date.now = origNow;
  }
});

test('warmAuth waits for USER_SESSION_ID during loading and upgrades uid-less generated auth to _u when USER_SESSION_ID arrives', async () => {
  const sentHeaders = [];
  const env = createWatchTestEnv({
    readyState: 'loading',
    userSessionId: undefined,
    fetchHandler: (url, init) => {
      sentHeaders.push({ url: String(url), auth: init?.headers?.authorization || '' });
      return Promise.resolve(new Response('{"playabilityStatus":{"status":"OK"}}', { status: 200 }));
    },
  });

  const turbo = installWatchTurbo(env.ctx);
  // INNERTUBE_CONTEXT is present during loading, USER_SESSION_ID is not yet set -> must NOT mint uid-less hash yet
  turbo.warmAuth();
  await new Promise((r) => setTimeout(r, 20));

  // Now USER_SESSION_ID arrives via ytcfg.set
  env.ytcfgStore.USER_SESSION_ID = 'session_uid_999';
  turbo.warmAuth();
  await new Promise((r) => setTimeout(r, 20));

  env.doc.readyState = 'complete';
  env.emitDoc('DOMContentLoaded', {});
  await new Promise((r) => setTimeout(r, 20));
  const anchor = makeWatchAnchor('https://www.youtube.com/watch?v=authVid1111');
  env.emitDoc('pointerdown', {
    target: anchor,
    button: 0,
    isTrusted: true,
    pointerType: 'mouse',
    clientX: 50,
    clientY: 50,
  });
  await new Promise((r) => setTimeout(r, 20));

  assert.ok(sentHeaders.length >= 1, 'Expected prefetch to fire with upgraded _u SAPISIDHASH');
  assert.ok(sentHeaders[0].auth.includes('_u'), `Expected _u suffix in SAPISIDHASH, got: ${sentHeaders[0].auth}`);

  // Also test late upgrade: when DOMContentLoaded generated a uid-less hash first and USER_SESSION_ID arrives afterward
  const sentHeaders2 = [];
  const env2 = createWatchTestEnv({
    readyState: 'complete',
    userSessionId: undefined,
    fetchHandler: (url, init) => {
      sentHeaders2.push({ url: String(url), auth: init?.headers?.authorization || '' });
      return Promise.resolve(new Response('{"playabilityStatus":{"status":"OK"}}', { status: 200 }));
    },
  });
  const turbo2 = installWatchTurbo(env2.ctx);
  await new Promise((r) => setTimeout(r, 20)); // Generates uid-less hash on complete DOM
  env2.ytcfgStore.USER_SESSION_ID = 'late_uid_777';
  turbo2.warmAuth(); // Must upgrade generated hash to _u!
  await new Promise((r) => setTimeout(r, 20));
  const anchor2 = makeWatchAnchor('https://www.youtube.com/watch?v=authVid2222');
  env2.emitDoc('pointerdown', {
    target: anchor2,
    button: 0,
    isTrusted: true,
    pointerType: 'mouse',
    clientX: 55,
    clientY: 55,
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(sentHeaders2.length >= 1);
  assert.ok(sentHeaders2[0].auth.includes('_u'), `Expected upgraded _u suffix, got: ${sentHeaders2[0].auth}`);
});

test('stale auth (180-300s) fires pointerdown prefetch immediately without waiting, and expired auth (>300s) does not drop same-video navPending', async () => {
  const calls = [];
  const env = createWatchTestEnv({
    fetchHandler: (url, init) => {
      calls.push({ url: String(url), auth: init?.headers?.authorization || '' });
      return Promise.resolve(
        new Response(JSON.stringify({ playabilityStatus: { status: 'OK' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    },
  });

  const turbo = installWatchTurbo(env.ctx);
  installNetPipeline(env.ctx, { watchTurbo: turbo });
  await new Promise((r) => setTimeout(r, 20));

  const origNow = Date.now;
  let fakeNow = origNow() + 210_000; // 3.5 min: stale (>180s) but NOT expired (<300s)
  Date.now = () => fakeNow;
  try {
    const anchor1 = makeWatchAnchor('https://www.youtube.com/watch?v=staleVid111');
    env.emitDoc('pointerdown', {
      target: anchor1,
      button: 0,
      isTrusted: true,
      pointerType: 'mouse',
      clientX: 60,
      clientY: 60,
    });
    // Must fire SYNCHRONOUSLY inside pointerdown without awaiting crypto.subtle.digest!
    assert.ok(
      calls.some((c) => c.url.includes('/youtubei/v1/player')),
      'Stale-but-valid auth (180-300s) must fire urgent /player prefetch synchronously'
    );

    // Wait for background refresh, then jump +400s (truly expired!)
    await new Promise((r) => setTimeout(r, 20));
    calls.length = 0;
    fakeNow += 400_000;

    const anchor2 = makeWatchAnchor('https://www.youtube.com/watch?v=expirVid222');
    env.emitDoc('pointerdown', {
      target: anchor2,
      button: 0,
      isTrusted: true,
      pointerType: 'mouse',
      clientX: 70,
      clientY: 70,
    });
    // Simulate fast click / yt-navigate-start for the SAME video BEFORE crypto.subtle finishes
    env.emitWin('yt-navigate-start', { url: '/watch?v=expirVid222' });

    await new Promise((r) => setTimeout(r, 25));
    assert.ok(
      calls.some((c) => c.url.includes('/youtubei/v1/player')),
      'Expired auth refresh must not drop prefetch when yt-navigate-start is for the same videoId'
    );
  } finally {
    Date.now = origNow;
  }
});

test('failed speculative split-watch /next clears ytSpecGw so subsequent click prefetches immediately', async () => {
  let nextShouldFail = true;
  const calls = [];
  const env = createWatchTestEnv({
    fetchHandler: (url) => {
      const urlStr = String(url);
      calls.push(urlStr);
      if (urlStr.includes('/youtubei/v1/player')) {
        return Promise.resolve(
          new Response(JSON.stringify({ playabilityStatus: { status: 'OK' } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        );
      }
      if (urlStr.includes('/youtubei/v1/next') && nextShouldFail) {
        return Promise.resolve(new Response('err', { status: 500 }));
      }
      return Promise.resolve(
        new Response(JSON.stringify({ contents: { twoColumnWatchNextResults: {} } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    },
  });

  const turbo = installWatchTurbo(env.ctx);
  installNetPipeline(env.ctx, { watchTurbo: turbo });
  await new Promise((r) => setTimeout(r, 20));

  // Speculative PrefetchCoordinator hover fetch whose /next fails (500)
  const specReq = new Request('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({
      context: env.ytcfgStore.INNERTUBE_CONTEXT,
      playerRequest: { videoId: 'specFail111' },
      watchNextRequest: { videoId: 'specFail111' },
    }),
  });
  const specRes = await env.win.fetch(specReq);
  // Drain stream so /next failure triggers ctrl.error() and clears ytSpecGw
  await specRes.text().catch(() => {});

  nextShouldFail = false;
  calls.length = 0;

  // Clicking the video now must NOT be blocked by stale ytSpecGw!
  const anchor = makeWatchAnchor('https://www.youtube.com/watch?v=specFail111');
  env.emitDoc('pointerdown', {
    target: anchor,
    button: 0,
    isTrusted: true,
    pointerType: 'mouse',
    clientX: 80,
    clientY: 80,
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(
    calls.some((u) => u.includes('/youtubei/v1/player')),
    'pointerdown must prefetch after speculative split-watch /next failure cleared ytSpecGw'
  );
});
