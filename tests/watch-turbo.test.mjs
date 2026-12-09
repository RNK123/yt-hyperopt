import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import {
  extractWatchTarget,
  extractBrowseTarget,
  extractBrowseTargetFromInteractive,
  extractGooglevideoOrigin,
  extractCommentsContinuation,
  extractPrewarmImageUrls,
  installWatchTurbo,
} from '../src/core/watch-turbo.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

test('watch-turbo pure extractors parse watch targets, comments continuation, and prewarm images', () => {
  assert.deepEqual(extractWatchTarget('https://www.youtube.com/watch?v=abc123&list=PL99&index=4'), {
    videoId: 'abc123',
    playlistId: 'PL99',
    playlistIndex: 4,
    startTimeSecs: null,
  });
  assert.deepEqual(extractWatchTarget('https://www.youtube.com/watch?v=abc123&t=1m30s'), {
    videoId: 'abc123',
    playlistId: null,
    playlistIndex: null,
    startTimeSecs: 90,
  });
  assert.equal(extractWatchTarget('https://www.youtube.com/shorts/xyz'), null);
  assert.equal(extractWatchTarget('https://www.youtube.com/watch?v=abc123&lc=Ugz123'), null);
  assert.equal(extractWatchTarget('https://evil.com/watch?v=abc123'), null);

  const sampleNext = JSON.stringify({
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
                        continuationEndpoint: {
                          continuationCommand: { token: 'COM_TOKEN_XYZ' },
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
    extra: [
      'https://yt3.ggpht.com/avatar1=s88\u0026c=1',
      'https://i.ytimg.com/vi/v1/hqdefault.jpg',
      'https://i.ytimg.com/vi/v2/hqdefault.jpg',
    ],
  });

  assert.equal(extractCommentsContinuation(sampleNext), 'COM_TOKEN_XYZ');
  assert.deepEqual(extractPrewarmImageUrls(sampleNext, 6), [
    'https://yt3.ggpht.com/avatar1=s88&c=1',
    'https://i.ytimg.com/vi/v1/hqdefault.jpg',
    'https://i.ytimg.com/vi/v2/hqdefault.jpg',
  ]);

  // Real YouTube 2026 JSON order: continuationCommand.token BEFORE sectionIdentifier + \u0026rs= signature
  const realOrderJson =
    '{"continuationCommand":{"token":"REAL_2026_TOK","request":"CONTINUATION_REQUEST_TYPE_WATCH_NEXT"}}' +
    ',"sectionIdentifier":"comment-item-section","targetId":"comments-section"' +
    ',"url":"https://i.ytimg.com/vi/abc/hqdefault.jpg?sqp=-oaymwEb\\u0026rs=AOn4CLDRDsSEKZn"';
  assert.equal(extractCommentsContinuation(realOrderJson), 'REAL_2026_TOK');
  assert.deepEqual(extractPrewarmImageUrls(realOrderJson, 6), [
    'https://i.ytimg.com/vi/abc/hqdefault.jpg?sqp=-oaymwEb&rs=AOn4CLDRDsSEKZn',
  ]);
});

function makeHarness({ streaming, config = {}, onPreconnectOrigin = null }) {
  const docListeners = new Map();
  const winListeners = new Map();
  const networkCalls = [];
  const hints = [];

  class MockResponse {
    constructor(body, init = {}) {
      this._body = body;
      this.status = init.status ?? 200;
      this.statusText = init.statusText ?? 'OK';
      this.headers = { get: () => 'application/json' };
      this.textCalls = 0;
    }
    clone() { return new MockResponse(this._body, { status: this.status }); }
    async text() {
      this.textCalls += 1;
      if (this._body instanceof Uint8Array) return new TextDecoder().decode(this._body);
      return this._body;
    }
    async arrayBuffer() {
      if (this._body instanceof Uint8Array) {
        return this._body.buffer.slice(this._body.byteOffset, this._body.byteOffset + this._body.byteLength);
      }
      const enc = new TextEncoder().encode(String(this._body));
      return enc.buffer;
    }
  }

  const nextPayload = JSON.stringify({
    contents: { sectionIdentifier: 'comment-item-section', continuationCommand: { token: 'TOK_99' } },
    thumb: 'https://i.ytimg.com/vi/side1/hqdefault.jpg',
  });

  const expFlags = { web_streaming_watch: streaming };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=curr', origin: 'https://www.youtube.com', pathname: '/watch' },
    ytcfg: { data_: { LOGGED_IN: true, INNERTUBE_CONTEXT: { client: { clientName: 'WEB' } }, EXPERIMENT_FLAGS: expFlags } },
    Response: MockResponse,
    TextDecoder: globalThis.TextDecoder,
    addEventListener: (t, fn) => winListeners.set(t, fn),
  };
  const baseFetch = (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    const body = init?.body || '';
    networkCalls.push({ url, body });
    if (body.includes('TOK_99')) return Promise.resolve(new MockResponse(JSON.stringify({ comments: ['c1'] })));
    return Promise.resolve(new MockResponse(nextPayload));
  };
  win.fetch = baseFetch;

  const doc = { addEventListener: (t, fn) => docListeners.set(t, fn) };
  const natives = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    requestIdleCallback: () => 1,
    cancelIdleCallback: () => {},
  };
  const stats = createStats();
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, ...config },
    stats,
    natives,
    onWatchTargetHint: (vid) => hints.push(vid),
    onPreconnectOrigin,
  };
  const handle = installWatchTurbo(ctx);

  return { win, winListeners, doc, docListeners, networkCalls, hints, stats, expFlags, handle, baseFetch, nextPayload, MockResponse };
}

