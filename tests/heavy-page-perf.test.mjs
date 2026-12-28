import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import {
  trimBrowseOrSearchPayload,
  trimWatchNextPayload,
  trimAccountMenuPayload,
  trimGuidePayload,
} from '../src/core/payload-trimmer.js';
import { isEditableTarget } from '../src/core/dom-helpers.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { classifyTelemetryUrl } from '../src/core/telemetry-silencer.js';
import { installYtcfgPatcher } from '../src/core/ytcfg-patcher.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';
import { installMediaOptimizer } from '../src/core/media-optimizer.js';
import { installTimerScheduler } from '../src/core/timer-scheduler.js';
import { installFlashbangDefender } from '../src/core/flashbang-defender.js';
import { createHistoryCache } from '../src/core/watch-turbo/history-cache.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CONTENT_CSS = fs.readFileSync(path.join(ROOT, 'extension/content.css'), 'utf8');

test('payload-trimmer strips richGridRow ads, empty rows, serviceTrackingParams, and watch merch/ticket/product bloat', () => {
  const homePayload = {
    responseContext: {
      serviceTrackingParams: [{ service: 'CSI', params: [{ key: 'a', value: 'b' }] }],
      maxAgeSeconds: 300,
    },
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              selected: true,
              content: {
                richGridRenderer: {
                  contents: [
                    {
                      richGridRow: {
                        contents: [
                          { richItemRenderer: { content: { videoRenderer: { videoId: 'keep1' } } } },
                          { richItemRenderer: { content: { adSlotRenderer: { slot: 1 } } } },
                        ],
                      },
                    },
                    {
                      richGridRow: {
                        contents: [
                          { richItemRenderer: { content: { inFeedAdLayoutRenderer: { id: 2 } } } },
                        ],
                      },
                    },
                    {
                      continuationItemRenderer: {
                        continuationEndpoint: { continuationCommand: { token: 'NEXT_1' } },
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
  };

  const homeRes = trimBrowseOrSearchPayload(JSON.stringify(homePayload), DEFAULT_CONFIG);
  assert.ok(homeRes.trimmedItems >= 3, 'Expected richGridRow ad, empty row ad, and serviceTrackingParams trimmed');
  const parsedHome = JSON.parse(homeRes.text);
  assert.equal(parsedHome.responseContext.serviceTrackingParams, undefined);
  assert.equal(parsedHome.responseContext.maxAgeSeconds, 300);
  const gridContents = parsedHome.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents;
  assert.equal(gridContents.length, 2, 'Empty ad-only richGridRow should be dropped while keeping real row + continuation');
  assert.equal(gridContents[0].richGridRow.contents.length, 1);
  assert.equal(gridContents[0].richGridRow.contents[0].richItemRenderer.content.videoRenderer.videoId, 'keep1');
  assert.equal(gridContents[1].continuationItemRenderer.continuationEndpoint.continuationCommand.token, 'NEXT_1');

  const watchPayload = {
    responseContext: {
      serviceTrackingParams: [{ service: 'GFEEDBACK', params: [] }],
    },
    contents: {
      twoColumnWatchNextResults: {
        results: {
          results: {
            contents: [
              { videoPrimaryInfoRenderer: { title: 'Keep' } },
              { merchandiseShelfRenderer: { items: [1, 2] } },
              { ticketShelfRenderer: { events: [1] } },
              { brandVideoShelfRenderer: { items: [1] } },
              { mealbarPromoRenderer: { msg: 'Promo' } },
            ],
          },
        },
        secondaryResults: { secondaryResults: { results: [] } },
      },
    },
    engagementPanels: [
      { engagementPanelSectionListRenderer: { panelIdentifier: 'engagement-panel-structured-description' } },
      { engagementPanelSectionListRenderer: { panelIdentifier: 'PAproduct_list' } },
    ],
    playerOverlays: {
      playerOverlayRenderer: {
        productsInVideoOverlayRenderer: { items: [] },
        endScreen: { keep: true },
      },
    },
  };

  const watchRes = trimWatchNextPayload(JSON.stringify(watchPayload), DEFAULT_CONFIG);
  assert.equal(watchRes.trimmedItems, 7);
  const parsedWatch = JSON.parse(watchRes.text);
  assert.equal(parsedWatch.responseContext.serviceTrackingParams, undefined);
  assert.equal(parsedWatch.contents.twoColumnWatchNextResults.results.results.contents.length, 1);
  assert.equal(parsedWatch.engagementPanels.length, 1);
  assert.equal(parsedWatch.playerOverlays.playerOverlayRenderer.productsInVideoOverlayRenderer, undefined);
  assert.deepEqual(parsedWatch.playerOverlays.playerOverlayRenderer.endScreen, { keep: true });
});

test('history-cache tap trims live SPA browse JSON once and serves trimmed response', async () => {
  const stats = createStats();
  const rt = { hiC: new Map(), bGen: 1, popUntil: 0 };
  const hist = createHistoryCache(
    { win: { Response: globalThis.Response }, config: { ...DEFAULT_CONFIG }, stats },
    rt
  );
  const raw = JSON.stringify({
    responseContext: { serviceTrackingParams: [{ service: 'CSI', params: [] }] },
    contents: { sectionListRenderer: { contents: [{ adSlotRenderer: {} }, { videoRenderer: { videoId: 'ok' } }] } },
  });
  const fakeRes = new globalThis.Response(raw, {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  const outRes = await hist.tap(fakeRes, 'browse:FEwhat_to_watch::anon');
  const outJson = JSON.parse(await outRes.text());
  assert.equal(outJson.responseContext.serviceTrackingParams, undefined);
  assert.equal(outJson.contents.sectionListRenderer.contents.length, 1);
  assert.ok(stats.payloadItemsTrimmed >= 2);
  assert.equal(rt.hiC.size, 0, 'history-cache must trim feed payload in place without retaining multi-MB hiC buffers');
});

test('telemetry-silencer covers log_interaction (json200) and pagead conversion endpoints (empty204)', () => {
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/youtubei/v1/log_interaction?key=abc'), 'json200');
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/pagead/paralleladview?ai=1'), 'empty204');
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/pagead/viewthroughconversion/123/'), 'empty204');
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/pagead/conversion/123/'), 'empty204');
  // Zero-compromise preserved endpoints remain untouched
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/api/stats/watchtime?docid=abc'), null);
  assert.equal(classifyTelemetryUrl('https://rr1---sn-abc.googlevideo.com/videoplayback?id=1'), null);
});

test('ytcfg-patcher applies new safe 2026 flags and memoizes across >2 player contexts', () => {
  const data = {};
  const win = {
    ytcfg: {
      data_: data,
      d() { return data; },
      set(k, v) {
        if (typeof k === 'object' && k) Object.assign(data, k);
        else data[k] = v;
      },
      get(k) { return data[k]; },
    },
  };
  const stats = createStats();
  installYtcfgPatcher({ win, config: { ...DEFAULT_CONFIG }, stats });

  const wpcc = {};
  for (let i = 0; i < 6; i++) {
    wpcc[`CTX_${i}`] = {
      serializedExperimentFlags: `flag_${i}=1&html5_log_rebuffer_events=1&html5_log_audio_abr=true&web_player_gvi_wexit_adunit=true`,
    };
  }
  win.ytcfg.set({ EXPERIMENT_FLAGS: {}, WEB_PLAYER_CONTEXT_CONFIGS: wpcc });

  assert.equal(data.EXPERIMENT_FLAGS.web_enable_ad_signals_in_it_context, false);
  assert.equal(data.EXPERIMENT_FLAGS.web_animated_like, false);
  assert.equal(data.EXPERIMENT_FLAGS.web_player_enable_featured_product_banner_exclusives_on_desktop, false);
  for (let i = 0; i < 6; i++) {
    const s = data.WEB_PLAYER_CONTEXT_CONFIGS[`CTX_${i}`].serializedExperimentFlags;
    assert.ok(s.includes('html5_log_rebuffer_events=0'));
    assert.ok(s.includes('html5_log_audio_abr=false'));
    assert.ok(s.includes('web_player_gvi_wexit_adunit=false'));
  }
});

test('memory-reclaimer exposes push-based observeImage, deduplicates hidden page purges, and cleans hidden videos', () => {
  const observed = [];
  let hiddenPageScans = 0;
  let videoPaused = false;
  let videoSrcRemoved = false;
  const hiddenVideo = {
    paused: false,
    getAttribute: () => 'blob:https://www.youtube.com/123',
    removeAttribute: (a) => { if (a === 'src') videoSrcRemoved = true; },
    pause: () => { videoPaused = true; },
    load: () => {},
    closest: () => null,
  };
  const hiddenPage = {
    querySelectorAll: (sel) => {
      if (sel === 'video') return [hiddenVideo];
      hiddenPageScans += 1;
      return [];
    },
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    documentElement: { setAttribute() {}, removeAttribute() {} },
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll: (sel) => (sel === 'ytd-page-manager > [hidden]' ? [hiddenPage] : []),
    getElementById: () => null,
  };
  const win = {
    location: { pathname: '/' },
    IntersectionObserver: class {
      observe(el) { observed.push(el); }
      unobserve() {}
      disconnect() {}
    },
    addEventListener() {},
  };
  const stats = createStats();
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats,
    natives: { setTimeout: () => 1, clearTimeout() {} },
    onSharedEvent: () => () => {},
  };
  const reclaimer = installMemoryReclaimer(ctx);

  const img = { tagName: 'IMG' };
  ctx.onThumbnailImage(img);
  ctx.onThumbnailImage(img);
  assert.equal(observed.length, 1, 'Push-based observeImage should register once');

  reclaimer.purgeNow();
  reclaimer.purgeNow();
  assert.equal(hiddenPageScans, 1, 'Already-purged hidden page should not be re-scanned');
  assert.equal(videoPaused, true);
  assert.equal(videoSrcRemoved, true);
});

test('media-optimizer trims paused background-tab MSE buffers on visibilitychange to hidden', () => {
  const visListeners = [];
  let removedRange = null;
  const fakeSb = {
    updating: false,
    buffered: { length: 1, start: () => 0, end: () => 120 },
    remove: (s, e) => { removedRange = [s, e]; },
  };
  const fakeMs = {
    readyState: 'open',
    addSourceBuffer() { return fakeSb; },
  };
  function FakeMediaSource() {}
  FakeMediaSource.prototype = fakeMs;

  const pausedVideo = {
    paused: true,
    ended: false,
    seeking: false,
    readyState: 2,
    duration: 300,
    currentTime: 90,
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    addEventListener(ev, fn) { if (ev === 'visibilitychange') visListeners.push(fn); },
    removeEventListener() {},
    querySelector: (sel) => (sel === '#movie_player video.html5-main-video' ? pausedVideo : null),
    querySelectorAll: () => [pausedVideo],
  };
  const win = {
    MediaSource: FakeMediaSource,
    WeakRef: globalThis.WeakRef,
    location: { href: 'https://www.youtube.com/watch?v=abc12345678' },
    addEventListener() {},
  };
  const stats = createStats();
  const scheduledTimers = [];
  installMediaOptimizer({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, keepPastBufferSeconds: 30 },
    stats,
    natives: {
      setInterval: () => 1,
      clearInterval() {},
      setTimeout: (fn, ms) => {
        scheduledTimers.push({ fn, ms });
        return scheduledTimers.length;
      },
      clearTimeout() {},
    },
    onSharedEvent: (t, ev, fn) => { t.addEventListener(ev, fn); return () => {}; },
  });

  const msInstance = new FakeMediaSource();
  msInstance.addSourceBuffer('video/mp4');
  doc.hidden = true;
  for (const fn of visListeners) fn();
  assert.equal(removedRange, null, 'Hidden tab trim must be debounced by 10s');
  assert.equal(scheduledTimers.length, 1);
  assert.equal(scheduledTimers[0].ms, 10000);
  scheduledTimers[0].fn();
  assert.deepEqual(removedRange, [0, 60]);
  assert.equal(stats.mseTrimsPerformed, 1);
});

test('flashbang-defender emits single-op --ytho-fb-filter at 100% contrast and avoids idle popover listeners', () => {
  const styles = {};
  const docEvents = [];
  const winEvents = [];
  const doc = {
    readyState: 'complete',
    documentElement: {
      setAttribute() {},
      removeAttribute() {},
      style: { setProperty: (k, v) => { styles[k] = v; } },
    },
    addEventListener: (t) => docEvents.push(t),
    removeEventListener() {},
    querySelector: () => null,
    getElementById: () => null,
  };
  const win = {
    location: { href: 'https://www.youtube.com/', pathname: '/' },
    addEventListener: (t) => winEvents.push(t),
    removeEventListener() {},
  };
  win.top = win;
  installFlashbangDefender({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, flashbangEnabled: true, flashbangBrightness: 55, flashbangContrast: 100 },
    stats: createStats(),
    natives: { setTimeout: () => 1, clearTimeout() {}, requestAnimationFrame: () => 1 },
    onSharedEvent: () => () => {},
  });

  assert.equal(styles['--ytho-fb-filter'], 'brightness(0.55)');
  assert.equal(
    docEvents.filter((e) => e === 'pointerdown').length,
    1,
    'Only shared fullscreen pointerdown should bind; popover pointerdown stays unbound while closed'
  );
  assert.ok(!winEvents.includes('keydown'), 'Popover keydown listener should not bind while closed');
});

test('timer-scheduler rebalanceIntervals syncs master ticker once per visibility flip', () => {
  let setIntCalls = 0;
  let clearIntCalls = 0;
  let nextId = 1;
  const visListeners = [];
  const doc = {
    hidden: false,
    addEventListener(ev, fn) { if (ev === 'visibilitychange') visListeners.push(fn); },
  };
  const win = {
    setInterval() { setIntCalls++; return nextId++; },
    clearInterval() { clearIntCalls++; },
    setTimeout() { return nextId++; },
    clearTimeout() {},
    requestAnimationFrame() { return nextId++; },
    cancelAnimationFrame() {},
  };
  installTimerScheduler({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { ...win },
    isActivePage: () => true,
    onSharedEvent: (t, ev, fn) => { t.addEventListener(ev, fn); return () => {}; },
  });
  for (let i = 0; i < 50; i++) win.setInterval(() => {}, 1000);
  assert.equal(setIntCalls, 1, 'Foreground 500-5000ms intervals coalesce into 1 master ticker');
  setIntCalls = 0;
  clearIntCalls = 0;
  for (let i = 0; i < 10; i++) win.setInterval(() => {}, 200);
  assert.equal(setIntCalls, 10, 'Sub-500ms foreground intervals run natively while visible');
  setIntCalls = 0;
  clearIntCalls = 0;
  doc.hidden = true;
  for (const fn of visListeners) fn();
  assert.equal(setIntCalls, 0, 'Existing 1000ms master ticker is reused when going hidden');
  assert.equal(clearIntCalls, 10, 'Going hidden should clear the 10 native visible sub-500ms intervals');
});

test('content.css includes 2026 Wiz content-visibility, hidden guide drawers, leaf live-chat paint containment, and Wiz noblur', () => {
  assert.ok(CONTENT_CSS.includes('ytm-shorts-lockup-view-model-v2:nth-child(n+7)'));
  assert.ok(CONTENT_CSS.includes('ytd-comment-replies-renderer ytd-comment-view-model:nth-child(n+5)'));
  assert.equal(CONTENT_CSS.includes('tp-yt-app-drawer:not([opened])'), false);
  assert.ok(CONTENT_CSS.includes('#spinner.ytd-multi-page-menu-renderer'));
  assert.ok(CONTENT_CSS.includes('max-height: calc(100vh - 16px) !important;'));
  assert.ok(CONTENT_CSS.includes('mini-guide-transition-enabled'));
  assert.ok(CONTENT_CSS.includes('contain: layout style paint;'));
  assert.ok(CONTENT_CSS.includes('yt-dialog-view-model'));
});

test('content.css persistent guide transition keeps #contentContainer transparent and clip-path reversible', () => {
  // Never override --app-drawer-content-container-background-color on persistent tp-yt-app-drawer:
  // doing so paints the fixed 240px #contentContainer opaque over the mini-guide and feed.
  assert.equal(
    CONTENT_CSS.includes('--app-drawer-content-container-background-color: inherit'),
    false,
    'Persistent drawer must keep #contentContainer background transparent'
  );
  assert.match(
    CONTENT_CSS,
    /html\[data-ytho-enabled="1"\]\s+ytd-app\s*\{[^}]*--ytho-guide-bg:\s*var\(--app-drawer-content-container-background-color\)/,
    'ytd-app should capture theme background into --ytho-guide-bg for #guide-content'
  );
  // z-index elevation must only apply while transitioning, never permanently on idle persistent drawers
  assert.match(
    CONTENT_CSS,
    /tp-yt-app-drawer\.ytd-app\[mini-guide-transition-enabled\]\[persistent\]\[mini-guide-transition\]\s*\{[^}]*z-index:\s*2029\s*!important;/,
    'z-index: 2029 must be scoped to active [mini-guide-transition]'
  );
  assert.doesNotMatch(
    CONTENT_CSS,
    /tp-yt-app-drawer\.ytd-app\[mini-guide-transition-enabled\]\[persistent\]\s*\{[^}]*z-index:\s*2029/,
    'Idle persistent drawer must retain YouTube native z-index'
  );
  // clip-path must NOT use step-end or sub-app-unit 0.01px: step-end holds progress at 0 until end,
  // so reversing mid-transition cancels clip-path without starting a new transition and wedges [opened] forever
  assert.doesNotMatch(
    CONTENT_CSS,
    /clip-path\s+\d+ms\s+step-end/,
    'clip-path transition must be continuous (not step-end) so mid-transition reversals fire transitionend'
  );
  assert.equal(
    CONTENT_CSS.includes('inset(0px 0.01px 0px 0px)'),
    false,
    'clip-path delta must exceed sub-app-unit 0.01px to avoid rounding to zero'
  );
  assert.ok(
    CONTENT_CSS.includes('clip-path: inset(0px calc(100% - var(--ytd-mini-guide-width, 72px)) 0px 0px) !important;'),
    'Collapsed/collapsing #guide-content should use opaque clip-path inset synced to mini-guide width'
  );
  assert.ok(
    CONTENT_CSS.includes('clip-path: inset(0px 0px 0px calc(100% - var(--ytd-mini-guide-width, 72px))) !important;'),
    'RTL persistent drawer should mirror opaque clip-path inset direction'
  );
  assert.ok(
    CONTENT_CSS.includes('tp-yt-app-drawer.ytd-app[position="right"][mini-guide-transition-enabled][persistent]'),
    'RTL persistent drawer should mirror slide clip direction'
  );
  assert.match(
    CONTENT_CSS,
    /tp-yt-app-drawer\.ytd-app\[mini-guide-transition\] ~ ytd-page-manager\.ytd-app,\s*html\[data-ytho-enabled="1"\] tp-yt-app-drawer\.ytd-app\[mini-guide-transition\] ~ ytd-page-manager\.ytd-app ytd-feed-filter-chip-bar-renderer #chips-wrapper\.ytd-feed-filter-chip-bar-renderer\s*\{\s*transition:\s*none !important;\s*\}/,
    'ytd-page-manager and #chips-wrapper must disable multi-frame layout transitions so GPU FLIP animates cleanly'
  );
  assert.equal(
    CONTENT_CSS.includes('transition: margin-left 180ms'),
    false,
    'ytd-page-manager must not animate margin-left across multiple layout frames'
  );
  assert.equal(
    CONTENT_CSS.includes('transition: left 180ms'),
    false,
    '#chips-wrapper must not animate left/right/width across multiple layout frames'
  );
  assert.equal(
    CONTENT_CSS.includes('ytd-mini-guide-renderer.ytd-app {\n  visibility: visible !important;'),
    false,
    'Mini-guide must not be forced visible during collapse (prevents icon ghosting/overlap)'
  );
  assert.equal(
    CONTENT_CSS.includes('--ytd-guide-collapse-section-rows: 1fr !important'),
    false,
    'Never freeze --ytd-guide-collapse-section-rows at 1fr (leaves blank voids and teleports Abonnements on collapse)'
  );
  assert.equal(
    CONTENT_CSS.includes('--ytd-guide-collapse-entry-max-width: 100% !important'),
    false,
    'Never force --ytd-guide-collapse-entry-max-width to 100% (slices active pill and breaks 48px collapse)'
  );
  assert.equal(
    CONTENT_CSS.includes('--ytd-guide-collapse-label-opacity: 0 !important'),
    false,
    'Never force --ytd-guide-collapse-label-opacity with !important (blanks collapsible section items before fold)'
  );
  assert.equal(
    CONTENT_CSS.includes('ytd-guide-entry-renderer {\n  transition: none !important;'),
    false,
    'Preserve native ytd-guide-entry-renderer max-width and hover-grow button transitions'
  );
  assert.match(
    CONTENT_CSS,
    /tp-yt-app-drawer\.ytd-app\[mini-guide-transition\] ~ ytd-page-manager\.ytd-app > :is\(ytd-browse, ytd-search\):not\(\[hidden\]\)\s*\{\s*overflow:\s*visible\s*!important;\s*\}/,
    'Active ytd-browse/ytd-search must allow overflow during [mini-guide-transition] so GPU FLIP cards are not clipped at x=240px'
  );
  assert.equal(
    CONTENT_CSS.includes('will-change: clip-path'),
    false,
    'Avoid toggling will-change: clip-path on [mini-guide-transition] (triggers Gecko first-frame layerization stall)'
  );
  assert.match(
    CONTENT_CSS,
    /tp-yt-app-drawer\.ytd-app\[mini-guide-transition-enabled\]\[persistent\]:not\(\[opened\]\),[\s\S]*?--ytd-guide-collapse-label-transition:\s*110ms cubic-bezier\(0\.4, 0, 1, 1\)\s*!important;/,
    'Collapsing persistent guide should fade labels in sync with 0fr section fold'
  );
  assert.match(
    CONTENT_CSS,
    /tp-yt-app-drawer\.ytd-app\[mini-guide-transition-enabled\]\[persistent\]\s+ytd-guide-collapsible-section-entry-renderer\[is-collapsible\]\[is-expanded\]\s+#section-items-wrapper\.ytd-guide-collapsible-section-entry-renderer\s*\{\s*transition-duration:\s*240ms\s*!important;/,
    'Collapsible section wrapper fold must stay synced to 240ms drawer glide'
  );
  assert.match(
    CONTENT_CSS,
    /@media \(prefers-reduced-motion: reduce\)[\s\S]*?--ytd-guide-collapse-entry-transition:\s*0s\s*!important;[\s\S]*?--ytd-guide-collapse-label-transition:\s*0s\s*!important;/,
    'Reduced motion should disable guide entry and label transitions'
  );
});

test('Shorts comments containment & #shorts-player video preservation regressions', () => {
  // content.css must NOT apply content-visibility: hidden to Shorts or comments engagement panels
  assert.equal(
    CONTENT_CSS.includes('html[data-ytho-contain="1"] ytd-engagement-panel-section-list-renderer[visibility="ENGAGEMENT_PANEL_VISIBILITY_HIDDEN"] {'),
    false,
    'Unscoped hidden engagement panel content-visibility breaks Shorts comments refresh'
  );
  assert.equal(
    CONTENT_CSS.includes('ytd-engagement-panel-section-list-renderer[visibility="ENGAGEMENT_PANEL_VISIBILITY_HIDDEN"]'),
    false,
    'Hidden engagement panels (comments, chapters, transcript) must not use content-visibility: hidden'
  );
  assert.ok(
    CONTENT_CSS.includes('ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-comments-section"] ytd-comment-thread-renderer:nth-child(n+3)'),
    'Shorts comments drawer must reset content-visibility to visible'
  );

  // memory-reclaimer must NOT strip src from #shorts-player video inside hidden SPA pages
  let shortsVideoCleared = false;
  const shortsVideo = {
    paused: false,
    getAttribute: () => 'blob:https://www.youtube.com/shorts-1',
    removeAttribute: () => { shortsVideoCleared = true; },
    pause: () => {},
    load: () => {},
    closest: (sel) => (sel === '#shorts-player' ? {} : null),
  };
  const hiddenShortsPage = {
    querySelectorAll: (sel) => (sel === 'video' ? [shortsVideo] : []),
  };
  const reclaimer = installMemoryReclaimer({
    win: {
      location: { pathname: '/' },
      IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
      addEventListener() {},
    },
    doc: {
      readyState: 'complete',
      hidden: false,
      documentElement: { setAttribute() {}, removeAttribute() {} },
      addEventListener() {},
      removeEventListener() {},
      querySelectorAll: (sel) => (sel === 'ytd-page-manager > [hidden]' ? [hiddenShortsPage] : []),
      getElementById: () => null,
    },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout: () => 1, clearTimeout() {} },
    onSharedEvent: () => () => {},
  });
  reclaimer.purgeNow();
  assert.equal(shortsVideoCleared, false, '#shorts-player video must remain intact in hidden SPA pages');
});

test('real-perf: clean payloads skip JSON.stringify, mobile singleColumnWatchNextResults trims ads, and isEditableTarget avoids closest()', () => {
  const cleanBrowse = JSON.stringify({
    responseContext: { serviceTrackingParams: [{ service: 'CSI', params: [] }] },
    contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { content: { richGridRenderer: { contents: [{ richItemRenderer: { content: { videoRenderer: { videoId: 'v1' } } } }] } } } }] } },
  });
  const browseOut = trimBrowseOrSearchPayload(cleanBrowse, DEFAULT_CONFIG);
  assert.equal(browseOut.text, cleanBrowse, 'Clean /browse must skip JSON.stringify');
  assert.equal(browseOut.trimmedItems, 0);

  const cleanGuide = JSON.stringify({
    responseContext: { serviceTrackingParams: [{ service: 'CSI', params: [] }] },
    items: [{ guideSectionRenderer: { items: [{ guideEntryRenderer: { icon: { iconType: 'HOME' } } }] } }],
  });
  assert.equal(trimGuidePayload(cleanGuide, DEFAULT_CONFIG).text, cleanGuide, 'Clean /guide must skip JSON.stringify');

  const cleanAccount = JSON.stringify({
    responseContext: { serviceTrackingParams: [{ service: 'CSI', params: [] }] },
    actions: [{ openPopupAction: { popup: { multiPageMenuRenderer: { sections: [{ multiPageMenuSectionRenderer: { items: [{ compactLinkRenderer: { icon: { iconType: 'SETTINGS' } } }] } }] } } } }],
  });
  assert.equal(trimAccountMenuPayload(cleanAccount, DEFAULT_CONFIG).text, cleanAccount, 'Clean /account_menu must skip JSON.stringify');

  // Mobile singleColumnWatchNextResults trimming
  const mobileWatch = JSON.stringify({
    contents: {
      singleColumnWatchNextResults: {
        results: {
          results: {
            contents: [{ videoPrimaryInfoRenderer: {} }, { merchandiseShelfRenderer: {} }, { ticketShelfRenderer: {} }],
          },
        },
      },
    },
  });
  const mobileRes = trimWatchNextPayload(mobileWatch, DEFAULT_CONFIG);
  assert.equal(mobileRes.trimmedItems, 2);
  assert.equal(JSON.parse(mobileRes.text).contents.singleColumnWatchNextResults.results.results.contents.length, 1);

  // O(1) isEditableTarget skips closest() whenever isContentEditable boolean is present
  let closestCalled = 0;
  const target = { tagName: 'SPAN', isContentEditable: false, closest() { closestCalled += 1; return null; } };
  assert.equal(isEditableTarget(target), false);
  assert.equal(closestCalled, 0, 'isEditableTarget must use O(1) isContentEditable without DOM ancestor walk');
  assert.equal(isEditableTarget({ tagName: 'DIV', isContentEditable: true, closest() { closestCalled += 1; return null; } }), true);
  assert.equal(closestCalled, 0);
});

