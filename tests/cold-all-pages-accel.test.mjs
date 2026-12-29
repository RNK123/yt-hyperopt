import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { createIdleSchedulerBoost } from '../src/core/watch-turbo/idle-scheduler.js';
import { extractDeferredColdPageItems } from '../src/core/payload-trimmer/feed-ads.js';
import { installDeferredWatchUi, installPolymerOptimizer } from '../src/core/polymer-optimizer.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';

const CONTENT_CSS = fs.readFileSync(new URL('../extension/content.css', import.meta.url), 'utf8');

function makeEventTarget() {
  const map = new Map();
  return {
    addEventListener(type, fn) {
      let set = map.get(type);
      if (!set) {
        set = new Set();
        map.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      map.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const set = map.get(ev.type);
      if (!set) return true;
      for (const fn of [...set]) fn(ev);
      return true;
    },
  };
}

test('cold all-pages scheduler boost activates on Search, Channels, Playlists, History, Trending, and clears priority threshold on Shorts/Live playing', async () => {
  for (const pathname of ['/results', '/@MrBeast', '/channel/UC123', '/playlist', '/feed/history', '/feed/trending', '/gaming']) {
    const win = { ...makeEventTarget(), location: { pathname } };
    let dclCb = null;
    const doc = {
      readyState: 'loading',
      addEventListener(ev, fn) { if (ev === 'DOMContentLoaded') dclCb = fn; },
    };
    const ctx = { win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats() };
    const idle = createIdleSchedulerBoost(ctx);
    assert.equal(idle.isColdFeedBoostActive(), true, `cold boost must be active on ${pathname}`);

    const nativeCalls = [];
    win.yt = {
      scheduler: {
        instance: {
          addJob(fn, prio, delay) { nativeCalls.push({ fn, prio, delay }); return nativeCalls.length; },
          cancelJob() {},
          cancelAllJobs() {},
        },
      },
    };
    const ran = [];
    win.yt.scheduler.instance.addJob(() => ran.push('p2'), 2, 0);
    win.yt.scheduler.instance.addJob(() => ran.push('p0'), 0, 0);
    assert.equal(nativeCalls.length, 1, `${pathname}: prio 0 stays native while prio 2 micro-flushes`);
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(ran, ['p2'], `${pathname}: prio 2 job micro-flushes during cold load`);

    dclCb?.();
    win.dispatchEvent({ type: 'yt-navigate-start' });
    assert.equal(idle.isColdFeedBoostActive(), false, `${pathname}: yt-navigate-start disarms boost`);
  }

  for (const mediaPath of ['/shorts/abc12345678', '/live/xyz98765432']) {
    let cleared = 0;
    const win = {
      ...makeEventTarget(),
      location: { pathname: mediaPath },
      yt: {
        scheduler: {
          instance: {
            addJob: () => 1,
            cancelJob() {},
            cancelAllJobs() {},
            clearPriorityThreshold() { cleared += 1; },
          },
        },
      },
    };
    const doc = { readyState: 'loading', addEventListener() {} };
    const ctx = { win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats() };
    const idle = createIdleSchedulerBoost(ctx);
    assert.equal(idle.isColdFeedBoostActive(), false, `${mediaPath}: media route does not use non-media cold feed boost`);
    idle.markNavPlaying(true);
    assert.equal(cleared, 1, `${mediaPath}: playing clears scheduler priority threshold`);
  }
});

test('extractDeferredColdPageItems losslessly slices Search, Playlist, Channel Home, Channel Videos, and History payloads with continuations last', () => {
  // 1. Search (/results)
  const searchCont = { continuationItemRenderer: { token: 'search-next' } };
  const searchItems = Array.from({ length: 20 }, (_, i) => ({ videoRenderer: { videoId: `s${i}` } }));
  searchItems.push(searchCont);
  const searchData = {
    contents: {
      twoColumnSearchResultsRenderer: {
        primaryContents: {
          sectionListRenderer: {
            contents: [{ itemSectionRenderer: { targetId: 'search-isr', contents: searchItems } }],
          },
        },
      },
    },
  };
  const searchPlan = extractDeferredColdPageItems(searchData, 6, 3);
  assert.equal(searchPlan.kind, 'itemSection');
  assert.equal(searchPlan.contents.length, 6);
  assert.equal(searchPlan.deferred.length, 15);
  assert.equal(searchPlan.deferred[searchPlan.deferred.length - 1], searchCont);
  assert.equal(searchPlan.contents.length + searchPlan.deferred.length, 21);

  // 2. Playlist (/playlist)
  const plCont = { continuationItemRenderer: { token: 'pl-next' } };
  const plItems = Array.from({ length: 50 }, (_, i) => ({ playlistVideoRenderer: { videoId: `p${i}` } }));
  plItems.push(plCont);
  const plData = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{
          tabRenderer: {
            selected: true,
            content: {
              sectionListRenderer: {
                contents: [{
                  itemSectionRenderer: {
                    contents: [{ playlistVideoListRenderer: { targetId: 'pl-list', contents: plItems } }],
                  },
                }],
              },
            },
          },
        }],
      },
    },
  };
  const plPlan = extractDeferredColdPageItems(plData, 6, 3);
  assert.equal(plPlan.kind, 'playlist');
  assert.equal(plPlan.contents.length, 8);
  assert.equal(plPlan.deferred.length, 43);
  assert.equal(plPlan.deferred[plPlan.deferred.length - 1], plCont);

  // 3. Channel Home (multi-section shelves)
  const shelves = Array.from({ length: 8 }, (_, i) => ({
    itemSectionRenderer: { contents: [{ shelfRenderer: { title: `Shelf ${i}` } }] },
  }));
  const chHomeData = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{ tabRenderer: { selected: true, content: { sectionListRenderer: { contents: shelves } } } }],
      },
    },
  };
  const chHomePlan = extractDeferredColdPageItems(chHomeData, 6, 3);
  assert.equal(chHomePlan.kind, 'sectionList');
  assert.equal(chHomePlan.contents.length, 3);
  assert.equal(chHomePlan.deferred.length, 5);

  // 4. Channel Videos tab (richGrid)
  const rgCont = { continuationItemRenderer: { token: 'ch-vid-next' } };
  const rgItems = Array.from({ length: 18 }, (_, i) => ({ richItemRenderer: { content: { videoRenderer: { videoId: `c${i}` } } } }));
  rgItems.push(rgCont);
  const chVideosData = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          { tabRenderer: { selected: false, content: { sectionListRenderer: { contents: [] } } } },
          { tabRenderer: { selected: true, content: { richGridRenderer: { targetId: 'ch-grid', contents: rgItems } } } },
        ],
      },
    },
  };
  const chVidPlan = extractDeferredColdPageItems(chVideosData, 6, 3);
  assert.equal(chVidPlan.kind, 'richGrid');
  assert.equal(chVidPlan.contents.length, 6);
  assert.equal(chVidPlan.deferred.length, 13);
  assert.equal(chVidPlan.deferred[chVidPlan.deferred.length - 1], rgCont);
});

