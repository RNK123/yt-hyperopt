import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { patchSerializedPlayerFlags } from '../src/core/ytcfg-patcher.js';
import {
  stripAdsFromFeedData,
  trimBrowseOrSearchPayload,
  trimWatchNextObject,
  trimWatchNextPayload,
} from '../src/core/payload-trimmer.js';
import { mrPruneActivePageDom } from '../src/core/memory-reclaimer/dom-pruner.js';
import { TRANSPARENT_1X1_GIF, installMemoryReclaimer } from '../src/core/memory-reclaimer.js';
import {
  GET_WATCH_CACHE_TTL_MS,
  MAX_GET_WATCH_CACHE_BYTES,
  MAX_GET_WATCH_CACHE_ENTRIES,
  MAX_GET_WATCH_TOTAL_CACHE_BYTES,
  WT_EXPLICIT_HOME_TTL_MS,
  WT_EXPLICIT_SUBS_TTL_MS,
} from '../src/core/watch-turbo/constants.js';
import { installDomWriteDedup } from '../src/core/dom-write-dedup.js';
import { installFlashbangDefender } from '../src/core/flashbang-defender.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('cold-load split keeps watch-comments and dom-write-dedup out of Phase A core.js', () => {
  const buildSrc = fs.readFileSync(path.join(ROOT, 'scripts/build.mjs'), 'utf8');
  const bootBlock = buildSrc.match(/const CORE_BOOT_FILES = \[([\s\S]*?)\];/)?.[1] || '';
  const deferredBlock = buildSrc.match(/const CORE_DEFERRED_FILES = \[([\s\S]*?)\];/)?.[1] || '';

  assert.equal(bootBlock.includes('watch-comments.js'), false);
  assert.equal(bootBlock.includes('dom-write-dedup.js'), false);
  assert.equal(deferredBlock.includes('watch-comments.js'), true);
  assert.equal(deferredBlock.includes('dom-write-dedup.js'), true);

  const coreDist = path.join(ROOT, 'dist/firefox-extension/core.js');
  const deferredDist = path.join(ROOT, 'dist/firefox-extension/core-deferred.js');
  if (fs.existsSync(coreDist) && fs.existsSync(deferredDist)) {
    const coreCode = fs.readFileSync(coreDist, 'utf8');
    const deferredCode = fs.readFileSync(deferredDist, 'utf8');
    assert.equal(coreCode.includes('#movie_player, #shorts-player, #shorts-container, #shorts-inner-container, #anchored-panel'), false);
    assert.equal(coreCode.includes('ythoGhostFn'), false);
    assert.equal(deferredCode.includes('#movie_player, #shorts-player, #shorts-container, #shorts-inner-container, #anchored-panel'), true);
    assert.equal(deferredCode.includes('ythoGhostFn'), true);
  }
});

test('patchSerializedPlayerFlags prefix-grouped matcher handles edge cases accurately', () => {
  const overrides = {
    web_foo: 'false',
    web_foobar: 'true',
    alpha: '1',
    beta: '0',
    empty_val: 'yes',
    missing_flag: 'added',
  };

  const input =
    'xweb_foo=true&web_foobar=false&val=web_foo&alpha&beta&empty_val=&web_foo=true&web_foo=false';
  const res = patchSerializedPlayerFlags(input, overrides);

  assert.equal(
    res.text,
    'xweb_foo=true&web_foobar=true&val=web_foo&alpha=1&beta=0&empty_val=yes&web_foo=false&web_foo=false&missing_flag=added'
  );
  assert.equal(res.changed, 6);

  // Re-running on already-patched output is a zero-change no-op
  const res2 = patchSerializedPlayerFlags(res.text, overrides);
  assert.equal(res2.text, res.text);
  assert.equal(res2.changed, 0);
});