test('real-perf: memory-reclaimer prunes hidden ytd-watch-flexy comments and sidebar via Polymer splice while preserving continuation', () => {
  const commentData = [
    ...Array.from({ length: 30 }, (_, i) => ({ commentThreadRenderer: { id: i } })),
    { continuationItemRenderer: { token: 'C_CONT' } },
  ];
  const commentsIsr = {
    data: { contents: commentData },
    splice(path, start, count) {
      if (path === 'data.contents') this.data.contents.splice(start, count);
    },
  };

  const sidebarData = [
    ...Array.from({ length: 24 }, (_, i) => ({ compactVideoRenderer: { id: i } })),
    { continuationItemRenderer: { token: 'S_CONT' } },
  ];
  const sidebarIsr = {
    data: { contents: sidebarData },
    splice(path, start, count) {
      if (path === 'data.contents') this.data.contents.splice(start, count);
    },
  };

  const hiddenWatch = {
    tagName: 'YTD-WATCH-FLEXY',
    querySelectorAll: () => [],
    querySelector(sel) {
      if (sel === 'ytd-comments ytd-item-section-renderer') return commentsIsr;
      if (sel === '#secondary ytd-watch-next-secondary-results-renderer') {
        return { querySelector: (s) => (s === 'ytd-item-section-renderer' ? sidebarIsr : null) };
      }
      return null;
    },
  };

  const reclaimer = installMemoryReclaimer({
    win: {
      location: { pathname: '/' },
      IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
      addEventListener() {},
    },
    doc: {
      readyState: 'complete',
      hidden: false,
      documentElement: { setAttribute() {}, removeAttribute() {} },
      addEventListener() {},
      removeEventListener() {},
      querySelectorAll: (sel) => (sel === 'ytd-page-manager > [hidden]' ? [hiddenWatch] : []),
      getElementById: () => null,
    },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout: () => 1, clearTimeout() {} },
  });

  reclaimer.purgeNow();
  assert.equal(commentData.length, 3, 'Top 2 hidden comments + continuation preserved');
  assert.ok(commentData[2].continuationItemRenderer, 'Comments continuation renderer preserved');
  assert.equal(sidebarData.length, 3, 'Top 2 hidden sidebar items + continuation preserved');
  assert.ok(sidebarData[2].continuationItemRenderer, 'Sidebar continuation renderer preserved');
});

