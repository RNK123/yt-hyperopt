import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const enc = new TextEncoder();
const dec = new TextDecoder();

function makeMockEnv(initialUrl = 'https://www.youtube.com/watch?v=vidA', ytcfgExtra = {}) {
  const u = new URL(initialUrl);
  const docListeners = new Map();
  const winListeners = new Map();
  const win = {
    location: {
      href: u.href,
      origin: u.origin,
      pathname: u.pathname,
      search: u.search,
    },
    ytcfg: {
      data_: {
        LOGGED_IN: false,
        INNERTUBE_CONTEXT: { client: { clientName: 'WEB' } },
        EXPERIMENT_FLAGS: { web_streaming_watch: true },
        ...ytcfgExtra,
      },
    },
    Response: globalThis.Response,
    ReadableStream: globalThis.ReadableStream,
    DecompressionStream: globalThis.DecompressionStream,
    TextDecoder: globalThis.TextDecoder,
    DOMException: globalThis.DOMException,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
  };
  const doc = {
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    querySelector: () => null,
  };
  const emitWin = (type, ev) => {
    for (const fn of winListeners.get(type) || []) fn(ev);
  };
  const emitDoc = (type, ev) => {
    for (const fn of docListeners.get(type) || []) fn(ev);
  };
  const setUrl = (nextUrl) => {
    const nu = new URL(nextUrl, win.location.origin);
    win.location.href = nu.href;
    win.location.origin = nu.origin;
    win.location.pathname = nu.pathname;
    win.location.search = nu.search;
  };
  return { win, doc, emitWin, emitDoc, setUrl };
}

function makeAnchor(href) {
  return {
    href,
    target: '',
    getAttribute: (k) => (k === 'href' ? href : null),
    hasAttribute: () => false,
    click() {},
  };
}

function makeCommentChunk(token) {
  return enc.encode(
    `{"continuationCommand":{"token":"${token}"},"sectionIdentifier":"comment-item-section"}`
  );
}

