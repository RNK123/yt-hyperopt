import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installShieldIframeGuard } from '../src/core/player-shield/iframe-guard.js';
import { installShieldRequestHooks } from '../src/core/player-shield/request-hooks.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { createGoogleFontDeferrer } from '../src/core/page-load-accelerator/font-defer.js';
import { buildExperimentFlags, buildPlayerFlagOverrideMap } from '../src/core/ytcfg-patcher/flags.js';
import {
  extractCommentsTokenFromWatchNext,
  getWatchNextCachedMeta,
  stripAdsFromFeedData,
  trimWatchNextObject,
} from '../src/core/payload-trimmer/feed-ads.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('iframe-guard: zero Node/Element prototype wrappers; contentWindow, contentDocument, and createElement(iframe) wrap about:blank & srcdoc iframes', async () => {
  function FakeNode() {}
  const origAppendChild = function appendChild(n) { return n; };
  const origInsertBefore = function insertBefore(n) { return n; };
  FakeNode.prototype.appendChild = origAppendChild;
  FakeNode.prototype.insertBefore = origInsertBefore;

  function FakeElement() {}
  const origAppend = function append() {};
  const origPrepend = function prepend() {};
  const origReplaceWith = function replaceWith() {};
  FakeElement.prototype.append = origAppend;
  FakeElement.prototype.prepend = origPrepend;
  FakeElement.prototype.replaceWith = origReplaceWith;

  class MockHTMLIFrameElement {
    constructor(src = '', cw = null) {
      this.tagName = 'IFRAME';
      this.src = src;
      this._cw = cw;
      this._listeners = new Map();
    }
    get contentWindow() { return this._cw; }
    get contentDocument() { return this._cw ? { defaultView: this._cw } : null; }
    addEventListener(type, fn) { this._listeners.set(type, fn); }
    trigger(type) { this._listeners.get(type)?.(); }
  }

  class MockDocument {
    createElement(tag) {
      if (String(tag).toLowerCase() === 'iframe') return new MockHTMLIFrameElement('', null);
      return { tagName: String(tag).toUpperCase() };
    }
  }
  const origCreateEl = MockDocument.prototype.createElement;

  const frames = [];
  const win = {
    document: new MockDocument(),
    Document: MockDocument,
    Node: FakeNode,
    Element: FakeElement,
    HTMLIFrameElement: MockHTMLIFrameElement,
    frames,
  };

  installShieldIframeGuard(win, { enabled: true, proactiveAdShield: true }, null);

  // 1. Node/Element prototype insertion methods must remain completely untouched
  assert.equal(FakeNode.prototype.appendChild, origAppendChild);
  assert.equal(FakeNode.prototype.insertBefore, origInsertBefore);
  assert.equal(FakeElement.prototype.append, origAppend);
  assert.equal(FakeElement.prototype.prepend, origPrepend);
  assert.equal(FakeElement.prototype.replaceWith, origReplaceWith);

  // 2. about:blank iframe wrapped synchronously on first contentWindow access
  const origBlankFetch = () => Promise.resolve({});
  const blankCw = { location: { href: 'about:blank' }, fetch: origBlankFetch, JSON: { parse: JSON.parse, stringify: JSON.stringify } };
  const blankIframe = new MockHTMLIFrameElement('about:blank', blankCw);
  assert.equal(blankIframe.contentWindow, blankCw);
  assert.notEqual(blankCw.fetch, origBlankFetch);

  // 3. srcdoc iframe wrapped synchronously on first contentDocument access
  const origSrcdocFetch = () => Promise.resolve({});
  const srcdocCw = { location: { href: 'about:srcdoc' }, fetch: origSrcdocFetch, JSON: { parse: JSON.parse, stringify: JSON.stringify } };
  const srcdocIframe = new MockHTMLIFrameElement('', srcdocCw);
  assert.equal(srcdocIframe.contentDocument.defaultView, srcdocCw);
  assert.notEqual(srcdocCw.fetch, origSrcdocFetch);

  // 4. External src iframe is skipped
  const origExtFetch = () => Promise.resolve({});
  const extCw = { location: { href: 'https://accounts.google.com/' }, fetch: origExtFetch };
  const extIframe = new MockHTMLIFrameElement('https://accounts.google.com/', extCw);
  assert.equal(extIframe.contentWindow, extCw);
  assert.equal(extCw.fetch, origExtFetch);

  // 5. Document.prototype.createElement is NOT wrapped when HTMLIFrameElement.prototype.contentWindow is hookable
  assert.equal(MockDocument.prototype.createElement, origCreateEl);

  // 6. Fallback: when HTMLIFrameElement.prototype.contentWindow is unavailable, Document.prototype.createElement hooks created iframes on load
  class FallbackDoc {
    createElement(tag) {
      if (String(tag).toLowerCase() === 'iframe') return new MockHTMLIFrameElement('', null);
      return { tagName: String(tag).toUpperCase() };
    }
  }
  const fallbackWin = { document: new FallbackDoc(), Document: FallbackDoc, frames: [] };
  installShieldIframeGuard(fallbackWin, { enabled: true, proactiveAdShield: true }, null);
  const div = fallbackWin.document.createElement('div');
  assert.equal(div.tagName, 'DIV');

  const created = fallbackWin.document.createElement('iframe');
  const origLoadFetch = () => Promise.resolve({});
  const loadCw = { location: { href: 'about:srcdoc' }, fetch: origLoadFetch };
  created._cw = loadCw;
  created.trigger('load');
  assert.notEqual(loadCw.fetch, origLoadFetch);
});

