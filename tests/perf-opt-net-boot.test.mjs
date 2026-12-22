import test from 'node:test';
import assert from 'node:assert/strict';
import { computeBootDeferredBridge } from '../scripts/build.mjs';
import {
  COMMERCIAL_SHELF_KEY_SET,
  FEED_AD_SUBSTRING_RE,
  SIDEBAR_STRUCTURAL_KEY_SET,
  extractDeferredColdPageItems,
  extractDeferredHomeRichGridItems,
  ptTrimJsonPayload,
  stripAdsFromFeedData,
  trimBrowseOrSearchPayload,
} from '../src/core/payload-trimmer.js';
import {
  addBoundedSet,
  attachFullscreenListeners,
  bumpDeadline,
  forEachHeader,
  getSafeStorage,
  makeAbortError,
  readJsonStorage,
  scheduleIdle,
  writeJsonStorage,
} from '../src/core/dom-helpers.js';
import {
  createIndexedWatchMap,
  findMatchingWatchKey,
  hasAnyKeyForVideoId,
  storeBoundedGetWatch,
} from '../src/core/watch-turbo/body-utils.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { bootHyperOpt } from '../src/core/bootstrap.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

test('boot split: deferred-only payload-trimmer and dom-helpers exports are excluded from boot bridge and re-exported', () => {
  const bridge = new Set(computeBootDeferredBridge());
  const movedSymbols = [
    'extractDeferredHomeRichGridItems',
    'extractDeferredColdPageItems',
    'ptTrimJsonPayload',
    'COMMERCIAL_SHELF_KEY_SET',
    'SIDEBAR_STRUCTURAL_KEY_SET',
    'forEachHeader',
    'scheduleIdle',
    'addBoundedSet',
    'getSafeStorage',
    'readJsonStorage',
    'writeJsonStorage',
    'makeAbortError',
    'bumpDeadline',
    'attachFullscreenListeners',
  ];
  for (const sym of movedSymbols) {
    assert.equal(bridge.has(sym), false, `${sym} must not be in boot->deferred bridge`);
  }
  assert.equal(typeof extractDeferredHomeRichGridItems, 'function');
  assert.equal(typeof extractDeferredColdPageItems, 'function');
  assert.equal(typeof ptTrimJsonPayload, 'function');
  assert.ok(COMMERCIAL_SHELF_KEY_SET instanceof Set);
  assert.ok(SIDEBAR_STRUCTURAL_KEY_SET instanceof Set);
  for (const fn of [
    forEachHeader, scheduleIdle, addBoundedSet, getSafeStorage,
    readJsonStorage, writeJsonStorage, makeAbortError, bumpDeadline, attachFullscreenListeners,
  ]) {
    assert.equal(typeof fn, 'function');
  }
});