test('v9.6 item 1: SPA ?lc= guard uses pending navigation before pushState (both directions), preserves pointerdown ?lc=, and re-checks config mid-stream', async () => {
  const env = makeMockEnv('https://www.youtube.com/watch?v=vidA');
  const nextCalls = [];
  let mode = 'cached';
  let pendingResolve = null;
  let streamCtrl = null;

  const baseFetch = (url, init) => {
    const u = String(url);
    const body = typeof init?.body === 'string' ? init.body : '';
    if (u.includes('/get_watch')) {
      if (mode === 'cached') {
        return Promise.resolve(
          new Response(
            `[{"url":"https://rr1---sn-a.googlevideo.com/v"},${dec.decode(makeCommentChunk('TOK_CACHED'))}]`,
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );
      }
      if (mode === 'deferred') {
        return new Promise((r) => {
          pendingResolve = r;
        });
      }
      if (mode === 'stream') {
        return Promise.resolve(
          new Response(
            new ReadableStream({
              start(c) {
                streamCtrl = c;
                c.enqueue(enc.encode('[{"url":"https://rr1---sn-s.googlevideo.com/v"},'));
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );
      }
      if (mode === 'stream-with-tok') {
        return Promise.resolve(
          new Response(
            new ReadableStream({
              start(c) {
                streamCtrl = c;
                c.enqueue(enc.encode(`[${dec.decode(makeCommentChunk('TOK_PREBUF'))},`));
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );
      }
      return Promise.resolve(new Response('{"live":true}', { status: 200 }));
    }
    if (u.includes('/next')) {
      nextCalls.push(body);
      return Promise.resolve(new Response('{"comments":[]}', { status: 200 }));
    }
    return Promise.resolve(new Response('{}', { status: 200 }));
  };
  env.win.fetch = baseFetch;

  const config = { ...DEFAULT_CONFIG };
  const stats = createStats();
  const handle = installWatchTurbo({
    win: env.win,
    doc: env.doc,
    config,
    stats,
    natives: { setTimeout, clearTimeout },
    onPreconnectOrigin: () => {},
  });

  // (a) Hover vidB (cached without ?lc=), then SPA navigate vidA -> vidB&lc=Ugx1 BEFORE pushState
  env.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=vidB') } });
  await wait(90);
  assert.equal(stats.getWatchPrefetched, 1);

  mode = 'live';
  env.emitWin('yt-navigate-start', {
    detail: {
      url: '/watch?v=vidB&lc=Ugx1',
      endpoint: { watchEndpoint: { videoId: 'vidB' } },
    },
  });
  // win.location.href is STILL /watch?v=vidA (no lc=)!
  // Opaque gzipped body must NOT hit cache or activeNavWatch
  const gzBody = gzipSync(Buffer.from(JSON.stringify({ playerRequest: { videoId: 'vidB' } })));
  const lcRes1 = await handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', headers: { 'Content-Encoding': 'gzip' }, body: gzBody },
    '/youtubei/v1/get_watch',
    baseFetch,
    env.win,
    ['/youtubei/v1/get_watch', { method: 'POST', headers: { 'Content-Encoding': 'gzip' }, body: gzBody }]
  );
  assert.equal(await lcRes1.text(), '{"live":true}');
  assert.equal(stats.getWatchHits, 0);
  assert.equal(nextCalls.length, 0);

  // String body during the same pre-pushState ?lc= navigation must also bypass cache
  const lcRes2 = await handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidB' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    env.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidB' } }) }]
  );
  assert.equal(await lcRes2.text(), '{"live":true}');
  assert.equal(stats.getWatchHits, 0);

  // (b) Reverse direction: currently ON /watch?v=vidA&lc=UgxOLD -> SPA navigate to /watch?v=vidLeaveLc (NO lc=) BEFORE pushState
  env.setUrl('https://www.youtube.com/watch?v=vidA&lc=UgxOLD');
  env.emitWin('yt-navigate-finish', {});
  mode = 'deferred';
  env.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=vidLeaveLc') } });
  await wait(85);
  env.emitWin('yt-navigate-start', {
    detail: { url: '/watch?v=vidLeaveLc', endpoint: { watchEndpoint: { videoId: 'vidLeaveLc' } } },
  });
  const leaveClaimP = handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidLeaveLc' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    env.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidLeaveLc' } }) }]
  );
  let leaveCtrl;
  pendingResolve(
    new Response(
      new ReadableStream({
        start(c) {
          leaveCtrl = c;
        },
      }),
      { status: 200 }
    )
  );
  const leaveRes = await leaveClaimP;
  assert.equal(stats.getWatchHits, 1);
  // Still BEFORE pushState (win.location.href still has ?lc=UgxOLD), yet comments SHOULD prefetch for vidLeaveLc!
  leaveCtrl.enqueue(makeCommentChunk('TOK_LEAVE_LC'));
  leaveCtrl.close();
  await leaveRes.text();
  await wait(20);
  assert.equal(nextCalls.length, 1);
  assert.ok(nextCalls[0].includes('TOK_LEAVE_LC'));

  // (c) tapGetWatchClone mid-stream ?lc= nav arrival before Chunk 1 blocks comment prefetch
  env.setUrl('https://www.youtube.com/watch?v=vidClean');
  env.emitWin('yt-navigate-finish', {});
  mode = 'deferred';
  env.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=vidMidLc') } });
  await wait(85);
  const midClaimP = handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidMidLc' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    env.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidMidLc' } }) }]
  );
  let midCtrl;
  pendingResolve(new Response(new ReadableStream({ start(c) { midCtrl = c; } }), { status: 200 }));
  const midRes = await midClaimP;
  env.emitWin('yt-navigate-start', {
    detail: { url: '/watch?v=vidMidLc&lc=UgxMID', endpoint: { watchEndpoint: { videoId: 'vidMidLc' } } },
  });
  midCtrl.enqueue(makeCommentChunk('TOK_MUST_SKIP_CLONE'));
  midCtrl.close();
  await midRes.text();
  await wait(20);
  assert.equal(nextCalls.length, 1);

  // (d) tapGetWatchClone non-streaming .text() fallback respects pendingNav ?lc= before pushState
  env.setUrl('https://www.youtube.com/watch?v=vidClean2');
  env.emitWin('yt-navigate-finish', {});
  mode = 'deferred';
  env.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=vidTextFb') } });
  await wait(85);
  const fbClaimP = handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidTextFb' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    env.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidTextFb' } }) }]
  );
  env.emitWin('yt-navigate-start', {
    detail: { url: '/watch?v=vidTextFb&lc=UgxFB', endpoint: { watchEndpoint: { videoId: 'vidTextFb' } } },
  });
  pendingResolve({
    status: 200,
    clone: () => ({ text: () => Promise.resolve(dec.decode(makeCommentChunk('TOK_SKIP_TEXT_FB'))) }),
  });
  await fbClaimP;
  await wait(20);
  assert.equal(nextCalls.length, 1);

  // (e) prefetchGetWatch onComments mid-stream re-checks warpCommentsPrefetch and ?lc=
  env.setUrl('https://www.youtube.com/watch?v=vidClean3');
  env.emitWin('yt-navigate-finish', {});
  mode = 'stream';
  env.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=vidStreamCfg') } });
  await wait(85);
  const sCfgRes = await handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidStreamCfg' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    env.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidStreamCfg' } }) }]
  );
  // Flip warpCommentsPrefetch off mid-stream without updateConfig()
  config.warpCommentsPrefetch = false;
  streamCtrl.enqueue(enc.encode(`${dec.decode(makeCommentChunk('TOK_SKIP_CFG'))}]`));
  streamCtrl.close();
  await sCfgRes.text();
  await wait(20);
  assert.equal(nextCalls.length, 1);
  config.warpCommentsPrefetch = true;

  // Mid-stream ?lc= nav before Chunk 2 on claimed stream
  env.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=vidStreamLc') } });
  await wait(85);
  const sLcRes = await handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidStreamLc' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    env.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidStreamLc' } }) }]
  );
  env.emitWin('yt-navigate-start', {
    detail: { url: '/watch?v=vidStreamLc&lc=UgxSL', endpoint: { watchEndpoint: { videoId: 'vidStreamLc' } } },
  });
  streamCtrl.enqueue(enc.encode(`${dec.decode(makeCommentChunk('TOK_SKIP_SL'))}]`));
  streamCtrl.close();
  await sLcRes.text();
  await wait(20);
  assert.equal(nextCalls.length, 1);

  // (f) claimStreamState skips already-buffered commentsToken when warpCommentsPrefetch=false at claim time
  env.setUrl('https://www.youtube.com/watch?v=vidClean4');
  env.emitWin('yt-navigate-finish', {});
  mode = 'stream-with-tok';
  env.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=vidPreBufOff') } });
  await wait(85);
  config.warpCommentsPrefetch = false;
  const preBufOffRes = await handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidPreBufOff' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    env.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidPreBufOff' } }) }]
  );
  streamCtrl.enqueue(enc.encode('1]'));
  streamCtrl.close();
  await preBufOffRes.text();
  await wait(20);
  assert.equal(nextCalls.length, 1);
  config.warpCommentsPrefetch = true;

  // (g) pointerdown on ?lc= link preserved when yt-navigate-start lacks detail.url
  mode = 'cached';
  env.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=vidPtrLc') } });
  await wait(85);
  mode = 'live';
  env.emitDoc('pointerdown', {
    button: 0,
    target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=vidPtrLc&lc=UgxPTR') },
  });
  env.emitWin('yt-navigate-start', {
    detail: { url: '', endpoint: { watchEndpoint: { videoId: 'vidPtrLc' } } },
  });
  const ptrRes = await handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidPtrLc' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    env.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidPtrLc' } }) }]
  );
  assert.equal(await ptrRes.text(), '{"live":true}');

  // (h) pushState updating win.location.href invalidates old pendingNav immediately
  env.emitWin('yt-navigate-start', { detail: { url: '/watch?v=vidPush', endpoint: { watchEndpoint: { videoId: 'vidPush' } } } });
  env.setUrl('https://www.youtube.com/watch?v=vidPush&lc=UgxPUSH');
  mode = 'cached';
  env.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=vidPush2') } });
  await wait(85);
  mode = 'live';
  const pushRes = await handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidPush2' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    env.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidPush2' } }) }]
  );
  assert.equal(await pushRes.text(), '{"live":true}');

  // (i) Substring param like ?alc=1 must NOT be falsely treated as ?lc=
  env.setUrl('https://www.youtube.com/watch?v=vidSub&alc=1');
  env.emitWin('yt-navigate-finish', {});
  const hitsBefore = stats.getWatchHits;
  const subRes = await handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidPush2' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    env.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidPush2' } }) }]
  );
  assert.equal(stats.getWatchHits, hitsBefore + 1);
  assert.ok((await subRes.text()).includes('TOK_CACHED'));
});

