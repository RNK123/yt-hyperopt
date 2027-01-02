import test from 'node:test';
import assert from 'node:assert/strict';
import {
  trimBrowseOrSearchPayload,
  trimWatchNextPayload,
  trimGetWatchPayload,
  extractDeferredHomeRichGridItems,
  extractDeferredColdPageItems,
} from '../src/core/payload-trimmer.js';
import { ptSpliceEngagementPanelsAt, ptTrySpliceFeedAds } from '../src/core/payload-trimmer/raw-feed-splice.js';
import { ptApplyRanges } from '../src/core/payload-trimmer/raw-json-utils.js';
import { installNetPipeline } from '../src/core/net-pipeline.js';
import { installTelemetrySilencer, classifyTelemetryUrl } from '../src/core/telemetry-silencer.js';
import { sbFetchDirectSegments, SB_DIRECT_FETCH_TIMEOUT_MS } from '../src/core/sponsorblock-direct-fetch.js';
import {
  SB_MAX_IN_FLIGHT,
  SB_NEGATIVE_CACHE_TTL_MS,
  dom2GetSbSortedMeta,
  findActiveSegment,
  filterValidSegments,
  sbProbeNextSegmentAndTrigger,
} from '../src/core/sponsorblock/segment-utils.js';
import { installSponsorBlock } from '../src/core/sponsorblock.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

test('sbFetchDirectSegments cancels unconsumed body on res.json() failure', async () => {
  let cancelled = 0;
  const res = {
    ok: true,
    status: 200,
    body: { cancel: () => { cancelled += 1; return Promise.resolve(); } },
    json: async () => { throw new SyntaxError('bad json'); },
  };
  const out = await sbFetchDirectSegments({
    videoId: 'dQw4w9WgXcQ',
    catsArr: ['sponsor'],
    nativeFetch: async () => res,
    win: { crypto: globalThis.crypto, AbortController: globalThis.AbortController },
    natives: { setTimeout, clearTimeout },
  });
  assert.equal(out.status, 'failed');
  assert.equal(cancelled, 1, 'unconsumed body must be cancelled when res.json() throws');
  assert.equal(SB_DIRECT_FETCH_TIMEOUT_MS, 5000);
});

test('sbFetchDirectSegments arms timeout even when AbortController is unavailable', async () => {
  let scheduledMs = 0;
  let cleared = 0;
  const fakeSetTimeout = (_fn, ms) => {
    scheduledMs = ms;
    return 42;
  };
  const fakeClearTimeout = () => {
    cleared += 1;
  };
  const res = {
    ok: true,
    status: 200,
    json: async () => [{ videoID: 'dQw4w9WgXcQ', segments: [] }],
  };
  const origAC = globalThis.AbortController;
  globalThis.AbortController = undefined;
  try {
    const out = await sbFetchDirectSegments({
      videoId: 'dQw4w9WgXcQ',
      catsArr: ['sponsor'],
      nativeFetch: async (_url, opts) => {
        assert.equal(opts.signal, undefined);
        return res;
      },
      win: { crypto: globalThis.crypto, AbortController: null },
      natives: { setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout },
    });
    assert.equal(out.status, 'ok');
    assert.equal(scheduledMs, 5000, 'timeout must be armed even without AbortController');
    assert.ok(cleared >= 2, 'timeout must be cleared immediately after each Promise.race');
  } finally {
    globalThis.AbortController = origAC;
  }
});