const anchorFor = (vid) => ({ href: `https://www.youtube.com/watch?v=${vid}`, target: '', hasAttribute: () => false });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('watch-turbo (streaming /get_watch mode) prefetches /get_watch on hover, serves 0ms hit on opaque body, and passes misses synchronously', async () => {
  const h = makeHarness({ streaming: true });

  // Passive auth capture
  await h.win.fetch('https://www.youtube.com/youtubei/v1/browse', {
    method: 'POST',
    headers: { Authorization: 'SAPISIDHASH xyz' },
    body: '{}',
  });
  const callsAfterAuth = h.networkCalls.length;

  // Hover >= 65ms: prefetches /get_watch (NOT /next), no SponsorBlock hint
  h.docListeners.get('touchstart')({ touches: [{}], target: { closest: () => anchorFor('hoverVid') } });
  await wait(120);
  assert.equal(h.networkCalls.length, callsAfterAuth + 1);
  assert.ok(h.networkCalls[callsAfterAuth].url.includes('/youtubei/v1/get_watch'));
  assert.equal(h.stats.watchNextPrefetched, 0);
  assert.equal(h.hints.length, 0);

  // Click: streaming stays ON, SponsorBlock hinted once
  h.docListeners.get('pointerdown')({ target: { closest: () => anchorFor('hoverVid') } });
  await wait(20);
  assert.equal(h.expFlags.web_streaming_watch, true);
  assert.deepEqual(h.hints, ['hoverVid']);

  // Right-click / modifier clicks do not hint
  h.docListeners.get('pointerdown')({ button: 2, target: { closest: () => anchorFor('other') } });
  assert.deepEqual(h.hints, ['hoverVid']);

  // /get_watch miss passes straight through synchronously (same Promise object as baseFetch result)
  h.winListeners.get('yt-navigate-start')({
    detail: { url: '/watch?v=missVid99', endpoint: { watchEndpoint: { videoId: 'missVid99' } } },
  });
  let directPromise = null;
  const missBody = JSON.stringify({ playerRequest: { videoId: 'missVid99' } });
  const res = h.handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: missBody },
    '/youtubei/v1/get_watch',
    (...args) => (directPromise = h.baseFetch(...args)),
    h.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: missBody }]
  );
  assert.ok(directPromise);
  assert.equal(res, directPromise);
});

test('watch-turbo (legacy /next mode) prefetches on touchstart, serves 0ms cache hit, and never blocks cache-miss', async () => {
  const h = makeHarness({ streaming: false, config: { warpCommentsPrefetch: true } });

  // Logged-in without auth captured -> no prefetch
  h.docListeners.get('pointerdown')({ target: { closest: () => anchorFor('nextVid') } });
  await wait(10);
  assert.equal(h.networkCalls.length, 0);

  await h.win.fetch('https://www.youtube.com/youtubei/v1/browse', {
    method: 'POST',
    headers: { Authorization: 'SAPISIDHASH xyz' },
    body: '{}',
  });

  h.docListeners.get('touchstart')({ touches: [{}], target: { closest: () => anchorFor('nextVid') } });
  await wait(120);
  assert.equal(h.stats.watchNextPrefetched, 1);

  h.docListeners.get('pointerdown')({ target: { closest: () => anchorFor('nextVid') } });
  await wait(20);
  assert.equal(h.stats.commentsPrefetched, 1);

  const beforeCalls = h.networkCalls.length;
  const res = await h.win.fetch('https://www.youtube.com/youtubei/v1/next', {
    method: 'POST',
    body: JSON.stringify({
      videoId: 'nextVid',
      params: 'wAEBuAUB',
      playlistIndex: 0,
      context: { client: { clientName: 'WEB' } },
    }),
  });
  assert.equal(h.networkCalls.length, beforeCalls);
  assert.equal(h.stats.watchNextHits, 1);
  assert.equal(await res.text(), h.nextPayload);

  const missRes = await h.win.fetch('https://www.youtube.com/youtubei/v1/next', {
    method: 'POST',
    body: JSON.stringify({ videoId: 'missVid', context: { client: { clientName: 'WEB' } } }),
  });
  assert.equal(missRes.textCalls, 0);
});

test('watch-turbo leaves setPriorityThreshold native, keeps DEFERRED_DETACH at prio 0, and accelerates /watch 1000ms comments', () => {
  const thresholdCalls = [];
  const jobCalls = [];
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=curr', origin: 'https://www.youtube.com', pathname: '/watch' },
    yt: {
      scheduler: {
        instance: {
          setPriorityThreshold(t) { thresholdCalls.push(t); },
          addJob(fn, prio, delay) { jobCalls.push({ fn, prio, delay }); return 1; },
        },
      },
    },
    addEventListener: () => {},
  };
  const doc = { addEventListener: () => {} };
  const natives = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  const stats = createStats();

  installWatchTurbo({ win, doc, config: { ...DEFAULT_CONFIG, warpHydrationBoost: true }, stats, natives });

  win.yt.scheduler.instance.setPriorityThreshold(4);
  assert.deepEqual(thresholdCalls, [4]);

  const fn = () => {};
  win.yt.scheduler.instance.addJob(fn, 0);
  win.yt.scheduler.instance.addJob(fn, 0, 1000);
  win.yt.scheduler.instance.addJob(fn, 0, 10000);
  win.location.pathname = '/';
  win.yt.scheduler.instance.addJob(fn, 0, 1000);

  assert.equal(jobCalls[0].prio, 0);
  assert.equal(jobCalls[1].prio, 3);
  assert.equal(jobCalls[1].delay, 30);
  assert.equal(jobCalls[2].prio, 0);
  assert.equal(jobCalls[2].delay, 10000);
  assert.equal(jobCalls[3].prio, 0);
  assert.equal(jobCalls[3].delay, 1000);
  assert.equal(stats.schedulerJobsPromoted, 1);
});