test('v9.6 item 2: captureHeaders captures late-arriving x-goog-authuser and Brand Account x-goog-pageid within 120s, handles 0/empty, and throttles once complete', async () => {
  const origNow = Date.now;
  let fakeNow = 1_000_000;
  Date.now = () => fakeNow;
  try {
    const env = makeMockEnv('https://www.youtube.com/watch?v=vidA', { LOGGED_IN: true });
    const capturedCalls = [];
    const baseFetch = (url, init) => {
      capturedCalls.push({ url: String(url), headers: { ...(init?.headers || {}) } });
      return Promise.resolve(new Response('{}', { status: 200 }));
    };
    env.win.fetch = baseFetch;

    const handle = installWatchTurbo({
      win: env.win,
      doc: env.doc,
      config: { ...DEFAULT_CONFIG },
      stats: createStats(),
      natives: { setTimeout: (fn) => { fn(); return 1; }, clearTimeout() {} },
    });

    // 1. First fetch has Authorization only (empty X-Goog-AuthUser must NOT count as complete)
    handle.captureFromFetch('/youtubei/v1/guide', {
      headers: { Authorization: 'SAPISIDHASH tok1', 'X-Goog-AuthUser': '' },
    });

    // 2. 5s later (< 120s), another InnerTube call carries X-Goog-AuthUser: 1 and X-Origin
    fakeNow += 5_000;
    handle.captureFromFetch('/youtubei/v1/browse', {
      headers: [['X-Goog-AuthUser', '1'], ['X-Origin', 'https://www.youtube.com']],
    });

    env.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=authVid1') } });
    assert.equal(capturedCalls.length, 1);
    assert.equal(capturedCalls[0].headers.authorization, 'SAPISIDHASH tok1');
    assert.equal(capturedCalls[0].headers['x-goog-authuser'], '1');
    assert.equal(capturedCalls[0].headers['x-origin'], 'https://www.youtube.com');

    // 3. 10s later (still < 120s), auth is complete -> 120s fast-path skips header re-scan
    fakeNow += 10_000;
    handle.captureFromFetch('/youtubei/v1/browse', {
      headers: { Authorization: 'SAPISIDHASH skipped', 'X-Goog-AuthUser': '9' },
    });
    env.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=authVid2') } });
    assert.equal(capturedCalls.length, 2);
    assert.equal(capturedCalls[1].headers.authorization, 'SAPISIDHASH tok1');
    assert.equal(capturedCalls[1].headers['x-goog-authuser'], '1');

    // 4. After 120s window expires, headers refresh cleanly
    fakeNow += 110_000;
    handle.captureFromFetch('/youtubei/v1/browse', {
      headers: new Headers({ Authorization: 'SAPISIDHASH refreshed', 'X-Goog-AuthUser': '2' }),
    });
    env.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=authVid3') } });
    assert.equal(capturedCalls.length, 3);
    assert.equal(capturedCalls[2].headers.authorization, 'SAPISIDHASH refreshed');
    assert.equal(capturedCalls[2].headers['x-goog-authuser'], '2');

    // 5. Brand Account with DELEGATED_SESSION_ID waits for late x-goog-pageid even with numeric authuser 0
    const env2 = makeMockEnv('https://www.youtube.com/watch?v=vidA', {
      LOGGED_IN: true,
      SESSION_INDEX: '3',
      DELEGATED_SESSION_ID: '1122334455',
    });
    const brandCalls = [];
    env2.win.fetch = (url, init) => {
      brandCalls.push({ ...(init?.headers || {}) });
      return Promise.resolve(new Response('{}', { status: 200 }));
    };
    const h2 = installWatchTurbo({
      win: env2.win,
      doc: env2.doc,
      config: { ...DEFAULT_CONFIG },
      stats: createStats(),
      natives: { setTimeout: (fn) => { fn(); return 1; }, clearTimeout() {} },
    });
    // Immediate prefetch after Authorization-only uses ytcfg SESSION_INDEX & DELEGATED_SESSION_ID fallbacks
    h2.captureFromFetch('/youtubei/v1/guide', {
      headers: { Authorization: 'SAPISIDHASH brand0', 'X-Goog-AuthUser': '   ' },
    });
    env2.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=brandVid0') } });
    assert.equal(brandCalls.length, 1);
    assert.equal(brandCalls[0]['x-goog-authuser'], '3');
    assert.equal(brandCalls[0]['x-goog-pageid'], '1122334455');

    // Numeric authuser 0 overrides fallback; whitespace earlier did not lock throttle
    fakeNow += 1_000;
    h2.captureFromFetch('/youtubei/v1/guide', {
      headers: { Authorization: 'SAPISIDHASH brand1', 'X-Goog-AuthUser': 0 },
    });
    // Single-use iterator must NOT be drained via ES2025 Iterator.prototype.forEach before nativeFetch reads it
    const singleUseIter = new Map([['X-Goog-PageId', 'FROM_ITER']]).entries();
    h2.captureFromFetch('/youtubei/v1/browse', { headers: singleUseIter });
    assert.deepEqual([...singleUseIter], [['X-Goog-PageId', 'FROM_ITER']]);

    // Late distinct X-Goog-PageId arriving within 120s is captured (overrides ytcfg fallback)
    fakeNow += 2_000;
    h2.captureFromFetch('/youtubei/v1/browse', {
      headers: new Map([['X-Goog-PageId', '9988776655']]),
    });
    // Subsequent call within 120s is now throttled because auth + authuser + pageid are all captured
    fakeNow += 2_000;
    h2.captureFromFetch('/youtubei/v1/browse', {
      headers: { 'X-Goog-PageId': 'SHOULD_SKIP' },
    });
    env2.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=brandVid1') } });
    assert.equal(brandCalls.length, 2);
    assert.equal(brandCalls[1]['x-goog-authuser'], '0');
    assert.equal(brandCalls[1]['x-goog-pageid'], '9988776655');
  } finally {
    Date.now = origNow;
  }
});

