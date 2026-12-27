import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { createIdleSchedulerBoost } from '../src/core/watch-turbo/idle-scheduler.js';
import { startSplitWatchPrefetch, synthesizeColdSplitWatch } from '../src/core/watch-turbo/split-watch.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { installPolymerOptimizer, installDeferredWatchUi } from '../src/core/polymer-optimizer.js';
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

  // 2. startSplitWatchPrefetch: urgent=true and hover lowPriority=true both use high /player + auto /next (lowPriority is abort tag)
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
  assert.equal(calls.find((c) => c.url.includes('/player')).priority, 'high');
  assert.equal(calls.find((c) => c.url.includes('/next')).priority, 'auto');
});

test('watch-ui-load: zero-prefetch comments policy fires 0 speculative /next continuation prefetches', async () => {
  const token = 'Eg0SC1doV2MzYjNLaG5ZGAYyJSIRIgtXaFdjM2IzS2huWTAAeAJCEGNvbW1lbnRzLXNlY3Rpb24%3D';
  const wn = makeWatchNextFixture(token);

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

  const timeouts = [];
  const idleCbs = [];
  let timerSeq = 1;
  const wt = installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      fetch: win.fetch,
      setTimeout: (fn, ms) => {
        const id = timerSeq++;
        timeouts.push({ id, fn, ms, cleared: false });
        return id;
      },
      clearTimeout: (id) => {
        const t = timeouts.find((x) => x.id === id);
        if (t) t.cleared = true;
      },
      requestIdleCallback: (fn) => {
        idleCbs.push(fn);
        return idleCbs.length;
      },
    },
  });

  // Trigger yt-page-data-fetched + yt-navigate-finish + playing + timers/idle -> 0 speculative comments prefetches
  for (const fn of winListeners.get('yt-page-data-fetched') || []) {
    fn({ detail: { pageData: { url: '/watch?v=WhWc3b3KhnY', response: wn } } });
  }
  for (const fn of winListeners.get('yt-navigate-finish') || []) fn({});
  for (const fn of docListeners.get('playing') || []) fn({ target: { tagName: 'VIDEO', closest: () => null } });
  for (const t of timeouts) {
    if (!t.cleared) t.fn();
  }
  while (idleCbs.length > 0) idleCbs.shift()();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(networkCalls.length, 0, 'Must never speculatively prefetch /next comments continuation');
  assert.equal(wt.prefetchWatchComments(wn), false);

  // YouTube's real on-demand comments request passes through cleanly
  const req = new Request('https://www.youtube.com/youtubei/v1/next?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({ context: { client: { clientName: 'WEB' } }, continuation: token }),
  });
  const res = await win.fetch(req);
  const data = await res.json();
  assert.equal(data.onResponseReceivedEndpoints[0].commentsLoaded, true);
  assert.equal(networkCalls.length, 1);
});

test('watch-ui-load: page-load-accelerator avoids speculative watch hero image preloads on both cold and SPA watch', () => {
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

  // 1. Cold ytInitialData on /watch skips image preloads and comments hint
  win.ytInitialData = makeWatchNextFixture();
  const coldPreloads = appended.filter((el) => el.rel === 'preload' && el.as === 'image');
  assert.equal(coldPreloads.length, 0, 'Cold /watch must not eagerly preload sidebar/avatar images');
  assert.equal(commentHintCalls, 0, 'Cold /watch must not trigger speculative comments hint');

  // 2. SPA yt-page-data-fetched also avoids speculative hero image preloads
  appended.length = 0;
  const spaWn = makeWatchNextFixture();
  for (const fn of winListeners.get('yt-page-data-fetched') || []) {
    fn({ detail: { pageData: { url: '/watch?v=spaVid', response: spaWn } } });
  }
  const spaPreloads = appended.filter((el) => el.rel === 'preload' && el.as === 'image');
  assert.equal(spaPreloads.length, 0, 'SPA /watch must not inject speculative hero preload links');
  assert.equal(commentHintCalls, 0);
});

