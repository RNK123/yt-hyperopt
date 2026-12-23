import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { stripAdsFromFeedData } from '../src/core/payload-trimmer/feed-ads.js';
import { trimWatchNextPayload, trimGuidePayload, trimAccountMenuPayload } from '../src/core/payload-trimmer.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';

test('feed-ads: own ad props stripped, inherited ignored', () => {
  const protoAd = Object.create({ adSlotRenderer: {} });
  const richContents = [
    { richItemRenderer: { content: { adSlotRenderer: {} } } },
    { richItemRenderer: { content: protoAd } },
    { richItemRenderer: { content: { videoRenderer: { videoId: 'ok1' } } } },
  ];
  const data = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{ tabRenderer: { selected: true, content: { richGridRenderer: { contents: richContents } } } }],
      },
    },
  };
  const res = stripAdsFromFeedData(data, DEFAULT_CONFIG);
  assert.equal(res.trimmedItems, 1);
  assert.equal(richContents.length, 2);
});

test('feed-ads: Object.keys not called on non-fast-bailout', () => {
  const origKeys = Object.keys;
  let count = 0;
  Object.keys = (...a) => { count++; return origKeys(...a); };
  try {
    const data = {
      contents: [
        { customNonStandardKey: { a: 1 } },
        { richItemRenderer: { content: { anotherCustomKey: 2 } } },
      ],
    };
    stripAdsFromFeedData(data, DEFAULT_CONFIG);
    assert.equal(count, 0);
  } finally {
    Object.keys = origKeys;
  }
});

test('trimWatchNext: 0 ad panels untouched', () => {
  const json = JSON.stringify({ contents: { twoColumnWatchNextResults: {} }, engagementPanels: [{ a: 1 }, { b: 2 }] });
  const r = trimWatchNextPayload(json, DEFAULT_CONFIG);
  assert.equal(r.trimmedItems, 0);
});

test('trimWatchNext: 1 ad panel out of 3 removed', () => {
  const panels = [
    { engagementPanelSectionListRenderer: { panelIdentifier: 'engagement-panel-ads' } },
    { engagementPanelSectionListRenderer: { panelIdentifier: 'foo' } },
    { engagementPanelSectionListRenderer: { panelIdentifier: 'bar' } },
  ];
  const json = JSON.stringify({ contents: { twoColumnWatchNextResults: {} }, engagementPanels: panels });
  const r = trimWatchNextPayload(json, DEFAULT_CONFIG);
  assert.equal(r.trimmedItems, 1);
  const out = JSON.parse(r.text);
  assert.deepEqual(
    out.engagementPanels.map((p) => p.engagementPanelSectionListRenderer.panelIdentifier),
    ['foo', 'bar']
  );
});

test('trimWatchNext: 2 adjacent ad panels removed', () => {
  const panels = [
    { engagementPanelSectionListRenderer: { panelIdentifier: 'ad-slot' } },
    { engagementPanelSectionListRenderer: { panelIdentifier: 'shopping_panel' } },
    { engagementPanelSectionListRenderer: { panelIdentifier: 'foo' } },
  ];
  const json = JSON.stringify({ contents: { twoColumnWatchNextResults: {} }, engagementPanels: panels });
  const r = trimWatchNextPayload(json, DEFAULT_CONFIG);
  assert.equal(r.trimmedItems, 2);
  const out = JSON.parse(r.text);
  assert.deepEqual(
    out.engagementPanels.map((p) => p.engagementPanelSectionListRenderer.panelIdentifier),
    ['foo']
  );
});

test('trimWatchNext: shopping_panel in description kept', () => {
  const panels = [
    { engagementPanelSectionListRenderer: { panelIdentifier: 'foo', description: 'shopping_panel' } },
  ];
  const json = JSON.stringify({ contents: { twoColumnWatchNextResults: {} }, engagementPanels: panels });
  const r = trimWatchNextPayload(json, DEFAULT_CONFIG);
  assert.equal(r.trimmedItems, 0);
});