test('v9.6 item 3: tapGetWatchClone enforces 4 MiB max scan cap on disabled-comments streams, scans prefix of oversized single chunk, and reuses findFreshKey fallback', async () => {
  const env = makeMockEnv('https://www.youtube.com/watch?v=vidA');
  const preconnects = [];
  const nextCalls = [];
  let resolveFetch = null;

  const baseFetch = (url, init) => {
    const u = String(url);
    if (u.includes('/get_watch')) {
      return new Promise((r) => {
        resolveFetch = r;
      });
    }
    if (u.includes('/next')) {
      nextCalls.push(init?.body || '');
      return Promise.resolve(new Response('{}', { status: 200 }));
    }
    return Promise.resolve(new Response('{}', { status: 200 }));
  };
  env.win.fetch = baseFetch;

  const stats = createStats();
  const handle = installWatchTurbo({
    win: env.win,
    doc: env.doc,
    config: { ...DEFAULT_CONFIG },
    stats,
    natives: { setTimeout, clearTimeout },
    onPreconnectOrigin: (o) => preconnects.push(o),
  });

  // (a) Multi-chunk 6 MiB stream without comments cancels clone right at 4 MiB while primary receives all 6 MiB
  env.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=giantVid1') } });
  await wait(85);
  const claimP1 = handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'giantVid1' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    env.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'giantVid1' } }) }]
  );

  const ONE_MIB = 1024 * 1024;
  const zeroMiB = new Uint8Array(ONE_MIB);
  zeroMiB.fill(0x20);
  const firstMiB = new Uint8Array(ONE_MIB);
  firstMiB.fill(0x20);
  firstMiB.set(enc.encode('{"u":"https://rr1---sn-cap.googlevideo.com/v","v":"https://rr2---sn-cap.googlevideo.com/v"}'), 0);
  const decoyMiB = new Uint8Array(ONE_MIB);
  decoyMiB.fill(0x20);
  decoyMiB.set(makeCommentChunk('TOK_PAST_4MIB'), 0);
  const chunks = [firstMiB, zeroMiB, zeroMiB, zeroMiB, decoyMiB, zeroMiB];

  let cloneReads = 0;
  let cloneCancelled = false;
  const mockRes = {
    status: 200,
    totalPrimaryBytes: 6 * ONE_MIB,
    clone() {
      let idx = 0;
      return {
        body: {
          getReader() {
            return {
              read() {
                if (idx >= chunks.length) return Promise.resolve({ value: undefined, done: true });
                cloneReads += 1;
                return Promise.resolve({ value: chunks[idx++], done: false });
              },
              cancel() {
                cloneCancelled = true;
                return Promise.resolve();
              },
            };
          },
        },
      };
    },
  };
  resolveFetch(mockRes);
  const res1 = await claimP1;
  await wait(30);
  assert.equal(res1, mockRes);
  assert.equal(cloneCancelled, true);
  assert.equal(cloneReads, 4); // stopped right at 4 MiB, never read chunks 5 & 6
  assert.deepEqual(preconnects, [
    'https://rr1---sn-cap.googlevideo.com',
    'https://rr2---sn-cap.googlevideo.com',
  ]);
  assert.equal(nextCalls.length, 0);

  // (b) Single giant 6 MiB chunk: origin at offset 0 is STILL found, token at offset 5 MiB is ignored
  preconnects.length = 0;
  env.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=giantSingle2') } });
  await wait(85);
  const claimP2 = handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'giantSingle2' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    env.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'giantSingle2' } }) }]
  );
  const big6 = new Uint8Array(6 * ONE_MIB);
  big6.fill(0x20);
  big6.set(enc.encode('https://rr3---sn-single.googlevideo.com/v'), 16);
  big6.set(makeCommentChunk('TOK_IN_5MIB_TAIL'), 5 * ONE_MIB);
  resolveFetch(new Response(big6, { status: 200 }));
  const res2 = await claimP2;
  const fullBuf = await res2.arrayBuffer();
  await wait(25);
  assert.equal(fullBuf.byteLength, 6 * ONE_MIB);
  assert.deepEqual(preconnects, ['https://rr3---sn-single.googlevideo.com']);
  assert.equal(nextCalls.length, 0);

  // (c) findFreshKey fallback: playlist entry cached without index serves request specifying playlistIndex
  const envFb = makeMockEnv('https://www.youtube.com/watch?v=curr');
  let fbNetCalls = 0;
  const fbFetch = () => {
    fbNetCalls += 1;
    return Promise.resolve(new Response('{"playlistFallback":true}', { status: 200 }));
  };
  envFb.win.fetch = fbFetch;
  const fbStats = createStats();
  const fbHandle = installWatchTurbo({
    win: envFb.win,
    doc: envFb.doc,
    config: { ...DEFAULT_CONFIG },
    stats: fbStats,
    natives: { setTimeout, clearTimeout },
  });
  envFb.emitDoc('pointerover', {
    target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=plVid1&list=PL_TEST') },
  });
  await wait(90);
  assert.equal(fbNetCalls, 1);
  const fbRes = await fbHandle.handleFetch(
    '/youtubei/v1/get_watch',
    {
      method: 'POST',
      body: JSON.stringify({
        playerRequest: { videoId: 'plVid1', playlistId: 'PL_TEST' },
        watchNextRequest: { videoId: 'plVid1', playlistId: 'PL_TEST', playlistIndex: 3 },
      }),
    },
    '/youtubei/v1/get_watch',
    fbFetch,
    envFb.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: '{}' }]
  );
  assert.equal(fbNetCalls, 1);
  assert.equal(fbStats.getWatchHits, 1);
  assert.equal(await fbRes.text(), '{"playlistFallback":true}');
});

