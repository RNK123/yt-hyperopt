import test from 'node:test';
import assert from 'node:assert/strict';

import {
  wtClosestAnchor,
  wtExtractPreviewWatchTarget,
  wtWalkAncestors,
} from '../src/core/watch-turbo/hover-dwell.js';
import { stripAdsFromFeedData, trimWatchNextObject } from '../src/core/payload-trimmer/feed-ads.js';
import { trimWatchNextPayload } from '../src/core/payload-trimmer.js';
import { installNetPipeline } from '../src/core/net-pipeline.js';
import { installTelemetrySilencer } from '../src/core/telemetry-silencer.js';
import { installSponsorBlock } from '../src/core/sponsorblock.js';
import { createWatchTurboPrefetcher } from '../src/core/watch-turbo/prefetch.js';

function makeDomNode(tagName, opts = {}) {
  const classes = new Set(opts.classes || []);
  const attrs = new Map(Object.entries(opts.attrs || {}));
  const node = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    id: opts.id || '',
    href: opts.href || attrs.get('href') || '',
    parentElement: opts.parentElement || null,
    classList: { contains: (c) => classes.has(c) },
    hasAttribute: (k) => attrs.has(k) || (k === 'href' && Boolean(opts.href)),
    getAttribute: (k) => attrs.get(k) ?? null,
    querySelector: opts.querySelector || (() => null),
    closest: opts.closest || (() => {
      throw new Error('closest() should not be called on a real parentElement tree');
    }),
    data: opts.data || null,
  };
  return node;
}

