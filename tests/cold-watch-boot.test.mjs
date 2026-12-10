import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { buildExperimentFlags, buildPlayerFlagOverrideMap } from '../src/core/ytcfg-patcher/flags.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { createGoogleFontDeferrer } from '../src/core/page-load-accelerator/font-defer.js';
import { installTimerScheduler } from '../src/core/timer-scheduler.js';
import { installSpaHeapGuard } from '../src/core/spa-heap-guard.js';
import { bootHyperOpt } from '../src/core/bootstrap.js';

function makeLink(href) {
  const attrs = new Map([['href', href]]);
  const listeners = new Map();
  return {
    tagName: 'LINK',
    rel: 'stylesheet',
    media: '',
    sheet: null,
    getAttribute: (k) => attrs.get(k) ?? null,
    setAttribute: (k, v) => attrs.set(k, String(v)),
    addEventListener: (t, fn) => {
      const list = listeners.get(t) || [];
      list.push(fn);
      listeners.set(t, list);
    },
    trigger: (t) => {
      for (const fn of listeners.get(t) || []) fn();
    },
  };
}

test('flags: does not force watch scheduler/UI deferral off, keeps player module deferral', () => {
  const flags = buildExperimentFlags({ ...DEFAULT_CONFIG });
  assert.equal('web_watch_stop_scheduler_on_player_response' in flags, false);
  assert.equal('defer_menus' in flags, false);
  assert.equal('defer_overlays' in flags, false);
  assert.equal('wil_icon_render_when_idle' in flags, false);
  assert.equal('mweb_watch_stop_scheduler_on_player_response' in flags, false);

  const playerMap = buildPlayerFlagOverrideMap({ ...DEFAULT_CONFIG });
  assert.equal(playerMap.get('web_player_defer_modules'), 'true');
  assert.equal(playerMap.get('html5_defer_modules_on_ads_only'), 'false');
});

test('page-load-accelerator: cold /watch preconnects i.ytimg.com + fonts.gstatic.com at document_start and defers rest to DCL', () => {
  const links = [];
  const docListeners = new Map();
  const doc = {
    readyState: 'loading',
    head: { appendChild: (el) => links.push(el) },
    createElement: () => ({ rel: '', href: '', crossOrigin: '', setAttribute() {}, addEventListener() {} }),
    addEventListener: (t, fn) => {
      const list = docListeners.get(t) || [];
      list.push(fn);
      docListeners.set(t, list);
    },
    querySelectorAll: () => [],
  };
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', pathname: '/watch' },
    addEventListener() {},
  };
  const stats = createStats();
  const natives = {
    fetch: () => Promise.resolve({ ok: true }),
    setTimeout: () => 1,
    clearTimeout() {},
    requestIdleCallback: null,
  };

  installPageLoadAccelerator({ win, doc, config: { ...DEFAULT_CONFIG }, stats, natives });

  const preconnectLinksBefore = links.filter((l) => l.rel === 'preconnect');
  assert.deepEqual(preconnectLinksBefore.map((l) => l.href), ['https://i.ytimg.com', 'https://fonts.gstatic.com']);
  assert.equal(preconnectLinksBefore[1].crossOrigin, 'anonymous');

  doc.readyState = 'interactive';
  for (const fn of docListeners.get('DOMContentLoaded') || []) fn();

  const preconnectsAfter = links.filter((l) => l.rel === 'preconnect').map((l) => l.href);
  assert.deepEqual(preconnectsAfter, [
    'https://i.ytimg.com',
    'https://fonts.gstatic.com',
    'https://yt3.ggpht.com',
    'https://www.gstatic.com',
  ]);
});