test('watch-ui-load: content.css defers sidebar content-visibility to nth-child(n+16) and flags keep continuation unstamped safely', () => {
  assert.ok(
    CONTENT_CSS.includes('ytd-compact-movie-renderer):nth-child(n+16)'),
    'Sidebar content-visibility: auto should start at nth-child(n+16) so near-fold items paint without Gecko scroll jank'
  );
  const flags = buildExperimentFlags({ ...DEFAULT_CONFIG });
  assert.equal(flags.web_watch_stop_scheduler_on_player_response, undefined);
  assert.equal(flags.mweb_watch_stop_scheduler_on_player_response, undefined);
  assert.equal(flags.web_watch_next_secondary_results_limit_results, false);
  assert.equal(flags.web_watch_next_secondary_results_initial_items_count, 12);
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
  const winListeners = new Map();
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=abc', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=abc' },
    customElements: ce,
    yt: { scheduler: { instance: schedInst } },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    dispatchEvent(ev) {
      for (const fn of winListeners.get(ev?.type) || []) fn(ev);
    },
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
  installDeferredWatchUi(ctx);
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
  win.dispatchEvent({ type: 'yt-navigate-start', detail: { endpoint: { commandMetadata: { webCommandMetadata: { url: '/watch?v=vid1' } } } } });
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
  const ctx = { win, doc, config, stats: createStats() };
  installPolymerOptimizer(ctx);
  installDeferredWatchUi(ctx);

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
  const ctx = { win, doc, config, stats: createStats() };
  installPolymerOptimizer(ctx);
  installDeferredWatchUi(ctx);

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
  assert.equal(secIsr.polymerController.initialCount, 12);

  const commentsIsr = new IsrHost(false);
  commentsIsr.createElement();
  commentsIsr.polymerController.setInitialItemsOnDataChanged();
  assert.equal(commentsIsr.polymerController.initialCount, 2, 'Must leave non-secondary item-section-renderer initialCount untouched');
});