test('watch-turbo boosts requestIdleCallback only when boostIdleCallbacks is enabled', async () => {
  let nativeIdleCalls = 0;
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=curr', origin: 'https://www.youtube.com', pathname: '/watch' },
    addEventListener: () => {},
  };
  const doc = { addEventListener: () => {} };
  const natives = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    requestIdleCallback: () => { nativeIdleCalls += 1; return 1; },
    cancelIdleCallback: () => {},
  };
  const stats = createStats();

  installWatchTurbo({ win, doc, config: { ...DEFAULT_CONFIG, warpHydrationBoost: true, boostIdleCallbacks: true }, stats, natives });

  let boostedRan = false;
  win.requestIdleCallback(() => { boostedRan = true; });
  await wait(20);
  assert.equal(boostedRan, true);
  assert.equal(nativeIdleCalls, 0);
  assert.equal(stats.idleBoosted, 1);
});

test('watch-turbo v9 extractors parse browse targets and googlevideo origins', () => {
  assert.deepEqual(extractBrowseTarget('https://www.youtube.com/'), { browseId: 'FEwhat_to_watch' });
  assert.deepEqual(extractBrowseTarget('https://www.youtube.com/feed/subscriptions'), { browseId: 'FEsubscriptions' });
  assert.deepEqual(extractBrowseTarget('https://www.youtube.com/playlist?list=PL42'), { browseId: 'VLPL42' });
  assert.deepEqual(extractBrowseTarget('https://www.youtube.com/channel/UCabc123_-'), { browseId: 'UCabc123_-' });
  assert.equal(extractBrowseTarget('https://www.youtube.com/watch?v=abc123'), null);
  assert.equal(extractBrowseTarget('https://evil.com/feed/subscriptions'), null);

  assert.equal(
    extractGooglevideoOrigin('{"url":"https:\\/\\/rr2---sn-4g5e6nsz.googlevideo.com\\/videoplayback"}'),
    'https://rr2---sn-4g5e6nsz.googlevideo.com'
  );
  assert.equal(extractGooglevideoOrigin('no origin here'), null);
});

test('watch-turbo v9 /get_watch 0ms cache hit on opaque body + googlevideo preconnect + one-shot eviction', async () => {
  const h = makeHarness({
    streaming: true,
    config: { warpCommentsPrefetch: true },
    onPreconnectOrigin: () => {},
  });

  await h.win.fetch('/youtubei/v1/browse', { method: 'POST', headers: { Authorization: 'SAPISIDHASH xyz' }, body: '{}' });
  const callsAfterAuth = h.networkCalls.length;

  h.docListeners.get('touchstart')({ touches: [{}], target: { closest: () => anchorFor('gwVid01') } });
  await wait(120);
  assert.equal(h.networkCalls.length, callsAfterAuth + 1);
  assert.equal(h.stats.getWatchPrefetched, 1);

  // Opaque (gzipped) Uint8Array body resolved via yt-navigate-start
  h.winListeners.get('yt-navigate-start')({
    detail: { url: '/watch?v=gwVid01', endpoint: { watchEndpoint: { videoId: 'gwVid01' } } },
  });
  const hitRes = await h.handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: new Uint8Array([31, 139, 8, 0]) },
    '/youtubei/v1/get_watch',
    h.baseFetch,
    h.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: new Uint8Array([31, 139, 8, 0]) }]
  );
  assert.equal(h.stats.getWatchHits, 1);
  assert.equal(h.networkCalls.length, callsAfterAuth + 2);
  assert.equal(hitRes.status, 200);

  // One-shot eviction (note: TOK_99 comments prefetch also fired on hit, so +2 calls total)
  const callsBeforeMiss = h.networkCalls.length;
  await h.handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: new Uint8Array([31, 139, 8, 0]) },
    '/youtubei/v1/get_watch',
    h.baseFetch,
    h.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: new Uint8Array([31, 139, 8, 0]) }]
  );
  assert.equal(h.networkCalls.length, callsBeforeMiss + 1);
});

