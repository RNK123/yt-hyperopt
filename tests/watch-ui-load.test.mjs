import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { extractCommentsTokenFromWatchNext } from '../src/core/payload-trimmer.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { startSplitWatchPrefetch, synthesizeColdSplitWatch } from '../src/core/watch-turbo/split-watch.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { installPolymerOptimizer } from '../src/core/polymer-optimizer.js';
import { buildExperimentFlags } from '../src/core/ytcfg-patcher/flags.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONTENT_CSS = fs.readFileSync(path.join(__dirname, '..', 'extension', 'content.css'), 'utf8');

function makeWatchNextFixture(token = 'Eg0SC1doV2MzYjNLaG5ZGAYyJSIRIgtXaFdjM2IzS2huWTAAeAJCEGNvbW1lbnRzLXNlY3Rpb24%3D') {
  return {
    contents: {
      twoColumnWatchNextResults: {
        results: {
          results: {
            contents: [
              { videoPrimaryInfoRenderer: { title: { runs: [{ text: 'Demo' }] } } },
              {
                videoSecondaryInfoRenderer: {
                  owner: {
                    videoOwnerRenderer: {
                      thumbnail: {
                        thumbnails: [
                          { url: 'https://yt3.ggpht.com/avatar=s48', width: 48, height: 48 },
                          { url: 'https://yt3.ggpht.com/avatar=s88', width: 88, height: 88 },
                        ],
                      },
                    },
                  },
                },
              },
              {
                itemSectionRenderer: {
                  targetId: 'comments-section',
                  sectionIdentifier: 'comment-item-section',
                  contents: [
                    {
                      continuationItemRenderer: {
                        continuationEndpoint: {
                          continuationCommand: { token },
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
        secondaryResults: {
          secondaryResults: {
            results: [
              {
                itemSectionRenderer: {
                  contents: [
                    {
                      lockupViewModel: {
                        contentImage: {
                          thumbnailViewModel: {
                            image: {
                              sources: [
                                { url: 'https://i.ytimg.com/vi/rec00000001/hqdefault.jpg', width: 168 },
                                { url: 'https://i.ytimg.com/vi/rec00000001/hqdefault_hd.jpg', width: 336 },
                              ],
                            },
                          },
                        },
                      },
                    },
                    {
                      compactVideoRenderer: {
                        thumbnail: {
                          thumbnails: [{ url: 'https://i.ytimg.com/vi/rec00000002/hqdefault.jpg', width: 168 }],
                        },
                      },
                    },
                    {
                      compactVideoRenderer: {
                        thumbnail: {
                          thumbnails: [{ url: 'https://i.ytimg.com/vi/rec00000003/hqdefault.jpg', width: 168 }],
                        },
                      },
                    },
                    {
                      compactVideoRenderer: {
                        thumbnail: {
                          thumbnails: [{ url: 'https://i.ytimg.com/vi/rec00000004/hqdefault.jpg', width: 168 }],
                        },
                      },
                    },
                    {
                      compactVideoRenderer: {
                        thumbnail: {
                          thumbnails: [{ url: 'https://i.ytimg.com/vi/rec00000005/hqdefault.jpg', width: 168 }],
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
  };
}

test('watch-ui-load: split-watch dispatches /player before /next and uses auto priority for urgent /next, low for lowPriority', async () => {
  const calls = [];
  const win = {
    navigator: { userAgent: 'Mozilla/5.0 Gecko/20100101 Firefox/140.0' },
    ReadableStream,
    Response,
    AbortController,
  };
  const rt = {
    bufferedGw: false,
    wGen: 0,
    gwC: new Map(),
    ytSpecGw: new Map(),
    cap: { playerUrl: '/youtubei/v1/player?prettyPrint=false', apiUrl: '/youtubei/v1/next?prettyPrint=false' },
    enc: () => new TextEncoder(),
    authHdr: () => ({ 'content-type': 'application/json' }),
    apiUrl: (ep) => `/youtubei/v1/${ep}?prettyPrint=false`,
    nf: async (url, opts) => {
      calls.push({ url: String(url), priority: opts.priority });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  };
  const ctx = {
    win,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
    hasJsonParseHook: true,
  };
  const com = { emitGv() {}, isLcFor: () => false };

  // 1. synthesizeColdSplitWatch dispatches /player BEFORE /next
  const parsed = {
    context: { client: { clientName: 'WEB' } },
    playerRequest: { videoId: 'ordVid00001' },
    watchNextRequest: { videoId: 'ordVid00001' },
  };
  const res = await synthesizeColdSplitWatch(
    ctx, rt, com, { boost() {} }, parsed, '/youtubei/v1/get_watch', {}, null, () => {}, win, ['/youtubei/v1/get_watch', {}], false
  );
  await res.text();
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.includes('/player'), 'Cold split-watch must dispatch /player first');
  assert.ok(calls[1].url.includes('/next'), 'Cold split-watch must dispatch /next second');
  assert.equal(calls[0].priority, 'high');
  assert.equal(calls[1].priority, 'auto');

  // 2. startSplitWatchPrefetch: urgent=true -> /next auto; lowPriority=true -> /next low
  calls.length = 0;
  const urgentEntry = { claimed: false, urgent: true };
  await startSplitWatchPrefetch(
    ctx, rt, com, { videoId: 'urgVid00001' }, 'gw:urgVid00001:::',
    { context: parsed.context, playerRequest: { videoId: 'urgVid00001' }, watchNextRequest: { videoId: 'urgVid00001' } },
    { urgent: true, priority: null, lowPriority: false, startGen: 0, abortController: new AbortController(), entry: urgentEntry, releaseSlot() {} }
  );
  assert.equal(calls.find((c) => c.url.includes('/player')).priority, 'high');
  assert.equal(calls.find((c) => c.url.includes('/next')).priority, 'auto');

  calls.length = 0;
  const lowEntry = { claimed: false, urgent: false };
  await startSplitWatchPrefetch(
    ctx, rt, com, { videoId: 'lowVid00001' }, 'gw:lowVid00001:::',
    { context: parsed.context, playerRequest: { videoId: 'lowVid00001' }, watchNextRequest: { videoId: 'lowVid00001' } },
    { urgent: false, priority: null, lowPriority: true, startGen: 0, abortController: new AbortController(), entry: lowEntry, releaseSlot() {} }
  );
  assert.equal(calls.find((c) => c.url.includes('/next')).priority, 'low');
});

test('watch-ui-load: early comments continuation prefetch serves 0ms hit on opaque /next and clears on nav-start or ?lc=', async () => {
  const token = 'Eg0SC1doV2MzYjNLaG5ZGAYyJSIRIgtXaFdjM2IzS2huWTAAeAJCEGNvbW1lbnRzLXNlY3Rpb24%3D';
  const wn = makeWatchNextFixture(token);
  assert.equal(extractCommentsTokenFromWatchNext(wn), token);

  const networkCalls = [];
  const winListeners = new Map();
  const docListeners = new Map();
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=WhWc3b3KhnY', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=WhWc3b3KhnY' },
    navigator: { connection: { saveData: false } },
    ytcfg: {
      get(k) {
        if (k === 'INNERTUBE_CONTEXT') return { client: { clientName: 'WEB', clientVersion: '2.2026' } };
        if (k === 'INNERTUBE_API_KEY') return 'KEY123';
        if (k === 'LOGGED_IN') return false;
        return undefined;
      },
    },
    Response,
    Request,
    TextDecoder,
    TextEncoder,
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    fetch: async (url, init) => {
      networkCalls.push({ url: String(url), priority: init?.priority, body: init?.body });
      return new Response(JSON.stringify({ onResponseReceivedEndpoints: [{ commentsLoaded: true }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    addEventListener(t, fn) {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
  };

  const wt = installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { fetch: win.fetch, setTimeout, clearTimeout },
  });

  // Trigger yt-page-data-fetched on /watch -> starts comments continuation prefetch
  for (const fn of winListeners.get('yt-page-data-fetched') || []) {
    fn({ detail: { pageData: { url: '/watch?v=WhWc3b3KhnY', response: wn } } });
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(networkCalls.length, 1);
  assert.ok(networkCalls[0].url.includes('/youtubei/v1/next'));
  assert.equal(networkCalls[0].priority, 'auto');
  assert.equal(JSON.parse(networkCalls[0].body).continuation, token);

  // YouTube's subsequent opaque Request /next with same continuation token gets a 0ms cache hit (no second network call!)
  const req = new Request('https://www.youtube.com/youtubei/v1/next?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({ context: { client: { clientName: 'WEB' } }, continuation: token }),
  });
  const res = await win.fetch(req);
  const data = await res.json();
  assert.equal(data.onResponseReceivedEndpoints[0].commentsLoaded, true);
  assert.equal(networkCalls.length, 1, 'Comments /next must be served from prefetch cache without duplicate fetch');

  // Linked comment (?lc=) must NOT prefetch comments
  win.location.href = 'https://www.youtube.com/watch?v=WhWc3b3KhnY&lc=Ugz123';
  win.location.search = '?v=WhWc3b3KhnY&lc=Ugz123';
  assert.equal(wt.prefetchWatchComments(makeWatchNextFixture('OtherToken1234567890')), false);
  assert.equal(networkCalls.length, 1);
});

test('watch-ui-load: page-load-accelerator preloads watch owner avatar + top 4 sidebar thumbs at auto priority and cleans up on nav-start', () => {
  const appended = [];
  const winListeners = new Map();
  let commentHintCalls = 0;
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=WhWc3b3KhnY', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=WhWc3b3KhnY' },
    devicePixelRatio: 1,
    navigator: { connection: { saveData: false } },
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
  };
  const head = {
    appendChild(el) {
      el.removed = false;
      el.remove = () => { el.removed = true; };
      appended.push(el);
    },
  };
  const doc = {
    readyState: 'loading',
    head,
    documentElement: head,
    createElement(tag) {
      return { tagName: tag.toUpperCase(), setAttribute(k, v) { this[k] = v; } };
    },
    addEventListener() {},
  };

  installPageLoadAccelerator({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
    onWatchCommentsHint() { commentHintCalls += 1; },
  });

  // 1. Cold ytInitialData on /watch preloads owner avatar + 4 sidebar thumbs without fetchpriority=high, and fires comments hint
  win.ytInitialData = makeWatchNextFixture();
  const coldPreloads = appended.filter((el) => el.rel === 'preload' && el.as === 'image');
  assert.equal(coldPreloads.length, 5, 'Must preload 1 channel avatar + 4 top sidebar thumbnails (capped at 4)');
  assert.ok(coldPreloads.some((el) => el.href === 'https://yt3.ggpht.com/avatar=s48'));
  assert.ok(coldPreloads.some((el) => el.href === 'https://i.ytimg.com/vi/rec00000001/hqdefault.jpg'));
  assert.ok(coldPreloads.some((el) => el.href === 'https://i.ytimg.com/vi/rec00000004/hqdefault.jpg'));
  assert.ok(!coldPreloads.some((el) => el.href.includes('rec00000005')), 'Must cap sidebar preloads at 4');
  assert.ok(coldPreloads.every((el) => el.fetchPriority !== 'high'), 'Watch UI image preloads must not steal high priority from player');
  assert.equal(commentHintCalls, 1);

  // 2. SPA yt-page-data-fetched preloads next watch hero images and removes them on next yt-navigate-start
  appended.length = 0;
  const spaWn = makeWatchNextFixture();
  spaWn.contents.twoColumnWatchNextResults.results.results.contents[1].videoSecondaryInfoRenderer.owner.videoOwnerRenderer.thumbnail.thumbnails = [
    { url: 'https://yt3.ggpht.com/spaAvatar=s48', width: 48 },
  ];
  spaWn.contents.twoColumnWatchNextResults.secondaryResults.secondaryResults.results = [
    { compactVideoRenderer: { thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/spaRec00001/hqdefault.jpg', width: 168 }] } } },
  ];
  for (const fn of winListeners.get('yt-page-data-fetched') || []) {
    fn({ detail: { pageData: { url: '/watch?v=spaVid', response: spaWn } } });
  }
  const spaPreloads = appended.filter((el) => el.rel === 'preload' && el.as === 'image');
  assert.equal(spaPreloads.length, 2);
  for (const fn of winListeners.get('yt-navigate-start') || []) fn({});
  assert.ok(spaPreloads.every((el) => el.removed), 'SPA watch hero preload links must be cleaned up on yt-navigate-start');
});

test('watch-ui-load: content.css defers sidebar content-visibility to nth-child(n+9) and flags disable mweb scheduler stop', () => {
  assert.ok(
    CONTENT_CSS.includes('ytd-compact-movie-renderer):nth-child(n+9)'),
    'Sidebar content-visibility: auto should start at nth-child(n+9) so visible items paint on frame 1'
  );
  const flags = buildExperimentFlags({ ...DEFAULT_CONFIG });
  assert.equal(flags.web_watch_stop_scheduler_on_player_response, false);
  assert.equal(flags.mweb_watch_stop_scheduler_on_player_response, false);
  assert.equal(flags.web_watch_next_secondary_results_initial_items_count, 8);
});

test('watch-ui-load: PolySi ytd-page-manager skips watch view-transition and unblocks priority-2 updatePageData via cancelable microtask', async () => {
  const scheduled = [];
  const clearedThresholds = [];
  const docListeners = new Map();
  const registry = new Map();
  const ce = {
    get: (t) => registry.get(t),
    define(t, c) { registry.set(t, c); },
  };
  const schedInst = {
    threshold: 4,
    setPriorityThreshold(t) { this.threshold = t; },
    clearPriorityThreshold() { this.threshold = 0; clearedThresholds.push(true); },
    addJob(fn, prio, delay) { scheduled.push({ fn, prio, delay }); return 42; },
    cancelJob() {},
    cancelAllJobs() {},
  };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=abc', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=abc' },
    customElements: ce,
    yt: { scheduler: { instance: schedInst } },
    addEventListener() {},
  };
  const doc = {
    readyState: 'complete',
    querySelectorAll: () => [],
    addEventListener(t, fn) {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
  };
  const config = { ...DEFAULT_CONFIG };
  const stats = createStats();
  const ctx = { win, doc, config, stats, natives: { setTimeout, clearTimeout } };
  installPolymerOptimizer(ctx);
  installWatchTurbo(ctx);

  // PolySi wrapper for ytd-page-manager
  const executed = [];
  class PmController {
    shouldRunWatchNextLoadedTransition() { return true; }
    updatePageData(M) {
      if (this.updatePageDataJobId) schedInst.cancelJob(this.updatePageDataJobId);
      const run = () => executed.push(M.id);
      if (M && M.page === 'watch') {
        this.updatePageDataJobId = schedInst.addJob(run, 2);
      } else {
        run();
      }
    }
  }
  class PmHost {
    mountComponent() {
      this.polymerController = new PmController();
      return this.polymerController;
    }
    createElement() { return this.mountComponent(); }
  }
  ce.define('ytd-page-manager', PmHost);
  const host = new PmHost();
  host.createElement();
  const pmc = host.polymerController;

  // 1. shouldRunWatchNextLoadedTransition returns false when enabled, delegates when disabled
  assert.equal(pmc.shouldRunWatchNextLoadedTransition(), false);
  config.instantWatchPaint = false;
  config.disableHeavyTransitions = false;
  assert.equal(pmc.shouldRunWatchNextLoadedTransition(), true);
  config.instantWatchPaint = true;
  config.disableHeavyTransitions = true;

  // 2. Rapid double updatePageData cancels first microtask and executes only second, bypassing schedInst.addJob(fn, 2)!
  pmc.updatePageData({ page: 'watch', id: 'vid1' });
  pmc.updatePageData({ page: 'watch', id: 'vid2' });
  assert.equal(scheduled.length, 0, 'Watch updatePageData must not block behind priority-2 scheduler queue');
  assert.deepEqual(executed, [], 'Must defer to microtask so yt-page-data-fetched finishes dispatching first');
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(executed, ['vid2'], 'Cancelled first job must not run; latest watch job must run in microtask');

  // 3. Filler watch update stays on normal scheduler path
  pmc.updatePageData({ page: 'watch', filler: true, id: 'filler1' });
  assert.equal(scheduled.length, 1);

  // 4. Real /watch video playing event clears lingering priorityThreshold, inline preview does not
  for (const fn of docListeners.get('playing') || []) {
    fn({ target: { tagName: 'VIDEO', closest: (sel) => sel === '#inline-preview-player' } });
  }
  assert.equal(clearedThresholds.length, 0);
  for (const fn of docListeners.get('playing') || []) {
    fn({ target: { tagName: 'VIDEO', closest: () => null } });
  }
  assert.equal(clearedThresholds.length, 1);
  assert.equal(schedInst.threshold, 0);
});

test('watch-ui-load: ytd-watch-flexy defers collapsed panels, hidden info/meta, and microformat to prio 0 while keeping expanded panels and visible containers sync', () => {
  const registry = new Map();
  const ce = {
    get: (t) => registry.get(t),
    define(t, c) { registry.set(t, c); },
  };
  const win = { customElements: ce, addEventListener() {} };
  const doc = { readyState: 'complete', querySelectorAll: () => [], addEventListener() {} };
  const config = { ...DEFAULT_CONFIG };
  installPolymerOptimizer({ win, doc, config, stats: createStats() });

  const applied = [];
  const cancelledJobs = [];
  const hostListeners = new Map();
  class FlexyCtor {
    constructor() {
      this.hostElement = this;
      this.renderJobsMap_ = {
        panels: { cancel: () => cancelledJobs.push('panels') },
      };
      this._containers = {
        'info-contents': { hidden: true },
        'meta-contents': { hidden: false },
        panels: { querySelector: () => null },
      };
    }
    addEventListener(t, fn) {
      if (!hostListeners.has(t)) hostListeners.set(t, []);
      hostListeners.get(t).push(fn);
    }
    querySelector(sel) {
      return this._containers[sel.replace(/^#/, '')] || null;
    }
    stampDomArray_() {}
    rendererStamperApplyChangeRecord_(prop, cid, rec) {
      applied.push({ prop, cid, prio: this.stampDom[prop]?.renderPriority, initPrio: this.stampDom[prop]?.initialRenderPriority, path: rec.path });
    }
    updateEngagementPanelExpanded_() {}
  }
  FlexyCtor.prototype.stampDom = {
    engagementPanels: { id: 'panels', initialRenderPriority: 1 },
    info: { id: 'info-contents' },
    meta: { id: 'meta-contents' },
    'playerData.microformat': { id: 'microformat' },
  };
  ce.define('ytd-watch-flexy', FlexyCtor);

  const flexy = new FlexyCtor();
  // 1. Collapsed panels -> prio 0, initialRenderPriority deleted, stale renderJob cancelled
  const collapsedPanels = [{ engagementPanelSectionListRenderer: { visibility: 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN' } }];
  flexy.rendererStamperApplyChangeRecord_('engagementPanels', 'panels', { path: 'engagementPanels', value: collapsedPanels });
  assert.equal(applied[0].prio, 0);
  assert.equal(applied[0].initPrio, undefined);
  assert.deepEqual(cancelledJobs, ['panels']);

  // 2. yt-action opening panel before idle stamp ran flushes synchronously with prio=undefined!
  for (const fn of hostListeners.get('yt-action') || []) {
    fn({ detail: { actionName: 'changeEngagementPanelVisibilityAction' } });
  }
  assert.equal(applied.length, 2);
  assert.equal(applied[1].prio, undefined);

  // 3. Expanded panel in data -> stamps synchronously (prio=undefined)
  const expandedPanels = [{ engagementPanelSectionListRenderer: { visibility: 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED' } }];
  flexy.rendererStamperApplyChangeRecord_('engagementPanels', 'panels', { path: 'engagementPanels', value: expandedPanels });
  assert.equal(applied[2].prio, undefined);

  // 4. Hidden #info-contents -> prio 0; visible #meta-contents -> sync (undefined); microformat -> prio 0
  flexy.rendererStamperApplyChangeRecord_('info', 'info-contents', { path: 'info', value: {} });
  flexy.rendererStamperApplyChangeRecord_('meta', 'meta-contents', { path: 'meta', value: {} });
  flexy.rendererStamperApplyChangeRecord_('playerData.microformat', 'microformat', { path: 'playerData.microformat', value: {} });
  assert.equal(applied[3].prio, 0);
  assert.equal(applied[4].prio, undefined);
  assert.equal(applied[5].prio, 0);
});

test('watch-ui-load: PolySi structured description defers while hidden and flushes synchronously on expand; secondary initialCount raised to 8 only inside #secondary', () => {
  const registry = new Map();
  const ce = {
    get: (t) => registry.get(t),
    define(t, c) { registry.set(t, c); },
  };
  const win = { customElements: ce, addEventListener() {} };
  const doc = { readyState: 'complete', querySelectorAll: () => [], addEventListener() {} };
  const config = { ...DEFAULT_CONFIG };
  installPolymerOptimizer({ win, doc, config, stats: createStats() });

  // 1. ytd-structured-description-content-renderer (PolySi)
  const sdcCalls = [];
  class SdcCtrl {
    constructor(host) {
      this.hostElement = host;
      this.renderJobsMap_ = {};
    }
    stampDomArray_() {}
    rendererStamperApplyChangeRecord_(prop, cid, rec) {
      sdcCalls.push({ prop, cid, prio: this.stampDom[prop]?.renderPriority, len: rec.value?.length });
    }
    onHiddenChanged() { sdcCalls.push({ onHidden: true, hidden: this.hostElement.hidden }); }
  }
  SdcCtrl.prototype.stampDom = { stampedItems: { id: 'items' } };
  class SdcHost {
    constructor() { this.hidden = true; }
    mountComponent() {
      this.polymerController = new SdcCtrl(this);
      return this.polymerController;
    }
    createElement() { return this.mountComponent(); }
  }
  ce.define('ytd-structured-description-content-renderer', SdcHost);
  const sdcHost = new SdcHost();
  sdcHost.createElement();
  const sdcc = sdcHost.polymerController;

  // Collapsed -> prio 0
  sdcc.rendererStamperApplyChangeRecord_('stampedItems', 'items', { path: 'stampedItems', value: [1, 2, 3] });
  assert.equal(sdcCalls[0].prio, 0);
  // User clicks "...more" before idle fires -> flushes synchronously BEFORE orig onHiddenChanged!
  sdcHost.hidden = false;
  sdcc.onHiddenChanged();
  assert.equal(sdcCalls[1].prio, undefined);
  assert.equal(sdcCalls[1].len, 3);
  assert.equal(sdcCalls[2].onHidden, true);

  // If stampDomArray_ already ran during idle, expanding must NOT double-stamp
  sdcCalls.length = 0;
  sdcHost.hidden = true;
  sdcc.rendererStamperApplyChangeRecord_('stampedItems', 'items', { path: 'stampedItems', value: [4, 5] });
  sdcc.stampDomArray_([4, 5], 'items');
  sdcHost.hidden = false;
  sdcc.onHiddenChanged();
  assert.equal(sdcCalls.length, 2, 'Must not re-stamp on expand once idle stamp already ran');
  assert.equal(sdcCalls[1].onHidden, true);

  // 2. ytd-watch-next-secondary-results-renderer & ytd-item-section-renderer initialCount
  class IsrCtrl {
    constructor(host) {
      this.hostElement = host;
      this.initialCount = 2;
    }
    setInitialItemsOnDataChanged() {}
  }
  class IsrHost {
    constructor(inSecondary) { this._inSec = inSecondary; }
    closest(sel) { return this._inSec && sel.includes('#secondary') ? {} : null; }
    mountComponent() {
      this.polymerController = new IsrCtrl(this);
      return this.polymerController;
    }
    createElement() { return this.mountComponent(); }
  }
  ce.define('ytd-item-section-renderer', IsrHost);
  const secIsr = new IsrHost(true);
  secIsr.createElement();
  secIsr.polymerController.setInitialItemsOnDataChanged();
  assert.equal(secIsr.polymerController.initialCount, 8);

  const commentsIsr = new IsrHost(false);
  commentsIsr.createElement();
  commentsIsr.polymerController.setInitialItemsOnDataChanged();
  assert.equal(commentsIsr.polymerController.initialCount, 2, 'Must leave non-secondary item-section-renderer initialCount untouched');
});