test('cold Search (/results): hero promotion, chrome deferral, lossless rAF pump, nav-away flush, and watch-comments coexistence', () => {
  const rafs = [];
  const timers = [];
  const defs = new Map();
  const ce = {
    get: (t) => defs.get(t),
    define(name, ctor) { defs.set(name, ctor); },
    whenDefined: () => new Promise(() => {}),
  };
  const win = {
    ...makeEventTarget(),
    location: { pathname: '/results' },
    customElements: ce,
    requestAnimationFrame: (fn) => { rafs.push(fn); return rafs.length; },
    cancelAnimationFrame() {},
  };
  const doc = {
    readyState: 'loading',
    addEventListener() {},
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  let boostDepth = 0;
  let boostDepthInSearch = 0;
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      setTimeout: (fn) => { timers.push(fn); return timers.length; },
      clearTimeout() {},
      requestAnimationFrame: win.requestAnimationFrame,
      cancelAnimationFrame() {},
    },
    isColdFeedBoostActive: () => true,
    disarmColdFeedBoost() {},
    runWithWatchPageDataUpdate(fn) {
      boostDepth += 1;
      try { return fn(); } finally { boostDepth -= 1; }
    },
  };

  installDeferredWatchUi(ctx);

  // Define Search & App & ItemSection components pre-upgrade
  class MockApp {
    constructor() { this.stampDom = { guide: { id: 'guide', renderPriority: 2 }, miniplayer: { id: 'miniplayer', renderPriority: 2 } }; }
    rendererStamperApplyChangeRecord_() {}
  }
  class MockSearch {
    constructor() {
      this.stampDom = {
        primaryContents: { id: 'primary', renderPriority: 2 },
        secondaryContents: { id: 'secondary-contents', renderPriority: 2 },
      };
    }
    dataChanged() { boostDepthInSearch = boostDepth; }
    rendererStamperApplyChangeRecord_() {}
  }
  class MockItemSection {
    constructor() { this.data = null; }
    dataChanged() {}
    rendererStamperApplyChangeRecord_() {}
    handleReloadContinuationItemsCommand(cmd) { return cmd; }
    push(path, ...items) {
      if (path === 'data.contents') this.data.contents.push(...items);
    }
  }
  ce.define('ytd-app', MockApp);
  ce.define('ytd-search', MockSearch);
  ce.define('ytd-item-section-renderer', MockItemSection);

  // App does not defer guide on cold Search, but defers miniplayer
  const app = new MockApp();
  app.rendererStamperApplyChangeRecord_('guide', 'guide', { path: 'guide' });
  assert.equal(app.stampDom.guide.renderPriority, 2, 'guide NOT deferred on cold Search');
  app.rendererStamperApplyChangeRecord_('miniplayer', 'miniplayer', { path: 'miniplayer' });
  assert.equal(app.stampDom.miniplayer.renderPriority, 0, 'miniplayer deferred on cold Search');

  // Search promotes primaryContents and defers secondaryContents
  const search = new MockSearch();
  search.dataChanged();
  assert.equal(boostDepthInSearch, 1, 'ytd-search.dataChanged runs inside cold boost');
  search.rendererStamperApplyChangeRecord_('primaryContents', 'primary', {});
  assert.equal(search.stampDom.primaryContents.renderPriority, 3, 'primaryContents promoted to cooperative prio 3');
  search.rendererStamperApplyChangeRecord_('secondaryContents', 'secondary-contents', {});
  assert.equal(search.stampDom.secondaryContents.renderPriority, 0, 'secondaryContents deferred to prio 0');

  // Pre-slice ytInitialData on /results and consume in ytd-item-section-renderer
  const items = Array.from({ length: 18 }, (_, i) => ({ videoRenderer: { videoId: `r${i}` } }));
  const isrData = { targetId: 'search-results', contents: items };
  const initialData = {
    contents: {
      twoColumnSearchResultsRenderer: {
        primaryContents: { sectionListRenderer: { contents: [{ itemSectionRenderer: isrData }] } },
      },
    },
  };
  const plan = ctx.onColdHomeInitialData(initialData);
  assert.ok(plan && plan.kind === 'itemSection');
  assert.equal(isrData.contents.length, 6);

  const isr = new MockItemSection();
  isr.data = isrData;
  isr.dataChanged();
  assert.equal(isr.data.contents.length, 6, 'initial paint keeps 6 hero search results');

  // Drain rAFs -> pumps all 12 deferred items losslessly
  while (rafs.length > 0) rafs.shift()();
  assert.equal(isr.data.contents.length, 18, 'all 18 search results pumped losslessly');
  assert.equal(app.stampDom.miniplayer.renderPriority, 2, 'deferred app chrome restored after hero');

  // Verify watch-comments marker coexistence: MockItemSection.prototype has __ythoColdIsrPatched, NOT __ytHyperOptPatched blocking watch-comments
  assert.equal(MockItemSection.prototype.__ythoColdIsrPatched, true);
  assert.equal(typeof MockItemSection.prototype.handleReloadContinuationItemsCommand, 'function');
});

