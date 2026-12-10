import assert from 'node:assert/strict';
import test from 'node:test';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import {
  FEED_AD_OR_AMBIENT_SUBSTRING_RE,
  FEED_AD_SUBSTRING_RE,
  trimAccountMenuPayload,
  trimBrowseOrSearchPayload,
  trimGuidePayload,
  trimWatchNextObject,
  trimWatchNextPayload,
} from '../src/core/payload-trimmer.js';
import { installShieldIframeGuard } from '../src/core/player-shield/iframe-guard.js';
import { patchPlaybackPayload } from '../src/core/player-shield/payload.js';
import { classifyTelemetryUrl, installTelemetrySilencer } from '../src/core/telemetry-silencer.js';
import { hasLinkedCommentParam, storeBoundedGetWatch, wtCreateHoverDwell } from '../src/core/watch-turbo/body-utils.js';
import { extractBrowseTargetFromAnchor } from '../src/core/watch-turbo/extractors.js';
import { createWatchTurboFetchHandlers } from '../src/core/watch-turbo/fetch-handlers.js';
import { attachWatchTurboInteractions } from '../src/core/watch-turbo/interactions.js';
import { shouldUseSplitWatch, startSplitWatchPrefetch } from '../src/core/watch-turbo/split-watch.js';

test('payload-trimmer: cinematicContainerRenderer only triggers browse parse when disableAmbientMode is true', () => {
  assert.equal(FEED_AD_SUBSTRING_RE.test('{"pageVisualEffects":[{"cinematicContainerRenderer":{}}]}'), false);
  assert.equal(FEED_AD_OR_AMBIENT_SUBSTRING_RE.test('{"pageVisualEffects":[{"cinematicContainerRenderer":{}}]}'), true);

  const raw = JSON.stringify({
    pageVisualEffects: [{ cinematicContainerRenderer: { gradientColorConfig: [] } }],
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{ tabRenderer: { content: { richGridRenderer: { contents: [{ richItemRenderer: { content: { videoRenderer: { videoId: 'v1' } } } }] } } } }],
      },
    },
  });

  const kept = trimBrowseOrSearchPayload(raw, { ...DEFAULT_CONFIG, enabled: true, trimWatchPayload: true, disableAmbientMode: false });
  assert.equal(kept.text, raw);
  assert.equal(kept.trimmedItems, 0);

  const trimmed = trimBrowseOrSearchPayload(raw, { ...DEFAULT_CONFIG, enabled: true, trimWatchPayload: true, disableAmbientMode: true });
  assert.equal(trimmed.trimmedItems, 1);
  const parsed = JSON.parse(trimmed.text);
  assert.equal(parsed.pageVisualEffects, undefined);
  assert.equal(parsed.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents.length, 1);
});