test('watch-turbo v9 /browse prefetch, 0ms hit, and continuation bypass', async () => {
  const h = makeHarness({ streaming: true });
  await h.win.fetch('/youtubei/v1/next', { method: 'POST', headers: { Authorization: 'SAPISIDHASH xyz' }, body: '{}' });
  const callsAfterAuth = h.networkCalls.length;

  const subsAnchor = { href: 'https://www.youtube.com/feed/subscriptions', target: '', hasAttribute: () => false };
  h.docListeners.get('touchstart')({ touches: [{}], target: { closest: () => subsAnchor } });
  await wait(120);
  assert.equal(h.stats.browsePrefetched, 1);
  assert.equal(h.networkCalls.length, callsAfterAuth + 1);

  const hit = await h.handle.handleFetch(
    '/youtubei/v1/browse',
    { method: 'POST', body: JSON.stringify({ browseId: 'FEsubscriptions' }) },
    '/youtubei/v1/browse',
    h.baseFetch,
    h.win,
    ['/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FEsubscriptions' }) }]
  );
  assert.equal(h.stats.browseHits, 1);
  assert.equal(hit.status, 200);
  assert.equal(h.networkCalls.length, callsAfterAuth + 1);

  // Continuation browse requests must bypass cache
  await h.handle.handleFetch(
    '/youtubei/v1/browse',
    { method: 'POST', body: JSON.stringify({ browseId: 'FEsubscriptions', continuation: 'CONT_1' }) },
    '/youtubei/v1/browse',
    h.baseFetch,
    h.win,
    ['/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'FEsubscriptions', continuation: 'CONT_1' }) }]
  );
  assert.equal(h.networkCalls.length, callsAfterAuth + 2);
});

test('watch-turbo v9 FastClick navigates on mouse pointerdown, suppresses duplicate click, and guards touch/buttons', () => {
  const h = makeHarness({ streaming: true, config: { fastPointerNavigation: true } });
  let clicks = 0;
  const anchor = {
    href: 'https://www.youtube.com/watch?v=fcVid01',
    target: '',
    hasAttribute: () => false,
    click: () => { clicks += 1; },
  };

  const anchorTarget = { closest: (sel) => (sel === 'a[href]' ? anchor : null) };
  h.docListeners.get('pointerdown')({ target: anchorTarget, pointerType: 'touch', button: 0 });
  h.docListeners.get('pointerdown')({ target: anchorTarget, pointerType: 'mouse', button: 0, ctrlKey: true });
  const insideBtn = { closest: (sel) => (sel.includes('button') ? insideBtn : sel === 'a[href]' ? anchor : null) };
  h.docListeners.get('pointerdown')({ target: insideBtn, pointerType: 'mouse', button: 0 });
  assert.equal(clicks, 0);

  h.docListeners.get('pointerdown')({ target: anchorTarget, pointerType: 'mouse', button: 0 });
  assert.equal(clicks, 1);
  assert.equal(h.stats.fastNavClicks, 1);

  let prevented = false;
  let stopped = false;
  h.docListeners.get('click')({
    target: anchorTarget,
    isTrusted: true,
    preventDefault: () => { prevented = true; },
    stopImmediatePropagation: () => { stopped = true; },
  });
  assert.equal(prevented, true);
  assert.equal(stopped, true);
});

test('watch-turbo handles gzipped Request bodies for /get_watch and /browse when activeNav is absent', async () => {
  const h = makeHarness({ streaming: true });
  await h.win.fetch('/youtubei/v1/next', { method: 'POST', headers: { Authorization: 'SAPISIDHASH xyz' }, body: '{}' });

  // Hover to warm /get_watch cache, without setting activeNavWatch via pointerdown
  h.docListeners.get('touchstart')({ touches: [{}], target: { closest: () => anchorFor('gzipVid01') } });
  await wait(120);
  assert.equal(h.stats.getWatchPrefetched, 1);

  const gzBody = gzipSync(Buffer.from(JSON.stringify({ playerRequest: { videoId: 'gzipVid01' } })));
  const reqWatch = new Request('https://www.youtube.com/youtubei/v1/get_watch', {
    method: 'POST',
    headers: { 'Content-Encoding': 'gzip' },
    body: gzBody,
  });
  const hitWatch = await h.handle.handleFetch(
    reqWatch,
    undefined,
    '/youtubei/v1/get_watch',
    h.baseFetch,
    h.win,
    [reqWatch]
  );
  assert.equal(h.stats.getWatchHits, 1);
  assert.equal(hitWatch.status, 200);
  assert.equal(h.networkCalls.filter((c) => c.url.includes('/get_watch')).length, 1);
});

test('watch-turbo FastClick ignores defaultPrevented and empty href', () => {
  const h = makeHarness({ streaming: true });
  let clicks = 0;
  const emptyAnchor = { href: '', target: '', hasAttribute: () => false, click: () => { clicks += 1; } };
  const validAnchor = { href: 'https://www.youtube.com/watch?v=fcVid02', target: '', hasAttribute: () => false, click: () => { clicks += 1; } };

  h.docListeners.get('pointerdown')({
    target: { closest: (sel) => (sel === 'a[href]' ? emptyAnchor : null) },
    pointerType: 'mouse',
    button: 0,
  });
  h.docListeners.get('pointerdown')({
    target: { closest: (sel) => (sel === 'a[href]' ? validAnchor : null) },
    pointerType: 'mouse',
    button: 0,
    defaultPrevented: true,
  });
  assert.equal(clicks, 0);
  assert.equal(h.stats.fastNavClicks, 0);
});

