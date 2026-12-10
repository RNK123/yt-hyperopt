import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { createIdleSchedulerBoost } from '../src/core/watch-turbo/idle-scheduler.js';
import { createPredictiveNextPrefetcher } from '../src/core/watch-turbo/predictive-next.js';

function makeCommentsWatchNext(token) {
  return {
    contents: {
      twoColumnWatchNextResults: {
        results: {
          results: {
            contents: [
              {
                itemSectionRenderer: {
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
      },
    },
  };
}

test('cold /watch comments prefetch defers until playing/canplay with priority:low, while SPA nav prefetches immediately', async () => {
  const tokenCold = 'COLD_COMMENTS_TOKEN_123456789';
  const tokenSpa = 'SPA_COMMENTS_TOKEN_987654321';
  const winListeners = new Map();
  const docListeners = new Map();
  const netCalls = [];

  let activeVideo = null;
  const win = {
    location: {
      href: 'https://www.youtube.com/watch?v=ColdVid0001',
      origin: 'https://www.youtube.com',
      pathname: '/watch',
      search: '?v=ColdVid0001',
    },
    ytcfg: {
      data_: {
        INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.20260401' } },
        INNERTUBE_API_KEY: 'test-key',
      },
    },
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    fetch: async (url, opts = {}) => {
      netCalls.push({ url: String(url), priority: opts.priority, body: opts.body });
      return {
        status: 200,
        statusText: 'OK',
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify({ onResponseReceivedEndpoints: [{ ok: true }] }),
      };
    },
  };
  const doc = {
    readyState: 'interactive',
    hidden: false,
    querySelector: (sel) => (sel.includes('video') ? activeVideo : null),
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

  // 1. Cold /watch hint (from page-load-accelerator ctx.onWatchCommentsHint) must defer while loading
  const startedImmediate = wt.prefetchWatchComments(makeCommentsWatchNext(tokenCold));
  assert.equal(startedImmediate, false);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(netCalls.length, 0, 'Cold /watch comments must not fetch during initial load');

  // 2. Video reaches playing -> deferred comments prefetch waits for 1500ms settle + idle, then flushes with priority: 'low'
  activeVideo = { tagName: 'VIDEO', paused: false, readyState: 4, isConnected: true, closest: () => null };
  doc.readyState = 'complete';
  for (const fn of docListeners.get('playing') || []) {
    fn({ target: activeVideo });
  }
  assert.equal(netCalls.length, 0, 'Comments prefetch must wait for 1500ms settle + idle');
  const coldTimer = timeouts.find((t) => !t.cleared && t.ms === 1500);
  assert.ok(coldTimer, 'Expected 1500ms settle timer for deferred comments prefetch');
  coldTimer.fn();
  assert.ok(idleCbs.length >= 1, 'Expected idle callback after settle');
  idleCbs.shift()();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(netCalls.length, 1, 'Deferred cold comments must flush after playing + settle + idle');
  assert.equal(netCalls[0].priority, 'low');
  assert.equal(JSON.parse(netCalls[0].body).continuation, tokenCold);

  // 3. SPA navigation (yt-navigate-start -> yt-page-data-fetched -> yt-navigate-finish + playing + settle + idle)
  timeouts.length = 0;
  idleCbs.length = 0;
  for (const fn of winListeners.get('yt-navigate-start') || []) {
    fn({ detail: { url: '/watch?v=SpaVid00002' } });
  }
  for (const fn of winListeners.get('yt-page-data-fetched') || []) {
    fn({ detail: { pageData: { url: '/watch?v=SpaVid00002', response: makeCommentsWatchNext(tokenSpa) } } });
  }
  assert.equal(netCalls.length, 1, 'SPA /watch comments must NOT compete during yt-page-data-fetched');
  for (const fn of winListeners.get('yt-navigate-finish') || []) fn({});
  for (const fn of docListeners.get('playing') || []) fn({ target: activeVideo });
  const spaTimer = timeouts.find((t) => !t.cleared && t.ms === 1500);
  assert.ok(spaTimer, 'Expected 1500ms settle timer for SPA comments prefetch');
  spaTimer.fn();
  idleCbs.shift()();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(netCalls.length, 2, 'SPA /watch comments must prefetch after nav-finish + playing + settle + idle');
  assert.equal(netCalls[1].priority, 'low');
  assert.equal(JSON.parse(netCalls[1].body).continuation, tokenSpa);
});

test('idle-scheduler treats missing activeVideo on cold /watch as loading and promotes comments job only once readyState >= 2', () => {
  const scheduled = [];
  let activeVideo = null;
  const win = {
    location: { pathname: '/watch' },
    yt: {
      scheduler: {
        instance: {
          addJob(fn, priority, delayMs) {
            scheduled.push({ priority, delayMs });
            return scheduled.length;
          },
          cancelJob() {},
          cancelAllJobs() {},
        },
      },
    },
  };
  const doc = {
    readyState: 'complete',
    querySelector: (sel) => (sel.includes('video') ? activeVideo : null),
  };
  const stats = createStats();
  const boost = createIdleSchedulerBoost({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, warpHydrationBoost: true },
    stats,
  });
  boost.wrapYt();

  // 1. Missing activeVideo during cold boot -> still loading, 1000ms comments job NOT promoted
  assert.equal(boost.isVideoLoading(), true);
  win.yt.scheduler.instance.addJob(() => {}, 0, 1000);
  assert.deepEqual(scheduled[0], { priority: 0, delayMs: 1000 });
  assert.equal(stats.schedulerJobsPromoted, 0);

  // 2. activeVideo attached with readyState < 2 (even paused) -> still NOT promoted
  activeVideo = { readyState: 1, paused: true, isConnected: true };
  assert.equal(boost.isVideoLoading(), true);
  win.yt.scheduler.instance.addJob(() => {}, 0, 1000);
  assert.deepEqual(scheduled[1], { priority: 0, delayMs: 1000 });
  assert.equal(stats.schedulerJobsPromoted, 0);

  // 3. activeVideo reaches readyState >= 2 -> promoted to priority 3, delayMs 30
  activeVideo.readyState = 3;
  activeVideo.paused = false;
  boost.markNavPlaying(true);
  assert.equal(boost.isVideoLoading(), false);
  win.yt.scheduler.instance.addJob(() => {}, 0, 1000);
  assert.deepEqual(scheduled[2], { priority: 3, delayMs: 30 });
  assert.equal(stats.schedulerJobsPromoted, 1);
});

test('predictive-next does not treat paused cold video as played and uses longer settle delay on cold /watch', () => {
  const timeouts = [];
  let nextTimerId = 1;
  let videoEl = { paused: true, readyState: 4 };
  const sidebarLink = { href: 'https://www.youtube.com/watch?v=SideVid0001' };

  const win = {
    location: {
      href: 'https://www.youtube.com/watch?v=ColdVid0001',
      origin: 'https://www.youtube.com',
      pathname: '/watch',
    },
    navigator: { connection: { saveData: false } },
  };
  const doc = {
    hidden: false,
    querySelector: (sel) => {
      if (sel.includes('#movie_player video')) return videoEl;
      if (sel.includes('#secondary')) return sidebarLink;
      return null;
    },
    querySelectorAll: () => [sidebarLink],
    addEventListener() {},
  };
  const rt = {
    wGen: 1,
    navPending: false,
    gwF: new Map(),
    actPf: 0,
    nextC: new Map(),
    nextF: new Map(),
    cap: { apiUrl: 'https://www.youtube.com/youtubei/v1/next' },
    nf: async () => ({ status: 200, text: async () => '{}' }),
    ctx: () => ({ client: { clientName: 'WEB' } }),
    apiUrl: () => 'https://www.youtube.com/youtubei/v1/next',
    authHdr: () => ({}),
    canPf: () => true,
    isVideoLoading: () => false,
  };
  const scannerApi = { isLcFor: () => false };

  const pred = createPredictiveNextPrefetcher(
    {
      win,
      doc,
      config: { ...DEFAULT_CONFIG, predictiveWatchUi: true },
      stats: createStats(),
      natives: {
        setTimeout: (fn, ms) => {
          const id = nextTimerId++;
          timeouts.push({ id, fn, ms });
          return id;
        },
        clearTimeout: () => {},
      },
    },
    rt,
    scannerApi
  );

  // 1. Paused cold video must NOT schedule sidebar prefetch on onPageDataUpdated
  pred.onPageDataUpdated();
  assert.equal(timeouts.length, 0, 'Paused cold video must not count as played');

  // 2. Playing video with readyState < 3 must NOT schedule sidebar prefetch
  videoEl = { paused: false, readyState: 2 };
  pred.onPageDataUpdated();
  assert.equal(timeouts.length, 0, 'Video with readyState < 3 must not count as played');

  // 3. Playing video with readyState >= 3 on cold /watch schedules with longer cold settle delay (>= 1500ms)
  videoEl = { paused: false, readyState: 3 };
  pred.onPageDataUpdated();
  assert.equal(timeouts.length, 1);
  assert.ok(timeouts[0].ms >= 1500, `Expected cold settle delay >= 1500ms, got ${timeouts[0].ms}`);

  // 4. After SPA navStart, settle delay returns to normal 1500ms
  pred.onNavStart(null);
  pred.onPageDataUpdated();
  assert.equal(timeouts.length, 2);
  assert.equal(timeouts[1].ms, 1500);
});