test('page-load-accelerator: cold /watch skips sidebar/avatar image preloads while SPA keeps them', () => {
  const links = [];
  const winListeners = new Map();
  const doc = {
    readyState: 'loading',
    head: { appendChild: (el) => links.push(el) },
    createElement: () => ({ rel: '', as: '', href: '', setAttribute() {}, addEventListener() {}, remove() {} }),
    addEventListener() {},
    querySelectorAll: () => [],
  };
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', pathname: '/watch' },
    devicePixelRatio: 1,
    addEventListener: (t, fn) => {
      const list = winListeners.get(t) || [];
      list.push(fn);
      winListeners.set(t, list);
    },
  };
  const watchData = {
    contents: {
      twoColumnWatchNextResults: {
        results: {
          results: {
            contents: [
              {
                videoSecondaryInfoRenderer: {
                  owner: {
                    videoOwnerRenderer: {
                      thumbnail: {
                        thumbnails: [{ url: 'https://yt3.ggpht.com/avatar48.jpg', width: 48 }],
                      },
                    },
                  },
                },
              },
            ],
          },
        },
        secondaryResults: {
          secondaryResults: {
            results: [
              {
                compactVideoRenderer: {
                  thumbnail: {
                    thumbnails: [{ url: 'https://i.ytimg.com/vi/abc12345678/hqdefault.jpg', width: 200 }],
                  },
                },
              },
            ],
          },
        },
      },
    },
  };

  let commentsHintCalled = 0;
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { fetch: () => Promise.resolve({ ok: true }), setTimeout: () => 1, clearTimeout() {} },
    onWatchCommentsHint: () => { commentsHintCalled += 1; },
  };

  installPageLoadAccelerator(ctx);
  win.ytInitialData = watchData;

  const coldPreloads = links.filter((l) => l.rel === 'preload' && l.as === 'image');
  assert.equal(coldPreloads.length, 0);
  assert.equal(commentsHintCalled, 0, 'cold /watch defers comments hint past HTML parse');

  for (const fn of winListeners.get('yt-page-data-fetched') || []) {
    fn({ detail: { pageData: { response: watchData } } });
  }
  const spaPreloads = links.filter((l) => l.rel === 'preload' && l.as === 'image');
  assert.equal(spaPreloads.length, 2);
});

test('font-defer: persists warm fonts in localStorage across new tabs with TTL', () => {
  const lsStore = new Map();
  const localStorage = {
    getItem: (k) => lsStore.get(k) ?? null,
    setItem: (k, v) => lsStore.set(k, String(v)),
  };
  const natives = { setTimeout: () => 1, clearTimeout() {} };

  // Tab 1: cold load defers and records warm font in localStorage
  const link1 = makeLink('https://fonts.googleapis.com/css2?family=Roboto');
  const d1 = createGoogleFontDeferrer({
    win: { location: { href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }, localStorage, sessionStorage: { getItem: () => null, setItem() {} } },
    doc: { readyState: 'loading' },
    config: { ...DEFAULT_CONFIG },
    natives,
  });
  d1.inspectNode(link1);
  assert.equal(link1.media, 'print');
  link1.sheet = {};
  link1.trigger('load');
  assert.equal(link1.media, 'all');

  // Tab 2 (brand new tab: empty sessionStorage, same localStorage): skips deferral
  const link2 = makeLink('https://fonts.googleapis.com/css2?family=Roboto');
  const d2 = createGoogleFontDeferrer({
    win: { location: { href: 'https://www.youtube.com/watch?v=abc12345678' }, localStorage, sessionStorage: { getItem: () => null, setItem() {} } },
    doc: { readyState: 'loading' },
    config: { ...DEFAULT_CONFIG },
    natives,
  });
  d2.inspectNode(link2);
  assert.equal(link2.media, '');

  // Expired TTL entry in localStorage: defers again
  lsStore.set('ytho:fonts_warm_v2', JSON.stringify({ ts: Date.now() - 48 * 60 * 60 * 1000, urls: ['https://fonts.googleapis.com/css2?family=Roboto'] }));
  const link3 = makeLink('https://fonts.googleapis.com/css2?family=Roboto');
  const d3 = createGoogleFontDeferrer({
    win: { location: { href: 'https://www.youtube.com/watch?v=abc12345678' }, localStorage, sessionStorage: { getItem: () => null, setItem() {} } },
    doc: { readyState: 'loading' },
    config: { ...DEFAULT_CONFIG },
    natives,
  });
  d3.inspectNode(link3);
  assert.equal(link3.media, 'print');
});