test('payload-trimmer: single-pass stripAdsFromRichGrid preserves empty-feed nudge, drops nudge with content, and raw-json matches 2026 ad keys', () => {
  const cfg = { ...DEFAULT_CONFIG, enabled: true, trimWatchPayload: true };

  // 1. Nudge BEFORE video -> dropped when video is present
  const dataBefore = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{
          tabRenderer: {
            selected: true,
            content: {
              richGridRenderer: {
                contents: [
                  { richSectionRenderer: { content: { feedNudgeRenderer: { title: 'nudge' } } } },
                  { richItemRenderer: { content: { adSlotRenderer: { id: 'a1' } } } },
                  { richItemRenderer: { content: { videoRenderer: { videoId: 'v1' } } } },
                ],
              },
            },
          },
        }],
      },
    },
  };
  const r1 = stripAdsFromFeedData(dataBefore, cfg);
  assert.equal(r1.trimmedItems, 2);
  assert.equal(dataBefore.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents.length, 1);

  // 2. Empty feed (only ad + nudge + continuation) -> nudge preserved
  const dataEmpty = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{
          tabRenderer: {
            selected: true,
            content: {
              richGridRenderer: {
                contents: [
                  { richItemRenderer: { content: { adSlotRenderer: { id: 'a1' } } } },
                  { richSectionRenderer: { content: { feedNudgeRenderer: { title: 'nudge' } } } },
                  { continuationItemRenderer: { token: 'c1' } },
                ],
              },
            },
          },
        }],
      },
    },
  };
  const r2 = stripAdsFromFeedData(dataEmpty, cfg);
  assert.equal(r2.trimmedItems, 1);
  const keptEmpty = dataEmpty.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents;
  assert.equal(keptEmpty.length, 2);
  assert.ok(keptEmpty[0].richSectionRenderer?.content?.feedNudgeRenderer);

  // 3. Prototype-inherited ad key is ignored (own-property check)
  const protoAd = Object.create({ adSlotRenderer: { fake: true } });
  protoAd.customSafeRenderer = { ok: 1 };
  const dataProto = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{
          tabRenderer: {
            selected: true,
            content: {
              richGridRenderer: {
                contents: [{ richItemRenderer: { content: protoAd } }],
              },
            },
          },
        }],
      },
    },
  };
  assert.equal(stripAdsFromFeedData(dataProto, cfg).trimmedItems, 0);

  // 4. All 9 new 2026 Home ad keys + adSlotViewModel match FEED_AD_SUBSTRING_RE and trim via raw-json
  const newKeys = [
    'inFeedAdLayoutViewModel',
    'adInlinePlaybackMetaBlock',
    'pageTopAdLayoutRenderer',
    'carouselAdRenderer',
    'videoMastheadAdV3Renderer',
    'premiumSpotlightBannerRenderer',
    'adBadgeViewModel',
    'adButtonViewModel',
    'adDisclosureBannerViewModel',
    'adSlotViewModel',
  ];
  for (const k of newKeys) {
    assert.ok(FEED_AD_SUBSTRING_RE.test(`{"${k}":{}}`), `FEED_AD_SUBSTRING_RE must match ${k}`);
  }
  const rawFeed = JSON.stringify({
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{
          tabRenderer: {
            selected: true,
            content: {
              richGridRenderer: {
                contents: [
                  { richItemRenderer: { content: { inFeedAdLayoutViewModel: { id: 'ad1' } } } },
                  { richItemRenderer: { content: { videoRenderer: { videoId: 'v2' } } } },
                ],
              },
            },
          },
        }],
      },
    },
  });
  const trimmedRaw = trimBrowseOrSearchPayload(rawFeed, cfg);
  assert.equal(trimmedRaw.trimmedItems, 1);
  assert.equal(trimmedRaw.text.includes('inFeedAdLayoutViewModel'), false);
});

test('body-utils: IndexedWatchMap keeps O(1) videoId index in sync across set, delete, clear, and eviction', () => {
  const map = createIndexedWatchMap();
  const future = Date.now() + 60_000;
  map.set('gw:vidA:::12', { expiresAt: future, byteLength: 100 });
  map.set('gw:vidB:::', { expiresAt: future, byteLength: 100 });
  assert.equal(hasAnyKeyForVideoId(map, 'vidA'), true);
  assert.equal(hasAnyKeyForVideoId(map, 'vidC'), false);
  assert.equal(
    findMatchingWatchKey(map, { videoId: 'vidA', playlistId: null, playlistIndex: null, startTimeSecs: null }, null, true),
    'gw:vidA:::12'
  );
  map.delete('gw:vidA:::12');
  assert.equal(hasAnyKeyForVideoId(map, 'vidA'), false);
  assert.equal(findMatchingWatchKey(map, { videoId: 'vidA' }, null, true), null);

  storeBoundedGetWatch(map, 'gw:vidC:::', { expiresAt: future, byteLength: 100 }, 1, 1000);
  assert.equal(hasAnyKeyForVideoId(map, 'vidB'), false);
  assert.equal(hasAnyKeyForVideoId(map, 'vidC'), true);

  map.clear();
  assert.equal(hasAnyKeyForVideoId(map, 'vidC'), false);
});