test('payload-trimmer: in-place compaction strips feed ads, empty rows, watch-next promoted items, and menus', () => {
  const feedRaw = JSON.stringify({
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                richGridRenderer: {
                  masthead: { adSlotRenderer: {} },
                  contents: [
                    { richItemRenderer: { content: { videoRenderer: { videoId: 'keep1' } } } },
                    { richItemRenderer: { content: { adSlotRenderer: { id: 'ad1' } } } },
                    { richGridRow: { contents: [{ richItemRenderer: { content: { adSlotRenderer: { id: 'ad2' } } } }] } },
                    { richGridRow: { contents: [{ richItemRenderer: { content: { lockupViewModel: { contentId: 'keep2' } } } }] } },
                    { continuationItemRenderer: { trigger: 'CONTINUATION_TRIGGER_ON_ITEM_SHOWN' } },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  });

  const feedRes = trimBrowseOrSearchPayload(feedRaw, { ...DEFAULT_CONFIG, enabled: true, trimWatchPayload: true });
  assert.equal(feedRes.trimmedItems, 3);
  const feedOut = JSON.parse(feedRes.text);
  const grid = feedOut.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer;
  assert.equal(grid.masthead, undefined);
  assert.equal(grid.contents.length, 3);
  assert.equal(grid.contents[0].richItemRenderer.content.videoRenderer.videoId, 'keep1');
  assert.equal(grid.contents[1].richGridRow.contents[0].richItemRenderer.content.lockupViewModel.contentId, 'keep2');
  assert.ok(grid.contents[2].continuationItemRenderer);

  const wnRaw = JSON.stringify({
    contents: {
      twoColumnWatchNextResults: {
        secondaryResults: {
          secondaryResults: {
            results: [
              { compactVideoRenderer: { videoId: 'v1' } },
              { adSlotRenderer: {} },
              { continuationItemRenderer: { token: 'tok1' } },
              { compactVideoRenderer: { videoId: 'v2' } },
              { compactVideoRenderer: { videoId: 'v3' } },
              { compactVideoRenderer: { videoId: 'v4' } },
              { compactVideoRenderer: { videoId: 'v5' } },
              { compactVideoRenderer: { videoId: 'v6' } },
              { compactVideoRenderer: { videoId: 'v7' } },
            ],
          },
        },
      },
    },
  });
  const wnRes = trimWatchNextPayload(wnRaw, { ...DEFAULT_CONFIG, enabled: true, trimWatchPayload: true, maxInitialSidebarItems: 6 });
  assert.equal(wnRes.trimmedItems, 2); // 1 ad + 1 over budget
  const wnOut = JSON.parse(wnRes.text).contents.twoColumnWatchNextResults.secondaryResults.secondaryResults.results;
  assert.equal(wnOut.length, 7); // 6 videos + 1 continuation at end
  assert.ok(wnOut[6].continuationItemRenderer);

  // Regression: [A, CONT, B] with dropped === 0 must NOT corrupt array or lose continuationItemRenderer
  const contMidData = {
    contents: {
      twoColumnWatchNextResults: {
        secondaryResults: {
          secondaryResults: {
            results: [
              { compactVideoRenderer: { videoId: 'A' } },
              { continuationItemRenderer: { token: 'CONT' } },
              { compactVideoRenderer: { videoId: 'B' } },
            ],
          },
        },
      },
    },
  };
  const contMidRes = trimWatchNextObject(contMidData, { ...DEFAULT_CONFIG, enabled: true, trimWatchPayload: true, maxInitialSidebarItems: 12 });
  assert.equal(contMidRes.uiTrimmed, 0);
  const contMidArr = contMidData.contents.twoColumnWatchNextResults.secondaryResults.secondaryResults.results;
  assert.equal(contMidArr.length, 3);
  assert.equal(contMidArr[0].compactVideoRenderer.videoId, 'A');
  assert.equal(contMidArr[1].compactVideoRenderer.videoId, 'B');
  assert.equal(contMidArr[2].continuationItemRenderer.token, 'CONT');

  const menuRaw = JSON.stringify({
    actions: [
      {
        openPopupAction: {
          popup: {
            multiPageMenuRenderer: {
              style: 'MULTI_PAGE_MENU_STYLE_TYPE_ACCOUNT',
              sections: [
                {
                  multiPageMenuSectionRenderer: {
                    items: [
                      { compactLinkRenderer: { icon: { iconType: 'YOUTUBE_STUDIO' } } },
                    ],
                  },
                },
                {
                  multiPageMenuSectionRenderer: {
                    items: [
                      { compactLinkRenderer: { icon: { iconType: 'ACCOUNT_BOX' } } },
                      { compactLinkRenderer: { icon: { iconType: 'HELP' } } },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    ],
  });
  const menuRes = trimAccountMenuPayload(menuRaw, { ...DEFAULT_CONFIG, enabled: true, cleanMenus: true });
  assert.equal(menuRes.trimmedItems, 2);
  const menuSections = JSON.parse(menuRes.text).actions[0].openPopupAction.popup.multiPageMenuRenderer.sections;
  assert.equal(menuSections.length, 1);
  assert.equal(menuSections[0].multiPageMenuSectionRenderer.items.length, 1);

  const guideRaw = JSON.stringify({
    items: [
      {
        guideSectionRenderer: {
          formattedTitle: { simpleText: 'Explore' },
          items: [
            { guideEntryRenderer: { icon: { iconType: 'TRENDING' }, navigationEndpoint: { browseEndpoint: { browseId: 'FEtrending' } } } },
            { guideEntryRenderer: { icon: { iconType: 'MUSIC' }, navigationEndpoint: { browseEndpoint: { browseId: 'FEexplore' } } } },
          ],
        },
      },
      {
        guideSectionRenderer: {
          items: [
            { guideEntryRenderer: { icon: { iconType: 'FLAG' }, navigationEndpoint: { browseEndpoint: { browseId: 'SPreport_history' } } } },
            { guideEntryRenderer: { icon: { iconType: 'SETTINGS' }, navigationEndpoint: { browseEndpoint: { browseId: 'SPaccount' } } } },
          ],
        },
      },
    ],
  });
  const guideRes = trimGuidePayload(guideRaw, { ...DEFAULT_CONFIG, enabled: true, cleanMenus: true });
  assert.equal(guideRes.trimmedItems, 3);
  const guideItems = JSON.parse(guideRes.text).items;
  assert.equal(guideItems.length, 1);
  assert.equal(guideItems[0].guideSectionRenderer.items.length, 1);
});

test('telemetry-silencer: zero-alloc classifyTelemetryUrl preserves exact classification parity', () => {
  const cases = [
    ['https://www.youtube.com/youtubei/v1/log_event?alt=json', 'json200'],
    ['https://www.youtube.com/youtubei/v1/log_interaction?key=abc', 'json200'],
    ['https://www.youtube.com/youtubei/v1/pcs/activeview?foo=1', 'json200'],
    ['https://www.youtube.com/youtubei/v1/error_204?foo=1', 'json200'],
    ['https://play.google.com/log?format=json', 'json200'],
    ['https://WWW.YOUTUBE.COM/api/stats/qoe?docid=abc', 'empty204'],
    ['https://RR1---SN.GOOGLEVIDEO.COM/generate_204', null],
    ['https://www.youtube.com/api/stats/qoe?docid=abc', 'empty204'],
    ['https://www.youtube.com/api/stats/atr?docid=abc', 'empty204'],
    ['https://www.youtube.com/api/stats/delayplay?docid=abc', 'empty204'],
    ['https://www.youtube.com/api/stats/ads?docid=abc', 'empty204'],
    ['https://www.youtube.com/ptracking?video_id=abc', 'empty204'],
    ['https://www.youtube.com/get_midroll_info?v=abc', 'empty204'],
    ['https://www.youtube.com/pagead/adview?ai=1', 'empty204'],
    ['https://www.youtube.com/pagead/interaction/?ai=1', 'empty204'],
    ['https://www.youtube.com/pcs/activeview?a=1', 'empty204'],
    ['https://www.youtube.com/generate_204', 'empty204'],
    ['https://www.youtube.com/csi_204?s=youtube', 'empty204'],
    ['https://www.youtube.com/error_204?a=1', 'empty204'],
    ['/api/stats/qoe?v=1', 'empty204'],
    ['/youtubei/v1/log_event', 'json200'],
    // Preserved endpoints
    ['https://www.youtube.com/api/stats/watchtime?docid=abc', null],
    ['https://www.youtube.com/api/stats/playback?docid=abc', null],
    ['https://www.youtube.com/api/timedtext?v=abc&stats=1', null],
    ['https://www.youtube.com/youtubei/v1/player?log_event=1', null],
    ['https://www.youtube.com/youtubei/v1/next?log_event=1', null],
    ['https://www.youtube.com/youtubei/v1/browse?log_event=1', null],
    ['https://www.youtube.com/youtubei/v1/get_watch?log_event=1', null],
    ['https://rr1---sn-abc.googlevideo.com/generate_204', null],
    ['https://r1.c.youtube.com/generate_204', null],
    // Precedence edge cases
    ['https://www.youtube.com/ptracking/api/timedtext', null],
    ['https://www.youtube.com/ptracking/youtubei/v1/log_event', 'json200'],
    ['https://www.youtube.com/foo/../api/stats/qoe', 'empty204'],
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', null],
  ];
  for (const [url, expected] of cases) {
    assert.equal(classifyTelemetryUrl(url), expected, `URL failed: ${url}`);
  }
});

test('telemetry-silencer: hoisted XHR spoof header getters behave identically for json200 and empty204', async () => {
  class MockXHR {
    open() {}
    send() {}
    abort() {}
    setRequestHeader() {}
    dispatchEvent() {}
  }
  const win = {
    location: { href: 'https://www.youtube.com/' },
    XMLHttpRequest: MockXHR,
    Event: class MockEvent { constructor(t) { this.type = t; } },
  };
  const stats = { telemetrySilenced: 0 };
  installTelemetrySilencer({ win, config: { ...DEFAULT_CONFIG, enabled: true, silenceTelemetry: true }, stats, useUnifiedFetch: true });

  const xhrJson = new win.XMLHttpRequest();
  xhrJson.open('POST', 'https://www.youtube.com/youtubei/v1/log_event', false);
  xhrJson.send('{}');
  assert.equal(xhrJson.status, 200);
  assert.equal(xhrJson.getResponseHeader('Content-Type'), 'application/json');
  assert.equal(xhrJson.getResponseHeader('X-Other'), null);
  assert.equal(xhrJson.getAllResponseHeaders(), 'content-type: application/json\r\n');

  const xhr204 = new win.XMLHttpRequest();
  xhr204.open('GET', 'https://www.youtube.com/api/stats/qoe?v=1', false);
  xhr204.send();
  assert.equal(xhr204.status, 204);
  assert.equal(xhr204.getResponseHeader('Content-Type'), null);
  assert.equal(xhr204.getAllResponseHeaders(), '');
});

test('split-watch: zero-copy cache streams splitChunks without eager concat and preserves lazy bytes/subarray contract', async () => {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const gwC = new Map();
  const gwF = new Map();
  const stats = { getWatchPrefetched: 0, getWatchHits: 0, getWatchCacheHits: 0 };
  const playerJson = JSON.stringify({ videoDetails: { videoId: 'zcVid000001' } });
  const nextJson = JSON.stringify({ contents: { twoColumnWatchNextResults: {} } });

  const rt = {
    nf: async (url) =>
      new Response(String(url).includes('player') ? playerJson : nextJson, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    gwC,
    gwF,
    wGen: 1,
    authHdr: () => ({}),
    apiUrl: (ep) => `/youtubei/v1/${ep}`,
    enc: () => enc,
    cap: {},
    capCtx() {},
  };
  const com = { emitGv() {}, isLcFor: () => false, tapClone() {} };
  const entry = { claimed: false, abortController: new AbortController() };
  const rec = await startSplitWatchPrefetch(
    { win: globalThis, config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true }, stats },
    rt,
    com,
    { videoId: 'zcVid000001' },
    'gw:zcVid000001:::',
    { context: {}, playerRequest: { videoId: 'zcVid000001' }, watchNextRequest: { videoId: 'zcVid000001' } },
    { urgent: false, priority: 'high', lowPriority: false, startGen: 1, abortController: entry.abortController, entry, releaseSlot() {} }
  );

  assert.ok(rec);
  assert.ok(rec.splitChunks, 'record should store splitChunks for zero-copy streaming');
  assert.ok(rec.byteLength > 0);

  // storeBoundedGetWatch accounts bytes without touching lazy bytes getter
  const testMap = new Map();
  storeBoundedGetWatch(testMap, 'k1', rec, 6, rec.byteLength + 10);
  assert.equal(testMap.size, 1);

  // Serve via fetch-handlers zero-copy ReadableStream path
  const handlers = createWatchTurboFetchHandlers(
    { win: globalThis, config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true }, stats, natives: { setTimeout }, useUnifiedFetch: true },
    rt,
    com,
    { invFeed() {} },
    { boost() {} },
    {}
  );
  const res = await handlers(
    '/youtubei/v1/get_watch',
    { method: 'POST', body: JSON.stringify({ playerRequest: { videoId: 'zcVid000001' }, watchNextRequest: { videoId: 'zcVid000001' } }) },
    '/youtubei/v1/get_watch',
    async () => { throw new Error('should hit cache'); },
    null,
    null,
    'get_watch'
  );
  const streamed = JSON.parse(await res.text());
  assert.equal(streamed.length, 2);
  assert.equal(streamed[0].playerResponse.videoDetails.videoId, 'zcVid000001');
  assert.ok(streamed[1].watchNextResponse.contents.twoColumnWatchNextResults);

  // Lazy bytes / chunk1Bytes / chunk2Bytes contract still holds
  assert.ok(rec.bytes instanceof Uint8Array);
  assert.equal(rec.chunk1Bytes.buffer, rec.bytes.buffer);
  assert.equal(rec.chunk2Bytes.buffer, rec.bytes.buffer);
  assert.equal(rec.chunk1Bytes.byteLength + rec.chunk2Bytes.byteLength, rec.bytes.byteLength);
  assert.equal(JSON.parse(dec.decode(rec.bytes)).length, 2);
});

test('split-watch: shouldUseSplitWatch caches Firefox UA per win in WeakMap', () => {
  const rt = { bufferedGw: false, enc: () => new TextEncoder() };
  const ffWin = { navigator: { userAgent: 'Mozilla/5.0 Firefox/135.0' }, ReadableStream, Response };
  const chWin = { navigator: { userAgent: 'Mozilla/5.0 Chrome/135.0' }, ReadableStream, Response };
  assert.equal(shouldUseSplitWatch(ffWin, rt), true);
  assert.equal(shouldUseSplitWatch(chWin, rt), false);
  // Cached result on same win
  assert.equal(shouldUseSplitWatch(ffWin, rt), true);
});

test('hover & extractors: shared pointerover/pointerout dispatcher, fast-exit /watch & /shorts/, and hasLinkedCommentParam', () => {
  // 1. hasLinkedCommentParam boundary checks
  const fakeWin = { location: { origin: 'https://www.youtube.com' } };
  assert.equal(hasLinkedCommentParam(fakeWin, 'https://www.youtube.com/watch?v=abclc123456'), false);
  assert.equal(hasLinkedCommentParam(fakeWin, 'https://www.youtube.com/watch?v=abc&lc=Ugx123'), true);
  assert.equal(hasLinkedCommentParam(fakeWin, 'https://www.youtube.com/watch?v=abc&lc'), true);
  assert.equal(hasLinkedCommentParam(fakeWin, 'https://www.youtube.com/watch?lc=Ugx123'), true);
  assert.equal(hasLinkedCommentParam(fakeWin, 'https://www.youtube.com/watch?v=abc&lcx=1'), false);
  assert.equal(hasLinkedCommentParam(fakeWin, 'https://www.youtube.com/watch?v=abc#lc=1'), false);
  assert.equal(hasLinkedCommentParam(fakeWin, 'https://www.youtube.com/watch?v=abc&%6cc=1'), true);

  // 2. extractBrowseTargetFromAnchor fast-exits on /watch and /shorts/ before closest()
  let closestCalls = 0;
  const watchAnchor = {
    href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    closest() { closestCalls += 1; return null; },
  };
  const shortsAnchor = {
    href: 'https://www.youtube.com/shorts/abcdefghijk',
    closest() { closestCalls += 1; return null; },
  };
  assert.equal(extractBrowseTargetFromAnchor(watchAnchor, 'https://www.youtube.com'), null);
  assert.equal(extractBrowseTargetFromAnchor(shortsAnchor, 'https://www.youtube.com'), null);
  assert.equal(closestCalls, 0);

  // 3. Shared pointerover/pointerout dispatcher attaches only 1 listener pair per doc
  const listeners = new Map();
  const doc = {
    readyState: 'complete',
    hidden: false,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };
  const ctx = { doc, natives: { setTimeout, clearTimeout } };
  let resolvedA = 0;
  let resolvedB = 0;
  wtCreateHoverDwell(ctx, {
    isEnabled: () => true,
    allowPointer: () => true,
    resolve(_ev, _el, direct) { resolvedA += 1; return direct ? { key: 'a', host: direct } : null; },
    onDwell() {},
  });
  wtCreateHoverDwell(ctx, {
    isEnabled: () => true,
    allowPointer: () => true,
    resolve(_ev, _el, direct) { resolvedB += 1; return direct ? { key: 'b', host: direct } : null; },
    onDwell() {},
  });
  assert.equal(listeners.get('pointerover').length, 1);
  assert.equal(listeners.get('pointerout').length, 1);

  let anchorClosestCount = 0;
  const target = {
    nodeType: 1,
    closest(sel) {
      anchorClosestCount += 1;
      return sel === 'a[href]' ? { href: '/watch?v=1' } : null;
    },
  };
  listeners.get('pointerover')[0]({ target, pointerType: 'mouse' });
  assert.equal(anchorClosestCount, 1, 'directAnchor should be resolved once across both hover dwell consumers');
  assert.equal(resolvedA, 1);
  assert.equal(resolvedB, 1);
  // Same target repeated without pointerout is skipped
  listeners.get('pointerover')[0]({ target, pointerType: 'mouse' });
  assert.equal(anchorClosestCount, 1);
  assert.equal(resolvedA, 1);
  assert.equal(resolvedB, 1);
});

test('interactions: pointerdown does not duplicate wtClosestAnchor walks on non-anchor targets', () => {
  const listeners = new Map();
  const doc = {
    readyState: 'complete',
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };
  const win = { location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/' } };
  attachWatchTurboInteractions(
    { win, doc, config: { ...DEFAULT_CONFIG, enabled: true }, natives: { setTimeout, clearTimeout } },
    { seekBoost() {}, clrNav() {}, setPend() {}, isStream: () => false, navVid: () => null },
    { getWatch() {}, next() {}, shorts() {}, browse() {}, search() {} },
    { boost() {}, wrapYt() {} }
  );

  let aHrefLookups = 0;
  const nonAnchorEl = {
    nodeType: 1,
    closest(sel) {
      if (sel === 'a[href]') aHrefLookups += 1;
      return null;
    },
  };
  for (const fn of listeners.get('pointerdown') || []) {
    fn({ target: nonAnchorEl, button: 0 });
  }
  assert.equal(aHrefLookups, 1, 'a[href] closest() must only be called once on non-anchor pointerdown');
});

test('iframe-guard: zero-closure fragment insert preserves about:blank wrapping and win.frames O(1) path', () => {
  const wrappedFlags = { fetchWrapped: false };
  const fakeChildWin = {
    location: { href: 'about:blank' },
    fetch: () => Promise.resolve({}),
    Request: class FakeReq {},
    XMLHttpRequest: class FakeXhr {},
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    TextEncoder: class FakeTE { encode(s) { return new Uint8Array([s.length]); } },
  };
  const origFetch = fakeChildWin.fetch;
  const frames = [];
  class FakeNode {
    appendChild(node) {
      if (node.nodeType === 11 && node._hasIframe) frames.push(fakeChildWin);
      return node;
    }
    insertBefore(node, _ref) {
      if (node.tagName === 'IFRAME') frames.push(fakeChildWin);
      return node;
    }
  }
  class MockHTMLIFrameElement {
    constructor(src, cw) {
      this.nodeType = 1;
      this.tagName = 'IFRAME';
      this.src = src;
      this._cw = cw;
    }
    get contentWindow() { return this._cw; }
    get contentDocument() { return { defaultView: this._cw }; }
  }
  const win = {
    frames,
    Node: FakeNode,
    HTMLIFrameElement: MockHTMLIFrameElement,
    document: {},
  };
  installShieldIframeGuard(win, { ...DEFAULT_CONFIG, enabled: true, proactiveAdShield: true }, {});

  const parent = new FakeNode();
  parent.isConnected = true;
  const blankIframe = new MockHTMLIFrameElement('about:blank', fakeChildWin);
  const frag = { nodeType: 11, firstElementChild: blankIframe, _hasIframe: true };
  parent.appendChild(frag);
  assert.equal(blankIframe.contentWindow, fakeChildWin);
  wrappedFlags.fetchWrapped = fakeChildWin.fetch !== origFetch;
  assert.equal(wrappedFlags.fetchWrapped, true);

  // Also verify player-shield payload helper zero-alloc adPlaybackContext check
  const res = patchPlaybackPayload(
    {
      context: { client: { clientName: 'WEB' } },
      videoId: 'v1234567890',
      playbackContext: { adPlaybackContext: { pyv: true }, contentPlaybackContext: { lactMilliseconds: '1' } },
    },
    'pyv'
  );
  assert.equal(res.modified, false);
});