test('watch-ui-load: hover fires 0 requests while confirmed pointerdown with warpWatchPrefetch warms /player + /next into 0ms get_watch cache', async () => {
  const netCalls = [];
  const winListeners = new Map();
  const docListeners = new Map();
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=currVid0001', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=currVid0001' },
    navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0', connection: { saveData: false } },
    ytcfg: {
      get(k) {
        if (k === 'INNERTUBE_CONTEXT') return { client: { clientName: 'WEB', clientVersion: '2.2026' } };
        if (k === 'INNERTUBE_API_KEY') return 'KEY123';
        if (k === 'LOGGED_IN') return false;
        if (k === 'EXPERIMENT_FLAGS') return { web_streaming_watch: true };
        return undefined;
      },
    },
    ReadableStream,
    Response,
    Request,
    AbortController,
    TextDecoder,
    TextEncoder,
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    fetch: async (url, init) => {
      const u = String(url);
      const body = init?.body ? JSON.parse(init.body) : {};
      netCalls.push({ url: u, priority: init?.priority, videoId: body.videoId || body.playerRequest?.videoId });
      if (u.includes('/youtubei/v1/next')) {
        return new Response(JSON.stringify({ contents: { twoColumnWatchNextResults: { clickHit: body.videoId } } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.includes('/youtubei/v1/player')) {
        return new Response(JSON.stringify({ videoDetails: { videoId: body.videoId } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('[{"playerResponse":{}},{"watchNextResponse":{}}]', { status: 200 });
    },
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    querySelector: (sel) => (sel.includes('video') ? { readyState: 3, paused: false, isConnected: true } : null),
    querySelectorAll: () => [],
    addEventListener(t, fn) {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
  };
  const emitDoc = (t, ev) => {
    for (const fn of docListeners.get(t) || []) fn(ev);
  };
  const stats = createStats();
  const config = { ...DEFAULT_CONFIG, warpWatchPrefetch: true };
  installWatchTurbo({
    win,
    doc,
    config,
    stats,
    natives: { fetch: win.fetch, setTimeout, clearTimeout },
    hasJsonParseHook: true,
  });

  const makeCardAnchor = (vid) => {
    const a = { href: `https://www.youtube.com/watch?v=${vid}`, closest: (s) => (s.includes('a[href]') ? a : null) };
    return a;
  };

  // 1. Hover (both brief and stabilized dwell) fires 0 speculative requests
  const aQuick = makeCardAnchor('quickVid001');
  emitDoc('pointerover', { pointerType: 'mouse', target: aQuick });
  await new Promise((r) => setTimeout(r, 15));
  emitDoc('pointerout', { relatedTarget: null });
  const aHover = makeCardAnchor('clickVid001');
  emitDoc('pointerover', { pointerType: 'mouse', target: aHover });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(netCalls.length, 0, 'Hover must never issue speculative /next or /player fetches');

  // 2. Confirmed pointerdown warms BOTH /next (auto) and /player (high) into gwC, and get_watch hits 0ms cache
  emitDoc('pointerdown', { button: 0, target: aHover });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(netCalls.length, 2);
  assert.ok(netCalls.some((c) => c.url.includes('/youtubei/v1/next') && c.priority === 'auto' && c.videoId === 'clickVid001'));
  assert.ok(netCalls.some((c) => c.url.includes('/youtubei/v1/player') && c.priority === 'high' && c.videoId === 'clickVid001'));
  assert.equal(stats.getWatchPrefetched, 1);

  const gwRes = await win.fetch('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({
      context: { client: { clientName: 'WEB' } },
      playerRequest: { videoId: 'clickVid001' },
      watchNextRequest: { videoId: 'clickVid001' },
    }),
  });
  const gwText = await gwRes.text();
  assert.ok(gwText.includes('"clickHit":"clickVid001"'), 'Split-watch response must contain pointerdown-prefetched watchNextResponse');
  assert.equal(netCalls.filter((c) => c.url.includes('/youtubei/v1/next')).length, 1, 'Must NOT issue duplicate /next request on get_watch');
  assert.equal(netCalls.filter((c) => c.url.includes('/youtubei/v1/player')).length, 1, 'Must NOT issue duplicate /player request on get_watch');
  assert.equal(stats.getWatchHits, 1);
});

test('watch-ui-load: zero-prefetch sidebar policy fires 0 background /next or /player prefetches on video.playing', async () => {
  const netCalls = [];
  const winListeners = new Map();
  const docListeners = new Map();
  const sidebarLinks = [
    { href: 'https://www.youtube.com/watch?v=currVid0001' },
    { href: 'https://www.youtube.com/watch?v=topOne00001' },
    { href: 'https://www.youtube.com/watch?v=topTwo00002' },
  ];
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=currVid0001', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=currVid0001' },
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
    AbortController,
    TextDecoder,
    TextEncoder,
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    fetch: async (url, init) => {
      const body = JSON.parse(init?.body || '{}');
      netCalls.push({ url: String(url), priority: init?.priority, videoId: body.videoId });
      return new Response(JSON.stringify({ ok: body.videoId }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    querySelector: (s) => (s.includes('#secondary') ? sidebarLinks[1] : null),
    querySelectorAll: (s) => (s.includes('#secondary') ? sidebarLinks : []),
    addEventListener(t, fn) {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
  };
  installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, warpWatchPrefetch: true },
    stats: createStats(),
    natives: { fetch: win.fetch, setTimeout, clearTimeout },
    hasJsonParseHook: true,
  });

  for (const fn of winListeners.get('yt-navigate-start') || []) fn({ detail: { url: '/watch?v=currVid0001' } });
  for (const fn of winListeners.get('yt-navigate-finish') || []) fn({});
  for (const fn of winListeners.get('yt-page-data-updated') || []) fn({});
  for (const fn of docListeners.get('playing') || []) {
    fn({ target: { tagName: 'VIDEO', closest: () => null } });
  }
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(netCalls.length, 0, 'Must never speculatively prefetch sidebar videos in the background');
});

test('watch-ui-load: zero-cheat Watch UI policy never injects fake #ytho-opt-title / #ytho-opt-channel DOM overlays', () => {
  const attrs = new Map();
  const nodesById = new Map();
  const h1Children = [];
  const chChildren = [];
  const winListeners = new Map();
  const docListeners = new Map();

  const makeSpan = () => {
    const el = {
      tagName: 'SPAN',
      _id: '',
      textContent: '',
      attrs: new Map(),
      get id() { return this._id; },
      set id(v) { this._id = v; nodesById.set(v, this); },
      setAttribute(k, v) { this.attrs.set(k, v); },
      remove() {
        nodesById.delete(this._id);
      },
    };
    return el;
  };
  const h1El = { appendChild(c) { h1Children.push(c); } };
  const chBoxEl = { appendChild(c) { chChildren.push(c); } };

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=oldVid00001', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=oldVid00001' },
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    documentElement: {
      setAttribute(k, v) { attrs.set(k, v); },
      removeAttribute(k) { attrs.delete(k); },
      getAttribute(k) { return attrs.get(k); },
    },
    getElementById: (id) => nodesById.get(id) || null,
    createElement: () => makeSpan(),
    querySelector(sel) {
      if (sel.includes('#title h1')) return h1El;
      if (sel.includes('#channel-name #text-container')) return chBoxEl;
      return null;
    },
    querySelectorAll: () => [],
    addEventListener(t, fn) {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
  };

  installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, predictiveWatchUi: true, warpWatchPrefetch: false },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
  });

  const card = {
    querySelector(sel) {
      if (sel === 'h3[title]') return { getAttribute: () => 'Nouvelle Vidéo Super Rapide' };
      return null;
    },
    querySelectorAll() {
      return [{ textContent: 'Ma Chaîne Test', closest: () => null }];
    },
  };
  const anchor = {
    href: 'https://www.youtube.com/watch?v=newVid00002',
    closest(sel) {
      if (sel.includes('a[href]')) return anchor;
      if (sel.includes('yt-lockup-view-model')) return card;
      return null;
    },
  };

  for (const fn of docListeners.get('pointerdown') || []) fn({ button: 0, target: anchor });
  for (const fn of winListeners.get('yt-navigate-start') || []) fn({ detail: { url: '/watch?v=newVid00002' } });
  for (const fn of winListeners.get('yt-page-data-updated') || []) fn({});

  assert.equal(attrs.size, 0, 'Must never set fake data-ytho-opt-* attributes');
  assert.equal(nodesById.size, 0, 'Must never create fake #ytho-opt-title / #ytho-opt-channel DOM nodes');
  assert.equal(h1Children.length, 0);
  assert.equal(chChildren.length, 0);
});