test('real-perf: handleBrowseFetch skips Request.clone() on infinite-scroll continuations when not popstate', async () => {
  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/', search: '' },
    ytcfg: { data_: { LOGGED_IN: true, SESSION_INDEX: '0' }, d() { return this.data_; } },
    Response: globalThis.Response,
    Request: globalThis.Request,
    TextDecoder: globalThis.TextDecoder,
    addEventListener() {},
    removeEventListener() {},
  };
  const doc = { hidden: false, addEventListener() {}, removeEventListener() {} };
  const baseFetch = async () =>
    new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const handle = installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout, clearTimeout, fetch: baseFetch },
    useUnifiedFetch: true,
    useUnifiedPointer: true,
  });

  // Prime historyCache with an initial browse
  const initBody = JSON.stringify({ browseId: 'FEwhat_to_watch' });
  await handle.handleFetch('/youtubei/v1/browse', { method: 'POST', body: initBody }, '/youtubei/v1/browse', baseFetch, win, [
    '/youtubei/v1/browse',
    { method: 'POST', body: initBody },
  ]);
  await new Promise((r) => setTimeout(r, 15));

  // Opaque Request continuation must NOT clone request body
  let clones = 0;
  const req = new Request('https://www.youtube.com/youtubei/v1/browse', {
    method: 'POST',
    body: JSON.stringify({ continuation: '4qmFsgKIAhI...' }),
  });
  const origClone = req.clone.bind(req);
  req.clone = () => {
    clones += 1;
    return origClone();
  };
  await handle.handleFetch(req, undefined, req.url, baseFetch, win, [req]);
  assert.equal(clones, 0, 'Infinite-scroll /browse continuation must not clone Request body when not in popstate');
});