test('sponsorblock segment-utils caps in-flight, caches prefixMaxEnds/drawOrder, and probes trigger cleanly', () => {
  assert.equal(SB_MAX_IN_FLIGHT, 8);
  assert.equal(SB_NEGATIVE_CACHE_TTL_MS, 45000);

  const raw = [
    { UUID: 'b', category: 'sponsor', actionType: 'skip', segment: [50, 60] },
    { UUID: 'a', category: 'intro', actionType: 'skip', segment: [0, 30] },
    { UUID: 'bad', category: 'sponsor', actionType: 'mute', segment: [10, 20] },
    { UUID: 'tiny', category: 'sponsor', actionType: 'skip', segment: [20, 20.1] },
    { UUID: 'c', category: 'outro', actionType: 'skip', segment: [25, 45] },
    { UUID: 'd', category: 'sponsor', actionType: 'skip', segment: [80, 95] },
    { UUID: 'e', category: 'sponsor', actionType: 'skip', segment: [100, 105] },
    { UUID: 'f', category: 'sponsor', actionType: 'skip', segment: [120, 125] },
    { UUID: 'g', category: 'sponsor', actionType: 'skip', segment: [140, 145] },
    { UUID: 'h', category: 'sponsor', actionType: 'skip', segment: [160, 165] },
  ];
  const valid = filterValidSegments(raw);
  assert.equal(valid.length, 8);
  assert.equal(valid[0].UUID, 'a');
  assert.equal(valid[1].UUID, 'c');

  const meta = dom2GetSbSortedMeta(valid);
  assert.equal(meta.sorted, true);
  assert.deepEqual(meta.prefixMaxEnds, [30, 45, 60, 95, 105, 125, 145, 165]);
  assert.equal(meta.drawOrder[0].UUID, 'a'); // longest (30s) drawn first
  assert.equal(findActiveSegment(valid, 27, new Set(['a']))?.UUID, 'c');

  const probe = sbProbeNextSegmentAndTrigger(valid, meta.prefixMaxEnds, 48.5, new Set(['a', 'c']), null);
  assert.equal(probe.soonestSeg?.UUID, 'b');
  assert.equal(probe.triggerTime, 47);
});

test('sponsorblock fetchSegments without nativeFetch does not hit TDZ ReferenceError', async () => {
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=tdzSafe0001', pathname: '/watch' },
    addEventListener: () => {},
  };
  const doc = {
    readyState: 'complete',
    getElementById: () => null,
    querySelector: () => null,
  };
  const sb = installSponsorBlock({
    win,
    doc,
    config: { enabled: true, sponsorBlock: true, sponsorBlockCategories: ['sponsor'] },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
  });
  sb.prefetchForVideo('tdzSafe0001');
  await new Promise((r) => setTimeout(r, 15));
});

test('payload-trimmer tri-state splice, single-pass engagement panel strip, and in-place deferred-feed compaction', () => {
  const cleanFeed = JSON.stringify({
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{ tabRenderer: { selected: true, content: { richGridRenderer: { contents: [{ richItemRenderer: { content: { videoRenderer: { videoId: 'abc' } } } }] } } } }],
      },
    },
  });
  const cleanRes = ptTrySpliceFeedAds(cleanFeed, { ...DEFAULT_CONFIG, hideInfoPanels: false });
  assert.equal(cleanRes.kind, 'clean');
  assert.equal(cleanRes.trimmedItems, 0);

  const withPanels = JSON.stringify({
    engagementPanels: [
      { engagementPanelSectionListRenderer: { panelIdentifier: 'engagement-panel-comments' } },
      { engagementPanelSectionListRenderer: { panelIdentifier: 'engagement-panel-ads-1' } },
      { engagementPanelSectionListRenderer: { panelIdentifier: 'shopping_panel_2' } },
    ],
  });
  const epIdx = withPanels.indexOf('"engagementPanels"');
  const ranges = [];
  const removed = ptSpliceEngagementPanelsAt(withPanels, epIdx, withPanels.length, ranges);
  assert.equal(removed, 2);
  const spliced = JSON.parse(ptApplyRanges(withPanels, ranges));
  assert.equal(spliced.engagementPanels.length, 1);
  assert.equal(spliced.engagementPanels[0].engagementPanelSectionListRenderer.panelIdentifier, 'engagement-panel-comments');

  // Verify feed & watchNext & getWatch trimming still produce valid JSON
  const browseAds = JSON.stringify({
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{
          tabRenderer: {
            selected: true,
            content: {
              richGridRenderer: {
                contents: [
                  { richItemRenderer: { content: { videoRenderer: { videoId: 'v1' } } } },
                  { richItemRenderer: { content: { adSlotRenderer: { id: 'a1' } } } },
                ],
              },
            },
          },
        }],
      },
    },
  });
  const trimmedBrowse = trimBrowseOrSearchPayload(browseAds, DEFAULT_CONFIG);
  assert.equal(trimmedBrowse.trimmedItems, 1);
  assert.equal(JSON.parse(trimmedBrowse.text).contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents.length, 1);

  const gw = JSON.stringify([
    { playerResponse: { videoDetails: { videoId: 'gw1' } } },
    { watchNextResponse: { playerAds: [{ adId: 'x' }], contents: { twoColumnWatchNextResults: { results: { results: { contents: [{ videoPrimaryInfoRenderer: {} }] } } } } } },
  ]);
  const trimmedGw = trimGetWatchPayload(gw, DEFAULT_CONFIG);
  assert.ok(trimmedGw.trimmedItems >= 1);
  assert.equal(JSON.parse(trimmedGw.text)[1].watchNextResponse.playerAds, undefined);

  // In-place deferred-feed compaction preserves order and moves trailing continuations
  const contents = [
    { richItemRenderer: { id: 1 } },
    { richSectionRenderer: { id: 'shelf' } },
    { richItemRenderer: { id: 2 } },
    { richItemRenderer: { id: 3 } },
    { continuationItemRenderer: { id: 'cont' } },
  ];
  const data = { contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { selected: true, content: { richGridRenderer: { contents } } } }] } } };
  const rgPlan = extractDeferredHomeRichGridItems(data, 2);
  assert.ok(rgPlan);
  assert.deepEqual(rgPlan.contents.map((x) => (x.richItemRenderer || x.continuationItemRenderer).id), [1, 2, 'cont']);
  assert.deepEqual(rgPlan.deferred.map((x) => (x.richItemRenderer || x.richSectionRenderer).id), ['shelf', 3]);

  const data2 = { contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { selected: true, content: { richGridRenderer: { contents: [
    { richItemRenderer: { id: 1 } },
    { richItemRenderer: { id: 2 } },
    { richItemRenderer: { id: 3 } },
    { continuationItemRenderer: { id: 'cont' } },
  ] } } } }] } } };
  const coldPlan = extractDeferredColdPageItems(data2, 2, 2);
  assert.ok(coldPlan);
  assert.deepEqual(coldPlan.contents.map((x) => x.richItemRenderer.id), [1, 2]);
  assert.deepEqual(coldPlan.deferred.map((x) => (x.richItemRenderer || x.continuationItemRenderer).id), [3, 'cont']);
});