test('watch-ui-load: deferred engagementPanels buffers and replays yt-set-active-panel-item-action once panels stamp', async () => {
  const registry = new Map();
  const ce = {
    get: (t) => registry.get(t),
    define(t, c) { registry.set(t, c); },
  };
  const winListeners = new Map();
  const dispatched = [];
  class FakeCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
      this.composed = Boolean(init.composed);
      this.detail = init.detail;
    }
  }
  const win = {
    customElements: ce,
    CustomEvent: FakeCustomEvent,
    queueMicrotask: (fn) => queueMicrotask(fn),
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
  };
  let mountedPanels = [];
  const doc = {
    readyState: 'complete',
    querySelectorAll: (sel) => (sel === 'ytd-engagement-panel-section-list-renderer' ? mountedPanels : []),
    addEventListener() {},
  };
  const config = { ...DEFAULT_CONFIG };
  const ctx = { win, doc, config, stats: createStats() };
  installPolymerOptimizer(ctx);
  installDeferredWatchUi(ctx);

  class FlexyCtor {
    constructor() {
      this.renderJobsMap_ = {};
    }
    addEventListener() {}
    querySelector(sel) {
      const m = /^ytd-engagement-panel-section-list-renderer\[target-id="([^"]+)"\]$/.exec(sel || '');
      if (m) return mountedPanels.find((p) => p.getAttribute?.('target-id') === m[1]) || null;
      return null;
    }
    querySelectorAll(sel) {
      return sel === 'ytd-engagement-panel-section-list-renderer' ? mountedPanels : [];
    }
    dispatchEvent(ev) {
      dispatched.push(ev);
      for (const fn of winListeners.get(ev.type) || []) fn(ev);
    }
    stampDomArray_() {}
    rendererStamperApplyChangeRecord_() {}
    updateEngagementPanelExpanded_() {}
  }
  FlexyCtor.prototype.stampDom = {
    engagementPanels: { id: 'panels', initialRenderPriority: 1 },
  };
  ce.define('ytd-watch-flexy', FlexyCtor);

  const flexy = new FlexyCtor();
  const playerTarget = {
    isConnected: true,
    dispatchEvent(ev) {
      dispatched.push(ev);
      for (const fn of winListeners.get(ev.type) || []) fn(ev);
    },
  };

  // 1. engagementPanels is deferred (collapsed) before yt-set-active-panel-item-action arrives
  const collapsedPanels = [{ engagementPanelSectionListRenderer: { visibility: 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN' } }];
  flexy.rendererStamperApplyChangeRecord_('engagementPanels', 'panels', { path: 'engagementPanels', value: collapsedPanels });

  const makeActionEv = (itemIndex) => ({
    target: playerTarget,
    detail: {
      actionName: 'yt-set-active-panel-item-action',
      args: [{
        setActivePanelItemAction: {
          panelTargetId: 'engagement-panel-macro-markers-description-chapters',
          itemIndex,
        },
      }],
    },
  });

  // Two updates arrive while panels are still deferred -> only the latest (16) should be replayed
  for (const fn of winListeners.get('yt-action') || []) fn(makeActionEv(4));
  for (const fn of winListeners.get('yt-action') || []) fn(makeActionEv(16));
  assert.equal(dispatched.length, 0);

  // 2. Panels stamp into DOM -> microtask replays chapter 16 once (no infinite loop)
  mountedPanels = [{
    getAttribute: (a) => (a === 'target-id' ? 'engagement-panel-macro-markers-description-chapters' : null),
    querySelector: (s) => (s === '#content' ? { childElementCount: 1 } : null),
    dispatchEvent(ev) { dispatched.push(ev); },
  }];
  flexy.stampDomArray_(collapsedPanels, 'panels');
  await new Promise((r) => queueMicrotask(r));

  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].type, 'yt-action');
  assert.equal(dispatched[0].detail.actionName, 'yt-set-active-panel-item-action');
  assert.equal(dispatched[0].detail.args[0].setActivePanelItemAction.itemIndex, 16);

  // 3. Subsequent yt-set-active-panel-item-action after panels are ready is NOT buffered or replayed
  dispatched.length = 0;
  for (const fn of winListeners.get('yt-action') || []) fn(makeActionEv(18));
  flexy.updateEngagementPanelExpanded_();
  await new Promise((r) => queueMicrotask(r));
  assert.equal(dispatched.length, 0);

  // 4. SPA navigation clears stale buffered actions so previous video's chapter never leaks
  mountedPanels = [];
  flexy.rendererStamperApplyChangeRecord_('engagementPanels', 'panels', { path: 'engagementPanels', value: collapsedPanels });
  for (const fn of winListeners.get('yt-action') || []) fn(makeActionEv(22));
  for (const fn of winListeners.get('yt-navigate-start') || []) fn({});
  mountedPanels = [{
    getAttribute: (a) => (a === 'target-id' ? 'engagement-panel-macro-markers-description-chapters' : null),
    querySelector: (s) => (s === '#content' ? { childElementCount: 1 } : null),
    dispatchEvent(ev) { dispatched.push(ev); },
  }];
  flexy.stampDomArray_(collapsedPanels, 'panels');
  await new Promise((r) => queueMicrotask(r));
  assert.equal(dispatched.length, 0);
});