test('wtWalkAncestors resolves direct anchor, preview, logo, guide, and card in one pass without closest()', () => {
  const html = makeDomNode('html');
  const body = makeDomNode('body', { parentElement: html });
  const card = makeDomNode('ytd-rich-item-renderer', { parentElement: body });
  const anchor = makeDomNode('a', { href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', parentElement: card });
  const span = makeDomNode('span', { parentElement: anchor });

  const walk = wtWalkAncestors(span);
  assert.equal(walk.directAnchor, anchor);
  assert.equal(walk.card, card);
  assert.equal(walk.usedFallback, false);
  assert.equal(wtClosestAnchor(span, true), anchor);

  const previewHost = makeDomNode('ytd-video-preview', {
    parentElement: body,
    data: { navigationEndpoint: { watchEndpoint: { videoId: 'abc12345678' } } },
  });
  const previewPlayer = makeDomNode('div', { id: 'inline-preview-player', parentElement: previewHost });
  const previewChild = makeDomNode('div', { parentElement: previewPlayer });
  const previewTarget = wtExtractPreviewWatchTarget(previewChild);
  assert.equal(previewTarget?.videoId, 'abc12345678');

  const btn = makeDomNode('button', { parentElement: card });
  const icon = makeDomNode('span', { parentElement: btn });
  const blockedWalk = wtWalkAncestors(icon);
  assert.equal(blockedWalk.cardActionBlocked, true);
  assert.equal(blockedWalk.card, card);
});

test('watch-turbo caches localStorage caption prefs within TTL and invalidates on storage event', () => {
  let getItemCalls = 0;
  let stored = JSON.stringify({ data: JSON.stringify(['en', 'tr']) });
  const winListeners = new Map();
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/' },
    localStorage: {
      getItem(key) {
        if (key === 'yt-player-caption-language-preferences') {
          getItemCalls += 1;
          return stored;
        }
        return null;
      },
    },
    addEventListener(type, fn) {
      winListeners.set(type, fn);
    },
    fetch: async () => new Response('{}'),
    Response,
    Headers,
    AbortController,
    URL,
    ytcfg: { data_: { EXPERIMENT_FLAGS: {} } },
  };
  const doc = {
    readyState: 'complete',
    addEventListener() {},
    querySelector() { return null; },
  };
  const ctx = {
    win,
    doc,
    config: { enabled: true, warpWatchPrefetch: true, warpBrowsePrefetch: true },
    stats: {
      watchNextPrefetched: 0,
      getWatchPrefetched: 0,
      playerPrefetched: 0,
      browsePrefetched: 0,
      shortsPrefetched: 0,
    },
    natives: { setTimeout, clearTimeout },
  };

  const rt = {
    cap: { apiUrl: null, headers: {}, client: {} },
    nextC: new Map(),
    nextF: new Map(),
    gwC: new Map(),
    gwF: new Map(),
    plC: new Map(),
    plF: new Map(),
    brC: new Map(),
    brF: new Map(),
    shC: new Map(),
    shF: new Map(),
    apiUrl: (ep) => `/youtubei/v1/${ep}`,
    isStream: () => true,
  };
  createWatchTurboPrefetcher(ctx, rt, {});
  assert.deepEqual(rt.captionLangs(), ['en', 'tr']);
  assert.deepEqual(rt.captionLangs(), ['en', 'tr']);
  assert.equal(getItemCalls, 1, 'localStorage.getItem should be cached within TTL');

  stored = JSON.stringify({ data: JSON.stringify(['de']) });
  const storageHandler = winListeners.get('storage');
  assert.equal(typeof storageHandler, 'function');
  storageHandler({ key: 'yt-player-caption-language-preferences' });
  assert.deepEqual(rt.captionLangs(), ['de']);
  assert.equal(getItemCalls, 2, 'storage event should invalidate cached caption prefs');
});

test('payload-trimmer fast-skips common feed renderers, preserves trimmedItems, and splices /next with overlay key', () => {
  const feedData = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                richGridRenderer: {
                  contents: [
                    { richItemRenderer: { content: { videoRenderer: { videoId: 'aaaaaaaaaaa' } } } },
                    { richItemRenderer: { content: { shortsLockupViewModel: { entityId: 's1' } } } },
                    { richItemRenderer: { content: { adSlotRenderer: { adSlotMetadata: {} } } } },
                    { richGridRow: { contents: [] } },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };
  const feedRes = stripAdsFromFeedData(feedData, { enabled: true, trimWatchPayload: true });
  assert.equal(feedRes.trimmedItems, 1);
  assert.equal(feedData.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents.length, 3);

  const watchNext = {
    playerAds: [{ ad: 1 }],
    overlay: { someBenignOverlay: true },
    contents: {
      twoColumnWatchNextResults: {
        results: {
          results: {
            contents: [
              { videoPrimaryInfoRenderer: { title: 'Hello' } },
              { merchandiseShelfRenderer: { title: 'Merch' } },
            ],
          },
        },
        secondaryResults: {
          secondaryResults: {
            results: [
              { relatedChipCloudRenderer: { content: {} } },
              { compactVideoRenderer: { videoId: 'bbbbbbbbbbb' } },
              { adSlotRenderer: { adSlotMetadata: {} } },
              { lockupViewModel: { contentId: 'ccccccccccc' } },
            ],
          },
        },
      },
    },
  };
  const cfg = { enabled: true, trimWatchPayload: true, maxWatchRecommendations: 10, maxInlinePreviewPlayers: 1 };
  const raw = JSON.stringify(watchNext);
  const spliced = trimWatchNextPayload(raw, cfg);
  assert.ok(spliced.trimmedItems >= 2);
  const parsedSpliced = JSON.parse(spliced.text);
  assert.equal(parsedSpliced.playerAds, undefined);
  assert.deepEqual(parsedSpliced.overlay, { someBenignOverlay: true });

  const objCopy = JSON.parse(raw);
  const objRes = trimWatchNextObject(objCopy, cfg);
  assert.equal(spliced.trimmedItems, objRes.trimmedItems);
  assert.deepEqual(parsedSpliced, objCopy);
});

test('net-pipeline passes isSameOrigin hint to telemetry-silencer and silences same-origin telemetry', async () => {
  const fetched = [];
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
    navigator: { onLine: true },
    Response,
    fetch: async (input) => {
      fetched.push(String(input));
      return new Response('{"ok":true}', { status: 200 });
    },
  };
  const ctx = {
    win,
    config: { enabled: true, silenceTelemetry: true },
    stats: { telemetrySilenced: 0 },
    natives: { fetch: win.fetch },
  };
  const telemetry = installTelemetrySilencer(ctx);
  let sawSameOriginHint = null;
  installNetPipeline(ctx, {
    telemetry: {
      handleFetch(urlStr, isSameOrigin) {
        sawSameOriginHint = isSameOrigin;
        return telemetry.handleFetch(urlStr, isSameOrigin);
      },
    },
  });

  const res = await win.fetch('https://www.youtube.com/youtubei/v1/log_event?key=123');
  assert.equal(sawSameOriginHint, true);
  assert.equal(res.status, 200);
  assert.equal(ctx.stats.telemetrySilenced, 1);
  assert.equal(fetched.length, 0);
});

test('sponsorblock skips getElementById when activeSegments is empty and no bar was rendered', () => {
  let getByIdCalls = 0;
  const docListeners = new Map();
  const doc = {
    getElementById(id) {
      if (id === 'yt-hyperopt-sb-bar') getByIdCalls += 1;
      return null;
    },
    querySelector() { return null; },
    addEventListener(type, fn) { docListeners.set(type, fn); },
  };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', pathname: '/watch', search: '?v=dQw4w9WgXcQ' },
    addEventListener() {},
    fetch: async () => new Response('[]', { status: 404 }),
  };
  const ctx = {
    win,
    doc,
    config: { enabled: true, sponsorBlock: true, sponsorBlockCategories: ['sponsor'] },
    stats: { segmentsSkipped: 0 },
    natives: { setTimeout, clearTimeout },
  };
  installSponsorBlock(ctx);
  const callsAfterInit = getByIdCalls;
  const onDuration = docListeners.get('durationchange');
  if (onDuration) onDuration({ target: { tagName: 'VIDEO', duration: 120 } });
  assert.equal(getByIdCalls, callsAfterInit);
});