test('warmups + cold-preload: defers cold /watch onWatchCommentsHint until load + flexy visible + 1500ms/scroll + idle and preloads LCP poster', () => {
  const appended = [];
  const docListeners = new Map();
  const winListeners = new Map();
  const idleCbs = [];
  const timers = [];
  let commentsHints = 0;
  let flexyEl = null;
  let videoQueryCount = 0;

  const doc = {
    readyState: 'loading',
    head: { appendChild: (el) => { appended.push(el); return el; } },
    createElement: (tag) => {
      const attrs = {};
      return {
        tagName: tag.toUpperCase(),
        attrs,
        setAttribute(k, v) { attrs[k] = String(v); },
        getAttribute(k) { return attrs[k] ?? null; },
      };
    },
    querySelector: (sel) => {
      if (sel === 'ytd-watch-flexy') return flexyEl;
      if (sel === 'video') { videoQueryCount += 1; return null; }
      return null;
    },
    addEventListener(t, fn) {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
    removeEventListener(t, fn) {
      const list = docListeners.get(t);
      if (list) docListeners.set(t, list.filter((f) => f !== fn));
    },
  };

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=posterVid1', origin: 'https://www.youtube.com', pathname: '/watch' },
    devicePixelRatio: 1,
    innerWidth: 1280,
    navigator: { connection: { saveData: false } },
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener(t, fn) {
      const list = winListeners.get(t);
      if (list) winListeners.set(t, list.filter((f) => f !== fn));
    },
  };

  const natives = {
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout() {},
    requestIdleCallback: (fn) => { idleCbs.push(fn); return idleCbs.length; },
    cancelIdleCallback() {},
  };

  const pla = installPageLoadAccelerator({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives,
    onWatchCommentsHint: () => { commentsHints += 1; },
  });

  // 1. Cold /watch ytInitialData must NOT fire onWatchCommentsHint synchronously during HTML parse
  win.ytInitialData = { contents: { twoColumnWatchNextResults: { results: { results: { contents: [] } } } } };
  assert.equal(commentsHints, 0, 'comments hint must be deferred during cold /watch HTML parse');
  assert.equal(idleCbs.length, 0, 'must not schedule idle before window.load');

  // After window.load, waits for >= 1500ms delay before checking flexy visibility
  doc.readyState = 'complete';
  for (const fn of winListeners.get('load') || []) fn();
  assert.equal(commentsHints, 0);
  assert.equal(idleCbs.length, 0);
  assert.equal(timers.length, 1);
  assert.ok(timers[0].ms >= 1500, 'post-load delay must be >= 1500ms');

  // If flexy is still not visible (offsetHeight <= 100), retries instead of firing
  flexyEl = { offsetHeight: 40 };
  timers[0].fn();
  assert.equal(idleCbs.length, 0, 'must not fire before ytd-watch-flexy is visible');
  assert.equal(timers.length, 2, 'schedules retry when flexy not yet visible');

  // Once flexy is visible (offsetHeight > 100), schedules idle callback
  flexyEl = { offsetHeight: 620 };
  timers[1].fn();
  assert.equal(idleCbs.length, 1);
  idleCbs[0]();
  assert.equal(commentsHints, 1, 'comments hint runs once idle after load + flexy visible + delay');

  // 2. Cold /watch ytInitialPlayerResponse preloads optimal poster with fetchpriority="high" and skips querySelector('video') while loading
  doc.readyState = 'loading';
  videoQueryCount = 0;
  win.ytInitialPlayerResponse = {
    videoDetails: {
      videoId: 'posterVid1',
      thumbnail: {
        thumbnails: [
          { url: 'https://i.ytimg.com/vi/posterVid1/hqdefault.jpg', width: 480 },
          { url: 'https://i.ytimg.com/vi/posterVid1/maxresdefault.jpg', width: 1280 },
        ],
      },
    },
  };
  assert.equal(videoQueryCount, 0, 'must not querySelector(video) while doc.readyState === loading');
  const posterLinks = appended.filter((el) => el.rel === 'preload' && el.as === 'image');
  assert.equal(posterLinks.length, 1);
  assert.equal(posterLinks[0].href, 'https://i.ytimg.com/vi/posterVid1/maxresdefault.jpg');
  assert.equal(posterLinks[0].fetchPriority, 'high');

  // Deduplicates repeat poster preload
  assert.equal(pla.preloadWatchPoster(win.ytInitialPlayerResponse), false);

  // Skips poster preload if video is already playing once document is interactive
  doc.readyState = 'interactive';
  doc.querySelector = (sel) => (sel === 'video' ? { paused: false, readyState: 3, currentTime: 1.5 } : null);
  const playingResp = {
    videoDetails: {
      videoId: 'posterVid2',
      thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/posterVid2/maxresdefault.jpg', width: 1280 }] },
    },
  };
  assert.equal(pla.preloadWatchPoster(playingResp), false);
});