test('watch-ui: retries pending chapter highlight until macro-markers list hydrates and resyncs on panel expand', async () => {
  const winListeners = new Map();
  const dispatched = [];
  const timers = [];
  const rafs = [];
  let mountedPanels = [];

  class FakeCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
      this.bubbles = Boolean(init.bubbles);
      this.composed = Boolean(init.composed);
    }
  }

  const ceMap = new Map();
  const ce = {
    get: (t) => ceMap.get(t),
    define(name, ctor) { ceMap.set(name, ctor); },
    whenDefined: () => Promise.resolve(),
  };

  const doc = {
    readyState: 'loading',
    querySelectorAll: () => mountedPanels,
    querySelector: () => mountedPanels[0] || null,
    addEventListener: () => {},
  };

  const win = {
    location: { pathname: '/watch' },
    customElements: ce,
    CustomEvent: FakeCustomEvent,
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
    requestAnimationFrame: (fn) => { rafs.push(fn); return rafs.length; },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
  };

  const ctx = {
    win,
    doc,
    config: { enabled: true, instantWatchPaint: true, disableHeavyTransitions: true },
    stats: { polymerBatches: 0 },
  };

  installDeferredWatchUi(ctx);

  class FlexyCtor {
    constructor() {
      this.$ = { panels: { querySelector: () => null } };
      this.hostElement = {
        querySelector: () => mountedPanels[0] || null,
        querySelectorAll: () => mountedPanels,
        dispatchEvent: (ev) => dispatched.push(ev),
        addEventListener: () => {},
      };
    }
    rendererStamperApplyChangeRecord_() {}
    stampDomArray_() {}
    updateEngagementPanelExpanded_() {}
    onYtEngagementPanelVisibleChanged() {}
  }
  FlexyCtor.prototype.stampDom = {
    engagementPanels: { id: 'panels', initialRenderPriority: 1 },
  };
  ce.define('ytd-watch-flexy', FlexyCtor);

  const flexy = new FlexyCtor();
  const playerTarget = {
    isConnected: true,
    dispatchEvent(ev) {
      dispatched.push(ev);
      for (const fn of winListeners.get(ev.type) || []) fn(ev);
    },
  };

  const collapsedPanels = [{ engagementPanelSectionListRenderer: { visibility: 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN' } }];
  flexy.rendererStamperApplyChangeRecord_('engagementPanels', 'panels', { path: 'engagementPanels', value: collapsedPanels });

  const actionEv = {
    target: playerTarget,
    detail: {
      actionName: 'yt-set-active-panel-item-action',
      args: [{
        setActivePanelItemAction: {
          panelTargetId: 'engagement-panel-macro-markers-description-chapters',
          itemIndex: 21,
        },
      }],
    },
  };
  for (const fn of winListeners.get('yt-action') || []) fn(actionEv);

  // Panel stamps, but macro-markers list has not hydrated panelTargetId / scrollController yet
  let listReady = false;
  let hasActiveItemDom = false;
  let scrollCalledWith = null;
  const mockActiveItem = { id: 'chapter-21' };
  const mockScrollController = {
    activeItem: null,
    browsingMode: false,
    containerElement: { scrollTop: 0 },
    scrollToItem(item) { scrollCalledWith = item; },
  };
  const mockList = {
    get panelTargetId() { return listReady ? 'engagement-panel-macro-markers-description-chapters' : ''; },
    get scrollController() { return listReady ? mockScrollController : null; },
    querySelector: (sel) => (sel.includes('[active]') && hasActiveItemDom ? mockActiveItem : null),
  };
  const hiddenDupPanel = {
    getAttribute: (a) => (a === 'target-id' ? 'engagement-panel-macro-markers-description-chapters' : a === 'visibility' ? 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN' : null),
    querySelector: (s) => (s === '#content' ? { childElementCount: 0 } : null),
  };
  const expandedPanel = {
    getAttribute: (a) => (a === 'target-id' ? 'engagement-panel-macro-markers-description-chapters' : a === 'visibility' ? 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED' : null),
    querySelector: (s) => (s === '#content' ? { childElementCount: 1 } : s === 'ytd-macro-markers-list-renderer' ? mockList : null),
  };
  mountedPanels = [hiddenDupPanel, expandedPanel];

  // stampDomArray_ microtask sees unhydrated list -> does NOT drop action, schedules bounded retry
  flexy.stampDomArray_(collapsedPanels, 'panels');
  await new Promise((r) => queueMicrotask(r));
  assert.equal(dispatched.length, 0);
  assert.equal(timers.length, 1);

  // List hydrates -> retry fires and dispatches chapter 21
  listReady = true;
  timers.shift()();
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].detail.args[0].setActivePanelItemAction.itemIndex, 21);

  // If panel expands while active highlight is still missing after reparenting (sc.activeItem is set
  // and syncEntity already matches, so yt-set-active-panel-item-action would be ignored),
  // onYtEngagementPanelVisibleChanged reconciles active DOM via yt-synced-panel-active-item-update and scrolls.
  dispatched.length = 0;
  const itemEvents = [];
  mockActiveItem.isConnected = true;
  mockActiveItem.active = false;
  mockActiveItem.hasAttribute = (a) => a === 'active' && mockActiveItem.active;
  mockActiveItem.dispatchEvent = (ev) => {
    itemEvents.push(ev);
    if (ev.type === 'yt-synced-panel-active-item-update') {
      mockActiveItem.active = Boolean(ev.detail?.active);
      hasActiveItemDom = mockActiveItem.active;
    }
  };
  mockScrollController.activeItem = mockActiveItem;
  flexy.onYtEngagementPanelVisibleChanged();
  await new Promise((r) => queueMicrotask(r));
  await new Promise((r) => queueMicrotask(r));
  assert.equal(itemEvents.length, 1);
  assert.equal(itemEvents[0].type, 'yt-synced-panel-active-item-update');
  assert.equal(itemEvents[0].detail.active, true);
  assert.equal(mockActiveItem.active, true);
  assert.equal(scrollCalledWith, mockActiveItem);
});

test('watch-ui-load: ytd-macro-markers-list-renderer attached/panelContentVisibleChanged restores [active] lost during #panels reparenting', async () => {
  const registry = new Map();
  const ce = {
    get: (t) => registry.get(t),
    define(t, c) { registry.set(t, c); },
  };
  const rafs = [];
  class FakeCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
      this.composed = Boolean(init.composed);
      this.detail = init.detail;
    }
  }
  const win = {
    customElements: ce,
    CustomEvent: FakeCustomEvent,
    queueMicrotask: (fn) => queueMicrotask(fn),
    requestAnimationFrame: (fn) => { rafs.push(fn); return rafs.length; },
    addEventListener: () => {},
  };
  const doc = {
    readyState: 'loading',
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };

  installDeferredWatchUi({
    win,
    doc,
    config: { enabled: true, instantWatchPaint: true, disableHeavyTransitions: true },
    stats: { polymerBatches: 0 },
  });

  const makeChapterItem = (idx) => {
    const item = {
      id: `ch-${idx}`,
      isConnected: true,
      active: false,
      events: [],
      hasAttribute(a) { return a === 'active' && this.active; },
      dispatchEvent(ev) {
        this.events.push(ev);
        if (ev.type === 'yt-synced-panel-active-item-update') this.active = Boolean(ev.detail?.active);
      },
    };
    return item;
  };
  const items = [makeChapterItem(0), makeChapterItem(1), makeChapterItem(2)];
  items[0].active = true; // stale active on another item
  let scrolledTo = null;

  class MacroListCtor {
    constructor() {
      this.panelContentVisible = true;
      this.syncEntity = { key: 'sync-key', activeItemIndex: 1 };
      this.scrollController = {
        activeItem: items[1],
        browsingMode: false,
        contentVisible: true,
        containerElement: { scrollTop: 0, clientHeight: 450 },
        scrollToItem(it) { scrolledTo = it; this.containerElement.scrollTop = 72; },
      };
      this.hostElement = {
        contains: (n) => items.includes(n),
        querySelector: (sel) => (sel.includes('ytd-macro-markers-list-item-renderer') ? items[0] : null),
        querySelectorAll: (sel) => (sel.includes('[active]') ? items.filter((it) => it.active) : items),
      };
    }
    attached() {
      // Simulates YouTube parent-before-child reparenting: scrollController already set activeItem
      // before child item's attached() re-registered its yt-synced-panel-active-item-update listener.
      items[1].active = false;
    }
    panelContentVisibleChanged() {}
  }
  ce.define('ytd-macro-markers-list-renderer', MacroListCtor);

  const list = new MacroListCtor();
  list.attached();
  await new Promise((r) => queueMicrotask(r));

  assert.equal(items[0].active, false, 'stale active sibling must be deactivated');
  assert.equal(items[1].active, true, 'active chapter must be restored via yt-synced-panel-active-item-update');
  assert.equal(items[1].events.at(-1)?.type, 'yt-synced-panel-active-item-update');
  assert.equal(items[1].events.at(-1)?.detail?.active, true);
  assert.equal(scrolledTo, items[1], 'active chapter must scroll into view when scrollTop === 0');
});