test('v9.6 item 4: stationary trusted pointerover after scroll / yt-navigate-finish is suppressed without breaking moved cursor, touch, or untrusted events', async () => {
  const env = makeMockEnv('https://www.youtube.com/');
  const prefetched = [];
  const baseFetch = (url, init) => {
    prefetched.push(JSON.parse(init?.body || '{}').playerRequest?.videoId || String(url));
    return Promise.resolve(new Response('{}', { status: 200 }));
  };
  env.win.fetch = baseFetch;

  installWatchTurbo({
    win: env.win,
    doc: env.doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
  });

  // 1. Scroll with NO prior pointer coords suppresses initial trusted pointerover and anchors coords
  env.emitDoc('scroll', {});
  env.emitDoc('pointerover', {
    isTrusted: true,
    pointerType: 'mouse',
    clientX: 150,
    clientY: 150,
    target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=statVid0') },
  });
  await wait(85);
  assert.deepEqual(prefetched, []);

  // Second stationary pointerover at same anchored coords stays suppressed
  env.emitDoc('pointerover', {
    isTrusted: true,
    pointerType: 'mouse',
    clientX: 150,
    clientY: 150,
    target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=statVid0b') },
  });
  await wait(85);
  assert.deepEqual(prefetched, []);

  // 2. Synthetic browser post-scroll pointermove at identical coords & sub-pixel jitter do NOT unlock
  env.emitDoc('pointermove', { isTrusted: true, pointerType: 'mouse', clientX: 150, clientY: 150 });
  env.emitDoc('pointermove', { isTrusted: true, pointerType: 'mouse', clientX: 150.4, clientY: 150 });
  env.emitDoc('pointerover', {
    isTrusted: true,
    pointerType: 'mouse',
    clientX: 150.4,
    clientY: 150,
    target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=statVid0') },
  });
  await wait(85);
  assert.deepEqual(prefetched, []);

  // 3. Cumulative slow real movement (150.0 -> 150.4 -> 150.8 -> 151.2) unlocks AND prefetches SAME card!
  env.emitDoc('pointermove', { isTrusted: true, pointerType: 'mouse', clientX: 150.8, clientY: 150 });
  env.emitDoc('pointermove', { isTrusted: true, pointerType: 'mouse', clientX: 151.2, clientY: 150 });
  env.emitDoc('pointerover', {
    isTrusted: true,
    pointerType: 'mouse',
    clientX: 151.2,
    clientY: 150,
    target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=statVid0') },
  });
  await wait(85);
  assert.deepEqual(prefetched, ['statVid0']);

  // 4. Scroll mid-hover cancels pending 65ms timer
  env.emitDoc('pointerover', {
    isTrusted: true,
    pointerType: 'mouse',
    clientX: 200,
    clientY: 200,
    target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=scrollCancel1') },
  });
  await wait(20);
  env.emitDoc('scroll', {});
  await wait(80);
  assert.deepEqual(prefetched, ['statVid0']);

  // 5. Direct pointerover with moved coords (without separate pointermove) immediately unlocks
  env.emitDoc('pointerover', {
    isTrusted: true,
    pointerType: 'mouse',
    clientX: 225,
    clientY: 200,
    target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=movedDirect1') },
  });
  await wait(85);
  assert.deepEqual(prefetched, ['statVid0', 'movedDirect1']);

  // 6. yt-navigate-finish suppresses stationary pointerover after SPA swap
  env.emitDoc('pointerdown', {
    isTrusted: true,
    pointerType: 'mouse',
    button: 2, // non-primary so pointerdown itself does not prefetch
    clientX: 310,
    clientY: 420,
    target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=otherClick') },
  });
  env.emitWin('yt-navigate-finish', {});
  env.emitDoc('pointerover', {
    isTrusted: true,
    pointerType: 'mouse',
    clientX: 310,
    clientY: 420,
    target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=spaStationary') },
  });
  await wait(85);
  assert.deepEqual(prefetched, ['statVid0', 'movedDirect1']);

  // 7. Synthetic untrusted pointerover right after scroll STILL works for existing tests
  env.emitDoc('scroll', {});
  env.emitDoc('pointerover', {
    target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=untrusted1') },
  });
  await wait(85);
  assert.deepEqual(prefetched, ['statVid0', 'movedDirect1', 'untrusted1']);

  env.emitDoc('scroll', {});
  env.emitDoc('pointerover', {
    isTrusted: false,
    clientX: 310,
    clientY: 420,
    target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=untrusted2') },
  });
  await wait(85);
  assert.deepEqual(prefetched, ['statVid0', 'movedDirect1', 'untrusted1', 'untrusted2']);

  // 8. Touch pointerover is NOT suppressed
  env.emitDoc('scroll', {});
  env.emitDoc('pointerover', {
    isTrusted: true,
    pointerType: 'touch',
    clientX: 310,
    clientY: 420,
    target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=touchVid1') },
  });
  await wait(85);
  assert.deepEqual(prefetched, ['statVid0', 'movedDirect1', 'untrusted1', 'untrusted2', 'touchVid1']);

  // 9. After the 600ms stationary guard window expires, trusted pointerover at same coords is allowed
  const origNow = Date.now;
  let nowOffset = 0;
  Date.now = () => origNow() + nowOffset;
  try {
    env.emitDoc('scroll', {});
    nowOffset = 700;
    env.emitDoc('pointerover', {
      isTrusted: true,
      pointerType: 'mouse',
      clientX: 310,
      clientY: 420,
      target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=afterWindow1') },
    });
    await wait(85);
    assert.deepEqual(prefetched, [
      'statVid0',
      'movedDirect1',
      'untrusted1',
      'untrusted2',
      'touchVid1',
      'afterWindow1',
    ]);
  } finally {
    Date.now = origNow;
  }
});

