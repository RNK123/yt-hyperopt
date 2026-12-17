import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { createIdleSchedulerBoost } from '../src/core/watch-turbo/idle-scheduler.js';
import { installDeferredWatchUi } from '../src/core/polymer-optimizer/watch-ui.js';
import { installPolymerOptimizer } from '../src/core/polymer-optimizer.js';
import { trimWatchNextObject } from '../src/core/payload-trimmer/feed-ads.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { createPageLoadWarmups } from '../src/core/page-load-accelerator/warmups.js';

test('pure watch-ui scheduling: cooperative 4ms MessageChannel time-slicing runs with 0ms start delay, yields between slices, and cancels cleanly', () => {
  const posted = [];
  let now = 100;
  const microtasks = [];

  class FakeMessageChannel {
    constructor() {
      this.port1 = { onmessage: null, unref() {} };
      this.port2 = {
        postMessage: () => {
          posted.push(() => this.port1.onmessage?.());
        },
        unref() {},
      };
    }
  }

  const win = {
    location: { pathname: '/watch' },
    MessageChannel: FakeMessageChannel,
    performance: { now: () => now },
    queueMicrotask(fn) {
      microtasks.push(fn);
    },
    yt: {
      scheduler: {
        instance: {
          addJob(fn) {
            fn();
            return 1;
          },
          cancelJob() {},
        },
      },
    },
    addEventListener() {},
  };

  const ctx = {
    win,
    doc: { querySelector: () => ({ readyState: 1, paused: false, currentTime: 0 }) },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
  };

  const boost = createIdleSchedulerBoost(ctx);
  boost.wrapYt();
  boost.markNavStart();

  const order = [];
  let cancelledRan = 0;
  let cancelId = 0;

  boost.runWithWatchUiUpdate(() => {
    // Job 1 consumes 5ms (> 4ms slice budget), forcing a cooperative yield before Job 2
    win.yt.scheduler.instance.addJob(() => {
      order.push('ui-1');
      now += 5;
    }, 2, 0);
    cancelId = win.yt.scheduler.instance.addJob(() => {
      cancelledRan += 1;
    }, 2, 0);
    win.yt.scheduler.instance.addJob(() => {
      order.push('ui-2');
      now += 1;
    }, 2, 0);
  });

  // 0ms MessageChannel slice scheduled immediately even while video is loading (no 450ms stall)
  assert.equal(posted.length, 1);
  assert.equal(microtasks.length, 0);
  win.yt.scheduler.instance.cancelJob(cancelId);

  // First slice runs ui-1, exceeds 4ms budget, and yields before ui-2 so video/media tasks interleave
  posted.shift()();
  assert.deepEqual(order, ['ui-1']);
  assert.equal(posted.length, 1, 'remaining watch UI jobs must yield to a fresh 0ms MessageChannel slice');

  // Interleaved media callback runs between slices
  order.push('media-append');

  // Second slice finishes ui-2 while skipping cancelled job
  posted.shift()();
  assert.deepEqual(order, ['ui-1', 'media-append', 'ui-2']);
  assert.equal(cancelledRan, 0);

  // markNavStart rehomes queued watch UI slice jobs back to native addJob instead of silently dropping them,
  // while draining zero MessageChannel slice tasks on the new navigation.
  const nativeRehomed = [];
  win.yt.scheduler.instance.addJob = (fn, prio, delayMs) => {
    nativeRehomed.push({ fn, prio, delayMs });
    return 100 + nativeRehomed.length;
  };
  win.yt.scheduler.instance.cancelAllJobs = () => {};
  boost.wrapYt();
  let rehomedRan = 0;
  boost.runWithWatchUiUpdate(() => {
    win.yt.scheduler.instance.addJob(() => {
      rehomedRan += 1;
    }, 1, 0);
  });
  boost.markNavStart();
  while (posted.length) posted.shift()();
  assert.equal(rehomedRan, 0, 'MessageChannel slice must not run rehomed jobs after markNavStart');
  assert.equal(nativeRehomed.length, 1, 'markNavStart must rehome uncancelled slice job to native scheduler');
  nativeRehomed[0].fn();
  assert.equal(rehomedRan, 1);

  // Explicit YouTube cancelAllJobs still drops queued slice jobs without running or rehoming them
  let cancelledAllRan = 0;
  boost.runWithWatchUiUpdate(() => {
    win.yt.scheduler.instance.addJob(() => {
      cancelledAllRan += 1;
    }, 1, 0);
  });
  win.yt.scheduler.instance.cancelAllJobs();
  while (posted.length) posted.shift()();
  assert.equal(cancelledAllRan, 0);
  assert.equal(nativeRehomed.length, 1);
});

