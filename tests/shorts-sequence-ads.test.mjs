import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { isShortsAdEntry, stripAdsFromFeedData } from '../src/core/payload-trimmer/feed-ads.js';
import { installNetPipeline } from '../src/core/net-pipeline.js';
import { installShieldRequestHooks } from '../src/core/player-shield/request-hooks.js';
import { createShortsSequenceManager } from '../src/core/watch-turbo/shorts-sequence.js';
import { createPageLoadWarmups } from '../src/core/page-load-accelerator/warmups.js';

test('isShortsAdEntry and stripAdsFromFeedData strip Shorts sequence ads while keeping organic Shorts', () => {
  const organic1 = { command: { reelWatchEndpoint: { videoId: 'shortOrg001', params: 'P1' } } };
  const adClient = {
    command: {
      reelWatchEndpoint: {
        videoId: 'shortAd0001',
        adClientParams: { isAd: true, adParams: 'xyz' },
      },
    },
  };
  const adDirect = {
    reelWatchEndpoint: {
      videoId: 'shortAd0002',
      adClientParams: { isAd: true },
    },
  };
  const adSlot = { adSlotRenderer: { adSlotMetadata: { slotType: 'SLOT_TYPE_REELS' } } };
  const adSlotVm = { command: { adSlotViewModel: { id: 'ad-vm-1' } } };
  const organicWithFalseFlag = {
    command: {
      reelWatchEndpoint: {
        videoId: 'shortOrg002',
        adClientParams: { isAd: false },
      },
    },
  };

  assert.equal(isShortsAdEntry(organic1), false);
  assert.equal(isShortsAdEntry(organicWithFalseFlag), false);
  assert.equal(isShortsAdEntry(adClient), true);
  assert.equal(isShortsAdEntry(adDirect), true);
  assert.equal(isShortsAdEntry(adSlot), true);
  assert.equal(isShortsAdEntry(adSlotVm), true);

  const payload = {
    responseContext: { visitorData: 'abc' },
    adSlots: [{ adSlotRenderer: {} }],
    entries: [organic1, adClient, adSlot, organicWithFalseFlag, adDirect, adSlotVm],
  };
  const res = stripAdsFromFeedData(payload, { ...DEFAULT_CONFIG });
  assert.equal(res.uiTrimmed, 5);
  assert.equal(payload.adSlots, undefined);
  assert.deepEqual(
    payload.entries.map((e) => e.command.reelWatchEndpoint.videoId),
    ['shortOrg001', 'shortOrg002']
  );

  // Wrapped reelWatchSequenceResponse form
  const wrapped = {
    reelWatchSequenceResponse: {
      adSlots: [{ adSlotRenderer: {} }],
      entries: [adClient, organic1],
    },
  };
  const resWrapped = stripAdsFromFeedData(wrapped, { ...DEFAULT_CONFIG });
  assert.equal(resWrapped.uiTrimmed, 2);
  assert.equal(wrapped.reelWatchSequenceResponse.adSlots, undefined);
  assert.equal(wrapped.reelWatchSequenceResponse.entries.length, 1);
  assert.equal(wrapped.reelWatchSequenceResponse.entries[0].command.reelWatchEndpoint.videoId, 'shortOrg001');
});

test('net-pipeline wraps reel_watch_sequence res.json() to strip Shorts ads on native Chromium path', async () => {
  const rawPayload = {
    responseContext: {},
    entries: [
      { command: { reelWatchEndpoint: { videoId: 'orgShort001' } } },
      { command: { reelWatchEndpoint: { videoId: 'adShort0001', adClientParams: { isAd: true } } } },
      { command: { reelWatchEndpoint: { videoId: 'orgShort002' } } },
    ],
  };
  const fakeWin = {
    location: { href: 'https://www.youtube.com/shorts/orgShort001', pathname: '/shorts/orgShort001' },
    fetch: async () => ({
      status: 200,
      async json() {
        return structuredClone(rawPayload);
      },
    }),
  };
  const config = { ...DEFAULT_CONFIG, enabled: true, trimWatchPayload: true };
  const stats = createStats();
  const ctx = {
    win: fakeWin,
    config,
    stats,
    natives: { fetch: fakeWin.fetch },
    onFeedParsed(data) {
      const r = stripAdsFromFeedData(data, config);
      stats.payloadItemsTrimmed += r.trimmedItems;
    },
  };

  installNetPipeline(ctx, {});
  const res = await fakeWin.fetch('https://www.youtube.com/youtubei/v1/reel/reel_watch_sequence?prettyPrint=false', {
    method: 'POST',
    body: '{}',
  });
  const parsed = await res.json();
  assert.deepEqual(
    parsed.entries.map((e) => e.command.reelWatchEndpoint.videoId),
    ['orgShort001', 'orgShort002']
  );
  assert.equal(stats.payloadItemsTrimmed, 1);
});