test('trimWatchNext: single ad panel leaves empty', () => {
  const panels = [{ engagementPanelSectionListRenderer: { panelIdentifier: 'ad-slot' } }];
  const json = JSON.stringify({ contents: { twoColumnWatchNextResults: {} }, engagementPanels: panels });
  const r = trimWatchNextPayload(json, DEFAULT_CONFIG);
  const out = JSON.parse(r.text || json);
  assert.deepEqual(out.engagementPanels, []);
});

test('trimWatchNext: malformed null element handled', () => {
  const panels = [null, { engagementPanelSectionListRenderer: { panelIdentifier: 'ad-slot' } }];
  const json = JSON.stringify({ contents: { twoColumnWatchNextResults: {} }, engagementPanels: panels });
  const r = trimWatchNextPayload(json, DEFAULT_CONFIG);
  assert.ok(r.trimmedItems >= 1);
  const out = JSON.parse(r.text);
  assert.deepEqual(out.engagementPanels, [null]);
});

test('trimWatchNext: primaryResults strips shelves', () => {
  const data = {
    contents: { twoColumnWatchNextResults: { results: { results: { contents: [
      { videoPrimaryInfoRenderer: {} },
      { merchandiseShelfRenderer: {} },
      { feedNudgeRenderer: {} },
    ] } } } },
  };
  const json = JSON.stringify(data);
  const r = trimWatchNextPayload(json, DEFAULT_CONFIG);
  const out = JSON.parse(r.text);
  const c = out.contents.twoColumnWatchNextResults.results.results.contents;
  assert.equal(c.length, 1);
  assert.ok(c[0].videoPrimaryInfoRenderer);
});

test('trimWatchNext: secondary strips promoted + caps', () => {
  const items = [
    { adSlotRenderer: {} },
    { compactPromotedVideoRenderer: {} },
    { chipCloudRenderer: {} },
    { continuationItemRenderer: {} },
  ];
  for (let i = 0; i < 20; i++) items.push({ compactVideoRenderer: {} });
  const data = { contents: { twoColumnWatchNextResults: { secondaryResults: { secondaryResults: { results: items } } } } };
  const json = JSON.stringify(data);
  const r = trimWatchNextPayload(json, DEFAULT_CONFIG);
  const out = JSON.parse(r.text);
  const res = out.contents.twoColumnWatchNextResults.secondaryResults.secondaryResults.results;
  assert.ok(res.some(x => x.chipCloudRenderer));
  assert.ok(res.some(x => x.continuationItemRenderer));
  assert.ok(!res.some(x => x.adSlotRenderer || x.compactPromotedVideoRenderer));
});

test('menus: guide formattedTitle simpleText/runs', () => {
  const exploreItems = [
    { guideEntryRenderer: { icon: { iconType: 'TRENDING' }, navigationEndpoint: { browseEndpoint: { browseId: 'FEtrending' } } } },
    { guideEntryRenderer: { icon: { iconType: 'MUSIC' }, navigationEndpoint: { browseEndpoint: { browseId: 'FEexplore' } } } },
  ];
  const withRuns = { items: [{ guideSectionRenderer: { formattedTitle: { runs: [{ text: '  ' }, { text: 'Explore' }] }, items: exploreItems } }] };
  const withBlankRuns = { items: [{ guideSectionRenderer: { formattedTitle: { runs: [{ text: '  ' }] }, items: exploreItems } }] };
  const withNonArrayRuns = { items: [{ guideSectionRenderer: { formattedTitle: { runs: 'bad' }, items: exploreItems } }] };
  assert.equal(trimGuidePayload(JSON.stringify(withRuns), DEFAULT_CONFIG).trimmedItems, 2);
  assert.equal(trimGuidePayload(JSON.stringify(withBlankRuns), DEFAULT_CONFIG).trimmedItems, 0);
  assert.equal(trimGuidePayload(JSON.stringify(withNonArrayRuns), DEFAULT_CONFIG).trimmedItems, 0);
});