test('payload-trimmer & content.css: strips Home promo/spotlight banners across richGrid, reloadContinuationItemsCommand, ViewModels, and CSS', async () => {
  const { syncYthoCssAttributes } = await import('../src/core/dom-helpers.js');
  const feedPayload = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              selected: true,
              content: {
                richGridRenderer: {
                  topBanner: { statementBannerRenderer: { title: 'Cookies' } },
                  contents: [
                    { richItemRenderer: { content: { videoRenderer: { videoId: 'keepVid0001' } } } },
                    { richSectionRenderer: { content: { statementBannerRenderer: { title: 'Sélection YouTube' } } } },
                    { richSectionRenderer: { content: { imageBannerViewModel: { title: 'New 2026 Banner' } } } },
                    { richSectionRenderer: { content: { defaultPromoPanelRenderer: { title: 'Promo' } } } },
                  ],
                },
              },
            },
          },
        ],
      },
    },
    onResponseReceivedActions: [
      {
        reloadContinuationItemsCommand: {
          continuationItems: [
            { richSectionRenderer: { content: { statementBannerRenderer: { title: 'Reload Banner' } } } },
            { richItemRenderer: { content: { videoRenderer: { videoId: 'keepVid0002' } } } },
          ],
        },
      },
    ],
  };

  const trimmed = trimBrowseOrSearchPayload(JSON.stringify(feedPayload), { ...DEFAULT_CONFIG, trimWatchPayload: true });
  assert.ok(trimmed.trimmedItems >= 5, 'Must strip topBanner, statementBanner, imageBannerViewModel, defaultPromoPanel, and reloadContinuation banner');
  const parsed = JSON.parse(trimmed.text);
  const rg = parsed.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer;
  assert.equal(rg.topBanner, undefined);
  assert.equal(rg.contents.length, 1);
  assert.equal(rg.contents[0].richItemRenderer.content.videoRenderer.videoId, 'keepVid0001');
  const reloadItems = parsed.onResponseReceivedActions[0].reloadContinuationItemsCommand.continuationItems;
  assert.equal(reloadItems.length, 1);
  assert.equal(reloadItems[0].richItemRenderer.content.videoRenderer.videoId, 'keepVid0002');

  const attrs = new Map();
  syncYthoCssAttributes({
    win: {},
    doc: {
      documentElement: {
        setAttribute: (k, v) => attrs.set(k, v),
        removeAttribute: (k) => attrs.delete(k),
      },
    },
    config: { ...DEFAULT_CONFIG, enabled: true, trimWatchPayload: true },
  });
  assert.equal(attrs.get('data-ytho-trim'), '1');
  assert.ok(CONTENT_CSS.includes('html[data-ytho-trim="1"] :is(ytd-statement-banner-renderer'));
  assert.ok(CONTENT_CSS.includes('ytd-rich-section-renderer:has(> #content > :is(ytd-statement-banner-renderer'));
});