test('trimBrowseOrSearchPayload zero-parse SIMD precheck matches stripAdsFromFeedData', () => {
  const cleanFeed = {
    responseContext: { serviceTrackingParams: [{ service: 'GFEEDBACK', params: [] }] },
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                richGridRenderer: {
                  contents: [
                    { richItemRenderer: { content: { videoRenderer: { videoId: 'abc12345678' } } } },
                    { continuationItemRenderer: { trigger: 'CONTINUATION_TRIGGER_ON_ITEM_SHOWN' } },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };
  const cfg = { ...DEFAULT_CONFIG, enabled: true, trimWatchPayload: true, disableAmbientMode: true };
  const cleanRaw = JSON.stringify(cleanFeed);
  const cleanTrimmed = trimBrowseOrSearchPayload(cleanRaw, cfg);
  assert.ok(cleanTrimmed && typeof cleanTrimmed.text === 'string');
  const cleanParsed = JSON.parse(cleanTrimmed.text);
  assert.equal(cleanParsed.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents.length, 2);

  const adFeed = {
    responseContext: { serviceTrackingParams: [{ service: 'CSI', params: [] }] },
    playerAds: [{ id: 1 }],
    adSlots: [{ id: 2 }],
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                richGridRenderer: {
                  contents: [
                    { richItemRenderer: { content: { adSlotRenderer: { id: 'ad1' } } } },
                    { richItemRenderer: { content: { videoRenderer: { videoId: 'keep0000001' } } } },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };
  const adRaw = JSON.stringify(adFeed);
  const adTrimmed = trimBrowseOrSearchPayload(adRaw, cfg);
  assert.ok(adTrimmed && typeof adTrimmed.text === 'string');
  const expected = structuredClone(adFeed);
  delete expected.responseContext.serviceTrackingParams;
  stripAdsFromFeedData(expected, cfg);
  assert.deepEqual(JSON.parse(adTrimmed.text), expected);
});

test('trimWatchNextPayload zero-parse fast path matches trimWatchNextObject across all cases', () => {
  const cfg = {
    ...DEFAULT_CONFIG,
    enabled: true,
    trimWatchPayload: true,
    disableAmbientMode: true,
    maxInitialSidebarItems: 10,
  };

  const makeItems = (n) => {
    const arr = [];
    for (let i = 0; i < n; i++) {
      arr.push({ compactVideoRenderer: { videoId: `vid${String(i).padStart(8, '0')}` } });
    }
    arr.push({ continuationItemRenderer: { trigger: 'CONTINUATION_TRIGGER_ON_ITEM_SHOWN' } });
    return arr;
  };

  const cases = [
    {
      name: 'plain watch next with 25 items + continuation + ads + cinematic effect',
      payload: {
        responseContext: { serviceTrackingParams: [{ service: 'CSI' }] },
        playerAds: [{ ad: 1 }],
        adSlots: [{ slot: 1 }],
        pageVisualEffects: [{ cinematicContainerRenderer: { x: 1 } }],
        contents: {
          twoColumnWatchNextResults: {
            results: {
              results: {
                contents: [
                  { videoPrimaryInfoRenderer: { title: { runs: [{ text: 'Main' }] } } },
                  { merchandiseShelfRenderer: { title: 'Merch', items: [1, 2] } },
                  { itemSectionRenderer: { targetId: 'comments-section', contents: [] } },
                ],
              },
            },
            secondaryResults: {
              secondaryResults: {
                results: [
                  { promotedSparklesWebRenderer: { ad: true } },
                  ...makeItems(25),
                ],
              },
            },
          },
        },
      },
    },
    {
      name: 'mixed pageVisualEffects + ad engagementPanel',
      payload: {
        pageVisualEffects: [
          { cinematicContainerRenderer: { x: 1 } },
          { otherVisualEffectRenderer: { keep: true } },
        ],
        engagementPanels: [
          { engagementPanelSectionListRenderer: { panelIdentifier: 'engagement-panel-ads', content: {} } },
          { engagementPanelSectionListRenderer: { panelIdentifier: 'engagement-panel-comments-section', content: {} } },
        ],
        contents: {
          twoColumnWatchNextResults: {
            secondaryResults: {
              secondaryResults: {
                results: makeItems(12),
              },
            },
          },
        },
      },
    },
    {
      name: 'complex richThumbnail fallback preserves identical trimming',
      payload: {
        contents: {
          twoColumnWatchNextResults: {
            secondaryResults: {
              secondaryResults: {
                results: [
                  {
                    compactVideoRenderer: {
                      videoId: 'abc12345678',
                      richThumbnail: { movingThumbnailRenderer: {} },
                      thumbnailOverlays: [{ thumbnailOverlayHoverTextRenderer: {} }],
                    },
                  },
                  ...makeItems(14),
                ],
              },
            },
          },
        },
      },
    },
  ];

  for (const tc of cases) {
    const raw = JSON.stringify(tc.payload);
    const fastOut = trimWatchNextPayload(raw, cfg);
    assert.ok(fastOut && typeof fastOut.text === 'string', tc.name);

    const refObj = structuredClone(tc.payload);
    if (refObj.responseContext) delete refObj.responseContext.serviceTrackingParams;
    trimWatchNextObject(refObj, cfg);

    assert.deepEqual(JSON.parse(fastOut.text), refObj, tc.name);
  }
});

test('mrPruneActivePageDom uses tightened retention caps and prunes hidden engagement panels', () => {
  const makeChild = (tag, top, bottom) => {
    const c = {
      tagName: tag,
      removed: false,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ top, bottom }),
      remove() {
        c.removed = true;
      },
    };
    return c;
  };

  const makeBox = (count, tag) => {
    const kids = [];
    for (let i = 0; i < count; i++) {
      // Push tail items far below viewport so active pruner trims them down to keepCount
      kids.push(makeChild(tag, i * 400, i * 400 + 350));
    }
    return {
      children: kids,
      spliceRemoved: 0,
    };
  };

  const commentsBox = makeBox(25, 'YTD-COMMENT-THREAD-RENDERER');
  const secBox = makeBox(24, 'YTD-COMPACT-VIDEO-RENDERER');
  const hiddenPanelSegments = makeBox(10, 'YTD-TRANSCRIPT-SEGMENT-RENDERER');
  for (const box of [commentsBox, secBox, hiddenPanelSegments]) {
    for (const k of box.children) {
      k.remove = () => {
        const idx = box.children.indexOf(k);
        if (idx !== -1) box.children.splice(idx, 1);
      };
    }
  }

  const hiddenPanel = {
    querySelector(sel) {
      if (sel === 'ytd-transcript-segment-list-renderer #segments-container') return hiddenPanelSegments;
      return null;
    },
  };

  const page = {
    tagName: 'YTD-WATCH-FLEXY',
    querySelector(sel) {
      if (sel === 'ytd-comments #contents') return commentsBox;
      if (sel === '#secondary ytd-watch-next-secondary-results-renderer') {
        return { querySelector: (s) => (s === '#items' ? secBox : null) };
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes('ENGAGEMENT_PANEL_VISIBILITY_HIDDEN')) return [hiddenPanel];
      return [];
    },
  };

  const stats = createStats();
  mrPruneActivePageDom({ innerHeight: 800 }, {}, stats, page, 0);

  // Active /watch must never prune live #comments or #secondary (prevents scroll jump-up & broken suggestions)
  assert.equal(commentsBox.children.length, 25);
  assert.equal(secBox.children.length, 24);
  // Hidden collapsed engagement panels are still safely pruned
  assert.equal(hiddenPanelSegments.children.length, 2);
});

test('memory-reclaimer expando fast path works on normal and frozen images & watch-turbo cache caps are tightened', () => {
  assert.ok(MAX_GET_WATCH_TOTAL_CACHE_BYTES <= 5 * 1024 * 1024);
  assert.equal(MAX_GET_WATCH_CACHE_BYTES, 8 * 1024 * 1024);
  assert.equal(MAX_GET_WATCH_CACHE_ENTRIES, 5);
  assert.equal(GET_WATCH_CACHE_TTL_MS, 60_000);
  assert.equal(WT_EXPLICIT_HOME_TTL_MS, 75_000);
  assert.equal(WT_EXPLICIT_SUBS_TTL_MS, 45_000);

  let ioCb = null;
  const makeImg = (src, freeze = false) => {
    const attrs = new Map([['src', src]]);
    const el = {
      tagName: 'IMG',
      naturalWidth: 320,
      naturalHeight: 180,
      parentElement: null,
      getAttribute: (k) => attrs.get(k) ?? null,
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: (k) => attrs.delete(k),
    };
    return freeze ? Object.freeze(el) : el;
  };

  const normalImg = makeImg('https://i.ytimg.com/vi/abc12345678/hqdefault.jpg', false);
  const frozenImg = makeImg('https://i.ytimg.com/vi/xyz98765432/hqdefault.jpg', true);

  const ctx = {
    win: {
      location: { href: 'https://www.youtube.com/', pathname: '/' },
      addEventListener() {},
      IntersectionObserver: class {
        constructor(cb) { ioCb = cb; }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    },
    doc: {
      readyState: 'complete',
      hidden: false,
      documentElement: { setAttribute() {}, removeAttribute() {} },
      addEventListener() {},
      querySelectorAll: () => [],
      querySelector: () => null,
    },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      setTimeout: (fn) => { fn(); return 1; },
      clearTimeout() {},
    },
  };

  installMemoryReclaimer(ctx);
  assert.ok(ioCb);

  // Offload both normal and frozen images
  ioCb([
    { target: normalImg, isIntersecting: false },
    { target: frozenImg, isIntersecting: false },
  ]);
  assert.equal(normalImg.getAttribute('src'), TRANSPARENT_1X1_GIF);
  assert.equal(frozenImg.getAttribute('src'), TRANSPARENT_1X1_GIF);
  assert.equal(normalImg.__ythoOk, true);
  assert.equal(normalImg.__ythoSaved, 'https://i.ytimg.com/vi/abc12345678/hqdefault.jpg');
  assert.equal(ctx.stats.imagesOffloaded, 2);

  // Restore both normal and frozen images
  ioCb([
    { target: normalImg, isIntersecting: true },
    { target: frozenImg, isIntersecting: true },
  ]);
  assert.equal(normalImg.getAttribute('src'), 'https://i.ytimg.com/vi/abc12345678/hqdefault.jpg');
  assert.equal(frozenImg.getAttribute('src'), 'https://i.ytimg.com/vi/xyz98765432/hqdefault.jpg');
  assert.equal(normalImg.__ythoSaved, undefined);
  assert.equal(ctx.stats.imagesRestored, 2);
});

test('HyperResizeObserver uses prototype methods and flashbang-defender deduplicates root DOM writes', () => {
  const win = {
    top: null,
    location: { href: 'https://www.youtube.com/watch?v=abc12345678', pathname: '/watch' },
    navigator: { userAgent: 'Chrome/130.0' },
    addEventListener() {},
    ResizeObserver: class {
      constructor(cb) { this.cb = cb; }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  };
  win.top = win;

  let setAttrCalls = 0;
  let removeAttrCalls = 0;
  let setPropCalls = 0;
  const attrs = new Map();
  const props = new Map();
  const root = {
    setAttribute(k, v) { setAttrCalls += 1; attrs.set(k, v); },
    removeAttribute(k) { removeAttrCalls += 1; attrs.delete(k); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    style: {
      setProperty(k, v) { setPropCalls += 1; props.set(k, v); },
    },
  };
  const doc = {
    readyState: 'complete',
    documentElement: root,
    head: {},
    addEventListener() {},
    querySelector: () => null,
    getElementById: () => null,
  };
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, flashbangDefender: true, flashbangBrightness: 55, flashbangContrast: 100 },
    stats: createStats(),
    natives: { setTimeout: () => 1, clearTimeout() {} },
  };

  installDomWriteDedup(ctx);
  const ro1 = new win.ResizeObserver(() => {});
  const ro2 = new win.ResizeObserver(() => {});
  assert.equal(Object.hasOwn(ro1, '_queueEntries'), false);
  assert.equal(Object.hasOwn(ro1, '_deliverNow'), false);
  assert.equal(Object.hasOwn(ro1, '_flushDebounce'), false);
  assert.equal(ro1._queueEntries, ro2._queueEntries);
  assert.equal(ro1._deliverNow, ro2._deliverNow);

  const fb = installFlashbangDefender(ctx);
  // Initial mount: data-ytho-fb set once, data-ytho-fb-contrast removed once, 3 CSS vars set once
  assert.equal(setAttrCalls, 1);
  assert.equal(removeAttrCalls, 1);
  assert.equal(setPropCalls, 3);

  // Changing brightness only should NOT rewrite data-ytho-fb, data-ytho-fb-contrast, or --ytho-fb-contrast
  ctx.config.flashbangBrightness = 70;
  fb.updateConfig(new Set(['flashbangBrightness']));
  assert.equal(setAttrCalls, 1);
  assert.equal(removeAttrCalls, 1);
  assert.equal(setPropCalls, 5); // only --ytho-fb-bright and --ytho-fb-filter changed
  assert.equal(props.get('--ytho-fb-bright'), '0.70');
  assert.equal(props.get('--ytho-fb-filter'), 'brightness(0.70)');
});