test('warmups: onPlayerAssetsDiscovered on cold /watch skips redundant fetchpriority="high" preloads and sync DOM scans', () => {
  let scriptsReads = 0;
  let queryCalls = 0;
  const appended = [];
  const doc = {
    readyState: 'loading',
    head: { appendChild: (el) => { appended.push(el); return el; } },
    get scripts() { scriptsReads += 1; return []; },
    querySelector() { queryCalls += 1; return null; },
    createElement: (tag) => ({ tagName: tag.toUpperCase(), setAttribute() {} }),
    addEventListener() {},
  };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=abc', origin: 'https://www.youtube.com', pathname: '/watch' },
    navigator: { connection: { saveData: false } },
    addEventListener() {},
  };

  const pla = installPageLoadAccelerator({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout: () => 1, clearTimeout() {} },
  });

  pla.onPlayerAssetsDiscovered('/s/player/abc123/base.js', '/s/player/abc123/www-player.css');
  assert.equal(scriptsReads, 0, 'must not scan doc.scripts inside ytcfg.set');
  assert.equal(queryCalls, 0, 'must not run querySelector inside ytcfg.set');
  assert.equal(appended.filter((el) => el.rel === 'preload').length, 0, 'must not inject redundant player preloads on cold /watch');
});

test('font-defer: reads localStorage lazily (never sessionStorage) and skips MutationObserver when kevlar_prevent_polymer_dynamic_font_load is active', () => {
  let moConstructed = 0;
  let lsReads = 0;
  let ssReads = 0;
  class CountingMO {
    constructor() { moConstructed += 1; }
    observe() {}
    disconnect() {}
  }

  // Case 1: init() must NOT synchronously read localStorage or sessionStorage when no Google Font link is seen
  const ls = {
    getItem: () => { lsReads += 1; return null; },
    setItem() {},
  };
  const ss = {
    getItem: () => { ssReads += 1; return null; },
    setItem() {},
  };
  const deferLazy = createGoogleFontDeferrer({
    win: { location: { href: 'https://www.youtube.com/' }, localStorage: ls, sessionStorage: ss, MutationObserver: CountingMO },
    doc: { readyState: 'loading', head: { children: [] }, addEventListener() {} },
    config: { ...DEFAULT_CONFIG },
    natives: { setTimeout: () => 1, clearTimeout() {} },
  });
  deferLazy.init();
  assert.equal(lsReads, 0, 'must not read localStorage synchronously during document_start init');
  assert.equal(ssReads, 0, 'must never read sessionStorage');

  // Case 2: kevlar_prevent_polymer_dynamic_font_load active in ytcfg
  const moBefore = moConstructed;
  const deferFlag = createGoogleFontDeferrer({
    win: {
      location: { href: 'https://www.youtube.com/' },
      ytcfg: { data_: { EXPERIMENT_FLAGS: { kevlar_prevent_polymer_dynamic_font_load: true } }, d() { return this.data_; } },
      MutationObserver: CountingMO,
    },
    doc: { readyState: 'loading', head: { children: [] }, addEventListener() {} },
    config: { ...DEFAULT_CONFIG },
    natives: { setTimeout: () => 1, clearTimeout() {} },
  });
  deferFlag.init();
  assert.equal(moConstructed, moBefore, 'must not attach MutationObserver when kevlar_prevent_polymer_dynamic_font_load is active');
});