test('v9.6 item 5: claimed streaming /get_watch applies pull-based backpressure and wakes suspended waiters on cancel() and AbortSignal', async () => {
  const env = makeMockEnv('https://www.youtube.com/watch?v=curr');
  let activeStream = null;

  function makeGatedSource(totalChunks) {
    const state = { pullCount: 0, cancelled: false, releaseGate: null };
    const gate = new Promise((r) => {
      state.releaseGate = r;
    });
    const stream = new ReadableStream(
      {
        async pull(ctrl) {
          state.pullCount += 1;
          const idx = state.pullCount;
          if (idx === 2) {
            await gate;
            if (state.cancelled) return;
          }
          if (idx > totalChunks) {
            ctrl.close();
            return;
          }
          ctrl.enqueue(enc.encode(`[chunk:${idx}]`));
        },
        cancel() {
          state.cancelled = true;
          state.releaseGate?.();
        },
      },
      { highWaterMark: 0 }
    );
    state.stream = stream;
    return state;
  }

  const baseFetch = () => {
    activeStream = makeGatedSource(15);
    return Promise.resolve(new Response(activeStream.stream, { status: 200 }));
  };
  env.win.fetch = baseFetch;

  const stats = createStats();
  const handle = installWatchTurbo({
    win: env.win,
    doc: env.doc,
    config: { ...DEFAULT_CONFIG },
    stats,
    natives: { setTimeout, clearTimeout },
  });

  // (a) Slow consumer pauses upstream reads; full sequential drain yields all 15 chunks in exact FIFO order
  env.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=bpVid1') } });
  await wait(85);
  const s1 = activeStream;
  assert.ok(s1 && s1.pullCount >= 1);

  const res1 = await handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'bpVid1' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    env.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'bpVid1' } }) }]
  );
  // Release gate so upstream can emit chunks immediately IF pulled
  s1.releaseGate();
  await wait(35);
  // Producer must suspend after at most chunk 2 (already-in-flight read) instead of reading all 15 chunks!
  assert.ok(s1.pullCount <= 3, `Expected backpressure to cap upstream pulls <= 3, got ${s1.pullCount}`);

  const reader1 = res1.body.getReader();
  const out = [];
  while (true) {
    const { value, done } = await reader1.read();
    if (done) break;
    out.push(dec.decode(value));
  }
  const expected = Array.from({ length: 15 }, (_, i) => `[chunk:${i + 1}]`).join('');
  assert.equal(out.join(''), expected);

  // (b) cancel() while producer is suspended on pullResolve cancels upstream cleanly
  env.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=bpVid2') } });
  await wait(85);
  const s2 = activeStream;
  const res2 = await handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'bpVid2' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    env.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'bpVid2' } }) }]
  );
  s2.releaseGate();
  await wait(25);
  assert.ok(s2.pullCount <= 3, `Expected suspended producer <= 3 pulls before cancel, got ${s2.pullCount}`);
  await res2.body.cancel();
  await wait(20);
  assert.equal(s2.cancelled, true);

  // (c) AbortSignal while producer is suspended wakes waiter, errors reader, and cancels upstream cleanly
  env.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=bpVid3') } });
  await wait(85);
  const s3 = activeStream;
  const ac = new AbortController();
  const res3 = await handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', signal: ac.signal, body: JSON.stringify({ playerRequest: { videoId: 'bpVid3' } }) },
    '/youtubei/v1/get_watch',
    baseFetch,
    env.win,
    ['/youtubei/v1/get_watch', { method: 'POST', signal: ac.signal, body: JSON.stringify({ playerRequest: { videoId: 'bpVid3' } }) }]
  );
  s3.releaseGate();
  await wait(25);
  assert.ok(s3.pullCount <= 3, `Expected suspended producer <= 3 pulls before abort, got ${s3.pullCount}`);
  const reader3 = res3.body.getReader();
  ac.abort(new DOMException('Cancelled during backpressure', 'AbortError'));
  await assert.rejects(reader3.read(), { name: 'AbortError' });
  await wait(20);
  assert.equal(s3.cancelled, true);

  // (d) Verify producer loop actually wakes up from pullResolve (not merely cancelled externally)
  let readerCancelInvocations = 0;
  let gate4Resolve = null;
  const gate4 = new Promise((r) => { gate4Resolve = r; });
  let read4Count = 0;
  const mockReader4 = {
    async read() {
      read4Count += 1;
      if (read4Count === 2) await gate4;
      return { value: enc.encode(`[r:${read4Count}]`), done: false };
    },
    cancel() {
      readerCancelInvocations += 1;
      gate4Resolve?.();
      return Promise.resolve();
    },
  };
  const fakeStreamRes = Object.create(Response.prototype);
  Object.defineProperties(fakeStreamRes, {
    status: { value: 200 },
    statusText: { value: 'OK' },
    headers: { value: new Headers({ 'Content-Type': 'application/json' }) },
    body: { value: { getReader: () => mockReader4 } },
  });
  const env4 = makeMockEnv('https://www.youtube.com/watch?v=curr');
  const fetch4 = () => Promise.resolve(fakeStreamRes);
  env4.win.fetch = fetch4;
  const h4 = installWatchTurbo({
    win: env4.win,
    doc: env4.doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
  });
  env4.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=bpWake4') } });
  await wait(85);
  const res4 = await h4.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'bpWake4' } }) },
    '/youtubei/v1/get_watch',
    fetch4,
    env4.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'bpWake4' } }) }]
  );
  gate4Resolve();
  await wait(25);
  assert.equal(read4Count, 2); // suspended on pullResolve right after chunk 2
  await res4.body.cancel();
  await wait(20);
  // Once from cancel() directly AND once from the resumed producer loop after pullResolve fired
  assert.equal(readerCancelInvocations, 2);
});