test('net-pipeline exposes shared IC-3 WeakSets and deduplicates watchNext ingest across Response.json', async () => {
  let ingestCalls = 0;
  let wnTrimCalls = 0;
  const wnObj = {
    contents: { twoColumnWatchNextResults: { results: { results: { contents: [] } } } },
  };
  const fakeRes = {
    status: 200,
    json: async () => wnObj,
  };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=dedupe00001' },
    fetch: async () => fakeRes,
    Response: class FakeResponse {},
  };
  const ctx = {
    win,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { fetch: win.fetch },
    useUnifiedFetch: true,
    commentGuard: {
      ingestWatchNext() { ingestCalls += 1; },
      guardColdNextFetch: (_i, _init, bf, thisArg) => bf.call(thisArg, _i, _init),
    },
    onWatchNextParsed() { wnTrimCalls += 1; },
  };
  installNetPipeline(ctx, {});
  assert.ok(ctx.trimmedFeedObjs instanceof WeakSet);
  assert.ok(ctx.trimmedWatchNextObjs instanceof WeakSet);

  const res = await win.fetch('https://www.youtube.com/youtubei/v1/next?prettyPrint=false', { method: 'POST', body: '{}' });
  await res.json();
  assert.equal(ingestCalls, 1);
  assert.equal(wnTrimCalls, 1);
  assert.equal(ctx.trimmedWatchNextObjs.has(wnObj), true);
});

test('telemetry-silencer first-char dispatch and XHR abort clears st.url', () => {
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/youtubei/v1/feedback'), null);
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/youtubei/v1/log_event'), 'json200');
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/pagead/ad_status?v=1'), 'empty204');
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/pagead/1p-user-list/123/'), 'empty204');

  let capturedHeader = 0;
  function FakeXHR() {}
  FakeXHR.prototype.open = function () {};
  FakeXHR.prototype.send = function () {};
  FakeXHR.prototype.abort = function () {};
  FakeXHR.prototype.setRequestHeader = function () {};

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=xhr0001' },
    XMLHttpRequest: FakeXHR,
  };
  installTelemetrySilencer({
    win,
    config: { enabled: true, silenceTelemetry: true },
    stats: createStats(),
    useUnifiedFetch: true,
    onXhrHeader() { capturedHeader += 1; },
  });
  const xhr = new FakeXHR();
  xhr.open('POST', 'https://www.youtube.com/youtubei/v1/player');
  xhr.setRequestHeader('x-youtube-client-name', '1');
  assert.equal(capturedHeader, 1);
  xhr.abort();
  xhr.setRequestHeader('x-youtube-client-name', '1');
  assert.equal(capturedHeader, 1, 'st.url must be cleared on XHR abort');
});