test('channel banner regression: preserves yt-image-banner-view-model in channel headers while hiding feed section promos', () => {
  const lines = CONTENT_CSS.split('\n');
  const unscoped = lines.find((l) => l.startsWith('html[data-ytho-trim="1"] :is(ytd-statement-banner-renderer'));
  assert.ok(unscoped && !unscoped.includes('yt-image-banner-view-model'), 'Unscoped trim rule must NOT hide yt-image-banner-view-model');
  const section = lines.find((l) => l.includes('ytd-rich-section-renderer:has(> #content > :is(ytd-statement-banner-renderer'));
  assert.ok(section && section.includes('yt-image-banner-view-model'), 'Feed section promo rule must still hide yt-image-banner-view-model');

  const bannerUrl = 'https://yt3.googleusercontent.com/example-banner=w1060-fcrop64=1,00005a57ffffa5a8-k-c0xffffffff-no-nd-rj';
  const payload = {
    header: { pageHeaderRenderer: { content: { pageHeaderViewModel: { banner: { imageBannerViewModel: { image: { sources: [{ url: bannerUrl, width: 1060, height: 175 }] } } } } } } },
    contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { selected: true, content: { richGridRenderer: { contents: [{ richItemRenderer: { content: { videoRenderer: { videoId: 'chanVid0001' } } } }] } } } }] } },
  };
  const parsed = JSON.parse(trimBrowseOrSearchPayload(JSON.stringify(payload), { ...DEFAULT_CONFIG, trimWatchPayload: true }).text);
  assert.equal(parsed.header.pageHeaderRenderer.content.pageHeaderViewModel.banner.imageBannerViewModel.image.sources[0].url, bannerUrl);
});