test('bootstrap: defers SponsorBlock installation on cold /watch until DOMContentLoaded + idle', () => {
  const docListeners = new Map();
  const winEvents = [];
  const idleCallbacks = [];
  const doc = {
    readyState: 'loading',
    hidden: false,
    documentElement: { setAttribute() {}, style: { setProperty() {}, removeProperty() {} } },
    head: { appendChild() {}, children: [] },
    createElement: () => ({ rel: '', href: '', setAttribute() {}, addEventListener() {} }),
    addEventListener: (t, fn) => {
      const list = docListeners.get(t) || [];
      list.push(fn);
      docListeners.set(t, list);
    },
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementsByTagName: () => [],
  };
  const win = {
    document: doc,
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', pathname: '/watch', search: '?v=dQw4w9WgXcQ' },
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    requestIdleCallback: (fn) => { idleCallbacks.push(fn); return idleCallbacks.length; },
    cancelIdleCallback() {},
    addEventListener() {},
    removeEventListener() {},
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    dispatchEvent: (ev) => { winEvents.push(ev.type); return true; },
  };
  win.top = win;

  bootHyperOpt(win);
  assert.equal(winEvents.includes('yt-hyperopt:sb-req'), false);

  doc.readyState = 'interactive';
  for (const fn of docListeners.get('DOMContentLoaded') || []) fn();
  assert.equal(winEvents.includes('yt-hyperopt:sb-req'), false);
  assert.ok(idleCallbacks.length > 0);

  for (const fn of idleCallbacks) fn({ didTimeout: false, timeRemaining: () => 50 });
  assert.equal(winEvents.includes('yt-hyperopt:sb-req'), true);
});

test('timer-scheduler: skips background interval flooring during 5s cold-boot grace window', () => {
  let now = 1000;
  let nextId = 1;
  const nativeIntervals = new Map();
  const timeouts = [];
  const docListeners = new Map();
  const doc = {
    readyState: 'loading',
    hidden: true,
    addEventListener: (t, fn) => {
      const list = docListeners.get(t) || [];
      list.push(fn);
      docListeners.set(t, list);
    },
  };
  const win = {
    performance: { now: () => now },
  };
  const natives = {
    setTimeout: (fn, ms) => { timeouts.push({ fn, ms }); return timeouts.length; },
    clearTimeout() {},
    setInterval: (fn, ms) => {
      const id = nextId++;
      nativeIntervals.set(id, { fn, ms });
      return id;
    },
    clearInterval: (id) => nativeIntervals.delete(id),
  };
  const stats = createStats();
  installTimerScheduler({ win, doc, config: { ...DEFAULT_CONFIG, backgroundIntervalFloorMs: 1000 }, stats, natives });

  // During cold-boot grace (<5s) while never visible: interval runs natively at 50ms, not floored
  win.setInterval(() => {}, 50);
  assert.equal(stats.bucketedIntervalsActive, 0);
  assert.equal(stats.backgroundTimersThrottled, 0);
  assert.equal([...nativeIntervals.values()][0].ms, 50);

  // After 5s cold-boot grace expires while still hidden: rebalances into background bucket
  now += 5000;
  assert.equal(timeouts.length, 1);
  timeouts[0].fn();
  assert.equal(stats.bucketedIntervalsActive, 1);
  assert.equal(stats.backgroundTimersThrottled, 1);
});

test('spa-heap-guard: defers initial DOM sample until load+idle', () => {
  const winListeners = new Map();
  const idleCallbacks = [];
  let qsaCalls = 0;
  const doc = {
    readyState: 'interactive',
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => { qsaCalls += 1; return { length: 123 }; },
    getElementsByTagName: () => ({ length: 999 }),
  };
  const win = {
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
    addEventListener: (t, fn) => {
      const list = winListeners.get(t) || [];
      list.push(fn);
      winListeners.set(t, list);
    },
  };
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      setTimeout: () => 1,
      clearTimeout() {},
      requestIdleCallback: (fn) => { idleCallbacks.push(fn); return idleCallbacks.length; },
    },
  };

  installSpaHeapGuard(ctx, null);
  assert.equal(idleCallbacks.length, 0);
  assert.equal(qsaCalls, 0);

  for (const fn of winListeners.get('load') || []) fn();
  assert.equal(idleCallbacks.length, 1);

  idleCallbacks[0]();
  assert.equal(qsaCalls, 1);
  assert.equal(ctx.getCachedDomCount(), 123);
});
