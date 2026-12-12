import test from 'node:test';
import assert from 'node:assert/strict';
import {
  wt2FastPlainWatchTarget,
  wt2ReadJsonBool,
  wt2ReadJsonStr,
} from '../src/core/watch-turbo/constants.js';
import { extractWatchTarget } from '../src/core/watch-turbo/extractors.js';
import { createWatchTurboAuthContext } from '../src/core/watch-turbo/auth-context.js';
import { createIdleSchedulerBoost } from '../src/core/watch-turbo/idle-scheduler.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';

test('wt2ReadJsonStr and wt2ReadJsonBool handle normal, absent, and escaped JSON accurately', () => {
  const body = JSON.stringify({
    context: { client: { clientName: 'WEB' } },
    videoId: 'dQw4w9WgXcQ',
    browseId: 'FEwhat_to_watch',
    disablePlayerResponse: true,
    sequenceParams: 'CAAQARgB',
  });
  assert.equal(wt2ReadJsonStr(body, '"videoId"'), 'dQw4w9WgXcQ');
  assert.equal(wt2ReadJsonStr(body, '"browseId"'), 'FEwhat_to_watch');
  assert.equal(wt2ReadJsonStr(body, '"sequenceParams"'), 'CAAQARgB');
  assert.equal(wt2ReadJsonStr(body, '"continuation"'), null);
  assert.equal(wt2ReadJsonBool(body, '"disablePlayerResponse"'), true);
  assert.equal(wt2ReadJsonBool(body, '"missingFlag"'), null);

  const escaped = '{"videoId":"abc\\u0041def1234","disablePlayerResponse":false}';
  assert.equal(wt2ReadJsonStr(escaped, '"videoId"'), undefined);
  assert.equal(wt2ReadJsonBool(escaped, '"disablePlayerResponse"'), false);

  // Duplicate / nested key must return undefined so caller falls back to JSON.parse
  const nested = '{"playerRequest":{"videoId":"inner000001"},"videoId":"outer000002"}';
  assert.equal(wt2ReadJsonStr(nested, '"videoId"'), undefined);
});

test('wt2FastPlainWatchTarget matches extractWatchTarget on plain URLs and defers complex URLs', () => {
  const origin = 'https://www.youtube.com';
  const plain = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
  assert.deepEqual(wt2FastPlainWatchTarget(plain, origin), extractWatchTarget(plain, origin));

  assert.equal(wt2FastPlainWatchTarget('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123', origin), null);
  assert.equal(wt2FastPlainWatchTarget('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s', origin), null);
  assert.equal(wt2FastPlainWatchTarget('https://evil.example/watch?v=dQw4w9WgXcQ', origin), null);
  assert.equal(wt2FastPlainWatchTarget('/watch?v=dQw4w9WgXcQ', origin), null);
  assert.equal(wt2FastPlainWatchTarget('https://www.youtube.com/watch?v=short', origin), null);
});

test('idle-scheduler batched microtask promotion preserves FIFO order, cancelJob, and cancelAllJobs', async () => {
  const order = [];
  const origCalls = [];
  const video = { tagName: 'VIDEO', readyState: 4, paused: false, isConnected: true };
  let queryCount = 0;
  const sched = {
    addJob(fn, prio, delay) {
      origCalls.push({ prio, delay });
      return origCalls.length;
    },
    cancelJob() {},
    cancelAllJobs() {},
  };
  const ctx = {
    win: {
      location: { pathname: '/watch' },
      yt: { scheduler: { instance: sched } },
      queueMicrotask: globalThis.queueMicrotask,
    },
    doc: {
      readyState: 'complete',
      querySelector() {
        queryCount += 1;
        return video;
      },
    },
    config: { enabled: true, instantWatchPaint: true, warpHydrationBoost: true },
    stats: { schedulerJobsPromoted: 0 },
  };
  const boost = createIdleSchedulerBoost(ctx);
  boost.wrapYt();
  boost.boost(10_000);

  boost.runWithWatchPageDataUpdate(() => {
    const id1 = sched.addJob(() => order.push('a'), 2, undefined);
    const id2 = sched.addJob(() => order.push('b'), 2, undefined);
    sched.addJob(() => order.push('c'), 2, undefined);
    sched.cancelJob(id2);
    assert.ok(id1 < 0 && id2 < 0);
  });
  await Promise.resolve();
  assert.deepEqual(order, ['a', 'c']);

  // cancelAllJobs clears queued micro-jobs
  boost.runWithWatchPageDataUpdate(() => {
    sched.addJob(() => order.push('never'), 2, undefined);
    sched.cancelAllJobs();
  });
  await Promise.resolve();
  assert.deepEqual(order, ['a', 'c']);

  // Priority-0 1000ms QUZ job promotion caches connected video element
  boost.markNavPlaying();
  sched.addJob(() => {}, 0, 1000);
  sched.addJob(() => {}, 0, 1000);
  assert.equal(origCalls.length, 2);
  assert.equal(origCalls[0].prio, 3);
  assert.equal(origCalls[0].delay, 30);
  assert.equal(queryCount, 1);

  // Detaching video invalidates cache
  video.isConnected = false;
  sched.addJob(() => {}, 0, 1000);
  assert.equal(queryCount, 2);
});