test('payload-trimmer, request-hooks & content.css: strips Search continuation commands/endpoints ads, ad-only sections, ViewModel ad slots, and mobile sectionListRenderer', async () => {
  const { installShieldRequestHooks } = await import('../src/core/player-shield/request-hooks.js');
  const { stripAdsFromFeedData, PROMOTED_ITEM_KEY_SET } = await import('../src/core/payload-trimmer/feed-ads.js');

  assert.equal(PROMOTED_ITEM_KEY_SET.has('adSlotViewModel'), true);
  assert.equal(PROMOTED_ITEM_KEY_SET.has('inFeedAdLayoutViewModel'), true);

  const jsonObj = { parse: JSON.parse };
  const fakeWin = { JSON: jsonObj, location: { pathname: '/results' } };
  const ctx = {
    win: fakeWin,
    config: { ...DEFAULT_CONFIG, enabled: true, trimWatchPayload: true, proactiveAdShield: false, cleanMenus: false },
    onFeedParsed: (res) => stripAdsFromFeedData(res, ctx.config),
  };
  installShieldRequestHooks(ctx, {
    win: fakeWin,
    jsonObj,
    nativeParse: JSON.parse,
    winTeProto: null,
    config: ctx.config,
    isActiveForCurrentPage: () => true,
    handleParsedResponse: () => {},
  });

  // 1. Search continuation via onResponseReceivedCommands (mixed section + multi-ad-only section + richGridRow)
  const searchCont = jsonObj.parse(
    JSON.stringify({
      onResponseReceivedCommands: [
        {
          appendContinuationItemsAction: {
            continuationItems: [
              {
                itemSectionRenderer: {
                  contents: [
                    { adSlotRenderer: { adSlotMetadata: { slotId: 'ad1' } } },
                    { videoRenderer: { videoId: 'keepSearch1' } },
                    { adSlotViewModel: { slotId: 'ad2' } },
                    { inFeedAdLayoutViewModel: { slotId: 'ad3' } },
                  ],
                },
              },
              {
                itemSectionRenderer: {
                  contents: [
                    { adSlotRenderer: { adSlotMetadata: { slotId: 'onlyAd1' } } },
                    { promotedSparklesTextSearchRenderer: { id: 'onlyAd2' } },
                  ],
                },
              },
              {
                richGridRow: {
                  contents: [
                    { richItemRenderer: { content: { adSlotRenderer: { id: 'rowAd' } } } },
                    { richItemRenderer: { content: { videoRenderer: { videoId: 'keepRowVid' } } } },
                  ],
                },
              },
            ],
          },
        },
      ],
    })
  );
  const contItems = searchCont.onResponseReceivedCommands[0].appendContinuationItemsAction.continuationItems;
  assert.equal(contItems.length, 2, 'Ad-only itemSectionRenderer must be dropped completely');
  assert.equal(contItems[0].itemSectionRenderer.contents.length, 1);
  assert.equal(contItems[0].itemSectionRenderer.contents[0].videoRenderer.videoId, 'keepSearch1');
  assert.equal(contItems[1].richGridRow.contents.length, 1);
  assert.equal(contItems[1].richGridRow.contents[0].richItemRenderer.content.videoRenderer.videoId, 'keepRowVid');

  // 2. onResponseReceivedEndpoints reload continuation
  const endpointCont = jsonObj.parse(
    JSON.stringify({
      onResponseReceivedEndpoints: [
        {
          reloadContinuationItemsCommand: {
            continuationItems: [
              { itemSectionRenderer: { contents: [{ adSlotRenderer: { id: 'epAd' } }, { videoRenderer: { videoId: 'keepEp' } }] } },
            ],
          },
        },
      ],
    })
  );
  const epContents = endpointCont.onResponseReceivedEndpoints[0].reloadContinuationItemsCommand.continuationItems[0].itemSectionRenderer.contents;
  assert.equal(epContents.length, 1);
  assert.equal(epContents[0].videoRenderer.videoId, 'keepEp');

  // 3. Mobile Search top-level contents.sectionListRenderer
  const mobileSearch = jsonObj.parse(
    JSON.stringify({
      contents: {
        sectionListRenderer: {
          contents: [
            { itemSectionRenderer: { contents: [{ adSlotRenderer: { id: 'mAd' } }, { videoRenderer: { videoId: 'keepMobile' } }] } },
          ],
        },
      },
    })
  );
  const mContents = mobileSearch.contents.sectionListRenderer.contents[0].itemSectionRenderer.contents;
  assert.equal(mContents.length, 1);
  assert.equal(mContents[0].videoRenderer.videoId, 'keepMobile');

  // 4. CSS defense-in-depth selectors
  assert.ok(CONTENT_CSS.includes('ytd-ad-slot-renderer'));
  assert.ok(CONTENT_CSS.includes('ytd-in-feed-ad-layout-renderer'));
  assert.ok(CONTENT_CSS.includes('ytd-promoted-sparkles-text-search-renderer'));
  assert.ok(CONTENT_CSS.includes(':is(ytd-rich-grid-renderer, ytd-rich-grid-row) > #contents > ytd-rich-item-renderer:has(> ytd-ad-slot-renderer, > #content > :is(ytd-ad-slot-renderer, ad-slot-renderer, ytd-in-feed-ad-layout-renderer, ytd-display-ad-renderer, ytd-ad-inline-playback-meta-block, ad-badge-view-model))'));
  assert.ok(CONTENT_CSS.includes('ytd-ad-inline-playback-meta-block'));
  assert.ok(CONTENT_CSS.includes('ad-badge-view-model'));
});