test('v9.6 review regressions: relative URLs, metaUrl ?lc=, bare ?lc, TTL extension, target=_blank, non-streaming scan/cache caps, stale pointer anchor, yt-page-data-updated, and stream fallback/error', async () => {
  const makeResp = (tok) => ({
    contents: {
      twoColumnWatchNextResults: {
        results: {
          results: {
            contents: [
              {
                itemSectionRenderer: {
                  sectionIdentifier: 'comment-item-section',
                  contents: [
                    {
                      continuationItemRenderer: {
                        continuationEndpoint: { continuationCommand: { token: tok } },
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
  });

  // 1. Relative pointerdown ?lc= preserved across URL-less yt-navigate-start & TTL extended to 15s
  const origNow = Date.now;
  let fakeNow = 5_000_000;
  Date.now = () => fakeNow;
  try {
    const env = makeMockEnv('https://www.youtube.com/watch?v=vidA');
    let mode = 'cache';
    const bf = () =>
      Promise.resolve(new Response(mode === 'cache' ? '{"cached":1}' : '{"live":1}', { status: 200 }));
    env.win.fetch = bf;
    const h = installWatchTurbo({
      win: env.win,
      doc: env.doc,
      config: { ...DEFAULT_CONFIG },
      stats: createStats(),
      natives: { setTimeout: (f) => { f(); return 1; }, clearTimeout() {} },
    });
    env.emitDoc('pointerover', {
      target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=vidRel') },
    });
    await wait(15);
    mode = 'live';
    env.emitDoc('pointerdown', {
      button: 0,
      target: { closest: () => makeAnchor('/watch?v=vidRel&lc=UgxREL') },
    });
    fakeNow += 100;
    env.emitWin('yt-navigate-start', {
      detail: { url: '', endpoint: { watchEndpoint: { videoId: 'vidRel' } } },
    });
    fakeNow += 3_000; // past 2500ms pointerdown TTL, inside 15000ms nav TTL
    const r1 = await h.handleFetch(
      '/youtubei/v1/get_watch',
      { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidRel' } }) },
      '/youtubei/v1/get_watch',
      bf,
      env.win,
      ['/youtubei/v1/get_watch', {}]
    );
    assert.equal(await r1.text(), '{"live":1}');

    // 2. commandMetadata.webCommandMetadata.url ?lc= wins even when destUrl omits lc=
    env.emitWin('yt-navigate-start', {
      detail: {
        url: '/watch?v=vidRel',
        endpoint: {
          watchEndpoint: { videoId: 'vidRel' },
          commandMetadata: { webCommandMetadata: { url: '/watch?v=vidRel&lc=UgxMETA' } },
        },
      },
    });
    const r2 = await h.handleFetch(
      '/youtubei/v1/get_watch',
      { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidRel' } }) },
      '/youtubei/v1/get_watch',
      bf,
      env.win,
      ['/youtubei/v1/get_watch', {}]
    );
    assert.equal(await r2.text(), '{"live":1}');

    // 3. Bare ?lc parameter (without =) and percent-encoded %6Cc= are both detected
    env.emitWin('yt-navigate-start', {
      detail: { url: '/watch?v=vidRel&lc', endpoint: { watchEndpoint: { videoId: 'vidRel' } } },
    });
    const r3 = await h.handleFetch(
      '/youtubei/v1/get_watch',
      { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidRel' } }) },
      '/youtubei/v1/get_watch',
      bf,
      env.win,
      ['/youtubei/v1/get_watch', {}]
    );
    assert.equal(await r3.text(), '{"live":1}');

    env.emitWin('yt-navigate-start', {
      detail: { url: '/watch?v=vidRel&%6Cc=1', endpoint: { watchEndpoint: { videoId: 'vidRel' } } },
    });
    const r3b = await h.handleFetch(
      '/youtubei/v1/get_watch',
      { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidRel' } }) },
      '/youtubei/v1/get_watch',
      bf,
      env.win,
      ['/youtubei/v1/get_watch', {}]
    );
    assert.equal(await r3b.text(), '{"live":1}');

    // 4. target="_blank" ?lc= pointerdown does not pollute current-tab pendingNav
    env.emitWin('yt-navigate-finish', {});
    const blankAnchor = makeAnchor('https://www.youtube.com/watch?v=vidRel&lc=UgxBLANK');
    blankAnchor.target = '_blank';
    env.emitDoc('pointerdown', { button: 0, target: { closest: () => blankAnchor } });
    const r4 = await h.handleFetch(
      '/youtubei/v1/get_watch',
      { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidRel' } }) },
      '/youtubei/v1/get_watch',
      bf,
      env.win,
      ['/youtubei/v1/get_watch', {}]
    );
    assert.equal(await r4.text(), '{"cached":1}');
  } finally {
    Date.now = origNow;
  }

  // 5. Relative yt-navigate-start without endpoint.watchEndpoint blocks old stream's comments
  {
    const env = makeMockEnv('https://www.youtube.com/watch?v=vidA');
    let sc;
    const nextCalls = [];
    const bf = (u, i) => {
      if (String(u).includes('/next')) {
        nextCalls.push(i?.body || '');
        return Promise.resolve(new Response('{}', { status: 200 }));
      }
      return Promise.resolve(
        new Response(new ReadableStream({ start(c) { sc = c; c.enqueue(enc.encode('[')); } }), { status: 200 })
      );
    };
    env.win.fetch = bf;
    const h = installWatchTurbo({
      win: env.win,
      doc: env.doc,
      config: { ...DEFAULT_CONFIG },
      stats: createStats(),
      natives: { setTimeout: (f) => { f(); return 1; }, clearTimeout() {} },
    });
    env.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=vidOld') } });
    await wait(15);
    const res = await h.handleFetch(
      '/youtubei/v1/get_watch',
      { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidOld' } }) },
      '/youtubei/v1/get_watch',
      bf,
      env.win,
      ['/youtubei/v1/get_watch', {}]
    );
    env.emitWin('yt-navigate-start', { detail: { url: '/watch?v=vidNew' } });
    sc.enqueue(enc.encode(`${dec.decode(makeCommentChunk('TOK_OLD_STREAM'))}]`));
    sc.close();
    await res.text();
    await wait(15);
    assert.equal(nextCalls.length, 0);
  }

  // 6. handleWatchPageData parses relative pageUrl pre-pushState even while previous ?lc= video is still playing
  {
    const env = makeMockEnv('https://www.youtube.com/watch?v=vidOld&lc=UgxOLD');
    env.doc.querySelector = () => ({ readyState: 4, paused: false });
    const nextCalls = [];
    env.win.fetch = (u, i) => {
      nextCalls.push(i?.body || '');
      return Promise.resolve(new Response('{}', { status: 200 }));
    };
    installWatchTurbo({
      win: env.win,
      doc: env.doc,
      config: { ...DEFAULT_CONFIG },
      stats: createStats(),
      natives: {
        setTimeout: (f) => { f(); return 1; },
        clearTimeout() {},
        requestIdleCallback: (f) => { f(); return 1; },
      },
    });
    env.emitWin('yt-page-data-fetched', {
      detail: { pageData: { url: '/watch?v=vidNew', response: makeResp('TOK_REL_PD') } },
    });
    assert.equal(nextCalls.length, 0); // deferred while win.location is still vidOld
    env.setUrl('https://www.youtube.com/watch?v=vidNew');
    env.emitDoc('playing', { target: { tagName: 'VIDEO', closest: () => null } });
    assert.equal(nextCalls.length, 1);
    assert.ok(nextCalls[0].includes('TOK_REL_PD'));
  }

  // 7. Non-streaming prefetchGetWatch arrayBuffer fallback caps scan at 4 MiB and skips caching >8 MiB
  {
    const env = makeMockEnv('https://www.youtube.com/watch?v=curr');
    const nextCalls = [];
    const big9 = new Uint8Array(9 * 1024 * 1024);
    big9.fill(0x20);
    big9.set(makeCommentChunk('TOK_AB_PAST_4M'), 5 * 1024 * 1024);
    const big6 = new Uint8Array(6 * 1024 * 1024);
    big6.fill(0x20);
    big6.set(makeCommentChunk('TOK_AB_6M_PAST_4M'), 5 * 1024 * 1024);
    let nextBuf = big9;
    const bf = (u, i) => {
      if (String(u).includes('/next')) {
        nextCalls.push(i?.body || '');
        return Promise.resolve(new Response('{}', { status: 200 }));
      }
      const b = nextBuf;
      return Promise.resolve({
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'Content-Type': 'application/json' }),
        arrayBuffer: () => Promise.resolve(b.buffer),
      });
    };
    env.win.fetch = bf;
    const stats = createStats();
    const h = installWatchTurbo({
      win: env.win,
      doc: env.doc,
      config: { ...DEFAULT_CONFIG },
      stats,
      natives: { setTimeout: (f) => { f(); return 1; }, clearTimeout() {} },
    });
    env.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=vidAB9') } });
    await wait(35);
    assert.equal(stats.getWatchPrefetched, 0);

    nextBuf = big6;
    env.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=vidAB6') } });
    await wait(35);
    assert.equal(stats.getWatchPrefetched, 1);
    await h.handleFetch(
      '/youtubei/v1/get_watch',
      { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidAB6' } }) },
      '/youtubei/v1/get_watch',
      bf,
      env.win,
      ['/youtubei/v1/get_watch', {}]
    );
    await wait(15);
    assert.equal(nextCalls.length, 0); // token past 4 MiB was not scanned
  }

  // 8. tapGetWatchClone cancels immediately without reading when TextDecoder is unavailable
  {
    const env = makeMockEnv('https://www.youtube.com/watch?v=curr');
    const origTD = globalThis.TextDecoder;
    let resolveFetch;
    let reads = 0;
    let cancelled = false;
    const bf = () => new Promise((r) => { resolveFetch = r; });
    env.win.fetch = bf;
    env.win.TextDecoder = undefined;
    globalThis.TextDecoder = undefined;
    try {
      const h = installWatchTurbo({
        win: env.win,
        doc: env.doc,
        config: { ...DEFAULT_CONFIG },
        stats: createStats(),
        natives: { setTimeout: (f) => { f(); return 1; }, clearTimeout() {} },
        onPreconnectOrigin: () => {},
      });
      env.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=vidNoTD') } });
      const cp = h.handleFetch(
        '/youtubei/v1/get_watch',
        { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidNoTD' } }) },
        '/youtubei/v1/get_watch',
        bf,
        env.win,
        ['/youtubei/v1/get_watch', {}]
      );
      resolveFetch({
        status: 200,
        clone() {
          return {
            body: {
              getReader: () => ({
                read: () => { reads += 1; return new Promise(() => {}); },
                cancel: () => { cancelled = true; return Promise.resolve(); },
              }),
            },
          };
        },
      });
      await cp;
      await wait(15);
      assert.equal(reads, 0);
      assert.equal(cancelled, true);
    } finally {
      globalThis.TextDecoder = origTD;
    }
  }

  // 9. Expired hover guard updates anchor on sub-pixel pointermove & yt-page-data-updated arms guard
  {
    const origNow2 = Date.now;
    let t = 20_000;
    Date.now = () => t;
    try {
      const env = makeMockEnv('https://www.youtube.com/');
      const prefetched = [];
      env.win.fetch = (u, i) => {
        prefetched.push(JSON.parse(i.body).playerRequest.videoId);
        return Promise.resolve(new Response('{}', { status: 200 }));
      };
      installWatchTurbo({
        win: env.win,
        doc: env.doc,
        config: { ...DEFAULT_CONFIG },
        stats: createStats(),
        natives: { setTimeout: (f) => { f(); return 1; }, clearTimeout() {} },
      });
      env.emitDoc('pointermove', { isTrusted: true, pointerType: 'mouse', clientX: 100.0, clientY: 100 });
      env.emitDoc('scroll', {});
      t += 1_000; // expired
      env.emitDoc('pointermove', { isTrusted: true, pointerType: 'mouse', clientX: 100.6, clientY: 100 });
      t += 100;
      env.emitDoc('scroll', {});
      t += 10;
      env.emitDoc('pointerover', {
        isTrusted: true,
        pointerType: 'mouse',
        clientX: 101.0,
        clientY: 100,
        target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=vidJitter') },
      });
      assert.deepEqual(prefetched, []);

      t += 1_000;
      env.emitDoc('pointermove', { isTrusted: true, pointerType: 'mouse', clientX: 250, clientY: 250 });
      env.emitWin('yt-page-data-updated', { detail: { pageType: 'watch' } });
      env.emitDoc('pointerover', {
        isTrusted: true,
        pointerType: 'mouse',
        clientX: 250,
        clientY: 250,
        target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=vidPreFinish') },
      });
      assert.deepEqual(prefetched, []);
    } finally {
      Date.now = origNow2;
    }
  }

  // 10. Upstream error while suspended surfaces after buffered chunks with zero unhandledRejection, and missing Response cancels reader
  {
    const unhandled = [];
    const onUnh = (e) => unhandled.push(e);
    process.on('unhandledRejection', onUnh);
    try {
      const env = makeMockEnv('https://www.youtube.com/watch?v=curr');
      let upCtrl;
      const upStream = new ReadableStream({
        start(c) {
          upCtrl = c;
          c.enqueue(enc.encode('A'));
          c.enqueue(enc.encode('B'));
        },
      });
      const bf = () => Promise.resolve(new Response(upStream, { status: 200 }));
      env.win.fetch = bf;
      const h = installWatchTurbo({
        win: env.win,
        doc: env.doc,
        config: { ...DEFAULT_CONFIG },
        stats: createStats(),
        natives: { setTimeout: (f) => { f(); return 1; }, clearTimeout() {} },
      });
      env.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=vidErr') } });
      await wait(15);
      const res = await h.handleFetch(
        '/youtubei/v1/get_watch',
        { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidErr' } }) },
        '/youtubei/v1/get_watch',
        bf,
        env.win,
        ['/youtubei/v1/get_watch', {}]
      );
      upCtrl.enqueue(enc.encode('C'));
      await wait(15);
      upCtrl.error(new TypeError('upstream reset'));
      await wait(20);
      const reader = res.body.getReader();
      const got = [];
      let errMsg = null;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          got.push(dec.decode(value));
        }
      } catch (e) {
        errMsg = e?.message;
      }
      await wait(15);
      assert.equal(got.join(''), 'ABC');
      assert.equal(errMsg, 'upstream reset');
      assert.equal(unhandled.length, 0);
    } finally {
      process.off('unhandledRejection', onUnh);
    }

    const envF = makeMockEnv('https://www.youtube.com/watch?v=curr');
    let readerCancelled = false;
    const fakeRes = Object.create(Response.prototype);
    Object.defineProperties(fakeRes, {
      status: { value: 200 },
      statusText: { value: 'OK' },
      headers: { value: new Headers() },
      body: {
        value: {
          getReader: () => ({
            read: () => new Promise(() => {}),
            cancel: () => { readerCancelled = true; return Promise.resolve(); },
          }),
        },
      },
    });
    let fallbackMode = false;
    const bf2 = () => Promise.resolve(fallbackMode ? new Response('{"fb":1}', { status: 200 }) : fakeRes);
    envF.win.fetch = bf2;
    const statsF = createStats();
    const hF = installWatchTurbo({
      win: envF.win,
      doc: envF.doc,
      config: { ...DEFAULT_CONFIG },
      stats: statsF,
      natives: { setTimeout: (f) => { f(); return 1; }, clearTimeout() {} },
    });
    envF.emitDoc('pointerover', { target: { closest: () => makeAnchor('https://www.youtube.com/watch?v=vidFb') } });
    await wait(15);
    fallbackMode = true;
    envF.win.Response = undefined;
    const rF = await hF.handleFetch(
      '/youtubei/v1/get_watch',
      { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'vidFb' } }) },
      '/youtubei/v1/get_watch',
      bf2,
      envF.win,
      ['/youtubei/v1/get_watch', {}]
    );
    assert.equal(await rF.text(), '{"fb":1}');
    assert.equal(readerCancelled, true);
    assert.equal(statsF.getWatchHits, 0);
  }
});