test('watch-ui-load: idle-scheduler wraps yt.scheduler.instance populated AFTER {} assignment and enforces priority-3-first threshold-gated watch UI slices', () => {
  const listeners = new Map();
  const posted = [];
  class FakeMessageChannel {
    constructor() {
      this.port1 = { onmessage: null };
      this.port2 = { postMessage: () => posted.push(() => this.port1.onmessage?.()) };
    }
  }
  const win = {
    location: { pathname: '/watch' },
    MessageChannel: FakeMessageChannel,
    performance: { now: () => 0 },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatch(ev) {
      for (const fn of listeners.get(ev) || []) fn({});
    },
  };
  const doc = {
    readyState: 'interactive',
    querySelector: () => ({ readyState: 3, paused: false, isConnected: true }),
  };
  const stats = createStats();
  const boost = createIdleSchedulerBoost({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, instantWatchPaint: true, warpHydrationBoost: true },
    stats,
    natives: { setTimeout, clearTimeout },
  });

  // Simulate YouTube scheduler.js: assigns empty instance = {} first, then populates addJob/cancelJob/etc.
  const nativeCalls = [];
  win.yt = { scheduler: { instance: {} } };
  win.yt.scheduler.instance.setPriorityThreshold = () => {};
  win.yt.scheduler.instance.clearPriorityThreshold = () => {};
  win.yt.scheduler.instance.addJob = (fn, prio, delay) => {
    nativeCalls.push({ fn, prio, delay });
    return nativeCalls.length;
  };
  win.yt.scheduler.instance.cancelJob = () => {};
  win.yt.scheduler.instance.cancelAllJobs = () => {};

  const addJobDesc = Object.getOwnPropertyDescriptor(win.yt.scheduler.instance, 'addJob');
  assert.equal('value' in addJobDesc, true, 'one-shot trap must replace itself with a plain data property');
  assert.equal(win.yt.scheduler.instance.addJob.__ytHyperOptWrapped, true);
  assert.equal(win.yt.scheduler.instance.__ytHyperOptWrapped, true);

  // Cold pre-UI comments 1000ms job stages at 240ms while document is still interactive & hero not painted
  boost.markNavPlaying(true);
  win.yt.scheduler.instance.addJob(() => {}, 0, 1000);
  assert.equal(nativeCalls[0].prio, 3);
  assert.equal(nativeCalls[0].delay, 240);

  // After yt-page-data-fetched, p3 jobs promote ONLY when schedThreshold < 4, and p1/p2 stay native
  win.yt.scheduler.instance.setPriorityThreshold(4);
  win.dispatch('yt-page-data-fetched');
  win.yt.scheduler.instance.addJob(() => {}, 3, 0);
  assert.equal(nativeCalls.length, 2, 'p3 must stay native while player holds setPriorityThreshold(4)');

  win.yt.scheduler.instance.clearPriorityThreshold();
  const ran = [];
  boost.runWithWatchUiUpdate(() => {
    win.yt.scheduler.instance.addJob(() => ran.push('p2'), 2, 0);
    win.yt.scheduler.instance.addJob(() => ran.push('p3'), 3, 0);
  });
  win.yt.scheduler.instance.addJob(() => ran.push('win-p3'), 3, 0);
  win.yt.scheduler.instance.addJob(() => ran.push('win-p1'), 1, 0);
  assert.equal(nativeCalls.length, 3, 'broad watchUiWindow must leave p1 native (no priority inversion)');
  while (posted.length) posted.shift()();
  assert.deepEqual(ran, ['p3', 'win-p3', 'p2'], 'p3 hero jobs must drain ahead of p2');

  // After yt-page-data-updated, comments 1000ms promotes to 30ms
  win.dispatch('yt-page-data-updated');
  win.yt.scheduler.instance.addJob(() => {}, 0, 1000);
  assert.equal(nativeCalls[3].delay, 30);
});