test('net-pipeline: trims cold-launch /youtubei/v1/browse & /search res.json() feeds before watch-turbo installs (including feedEntryRenderer & 2026 Home ad keys)', async () => {
  const { installNetPipeline } = await import('../src/core/net-pipeline.js');
  const { stripAdsFromFeedData } = await import('../src/core/payload-trimmer/feed-ads.js');

  const homeBrowsePayload = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              selected: true,
              content: {
                richGridRenderer: {
                  contents: [
                    { richItemRenderer: { content: { adSlotRenderer: { slotId: 'shopifyHomeAd' } } } },
                    { richItemRenderer: { content: { feedEntryRenderer: { item: { adSlotRenderer: { slotId: 'wrappedAd' } } } } } },
                    { richItemRenderer: { content: { adInlinePlaybackMetaBlock: { title: 'Sponsorisé' } } } },
                    { richItemRenderer: { content: { videoRenderer: { videoId: 'keepHomeVid1' } } } },
                    { richSectionRenderer: { content: { pageTopAdLayoutRenderer: { id: 'topAd' } } } },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };

  let feedTrimCalls = 0;
  const nativeFetch = async () => ({
    status: 200,
    json: async () => structuredClone(homeBrowsePayload),
  });
  const win = { fetch: nativeFetch };
  const config = { ...DEFAULT_CONFIG, enabled: true, trimWatchPayload: true };
  const ctx = {
    win,
    config,
    natives: { fetch: nativeFetch },
    onFeedParsed: (data) => {
      feedTrimCalls += 1;
      stripAdsFromFeedData(data, config);
    },
  };

  // watchTurbo is null (simulates cold Home launch before core-deferred installs watch-turbo)
  installNetPipeline(ctx, { telemetry: null, pageLoad: null, watchTurbo: null, playerShield: null });

  const res = await win.fetch('https://www.youtube.com/youtubei/v1/browse?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({ browseId: 'FEwhat_to_watch' }),
  });
  const parsed = await res.json();
  const gridItems = parsed.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents;
  assert.equal(feedTrimCalls, 1, 'cold-launch /browse res.json() must invoke onFeedParsed');
  assert.equal(gridItems.length, 1, 'All Home ad slots, feedEntryRenderer ads, adInlinePlaybackMetaBlock, and pageTopAdLayoutRenderer must be stripped');
  assert.equal(gridItems[0].richItemRenderer.content.videoRenderer.videoId, 'keepHomeVid1');
});