test('auth-context getAuthKey, buildAuthHeaders, and getApiUrl invalidate accurately on changes', () => {
  const ytData = {
    INNERTUBE_API_KEY: 'key_one',
    INNERTUBE_CONTEXT_CLIENT_NAME: 1,
    INNERTUBE_CONTEXT_CLIENT_VERSION: '2.2026',
    VISITOR_DATA: 'vis1',
    LOGGED_IN: true,
    SESSION_INDEX: '0',
    DELEGATED_SESSION_ID: 'pageA',
  };
  let authChanges = 0;
  const ctx = {
    win: {
      location: { origin: 'https://www.youtube.com' },
      ytcfg: { data_: ytData, get: (k) => ytData[k] },
    },
    doc: { cookie: '' },
    config: { enabled: true },
  };
  const auth = createWatchTurboAuthContext(ctx, () => {
    authChanges += 1;
  });

  assert.equal(auth.getApiUrl('browse', null), '/youtubei/v1/browse?key=key_one&prettyPrint=false');
  ytData.INNERTUBE_API_KEY = 'key_two';
  assert.equal(auth.getApiUrl('browse', null), '/youtubei/v1/browse?key=key_two&prettyPrint=false');

  const k1 = auth.getAuthKey();
  assert.equal(auth.getAuthKey(), k1);
  assert.equal(authChanges, 0);

  ytData.DELEGATED_SESSION_ID = 'pageB';
  const k2 = auth.getAuthKey();
  assert.notEqual(k2, k1);
  assert.equal(authChanges, 1);

  const hdrs = auth.buildAuthHeaders();
  assert.equal(hdrs['content-type'], 'application/json');
  assert.equal(hdrs['x-goog-pageid'], 'pageB');
  assert.equal(hdrs['x-youtube-bootstrap-logged-in'], 'true');

  // Fallback to ytcfg.get(k) when ytcfg.data_ exists but lacks the key
  delete ytData.EOM_VISITOR_DATA;
  ctx.win.ytcfg.get = (k) => (k === 'EOM_VISITOR_DATA' ? 'eom_from_get' : ytData[k]);
  const hdrs2 = auth.buildAuthHeaders();
  assert.equal(hdrs2['x-goog-eom-visitor-id'], 'eom_from_get');
});

test('installWatchTurbo fast-path fetch handlers preserve context capture and cache semantics', async () => {
  const listeners = new Map();
  const ytData = {
    INNERTUBE_API_KEY: 'key1',
    INNERTUBE_CLIENT_NAME: 'WEB',
    LOGGED_IN: false,
    EXPERIMENT_FLAGS: { web_streaming_watch: true },
    INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientScreen: 'WATCH' } },
  };
  const win = {
    location: { href: 'https://www.youtube.com/shorts/sht_0000001', origin: 'https://www.youtube.com', pathname: '/shorts/sht_0000001', search: '' },
    navigator: { connection: { saveData: false } },
    ytcfg: { data_: ytData, get: (k) => ytData[k] },
    Response: globalThis.Response,
    addEventListener(t, fn) {
      listeners.set(t, [...(listeners.get(t) || []), fn]);
    },
  };
  const doc = { hidden: false, readyState: 'complete', addEventListener() {} };
  const ctx = {
    win,
    doc,
    config: { enabled: true, warpWatchPrefetch: true, warpBrowsePrefetch: true, warpHydrationBoost: true, instantWatchPaint: true, predictiveWatchUi: true },
    stats: { getWatchHits: 0, watchNextHits: 0, browseHits: 0, schedulerJobsPromoted: 0 },
    natives: { setTimeout, clearTimeout, fetch: () => Promise.resolve(new Response('{}', { status: 200 })) },
    useUnifiedFetch: true,
    hasJsonParseHook: true,
  };
  const turbo = installWatchTurbo(ctx);
  let fetchCalls = 0;
  const baseFetch = () => {
    fetchCalls += 1;
    return Promise.resolve(new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
  };

  // First call captures context (cold), second uses zero-alloc fast path (warm)
  const browseBody = JSON.stringify({ context: ytData.INNERTUBE_CONTEXT, browseId: 'FEhistory' });
  const r1 = await turbo.handleFetch(
    'https://www.youtube.com/youtubei/v1/browse',
    { method: 'POST', body: browseBody },
    'https://www.youtube.com/youtubei/v1/browse',
    baseFetch,
    win,
    ['https://www.youtube.com/youtubei/v1/browse', { method: 'POST', body: browseBody }]
  );
  assert.equal(r1.status, 200);
  const r2 = await turbo.handleFetch(
    'https://www.youtube.com/youtubei/v1/browse',
    { method: 'POST', body: browseBody },
    'https://www.youtube.com/youtubei/v1/browse',
    baseFetch,
    win,
    ['https://www.youtube.com/youtubei/v1/browse', { method: 'POST', body: browseBody }]
  );
  assert.equal(r2.status, 200);
  assert.equal(fetchCalls, 2);

  // Shorts sequence passes straight through without fake '{}' hijacking
  const seqBody = JSON.stringify({ context: ytData.INNERTUBE_CONTEXT, sequenceParams: 'CAAQARgB' });
  const seqRes = await turbo.handleFetch(
    'https://www.youtube.com/youtubei/v1/reel/reel_watch_sequence',
    { method: 'POST', body: seqBody },
    'https://www.youtube.com/youtubei/v1/reel/reel_watch_sequence',
    baseFetch,
    win,
    ['https://www.youtube.com/youtubei/v1/reel/reel_watch_sequence', { method: 'POST', body: seqBody }]
  );
  assert.equal(seqRes.status, 200);
  assert.equal(await seqRes.text(), '{"ok":true}');
  assert.equal(fetchCalls, 3);
});