test('JSON.parse hook strips Shorts ads from reel_watch_sequence payloads without touching unrelated entries arrays', () => {
  const fakeWin = {
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    TextEncoder,
    TextDecoder,
    Request,
  };
  const config = { ...DEFAULT_CONFIG, enabled: true, trimWatchPayload: true };
  let feedCalls = 0;
  const ctx = {
    win: fakeWin,
    config,
    stats: createStats(),
    onFeedParsed(data) {
      feedCalls += 1;
      stripAdsFromFeedData(data, config);
    },
  };
  installShieldRequestHooks(ctx, {
    isActiveForCurrentPage: () => false,
    maybePatchObject: (o) => o,
    handleParsedResponse: (o) => o,
  });

  const seq = fakeWin.JSON.parse(
    JSON.stringify({
      responseContext: {},
      entries: [
        { command: { reelWatchEndpoint: { videoId: 'keep01' } } },
        { command: { reelWatchEndpoint: { videoId: 'dropAd', adClientParams: { isAd: true } } } },
      ],
    })
  );
  assert.equal(feedCalls, 1);
  assert.deepEqual(seq.entries.map((e) => e.command.reelWatchEndpoint.videoId), ['keep01']);

  // Unrelated object with entries (no responseContext / reelWatchSequenceResponse) is untouched
  const other = fakeWin.JSON.parse(JSON.stringify({ entries: [{ isAd: true, label: 'unrelated-config' }] }));
  assert.equal(feedCalls, 1);
  assert.equal(other.entries.length, 1);
});

test('shorts-sequence manager never prefetches ad entries from reel_watch_sequence', async () => {
  const prefetched = [];
  const seqPayload = {
    responseContext: {},
    entries: [
      { command: { reelWatchEndpoint: { videoId: 'adVid000001', adClientParams: { isAd: true } } } },
      { command: { reelWatchEndpoint: { videoId: 'orgVid00001', params: 'P1' } } },
      { adSlotRenderer: {} },
      { command: { reelWatchEndpoint: { videoId: 'orgVid00002', params: 'P2' } } },
    ],
  };
  const win = {
    location: { href: 'https://www.youtube.com/', pathname: '/', origin: 'https://www.youtube.com' },
    setTimeout: (fn) => { fn(); return 1; },
  };
  const config = { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true, trimWatchPayload: true };
  const ctx = {
    win,
    config,
    stats: createStats(),
    natives: { setTimeout: win.setTimeout },
    onFeedParsed(data) {
      stripAdsFromFeedData(data, config);
    },
  };
  const rt = {
    wGen: 1,
    actPf: 0,
    cap: { reelSequenceUrl: 'https://www.youtube.com/youtubei/v1/reel/reel_watch_sequence' },
    canStart: () => true,
    ctx: () => ({ client: { clientName: 'WEB' } }),
    authHdr: () => ({}),
    apiUrl: (p) => `https://www.youtube.com/youtubei/v1/${p}`,
    dec: () => new TextDecoder(),
    nf: async () => ({
      status: 200,
      statusText: 'OK',
      headers: { get: () => 'application/json' },
      async text() {
        return JSON.stringify(seqPayload);
      },
    }),
  };
  const mgr = createShortsSequenceManager(ctx, rt, { boost() {} }, {
    buildShortsContext: (base) => base,
    extractShortsPathVideoId: () => null,
    prefetchShorts: (target) => prefetched.push(target.videoId),
  });

  mgr.prefetchSequence({ urgent: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(prefetched, ['orgVid00001', 'orgVid00002']);
});

test('warmups strips Shorts ad entries from cold ytInitialData on /shorts path', () => {
  const initialData = {
    entries: [
      { command: { reelWatchEndpoint: { videoId: 'coldOrg01' } } },
      { command: { reelWatchEndpoint: { videoId: 'coldAd001', adClientParams: { isAd: true } } } },
    ],
  };
  const win = {
    location: { pathname: '/shorts/coldOrg01', origin: 'https://www.youtube.com' },
    ytInitialData: initialData,
  };
  const stats = createStats();
  const ctx = {
    win,
    doc: { readyState: 'loading' },
    config: { ...DEFAULT_CONFIG, enabled: true, trimWatchPayload: true },
    stats,
  };
  const warmups = createPageLoadWarmups(ctx, () => {});
  warmups.hookData();
  assert.deepEqual(initialData.entries.map((e) => e.command.reelWatchEndpoint.videoId), ['coldOrg01']);
  assert.equal(stats.payloadItemsTrimmed, 1);
});