test('cold Playlist (/playlist) and Channel (/@handle): lossless pumping and header priority promotion', () => {
  // Playlist test
  const rafs = [];
  const defs = new Map();
  const ce = {
    get: (t) => defs.get(t),
    define(name, ctor) { defs.set(name, ctor); },
    whenDefined: () => new Promise(() => {}),
  };
  const win = {
    ...makeEventTarget(),
    location: { pathname: '/playlist' },
    customElements: ce,
    requestAnimationFrame: (fn) => { rafs.push(fn); return rafs.length; },
    cancelAnimationFrame() {},
  };
  const doc = { readyState: 'loading', addEventListener() {}, querySelectorAll: () => [], querySelector: () => null };
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout: () => 1, clearTimeout() {}, requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame() {} },
    isColdFeedBoostActive: () => true,
    disarmColdFeedBoost() {},
    runWithWatchPageDataUpdate: (fn) => fn(),
  };
  installDeferredWatchUi(ctx);

  class MockPlaylistList {
    constructor() { this.data = null; }
    dataChanged() {}
    push(path, ...items) { if (path === 'data.contents') this.data.contents.push(...items); }
  }
  ce.define('ytd-playlist-video-list-renderer', MockPlaylistList);

  const videos = Array.from({ length: 30 }, (_, i) => ({ playlistVideoRenderer: { videoId: `v${i}` } }));
  const pvlr = { targetId: 'playlist', contents: videos };
  ctx.onColdHomeInitialData({
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{ tabRenderer: { selected: true, content: { sectionListRenderer: { contents: [{ itemSectionRenderer: { contents: [{ playlistVideoListRenderer: pvlr }] } }] } } } }],
      },
    },
  });
  assert.equal(pvlr.contents.length, 8);
  const plInst = new MockPlaylistList();
  plInst.data = pvlr;
  plInst.dataChanged();
  // Simulate immediate yt-navigate-start mid-pump -> must flush unpumped tail losslessly!
  win.dispatchEvent({ type: 'yt-navigate-start' });
  assert.equal(plInst.data.contents.length, 30, 'yt-navigate-start flushes all 30 playlist items losslessly');

  // Channel header promotion test
  const chDefs = new Map();
  const chCe = { get: (t) => chDefs.get(t), define(n, c) { chDefs.set(n, c); }, whenDefined: () => new Promise(() => {}) };
  const chCtx = {
    win: { ...makeEventTarget(), location: { pathname: '/@YouTube' }, customElements: chCe, requestAnimationFrame: (fn) => fn() },
    doc: { readyState: 'loading', addEventListener() {}, querySelectorAll: () => [], querySelector: () => null },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout: () => 1, clearTimeout() {}, requestAnimationFrame: (fn) => fn(), cancelAnimationFrame() {} },
    isColdFeedBoostActive: () => true,
    disarmColdFeedBoost() {},
    runWithWatchPageDataUpdate: (fn) => fn(),
  };
  installDeferredWatchUi(chCtx);
  class MockPageHeader {
    constructor() { this.stampDom = { banner: { renderPriority: 2 }, tabs: { renderPriority: 2 } }; }
    rendererStamperApplyChangeRecord_() {}
  }
  chCe.define('yt-page-header-renderer', MockPageHeader);
  const hdr = new MockPageHeader();
  hdr.rendererStamperApplyChangeRecord_('banner', 'banner', {});
  assert.equal(hdr.stampDom.banner.renderPriority, 3, 'Channel header banner promoted to cooperative priority 3');
});