test('watch-turbo prefetches /shorts/<id> via reel_item_watch, serves 0ms hit, and bypasses reel_watch_sequence', async () => {
  const h = makeHarness({ streaming: true });
  await h.win.fetch('/youtubei/v1/next', { method: 'POST', headers: { Authorization: 'SAPISIDHASH xyz' }, body: '{}' });
  const callsAfterAuth = h.networkCalls.length;

  const shortsAnchor = { href: 'https://www.youtube.com/shorts/shortVid123', target: '', hasAttribute: () => false };
  h.docListeners.get('touchstart')({ touches: [{}], target: { closest: () => shortsAnchor } });
  await wait(120);
  assert.equal(h.stats.getWatchPrefetched, 1);
  assert.equal(h.networkCalls.length, callsAfterAuth + 2);
  assert.ok(h.networkCalls[callsAfterAuth].url.includes('/youtubei/v1/reel/reel_item_watch'));
  assert.ok(h.networkCalls[callsAfterAuth + 1].url.includes('/youtubei/v1/player'));

  const hit = await h.handle.handleFetch(
    '/youtubei/v1/reel/reel_item_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'shortVid123' }, disablePlayerResponse: true }) },
    '/youtubei/v1/reel/reel_item_watch',
    h.baseFetch,
    h.win,
    ['/youtubei/v1/reel/reel_item_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'shortVid123' }, disablePlayerResponse: true }) }]
  );
  assert.equal(h.stats.getWatchHits, 1);
  assert.equal(hit.status, 200);
  assert.equal(h.networkCalls.length, callsAfterAuth + 2);

  // /youtubei/v1/player was also prefetched in parallel
  assert.ok(h.networkCalls[callsAfterAuth + 1].url.includes('/youtubei/v1/player'));

  // reel_watch_sequence must always bypass cache
  await h.handle.handleFetch(
    '/youtubei/v1/reel/reel_watch_sequence',
    { method: 'POST', body: JSON.stringify({ sequenceParams: 'SEQ_1' }) },
    '/youtubei/v1/reel/reel_watch_sequence',
    h.baseFetch,
    h.win,
    ['/youtubei/v1/reel/reel_watch_sequence', { method: 'POST', body: JSON.stringify({ sequenceParams: 'SEQ_1' }) }]
  );
  assert.equal(h.networkCalls.length, callsAfterAuth + 3);
});

test('watch-turbo forwards captionParams in prefetchGetWatch from yt-player-caption-language-preferences', async () => {
  const h = makeHarness({ streaming: true });
  h.win.localStorage = {
    getItem: (k) =>
      k === 'yt-player-caption-language-preferences'
        ? JSON.stringify({ data: JSON.stringify(['ru', 'en']), expiration: Date.now() + 60_000 })
        : null,
  };
  await h.win.fetch('/youtubei/v1/next', { method: 'POST', headers: { Authorization: 'SAPISIDHASH xyz' }, body: '{}' });

  h.docListeners.get('touchstart')({ touches: [{}], target: { closest: () => anchorFor('capVid01') } });
  await wait(120);

  const gwCall = h.networkCalls.find((c) => c.url.includes('/youtubei/v1/get_watch'));
  assert.ok(gwCall);
  const parsed = JSON.parse(gwCall.body);
  assert.deepEqual(parsed.playerRequest.captionParams, { viewerSelectedCaptionLangs: ['ru', 'en'] });
});

test('watch-turbo /get_watch in-flight claim after headers returns unconsumed Response without duplicate fetch', async () => {
  const h = makeHarness({ streaming: true });
  await h.win.fetch('/youtubei/v1/next', { method: 'POST', headers: { Authorization: 'SAPISIDHASH xyz' }, body: '{}' });

  let resolveBody;
  let gwCalls = 0;
  h.win.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.includes('/youtubei/v1/get_watch')) {
      gwCalls += 1;
      const resp = {
        status: 200,
        statusText: 'OK',
        bodyUsed: false,
        headers: { get: () => 'application/json' },
        arrayBuffer() {
          this.bodyUsed = true;
          return new Promise((r) => {
            resolveBody = r;
          });
        },
      };
      return Promise.resolve(resp);
    }
    return h.baseFetch(input, init);
  };

  // Re-install with custom win.fetch
  const stats = createStats();
  const docListeners = new Map();
  const handle = installWatchTurbo({
    win: h.win,
    doc: { addEventListener: (t, fn) => docListeners.set(t, fn) },
    config: { ...DEFAULT_CONFIG },
    stats,
    natives: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
  });

  await h.win.fetch('/youtubei/v1/next', { method: 'POST', headers: { Authorization: 'SAPISIDHASH xyz' }, body: '{}' });
  docListeners.get('touchstart')({ touches: [{}], target: { closest: () => anchorFor('raceVid01') } });
  await wait(80);
  assert.equal(gwCalls, 1);

  // Claim while headers already arrived and arrayBuffer() is still pending
  const claimPromise = handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'raceVid01' } }) },
    '/youtubei/v1/get_watch',
    h.baseFetch,
    h.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'raceVid01' } }) }]
  );

  resolveBody(new TextEncoder().encode(JSON.stringify({ ok: true })).buffer);
  const res = await claimPromise;
  assert.equal(res.status, 200);
  assert.notEqual(res.bodyUsed, true);
  assert.equal(stats.getWatchHits, 1);
  assert.equal(gwCalls, 1);
  assert.equal(await res.text(), JSON.stringify({ ok: true }));
});