test('pure watch-ui polymer: ytd-watch-grid parity, compact-video dead preview deferral, expander rAF batching, and menu reflow coalescing', () => {
  let heroPaintedCalls = 0;
  const rafQueue = [];
  const defs = new Map();
  const ce = {
    define(name, ctor) {
      defs.set(name, ctor);
    },
    get(name) {
      return defs.get(name);
    },
  };

  const ctx = {
    win: {
      location: { pathname: '/watch' },
      customElements: ce,
      requestAnimationFrame(fn) {
        rafQueue.push(fn);
        return rafQueue.length;
      },
      addEventListener() {},
    },
    doc: { hidden: false, readyState: 'loading', addEventListener() {} },
    config: { ...DEFAULT_CONFIG, maxInlinePreviewPlayers: 0 },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
    isVideoLoading: () => true,
    runWithWatchUiUpdate: (fn) => fn(),
    runWithWatchPageDataUpdate: (fn) => fn(),
    onWatchHeroUiPainted: () => {
      heroPaintedCalls += 1;
    },
  };

  installDeferredWatchUi(ctx);

  // 1. ytd-watch-grid parity & no artificial priority-3 downgrade
  function WatchGrid() {
    this.stampDom = {
      primary: { id: 'primary', renderPriority: 2 },
      watchMetadata: { id: 'watch-metadata', renderPriority: 1 },
      secondary: { id: 'secondary', renderPriority: 1 },
    };
  }
  WatchGrid.prototype = {
    rendererStamperApplyChangeRecord_(prop) {
      return this.stampDom[prop]?.renderPriority;
    },
  };
  ce.define('ytd-watch-grid', WatchGrid);

  const grid = new WatchGrid();
  assert.equal(grid.rendererStamperApplyChangeRecord_('watchMetadata', 'watch-metadata', { path: 'watchMetadata', value: {} }), 4);
  assert.equal(grid.rendererStamperApplyChangeRecord_('secondary', 'secondary', { path: 'secondary', value: {} }), 4);
  assert.ok(heroPaintedCalls >= 1, 'watch hero UI must signal immediately without stalling behind video');

  // 2. ytd-compact-video-renderer sets renderPriority=0 on dead preview slots when maxInlinePreviewPlayers===0
  function CompactVideo() {
    this.stampDom = {
      movingThumbnail: { id: 'mouseover-overlay', renderPriority: 2 },
      hoverOverlays: { id: 'hover-overlays', renderPriority: 2 },
      thumbnail: { id: 'thumbnail', renderPriority: 2 },
    };
  }
  CompactVideo.prototype = {
    rendererStamperApplyChangeRecord_(prop) {
      return this.stampDom[prop]?.renderPriority;
    },
  };
  ce.define('ytd-compact-video-renderer', CompactVideo);
  const card = new CompactVideo();
  assert.equal(card.rendererStamperApplyChangeRecord_('movingThumbnail', 'mouseover-overlay', {}), 0);
  assert.equal(card.rendererStamperApplyChangeRecord_('hoverOverlays', 'hover-overlays', {}), 0);
  assert.equal(card.rendererStamperApplyChangeRecord_('thumbnail', 'thumbnail', {}), 2);

  // 3. ytd-text-inline-expander batches truncation reflow methods into rAF
  let expanderCalls = 0;
  function TextInlineExpander() {
    this.isConnected = true;
  }
  TextInlineExpander.prototype = {
    calculateIsExpandable_() {
      expanderCalls += 1;
    },
    updateTruncation_() {
      expanderCalls += 1;
    },
  };
  ce.define('ytd-text-inline-expander', TextInlineExpander);
  const exp = new TextInlineExpander();
  exp.calculateIsExpandable_();
  exp.updateTruncation_();
  assert.equal(expanderCalls, 0, 'expander measurement must defer to batched rAF pass');
  while (rafQueue.length) rafQueue.shift()();
  assert.equal(expanderCalls, 2);

  // 4. ytd-menu-renderer coalesces duplicate same-frame reflow calls per method into 1 rAF call
  const menuLog = [];
  function MenuRenderer() {
    this.isConnected = true;
  }
  MenuRenderer.prototype = {
    onResize(w) {
      menuLog.push(['onResize', w]);
    },
    recalculateFlexibleItems_(n) {
      menuLog.push(['recalc', n]);
    },
  };
  ce.define('ytd-menu-renderer', MenuRenderer);
  const menu = new MenuRenderer();
  menu.onResize(100);
  menu.onResize(200);
  menu.onResize(300);
  menu.recalculateFlexibleItems_(1);
  menu.recalculateFlexibleItems_(2);
  assert.equal(menuLog.length, 0);
  while (rafQueue.length) rafQueue.shift()();
  assert.deepEqual(menuLog, [['onResize', 300], ['recalc', 2]]);
});