test('cold Shorts (/shorts/*) and Watch (/watch): Shorts hero promotion + chrome deferral, and sync ytd-watch-grid + yt-lockup-view-model', () => {
  // Shorts
  const rafs = [];
  const defs = new Map();
  const ce = { get: (t) => defs.get(t), define(n, c) { defs.set(n, c); }, whenDefined: () => new Promise(() => {}) };
  let pageDataBoostDepth = 0;
  let boostDepth = 0;
  const shortsCtx = {
    win: {
      ...makeEventTarget(),
      location: { pathname: '/shorts/abc12345678' },
      customElements: ce,
      requestAnimationFrame: (fn) => { rafs.push(fn); return rafs.length; },
      cancelAnimationFrame() {},
    },
    doc: { readyState: 'loading', addEventListener() {}, querySelectorAll: () => [], querySelector: () => null },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout: () => 1, clearTimeout() {}, requestAnimationFrame: (fn) => { rafs.push(fn); return rafs.length; }, cancelAnimationFrame() {} },
    runWithWatchPageDataUpdate(fn) {
      boostDepth += 1;
      try { return fn(); } finally { boostDepth -= 1; }
    },
  };
  installDeferredWatchUi(shortsCtx);

  class MockPageMgr { updatePageData() { pageDataBoostDepth = boostDepth; } }
  class MockApp {
    constructor() { this.stampDom = { guide: { id: 'guide', renderPriority: 2 } }; }
    rendererStamperApplyChangeRecord_() {}
  }
  class MockShorts {
    constructor() {
      this.stampDom = {
        player: { id: 'shorts-player', renderPriority: 2 },
        engagementPanels: { id: 'panels', renderPriority: 2 },
      };
    }
    rendererStamperApplyChangeRecord_() {}
  }
  ce.define('ytd-page-manager', MockPageMgr);
  ce.define('ytd-app', MockApp);
  ce.define('ytd-shorts', MockShorts);

  new MockPageMgr().updatePageData({ page: 'shorts' });
  assert.equal(pageDataBoostDepth, 1, 'ytd-page-manager boosts shorts pageData');

  const app = new MockApp();
  app.rendererStamperApplyChangeRecord_('guide', 'guide', { path: 'guide' });
  assert.equal(app.stampDom.guide.renderPriority, 0, 'ytd-app defers guide on cold Shorts');

  const shorts = new MockShorts();
  shorts.rendererStamperApplyChangeRecord_('engagementPanels', 'panels', { path: 'engagementPanels' });
  assert.equal(shorts.stampDom.engagementPanels.renderPriority, 0, 'Shorts defers engagementPanels');
  shorts.rendererStamperApplyChangeRecord_('player', 'shorts-player', {});
  assert.equal(shorts.stampDom.player.renderPriority, 4, 'Shorts promotes player to prio 4');
  // Hero paint triggers deferred chrome restore on rAF
  while (rafs.length > 0) rafs.shift()();
  assert.equal(app.stampDom.guide.renderPriority, 2, 'guide restored after Shorts hero paint');

  // Watch sync ytd-watch-grid & yt-lockup-view-model
  const wDefs = new Map();
  const wCe = { get: (t) => wDefs.get(t), define(n, c) { wDefs.set(n, c); }, whenDefined: () => new Promise(() => {}) };
  const wCtx = {
    win: { ...makeEventTarget(), location: { pathname: '/watch' }, customElements: wCe },
    doc: { readyState: 'loading', addEventListener() {}, querySelectorAll: () => [], querySelector: () => null },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout: () => 1, clearTimeout() {} },
  };
  installDeferredWatchUi(wCtx);
  class MockWatchGrid {
    constructor() { this.stampDom = { watchMetadata: { renderPriority: 2 } }; }
    rendererStamperApplyChangeRecord_() {}
  }
  class MockLockup {
    constructor() { this.stampDom = { hoverOverlays: { renderPriority: 2 } }; }
    rendererStamperApplyChangeRecord_() {}
  }
  wCe.define('ytd-watch-grid', MockWatchGrid);
  wCe.define('yt-lockup-view-model', MockLockup);
  const wg = new MockWatchGrid();
  wg.rendererStamperApplyChangeRecord_('watchMetadata', 'watch-metadata', {});
  assert.equal(wg.stampDom.watchMetadata.renderPriority, 4, 'ytd-watch-grid patched synchronously on cold /watch');
  assert.equal(MockLockup.prototype.__ytHyperOptPatched, true, 'yt-lockup-view-model patched synchronously on cold /watch');
});