test('watch-turbo prefetchShorts sends auth/content-type headers, respects warpWatchPrefetch=false, and prioritizes init.body', async () => {
  const h = makeHarness({ streaming: true });
  const origFetch = h.win.fetch;
  const capturedHeaders = [];
  h.win.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.includes('/reel_item_watch')) capturedHeaders.push(init?.headers || {});
    return origFetch(input, init);
  };

  const stats = createStats();
  const docListeners = new Map();
  const cfg = { ...DEFAULT_CONFIG };
  const handle = installWatchTurbo({
    win: h.win,
    doc: { addEventListener: (t, fn) => docListeners.set(t, fn) },
    config: cfg,
    stats,
    natives: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
  });

  await h.win.fetch('/youtubei/v1/next', { method: 'POST', headers: { Authorization: 'SAPISIDHASH xyz' }, body: '{}' });

  // warpWatchPrefetch = false -> no prefetch
  cfg.warpWatchPrefetch = false;
  const anchorA = { href: 'https://www.youtube.com/shorts/shortVidAAA', target: '', hasAttribute: () => false };
  docListeners.get('touchstart')({ touches: [{}], target: { closest: () => anchorA } });
  await wait(90);
  assert.equal(capturedHeaders.length, 0);

  // warpWatchPrefetch = true -> prefetches with content-type: application/json
  cfg.warpWatchPrefetch = true;
  docListeners.get('pointerdown')({ target: { closest: () => anchorA }, pointerType: 'mouse', button: 0 });
  await wait(20);
  assert.equal(capturedHeaders.length, 1);
  assert.equal(capturedHeaders[0]['content-type'], 'application/json');

  // Request for shortVidBBB with explicit init.body must NOT hit shortVidAAA's activeNavShorts
  const callsBeforeB = h.networkCalls.length;
  await handle.handleFetch(
    '/youtubei/v1/reel/reel_item_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'shortVidBBB' } }) },
    '/youtubei/v1/reel/reel_item_watch',
    h.baseFetch,
    h.win,
    ['/youtubei/v1/reel/reel_item_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'shortVidBBB' } }) }]
  );
  assert.equal(h.networkCalls.length, callsBeforeB + 1);
  assert.equal(stats.getWatchHits, 0);
});

test('watch-turbo seek boost yields background prefetches during seeking/progress-bar/hotkeys and resumes on seeked', async () => {
  const h = makeHarness({ streaming: true });
  await h.win.fetch('/youtubei/v1/next', { method: 'POST', headers: { Authorization: 'SAPISIDHASH xyz' }, body: '{}' });
  const callsAfterAuth = h.networkCalls.length;

  const focusTarget = (vid) => ({ matches: (sel) => sel === ':focus-visible', closest: () => anchorFor(vid) });

  // 1. seeking event yields background focus prefetch
  h.docListeners.get('seeking')({});
  h.docListeners.get('focusin')({ target: focusTarget('seekYield01') });
  await wait(160);
  assert.equal(h.stats.getWatchPrefetched, 0);
  assert.equal(h.networkCalls.length, callsAfterAuth);

  // 2. seeked resumes prefetching
  h.docListeners.get('seeked')({});
  h.docListeners.get('focusin')({ target: focusTarget('seekYield02') });
  await wait(160);
  assert.equal(h.stats.getWatchPrefetched, 1);

  // 3. keydown inside INPUT does NOT trigger seek yield
  h.docListeners.get('keydown')({ code: 'ArrowRight', key: 'ArrowRight', target: { tagName: 'INPUT' } });
  h.docListeners.get('focusin')({ target: focusTarget('seekYield03') });
  await wait(160);
  assert.equal(h.stats.getWatchPrefetched, 2);

  // 4. keydown ArrowRight outside input yields prefetch
  h.docListeners.get('keydown')({ code: 'ArrowRight', key: 'ArrowRight', target: { tagName: 'BODY' } });
  h.docListeners.get('focusin')({ target: focusTarget('seekYield04') });
  await wait(160);
  assert.equal(h.stats.getWatchPrefetched, 2);
});

test('watch-turbo pruneExpiredCaches(true) bumps cache generations so in-flight prefetches do not re-populate hidden tab', async () => {
  const h = makeHarness({ streaming: true });
  await h.win.fetch('/youtubei/v1/next', { method: 'POST', headers: { Authorization: 'SAPISIDHASH xyz' }, body: '{}' });

  // Trigger a hover prefetch, then immediately hide tab before it resolves
  h.docListeners.get('touchstart')({ touches: [{}], target: { closest: () => anchorFor('hideTab01') } });
  await wait(75);
  h.handle.pruneExpiredCaches(true);
  await wait(60);

  // Subsequent /get_watch should miss cache because generation was bumped
  const callsBefore = h.networkCalls.length;
  await h.handle.handleFetch(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'hideTab01' } }) },
    '/youtubei/v1/get_watch',
    h.baseFetch,
    h.win,
    ['/youtubei/v1/get_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'hideTab01' } }) }]
  );
  assert.equal(h.stats.getWatchHits, 0);
  assert.equal(h.networkCalls.length, callsBefore + 1);
});

test('watch-turbo fullscreen boost yields background prefetches on KeyF, dblclick, and fullscreenchange', async () => {
  const h = makeHarness({ streaming: true });
  await h.win.fetch('/youtubei/v1/next', { method: 'POST', headers: { Authorization: 'SAPISIDHASH xyz' }, body: '{}' });

  const focusTarget = (vid) => ({ matches: (sel) => sel === ':focus-visible', closest: () => anchorFor(vid) });

  // 1. KeyF outside input yields background prefetch
  h.docListeners.get('keydown')({ code: 'KeyF', key: 'f', target: { tagName: 'BODY' } });
  h.docListeners.get('focusin')({ target: focusTarget('fsYield01') });
  await wait(160);
  assert.equal(h.stats.getWatchPrefetched, 0);

  // 2. dblclick on .html5-video-player (not chrome) yields background prefetch
  h.docListeners.get('fullscreenchange')({});
  h.docListeners.get('dblclick')({
    target: { closest: (sel) => (sel === '.html5-video-player' ? {} : null) },
  });
  h.docListeners.get('focusin')({ target: focusTarget('fsYield02') });
  await wait(160);
  assert.equal(h.stats.getWatchPrefetched, 0);
});