test('pure watch-ui bloat elimination: ripple neutralization, deep watchNext trimming, and CSS paint/layout containment', () => {
  // 1. polymer-optimizer neutralizes yt-touch-feedback-shape and yt-interaction ripples
  const defs = new Map();
  const ce = {
    define(name, ctor) {
      defs.set(name, ctor);
    },
    get(name) {
      return defs.get(name);
    },
  };
  installPolymerOptimizer({
    win: { location: { pathname: '/watch' }, customElements: ce, addEventListener() {} },
    doc: { addEventListener() {}, querySelectorAll: () => [] },
    config: { ...DEFAULT_CONFIG, disableRipples: true },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
  });

  let feedbackRan = 0;
  class TouchFeedbackShape {
    onDown_() { feedbackRan += 1; }
    startAnimation() { feedbackRan += 1; }
  }
  class YtInteraction {
    animate() { feedbackRan += 1; }
  }
  ce.define('yt-touch-feedback-shape', TouchFeedbackShape);
  ce.define('yt-interaction', YtInteraction);
  const shape = new TouchFeedbackShape();
  shape.onDown_();
  shape.startAnimation();
  const inter = new YtInteraction();
  inter.animate();
  assert.equal(feedbackRan, 0, 'ripple animations on yt-touch-feedback-shape and yt-interaction must be no-ops');

  // 2. trimWatchNextObject strips sidebar richThumbnail/hoverOverlay, button hints & Lottie blobs, modern ads, and promo endpoints
  const payload = {
    contents: {
      twoColumnWatchNextResults: {
        results: {
          results: {
            contents: [
              {
                videoPrimaryInfoRenderer: {
                  title: { runs: [{ text: 'Real Video Title' }] },
                  videoActions: {
                    menuRenderer: {
                      topLevelButtons: [
                        {
                          segmentedLikeDislikeButtonViewModel: {
                            likeButtonViewModel: {
                              likeButtonViewModel: {
                                toggleButtonViewModel: {
                                  toggleButtonViewModel: {
                                    defaultButtonViewModel: {
                                      buttonViewModel: {
                                        tooltip: 'I like this',
                                        hint: { hintRenderer: { hintId: 'promo-hint' } },
                                        likeAnimationData: { v: '5.9.0', layers: [1, 2, 3] },
                                      },
                                    },
                                  },
                                },
                              },
                            },
                          },
                        },
                      ],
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
              { inFeedAdLayoutRenderer: { adId: 'ad1' } },
              { inlineSurveyRenderer: { surveyId: 'sv1' } },
              {
                compactVideoRenderer: {
                  videoId: 'vidA',
                  richThumbnail: { movingThumbnailRenderer: { url: 'https://i.ytimg.com/an_webp/vidA' } },
                },
              },
              {
                lockupViewModel: {
                  contentId: 'vidB',
                  contentImage: {
                    thumbnailViewModel: {
                      image: { sources: [{ url: 'https://i.ytimg.com/vi/vidB/hqdefault.jpg' }] },
                      hoverOverlay: { animatedPreview: true },
                    },
                  },
                },
              },
            ],
          },
        },
      },
    },
    onResponseReceivedEndpoints: [
      { openPopupAction: { popup: { mealbarPromoRenderer: { id: 'promo' } } } },
      { scrollToEngagementPanelEndpoint: { targetId: 'chapters' } },
    ],
  };

  const trimmed = trimWatchNextObject(payload, { ...DEFAULT_CONFIG, maxInlinePreviewPlayers: 0, disableLottieAnimations: true }, createStats());
  assert.ok(trimmed && trimmed.trimmedItems >= 5, 'should strip ads, surveys, richThumbnail/hoverOverlay, promo hints, Lottie, and promo endpoints');

  const btnVm = payload.contents.twoColumnWatchNextResults.results.results.contents[0]
    .videoPrimaryInfoRenderer.videoActions.menuRenderer.topLevelButtons[0]
    .segmentedLikeDislikeButtonViewModel.likeButtonViewModel.likeButtonViewModel
    .toggleButtonViewModel.toggleButtonViewModel.defaultButtonViewModel.buttonViewModel;
  assert.equal(btnVm.tooltip, 'I like this', 'legitimate string tooltip must be preserved');
  assert.equal(btnVm.hint, undefined, 'promo hintRenderer must be stripped');
  assert.equal(btnVm.likeAnimationData, undefined, 'Lottie likeAnimationData blob must be stripped');

  const sec = payload.contents.twoColumnWatchNextResults.secondaryResults.secondaryResults.results;
  assert.equal(sec.length, 2, 'sidebar ads and inline surveys must be stripped');
  assert.equal(sec[0].compactVideoRenderer.richThumbnail, undefined, 'unused richThumbnail must be stripped');
  assert.equal(sec[1].lockupViewModel.contentImage.thumbnailViewModel.hoverOverlay, undefined, 'unused hoverOverlay must be stripped');
  assert.equal(payload.onResponseReceivedEndpoints.length, 1, 'mealbar promo endpoint must be stripped while real endpoints stay');

  // 3. content.css enforces paint containment on clipped thumbnails/avatars and hides collapsed live chat
  const css = fs.readFileSync(new URL('../extension/content.css', import.meta.url), 'utf8');
  assert.match(css, /:is\(ytd-thumbnail, yt-thumbnail-view-model, yt-collection-thumbnail-view-model, yt-avatar-shape\)\s*\{\s*contain:\s*layout style paint;/);
  assert.match(css, /#chat-container ytd-live-chat-frame\[collapsed\]/);
  assert.match(css, /ytd-video-description-transcript-section-renderer/);
});

test('v17 Home -> Watch SPA: isVideoLoading returns true before <video> mounts when watch nav is active', () => {
  const ctx = {
    win: { location: { pathname: '/' }, addEventListener() {} },
    doc: { querySelector: () => null },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
    isWatchNavActive: () => true,
  };
  const boost = createIdleSchedulerBoost(ctx);
  boost.markNavStart();
  assert.equal(boost.isVideoLoading(), true);
  boost.markNavPlaying(true);
  assert.equal(boost.isVideoLoading(), false);
});

test('v17 Firefox split-watch runs on get_watch even when warpWatchPrefetch is disabled', async () => {
  const calls = [];
  const win = {
    navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0', connection: { saveData: false } },
    location: { href: 'https://www.youtube.com/watch?v=ffVid000001', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=ffVid000001' },
    ytcfg: {
      data_: {
        EXPERIMENT_FLAGS: { web_streaming_watch: true },
        INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.2026' } },
        INNERTUBE_API_KEY: 'FF_KEY',
        LOGGED_IN: false,
      },
    },
    Response,
    ReadableStream,
    AbortController,
    TextDecoder,
    TextEncoder,
    queueMicrotask,
    addEventListener() {},
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };

  installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, warpWatchPrefetch: false },
    stats: createStats(),
    natives: {
      fetch: async (url) => {
        const u = String(url);
        calls.push(u);
        if (u.includes('/youtubei/v1/player')) {
          return new Response(JSON.stringify({ videoDetails: { videoId: 'ffVid000001' } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ contents: { twoColumnWatchNextResults: {} } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      setTimeout,
      clearTimeout,
    },
  });

  const res = await win.fetch('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({
      context: { client: { clientName: 'WEB' } },
      playerRequest: { videoId: 'ffVid000001' },
      watchNextRequest: { videoId: 'ffVid000001' },
    }),
  });
  const text = await res.text();
  assert.equal(res.status, 200);
  assert.equal(text.includes('ffVid000001'), true);
  assert.equal(calls.some((u) => u.includes('/youtubei/v1/player?')), true, 'Firefox must split get_watch into /player');
  assert.equal(calls.some((u) => u.includes('/youtubei/v1/next?')), true, 'Firefox must split get_watch into /next');
});

test('v17 pre-DCL googlevideo preconnect warms both video and audio CDN origins (max 2)', () => {
  const preconnected = [];
  const ctx = {
    win: {
      location: { origin: 'https://www.youtube.com', pathname: '/watch' },
      navigator: { connection: { saveData: false } },
    },
    doc: {
      readyState: 'loading',
      head: { appendChild() {} },
      createElement: () => ({ rel: '', href: '', setAttribute() {}, addEventListener() {} }),
      querySelectorAll: () => [],
      addEventListener() {},
    },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { fetch: () => Promise.resolve({ ok: true }), setTimeout, clearTimeout },
  };
  const warmups = createPageLoadWarmups(ctx, (origin) => {
    preconnected.push(origin);
  });

  warmups.warmMediaFromResp({
    streamingData: {
      adaptiveFormats: [
        { url: 'https://rr1---sn-video.googlevideo.com/videoplayback?id=1', height: 720, mimeType: 'video/webm' },
        { url: 'https://rr2---sn-audio.googlevideo.com/videoplayback?id=2', mimeType: 'audio/webm' },
        { url: 'https://rr3---sn-extra.googlevideo.com/videoplayback?id=3', height: 1080, mimeType: 'video/webm' },
      ],
    },
  });
  assert.deepEqual(preconnected, [
    'https://rr1---sn-video.googlevideo.com',
    'https://rr2---sn-audio.googlevideo.com',
  ]);
});