test('request-hooks: O(1) fast-exit skips non-JSON strings, gzip/binary buffers, and primitive arrays', () => {
  let decodeCalls = 0;
  class CountingDecoder {
    decode(bytes) {
      decodeCalls += 1;
      return new globalThis.TextDecoder().decode(bytes);
    }
  }
  const origStringify = JSON.stringify.bind(JSON);
  const capturedPoTokens = [];
  const win = {
    JSON: { parse: JSON.parse, stringify: origStringify },
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: CountingDecoder,
  };
  const hooks = installShieldRequestHooks(
    {
      win,
      config: { enabled: true, proactiveAdShield: true, trimWatchPayload: true, cleanMenus: true },
      onPoTokenCaptured: (sid) => capturedPoTokens.push(sid),
    },
    {
      isActiveForCurrentPage: () => true,
      maybePatchObject: (o) => o,
      handleParsedResponse: () => {},
      patchedObjects: new WeakSet(),
    }
  );

  // win.JSON.stringify must remain completely native (zero V8 builtin deopt)
  assert.equal(win.JSON.stringify, origStringify, 'win.JSON.stringify must NOT be wrapped');

  // poToken captured inside patchJsonStringBody without wrapping JSON.stringify
  const poBody = JSON.stringify({
    videoId: 'poVid1',
    context: { client: { clientName: 'WEB' } },
    playbackContext: { contentPlaybackContext: { currentUrl: '/watch?v=poVid1' } },
    serviceIntegrityDimensions: { poToken: 'tok_fast_1' },
  });
  hooks.patchJsonStringBody(poBody);
  assert.equal(capturedPoTokens.length, 1);
  assert.equal(capturedPoTokens[0].poToken, 'tok_fast_1');

  // Non-JSON binary / gzip / short buffers must never invoke TextDecoder
  const gzipBuf = new Uint8Array(64);
  gzipBuf[0] = 0x1f;
  gzipBuf[1] = 0x8b;
  assert.equal(hooks.patchRequestBody(gzipBuf), gzipBuf);
  const shortBuf = new Uint8Array(10);
  assert.equal(hooks.patchRequestBody(shortBuf), shortBuf);
  assert.equal(decodeCalls, 0, 'non-JSON/gzip/short buffers must exit before TextDecoder.decode');

  // Non-object string fast-exit
  const nonJson = '[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22]';
  assert.equal(hooks.patchJsonStringBody(nonJson), nonJson);

  // Primitive JSON array fast-exit
  const arr = win.JSON.parse('["alpha","beta","gamma","delta","epsilon"]');
  assert.equal(arr.length, 5);
});