test('watch-turbo extractBrowseTargetFromInteractive handles yt-tab-shape and yt-chip-cloud-chip-renderer and serves 0ms hit', async () => {
  // 1. yt-tab-shape (onTap & endpoint) and aria-selected="true" skip
  const tab1 = {
    tagName: 'YT-TAB-SHAPE',
    getAttribute: () => null,
    data: { onTap: { innertubeCommand: { browseEndpoint: { browseId: 'UCabc', params: 'EgZ2aWRlb3M%3D' } } } },
    closest: (sel) => (sel.includes('yt-tab-shape') ? tab1 : null),
  };
  assert.deepEqual(extractBrowseTargetFromInteractive(tab1), { browseId: 'UCabc', params: 'EgZ2aWRlb3M%3D' });

  const tabSelected = {
    tagName: 'YT-TAB-SHAPE',
    getAttribute: (k) => (k === 'aria-selected' ? 'true' : null),
    data: { endpoint: { browseEndpoint: { browseId: 'UCabc', params: 'P1' } } },
    closest: (sel) => (sel.includes('yt-tab-shape') ? tabSelected : null),
  };
  assert.equal(extractBrowseTargetFromInteractive(tabSelected), null);

  // 2. yt-chip-cloud-chip-renderer with params, skips selected and parameterless "All" chip
  const chip1 = {
    tagName: 'YT-CHIP-CLOUD-CHIP-RENDERER',
    getAttribute: () => null,
    hasAttribute: () => false,
    data: { navigationEndpoint: { browseEndpoint: { browseId: 'FEwhat_to_watch', params: 'CHIP_1' } } },
    closest: (sel) => (sel.includes('yt-chip-cloud-chip-renderer') ? chip1 : null),
  };
  assert.deepEqual(extractBrowseTargetFromInteractive(chip1), { browseId: 'FEwhat_to_watch', params: 'CHIP_1' });

  const chipAll = {
    tagName: 'YT-CHIP-CLOUD-CHIP-RENDERER',
    getAttribute: () => null,
    hasAttribute: () => false,
    data: { navigationEndpoint: { browseEndpoint: { browseId: 'FEwhat_to_watch' } } },
    closest: (sel) => (sel.includes('yt-chip-cloud-chip-renderer') ? chipAll : null),
  };
  assert.equal(extractBrowseTargetFromInteractive(chipAll), null);

  // 3. Hovering yt-tab-shape prefetches /youtubei/v1/browse and serves 0ms hit
  const h = makeHarness({ streaming: true });
  await h.win.fetch('/youtubei/v1/next', { method: 'POST', headers: { Authorization: 'SAPISIDHASH xyz' }, body: '{}' });
  const callsAfterAuth = h.networkCalls.length;

  h.docListeners.get('pointerdown')({ isTrusted: true, pointerType: 'mouse', button: 0, target: tab1, clientX: 50, clientY: 50 });
  await wait(120);
  assert.equal(h.stats.browsePrefetched, 1);
  assert.equal(h.networkCalls.length, callsAfterAuth + 1);

  const hit = await h.handle.handleFetch(
    '/youtubei/v1/browse',
    { method: 'POST', body: JSON.stringify({ browseId: 'UCabc', params: 'EgZ2aWRlb3M%3D' }) },
    '/youtubei/v1/browse',
    h.baseFetch,
    h.win,
    ['/youtubei/v1/browse', { method: 'POST', body: JSON.stringify({ browseId: 'UCabc', params: 'EgZ2aWRlb3M%3D' }) }]
  );
  assert.equal(h.stats.browseHits, 1);
  assert.equal(hit.status, 200);
  assert.equal(h.networkCalls.length, callsAfterAuth + 1);
});

test('watch-turbo extractBrowseTargetFromInteractive falls back to ytd-browse twoColumnBrowseResultsRenderer.tabs for Wiz yt-tab-shape', () => {
  const makeTab = (title, hiddenHost, selectedTab) => {
    const browseHost = {
      hidden: hiddenHost,
      data: {
        contents: {
          twoColumnBrowseResultsRenderer: {
            tabs: [
              { tabRenderer: { title: 'Home', selected: true, endpoint: { browseEndpoint: { browseId: 'UCch', params: 'HOME' } } } },
              { tabRenderer: { title: 'Videos', selected: selectedTab, endpoint: { browseEndpoint: { browseId: 'UCch', params: 'VIDEOS' } } } },
            ],
          },
        },
      },
    };
    const tab = {
      tagName: 'YT-TAB-SHAPE',
      getAttribute: (k) => (k === 'tab-title' ? title : null),
      closest: (sel) => (sel === 'ytd-browse' ? browseHost : sel.includes('yt-tab-shape') ? tab : null),
    };
    return tab;
  };

  assert.deepEqual(extractBrowseTargetFromInteractive(makeTab('Videos', false, false)), {
    browseId: 'UCch',
    params: 'VIDEOS',
  });
  assert.equal(extractBrowseTargetFromInteractive(makeTab('Videos', false, true)), null);
  assert.equal(extractBrowseTargetFromInteractive(makeTab('Videos', true, false)), null);
});