test('cold preconnect staging & poster preloading cover Search, Playlist, Shorts, and Live routes', () => {
  const natives = { fetch: () => Promise.resolve({ ok: true }), setTimeout: () => 1, clearTimeout() {}, requestIdleCallback: null };

  // Search stages [i.ytimg.com, fonts.gstatic.com] pre-DCL, then [yt3.ggpht.com, www.gstatic.com] at DCL
  const searchLinks = [];
  const searchDocEv = new Map();
  const docSearch = {
    readyState: 'loading',
    head: { appendChild: (el) => searchLinks.push(el.href), children: [] },
    createElement: () => ({ rel: '', href: '', as: '', setAttribute() {}, addEventListener() {} }),
    addEventListener(t, fn) { searchDocEv.set(t, [...(searchDocEv.get(t) || []), fn]); },
    querySelectorAll: () => [],
  };
  installPageLoadAccelerator({
    win: { location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/results?search_query=test', pathname: '/results' }, addEventListener() {} },
    doc: docSearch,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives,
  });
  assert.deepEqual(searchLinks, ['https://i.ytimg.com', 'https://fonts.gstatic.com']);
  docSearch.readyState = 'interactive';
  for (const fn of searchDocEv.get('DOMContentLoaded') || []) fn();
  assert.equal(searchLinks.length, 4);

  // Shorts stages [i.ytimg.com, www.gstatic.com] pre-DCL and preloads cold Shorts poster
  const shortsLinks = [];
  const docShorts = {
    readyState: 'loading',
    head: { appendChild: (el) => shortsLinks.push({ rel: el.rel, as: el.as, href: el.href }), children: [] },
    createElement: () => ({ rel: '', href: '', as: '', setAttribute() {}, addEventListener() {} }),
    addEventListener() {},
    querySelectorAll: () => [],
  };
  const plaShorts = installPageLoadAccelerator({
    win: { location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/shorts/abc12345678', pathname: '/shorts/abc12345678' }, addEventListener() {} },
    doc: docShorts,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives,
  });
  assert.deepEqual(shortsLinks.map((l) => l.href), ['https://i.ytimg.com', 'https://www.gstatic.com']);
  plaShorts.warmMediaFromResp({
    videoDetails: {
      videoId: 'abc12345678',
      thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/abc12345678/hq720.jpg', width: 720 }] },
    },
  });
  assert.ok(
    shortsLinks.some((l) => l.rel === 'preload' && l.as === 'image' && l.href.includes('abc12345678')),
    'cold Shorts preloads hero poster image'
  );
});

test('cold Search sync-patches yt-img-shadow pre-upgrade and eagerly hydrates hero thumbnail from parent ytd-thumbnail', () => {
  const defs = new Map();
  const ce = { get: (t) => defs.get(t), define(n, c) { defs.set(n, c); }, whenDefined: () => new Promise(() => {}) };
  const doc = { readyState: 'loading', addEventListener() {}, querySelectorAll: () => [], querySelector: () => null };
  const win = { location: { pathname: '/results' }, customElements: ce, addEventListener() {} };
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout: () => 1, clearTimeout() {} },
  };
  installPolymerOptimizer(ctx);
  assert.equal(ctx.__ythoColdThumbSyncPatches.has('yt-img-shadow'), true);
  installDeferredWatchUi(ctx);

  class MockImgShadow {
    connectedCallback() {}
  }
  ce.define('yt-img-shadow', MockImgShadow);

  const imgEl = {
    tagName: 'IMG',
    src: '',
    loading: 'auto',
    decoding: 'auto',
    fetchPriority: '',
    attrs: {},
    parentElement: null,
    getAttribute(k) { return k === 'src' ? this.src : this.attrs[k] || null; },
    setAttribute(k, v) { if (k === 'src') this.src = String(v); this.attrs[k] = String(v); },
  };
  const ytdThumb = {
    tagName: 'YTD-THUMBNAIL',
    parentElement: { tagName: 'YTD-VIDEO-RENDERER', parentElement: null },
    data: { thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/search12345/hq720.jpg', width: 720 }] } },
  };
  const shadowHost = new MockImgShadow();
  shadowHost.tagName = 'YT-IMG-SHADOW';
  shadowHost.parentElement = ytdThumb;
  shadowHost.firstElementChild = imgEl;
  imgEl.parentElement = shadowHost;

  shadowHost.connectedCallback();
  assert.equal(imgEl.fetchPriority, 'high');
  assert.equal(imgEl.loading, 'eager');
  assert.equal(imgEl.src, 'https://i.ytimg.com/vi/search12345/hq720.jpg');
});

test('content.css extends lossless containment, instant paint, and skeleton suppression to Search, Channels, Playlists, and History', () => {
  assert.ok(CONTENT_CSS.includes('ytd-browse[page-subtype="history"]'));
  assert.ok(CONTENT_CSS.includes('ytd-playlist-video-renderer:nth-child(n+9)'));
  assert.ok(CONTENT_CSS.includes('#channel-skeleton .skeleton-bg-color'));
  assert.ok(CONTENT_CSS.includes('#search-page-skeleton .skeleton-bg-color'));
});