test('menus: account hidden urls', () => {
  const urls = ['https://studio.youtube.com', 'https://studio.youtube.com/channel/UC123', 'https://myaccount.google.com/yourdata/youtube', 'https://user:pass@studio.youtube.com/'];
  for (const u of urls) {
    const data = { actions: [{ openPopupAction: { popup: { multiPageMenuRenderer: { sections: [{ multiPageMenuSectionRenderer: { items: [{ compactLinkRenderer: { navigationEndpoint: { urlEndpoint: { url: u } } } }] } }] } } } }] };
    const r = trimAccountMenuPayload(JSON.stringify(data), DEFAULT_CONFIG);
    assert.ok(r.trimmedItems >= 1, u);
  }
});

test('menus: guide hidden urls', () => {
  const moreYt = {
    items: [{
      guideSectionRenderer: {
        formattedTitle: { simpleText: 'More from YouTube' },
        items: [
          { guideEntryRenderer: { navigationEndpoint: { urlEndpoint: { url: 'https://music.youtube.com/feed' } } } },
          { guideEntryRenderer: { navigationEndpoint: { urlEndpoint: { url: 'https://studio.youtube.com/' } } } },
        ],
      },
    }],
  };
  assert.ok(trimGuidePayload(JSON.stringify(moreYt), DEFAULT_CONFIG).trimmedItems >= 1, 'moreYt host URLs');
  for (const u of ['/reporthistory?a=1', '/my_videos', '/feed/storefront#x']) {
    const data = { items: [{ guideSectionRenderer: { formattedTitle: { simpleText: 'More' }, items: [{ guideEntryRenderer: { navigationEndpoint: { urlEndpoint: { url: u } } } }] } }] };
    const r = trimGuidePayload(JSON.stringify(data), DEFAULT_CONFIG);
    assert.ok(r.trimmedItems >= 1, `expected hidden guide trim for ${u}`);
  }
});

test('telemetry: scoping', async () => {
  const code = fs.readFileSync(new URL('../extension/telemetry-store.js', import.meta.url), 'utf8');
  const sandbox = { console, setTimeout, clearTimeout, Date, Math, Object, Array, Promise, URL, JSON };
  vm.runInNewContext(code, sandbox);
  const factory = sandbox.__YTHO_TELEMETRY_STORE__.createTelemetryStore;

  const ext = {
    runtime: { getManifest: () => ({ version: '9.9.10' }) },
    storage: { local: { get: async () => ({}), set: async () => {} } },
  };
  const store = factory(ext);
  await store.ingest({ newSession: true, ts: 1, deltas: { watchNextPrefetched: 50, watchNextHits: 5, hardResetsTriggered: 10 }, timings: { interactionMs: [250] } });
  let report = await store.getReport();
  // Now switch version to 9.9.56 by changing manifest
  ext.runtime.getManifest = () => ({ version: '9.9.56' });
  // ingest new session into current
  await store.ingest({ newSession: true, ts: 2, timings: { interactionMs: [40] } });
  report = await store.getReport();
  assert.equal(report.alertScope, 'currentVersion');
  assert.equal(report.alerts.length, 0);
  assert.equal(report.totals.hardResetsTriggered, 10);
  assert.equal(report.totals.watchNextPrefetched, 50);
  assert.equal(report.totals.watchNextHits, 5);

  // ingest bad watchNext into 9.9.56
  await store.ingest({ ts: 3, deltas: { watchNextPrefetched: 25, watchNextHits: 2 } });
  report = await store.getReport();
  assert.ok(report.alerts.includes('low watchNext prefetch hit rate (8%, n=25)'));

  // bump manifest to 9.9.99 with 0-session delta-only flush
  ext.runtime.getManifest = () => ({ version: '9.9.99' });
  await store.ingest({ ts: 4, deltas: {} });
  report = await store.getReport();
  assert.equal(report.alertScope, 'lifetime');
  assert.ok(report.alerts.length > 0);
});