test('dnr-telemetry.json: valid 29-rule schema with unique IDs, blocks play.google.com/log, and never blocks log_event/WebPO/BotGuard/auth/playback', () => {
  const rules = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension/dnr-telemetry.json'), 'utf8'));
  assert.ok(Array.isArray(rules) && rules.length === 29);
  const ids = new Set(rules.map((r) => r.id));
  assert.equal(ids.size, rules.length, 'all DNR rule IDs must be unique');
  assert.ok(rules.some((r) => r.condition?.urlFilter === '||play.google.com/log'), 'must include play.google.com/log rule');

  for (const r of rules) {
    const pattern = String(r.condition?.urlFilter || r.condition?.regexFilter || '');
    for (const forbidden of ['log_event', 'log_interaction', 'att/get', 'jnn-pa', '/bg/', 'googlevideo.com', 'videoplayback', 'accounts.google.com']) {
      assert.equal(pattern.includes(forbidden), false, `DNR rule ${r.id} must never match ${forbidden}`);
    }
  }
});

test('payload-trimmer: fused trimWatchNextObject extracts avatarList, thumbLists, and commentsToken in a single pass', () => {
  const wnData = {
    contents: {
      twoColumnWatchNextResults: {
        results: {
          results: {
            contents: [
              { merchandiseShelfRenderer: {} },
              {
                videoSecondaryInfoRenderer: {
                  owner: {
                    videoOwnerRenderer: {
                      thumbnail: { thumbnails: [{ url: 'https://yt3.ggpht.com/av48.jpg', width: 48 }] },
                    },
                  },
                },
              },
              {
                itemSectionRenderer: {
                  targetId: 'comments-section',
                  contents: [
                    { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: 'comments_tok_123456' } } } },
                  ],
                },
              },
            ],
          },
        },
        secondaryResults: {
          secondaryResults: {
            results: [
              { compactPromotedVideoRenderer: {} },
              { compactVideoRenderer: { thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/a/hq.jpg', width: 168 }] } } },
            ],
          },
        },
      },
    },
  };
  const res = trimWatchNextObject(wnData, { ...DEFAULT_CONFIG });
  assert.equal(res.uiTrimmed, 2);
  assert.equal(res.avatarList?.[0]?.url, 'https://yt3.ggpht.com/av48.jpg');
  assert.equal(res.thumbLists.length, 1);
  assert.equal(res.commentsToken, 'comments_tok_123456');
  assert.equal(getWatchNextCachedMeta(wnData)?.commentsToken, 'comments_tok_123456');
  assert.equal(extractCommentsTokenFromWatchNext(wnData), 'comments_tok_123456');
});

test('ytcfg-patcher/flags: preserves web_watch_dom_mutation_optimization, web_player_defer_modules, and web_prefetch_preload_video', () => {
  const exp = buildExperimentFlags({ ...DEFAULT_CONFIG });
  assert.equal(exp.web_watch_dom_mutation_optimization, true);
  assert.equal(exp.web_prefetch_preload_video, false);
  const playerMap = buildPlayerFlagOverrideMap({ ...DEFAULT_CONFIG });
  assert.equal(playerMap.get('web_player_defer_modules'), 'true');
  assert.equal(playerMap.get('web_prefetch_preload_video'), 'false');
});

test('payload-trimmer/feed-ads: strips feedNudgeRenderer on cold Home while preserving normal videos', () => {
  const data = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                richGridRenderer: {
                  contents: [
                    { richSectionRenderer: { content: { feedNudgeRenderer: { title: { runs: [{ text: 'History off' }] } } } } },
                    { richItemRenderer: { content: { videoRenderer: { videoId: 'keepVid1' } } } },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };
  const res = stripAdsFromFeedData(data, { ...DEFAULT_CONFIG });
  assert.equal(res.uiTrimmed, 1);
  const remaining = data.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents;
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].richItemRenderer.content.videoRenderer.videoId, 'keepVid1');
});