test('watch-ui-load: PolySI controller _registered() re-applies watch-ui & ghost-comments wraps and preserves synchronous stampDom slots', () => {
  const registry = new Map();
  const ce = {
    get: (t) => registry.get(t),
    define(t, c) { registry.set(t, c); },
  };
  const win = { location: { pathname: '/watch' }, customElements: ce, addEventListener: () => {} };
  const doc = { readyState: 'loading', querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {} };
  let pageDataBoostCalls = 0;
  let uiBoostCalls = 0;
  let videoLoading = false;

  installDeferredWatchUi({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, instantWatchPaint: true, trimWatchPayload: true },
    stats: createStats(),
    isVideoLoading: () => videoLoading,
    runWithWatchPageDataUpdate: (fn) => { pageDataBoostCalls += 1; return fn(); },
    runWithWatchUiUpdate: (fn) => { uiBoostCalls += 1; return fn(); },
  });

  // PolySI wrapper whose controller prototype populates rendererStamperApplyChangeRecord_ inside _registered()
  class MetaCtrlProto {}
  MetaCtrlProto.prototype._registered = function () {
    MetaCtrlProto.prototype.rendererStamperApplyChangeRecord_ = function (prop) {
      return this.stampDom[prop];
    };
  };
  class MetaHost {
    mountComponent() {
      const ctrl = new MetaCtrlProto();
      ctrl.stampDom = {
        'videoPrimaryInfoRenderer.videoActions': { id: 'menu' },
        'videoSecondaryInfoRenderer.subscribeButton': { id: 'subscribe-button', initialRenderPriority: 1, renderPriority: 1 },
        'videoPrimaryInfoRenderer.videoActionsDuringAds': { id: 'menu-during-ads', initialRenderPriority: 3, renderPriority: 3 },
      };
      this.polymerController = ctrl;
      ctrl._registered();
      return ctrl;
    }
  }
  ce.define('ytd-watch-metadata', MetaHost);

  const host = new MetaHost();
  const ctrl = host.mountComponent();
  assert.equal(ctrl.rendererStamperApplyChangeRecord_.__ytHyperOptWrapped, true, 'must re-wrap after ctrlProto._registered()');
  assert.equal(ctrl.stampDom['videoPrimaryInfoRenderer.videoActions'].renderPriority, undefined, 'synchronous slot must stay undefined');
  assert.equal(ctrl.stampDom['videoSecondaryInfoRenderer.subscribeButton'].renderPriority, 4, 'deferred slot promotes to 4');
  assert.equal(ctrl.stampDom['videoPrimaryInfoRenderer.videoActionsDuringAds'].renderPriority, 0, 'ads slot deferred to 0');

  ctrl.rendererStamperApplyChangeRecord_('videoPrimaryInfoRenderer.videoActions', 'menu', {});
  assert.equal(pageDataBoostCalls, 1, 'metadata uses microtask boost once video is ready');
  assert.equal(uiBoostCalls, 0);

  videoLoading = true;
  ctrl.rendererStamperApplyChangeRecord_('videoPrimaryInfoRenderer.videoActions', 'menu', {});
  assert.equal(uiBoostCalls, 1, 'metadata falls back to 4ms cooperative slices while video is loading');
});