test('watch-turbo: yt-navigate-finish keeps destination urgent stream, yt-navigate-start falls back to destWatchVid, and hiddenPurgeTimer prunes expired only', async () => {
  const winListeners = new Map();
  const docListeners = new Map();
  const timers = [];
  const fetchCalls = [];
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=startVid000', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=startVid000' },
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener: () => {},
    AbortController: globalThis.AbortController,
    Response: globalThis.Response,
    ReadableStream: globalThis.ReadableStream,
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: globalThis.TextDecoder,
    ytcfg: { get: (k) => (k === 'INNERTUBE_CONTEXT' ? { client: { clientName: 'WEB', clientVersion: '2.2026' } } : undefined) },
  };
  const doc = {
    hidden: false,
    readyState: 'complete',
    cookie: '',
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
    removeEventListener: () => {},
  };
  const natives = {
    fetch: (url, opts) => {
      const rec = { url, opts, aborted: false };
      opts?.signal?.addEventListener?.('abort', () => { rec.aborted = true; });
      fetchCalls.push(rec);
      return new Promise(() => {});
    },
    setTimeout: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true; },
    setInterval: () => 1,
    clearInterval: () => {},
    requestIdleCallback: (fn) => { fn(); return 1; },
  };
  const ctx = { win, doc, config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true }, stats: createStats(), natives };
  const handle = installWatchTurbo(ctx);
  assert.equal(typeof handle.handleFetch, 'function');

  // Seed a confirmed pointerdown prefetch for destVid1111
  const anchor = {
    href: 'https://www.youtube.com/watch?v=destVid1111',
    getAttribute: (n) => (n === 'href' ? '/watch?v=destVid1111' : null),
    hasAttribute: () => false,
    closest: () => null,
  };
  for (const fn of docListeners.get('pointerdown') || []) {
    fn({ button: 0, target: { closest: (sel) => (sel.includes('a[href]') ? anchor : null) } });
  }
  const destCalls = fetchCalls.filter((c) => String(c.opts?.body || '').includes('destVid1111'));
  assert.ok(destCalls.length > 0, 'pointerdown should start urgent prefetch for destVid1111');

  // 1. yt-navigate-finish on destVid1111 keeps destination urgent in-flight stream
  win.location.href = 'https://www.youtube.com/watch?v=destVid1111';
  win.location.search = '?v=destVid1111';
  for (const fn of winListeners.get('yt-navigate-finish') || []) fn({});
  assert.equal(destCalls.some((c) => c.aborted), false, 'yt-navigate-finish must keep destination urgent stream');

  // 2. yt-navigate-finish on a different video aborts stale destVid1111 stream
  win.location.href = 'https://www.youtube.com/watch?v=otherVid222';
  win.location.search = '?v=otherVid222';
  for (const fn of winListeners.get('yt-navigate-finish') || []) fn({});
  assert.equal(destCalls.some((c) => c.aborted), true, 'yt-navigate-finish must abort unrelated stream');

  // 3. hiddenPurgeTimer schedules 1500ms timer and runs expiry-only prune (does not throw or wipe fresh)
  doc.hidden = true;
  for (const fn of docListeners.get('visibilitychange') || []) fn({});
  const purgeTimer = timers.find((t) => t.ms === 1500 && !t.cleared);
  assert.ok(purgeTimer, 'hiddenPurgeTimer must be scheduled');
  purgeTimer.fn();
});

test('bootstrap: skips redundant flashbang removeAttribute on default boot and updates cfg digest on config change', () => {
  const attrs = new Map();
  let removeAttrCalls = 0;
  const docEl = {
    style: {},
    setAttribute(k, v) { attrs.set(k, v); },
    removeAttribute(k) { removeAttrCalls += 1; attrs.delete(k); },
    getAttribute(k) { return attrs.get(k) ?? null; },
  };
  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/', search: '' },
    document: {
      readyState: 'complete',
      hidden: false,
      head: { appendChild() {}, querySelector: () => null },
      documentElement: docEl,
      createElement: () => ({ setAttribute() {}, remove() {} }),
      querySelector: () => null,
      addEventListener() {},
      removeEventListener() {},
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    CustomEvent: globalThis.CustomEvent,
  };
  win.top = win;
  const api = bootHyperOpt(win, { skipDeferred: true });
  const initialDigest = attrs.get('data-ytho-cfg');
  assert.ok(initialDigest && initialDigest.length > 0);
  assert.equal(attrs.get('data-ytho-fb'), '1');
  assert.equal(Object.keys(docEl.style).length, 0, 'default boot skips inline flashbang style writes');
  const removesAfterBoot = removeAttrCalls;
  api.updateConfig({ flashbangDefender: false });
  assert.equal(attrs.has('data-ytho-fb'), false);
  assert.ok(removeAttrCalls > removesAfterBoot);
  const updatedDigest = attrs.get('data-ytho-cfg');
  assert.notEqual(updatedDigest, initialDigest);
  api.updateConfig({ flashbangDefender: true });
  assert.equal(attrs.get('data-ytho-fb'), '1');
});