test('watch-turbo Shorts fixes: skips FastClick on /shorts/ & Wiz links, matches disablePlayerResponse/params, and inspects opaque bodies before navS', async () => {
  const h = makeHarness({ streaming: true });
  await h.win.fetch('/youtubei/v1/next', { method: 'POST', headers: { Authorization: 'SAPISIDHASH xyz' }, body: '{}' });

  // 1. FastClick must NOT fire synthetic anchor.click() on /shorts/ links or Wiz attributed links
  let shortClicks = 0;
  const shortsAnchor = {
    href: 'https://www.youtube.com/shorts/shortFix001',
    target: '',
    hasAttribute: () => false,
    click: () => { shortClicks += 1; },
    data: { navigationEndpoint: { reelWatchEndpoint: { videoId: 'shortFix001', params: 'CA8wAToC' } } },
  };
  h.docListeners.get('pointerdown')({
    target: { closest: (sel) => (sel === 'a[href]' ? shortsAnchor : null) },
    pointerType: 'mouse',
    button: 0,
  });
  assert.equal(shortClicks, 0, 'FastClick must never trigger synthetic click on /shorts/ links');
  assert.equal(h.stats.fastNavClicks, 0);

  let attrClicks = 0;
  const attrWatchAnchor = {
    href: 'https://www.youtube.com/watch?v=attrVid0001',
    target: '',
    hasAttribute: () => false,
    click: () => { attrClicks += 1; },
  };
  h.docListeners.get('pointerdown')({
    target: {
      closest: (sel) =>
        sel.includes('.yt-core-attributed-string__link')
          ? attrWatchAnchor
          : sel === 'a[href]'
            ? attrWatchAnchor
            : null,
    },
    pointerType: 'mouse',
    button: 0,
  });
  assert.equal(attrClicks, 0, 'FastClick must skip .yt-core-attributed-string__link');

  await wait(30);
  const pfCall = h.networkCalls.find((c) => c.url.includes('reel_item_watch'));
  assert.ok(pfCall, 'pointerdown should still prefetch reel_item_watch');
  assert.equal(JSON.parse(pfCall.body).params, 'CA8wAToC');

  // 2. Omitted disablePlayerResponse (proto3 default=false) must NOT hit a disablePlayerResponse=true cache entry
  const callsBeforeOmitted = h.networkCalls.length;
  await h.handle.handleFetch(
    '/youtubei/v1/reel/reel_item_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'shortFix001' }, params: 'CA8wAToC' }) },
    '/youtubei/v1/reel/reel_item_watch',
    h.baseFetch,
    h.win,
    ['/youtubei/v1/reel/reel_item_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'shortFix001' }, params: 'CA8wAToC' }) }]
  );
  assert.equal(h.networkCalls.length, callsBeforeOmitted + 1, 'Omitted disablePlayerResponse must bypass meta-only cache');
  assert.equal(h.stats.getWatchHits, 0);

  // 3. Mismatched params or playerRequest.params must bypass cache
  const callsBeforeBadParams = h.networkCalls.length;
  await h.handle.handleFetch(
    '/youtubei/v1/reel/reel_item_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'shortFix001' }, params: 'DIFFERENT', disablePlayerResponse: true }) },
    '/youtubei/v1/reel/reel_item_watch',
    h.baseFetch,
    h.win,
    ['/youtubei/v1/reel/reel_item_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'shortFix001' }, params: 'DIFFERENT', disablePlayerResponse: true }) }]
  );
  assert.equal(h.networkCalls.length, callsBeforeBadParams + 1, 'Mismatched params must bypass cache');

  // 4. Opaque gzipped Request for ANOTHER Short (shortFix002) must NOT be hijacked by navS (shortFix001)
  const callsBeforeOpaqueOther = h.networkCalls.length;
  const gzOther = new Request('https://www.youtube.com/youtubei/v1/reel/reel_item_watch', {
    method: 'POST',
    headers: { 'Content-Encoding': 'gzip' },
    body: gzipSync(Buffer.from(JSON.stringify({ playerRequest: { videoId: 'shortFix002' }, disablePlayerResponse: true }))),
  });
  await h.handle.handleFetch(
    gzOther,
    undefined,
    '/youtubei/v1/reel/reel_item_watch',
    h.baseFetch,
    h.win,
    [gzOther]
  );
  assert.equal(h.networkCalls.length, callsBeforeOpaqueOther + 1, 'Opaque body for shortFix002 must bypass shortFix001 navS');
  assert.equal(h.stats.getWatchHits, 0);

  // 5. Exact match (videoId + params + disablePlayerResponse:true) serves 0ms hit
  const callsBeforeExact = h.networkCalls.length;
  const exactHit = await h.handle.handleFetch(
    '/youtubei/v1/reel/reel_item_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'shortFix001' }, params: 'CA8wAToC', disablePlayerResponse: true }) },
    '/youtubei/v1/reel/reel_item_watch',
    h.baseFetch,
    h.win,
    ['/youtubei/v1/reel/reel_item_watch', { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'shortFix001' }, params: 'CA8wAToC', disablePlayerResponse: true }) }]
  );
  assert.equal(exactHit.status, 200);
  assert.equal(h.stats.getWatchHits, 1);
  assert.equal(h.networkCalls.length, callsBeforeExact);
});
