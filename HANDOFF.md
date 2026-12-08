# HANDOFF — yt-hyperopt

## Done
- **Heavy-page load acceleration & payload trimming (0 compromises)**:
  - `src/core/payload-trimmer/feed-ads.js` & `payload-trimmer.js`: strip ads inside modern `richGridRow.contents` (dropping empty rows), strip `responseContext.serviceTrackingParams` telemetry bloat, strip watch merch/ticket/brand/mealbar shelves, `PAproduct_list`/`merchandise` panels, and `productsInVideoOverlayRenderer`; expanded `FEED_AD_SUBSTRING_RE` fast-skip coverage.
  - `src/core/watch-turbo/history-cache.js`: trim live SPA `/browse` & `/search` JSON responses once before delivering to YouTube and caching.
  - `src/core/telemetry-silencer.js`: added JS parity for `/youtubei/v1/log_interaction` (200 `{}`) and `/pagead/{paralleladview,viewthroughconversion,conversion}` (204).
  - `src/core/page-load-accelerator/{font-defer,menu-heights,warmups}.js` & `page-load-accelerator.js`: lazy font-warm storage read, memoized menu-height restore, shared single-pass DOM/resource scan + URL cache in `warmPlayerAssets`, idle-deferred `writeSwrCache`.
  - `src/core/ytcfg-patcher.js`: bounded 8-entry `serializedExperimentFlags` memo (**8.2× faster** across 6 player contexts) + safe 2026 telemetry/ad/animation flags.
  - `extension/content.css`: added 2026 Wiz Shorts & expanded comment-reply `content-visibility: auto`, `content-visibility: hidden` on closed guide drawers, `contain: layout style paint` on leaf live-chat items, Wiz `backdrop-filter: none`, and single-op Flash Bang `--ytho-fb-filter`.
- **CPU, RAM, DOM & bundle resource reduction**:
  - `src/core/memory-reclaimer.js` & `polymer-optimizer.js`: push-based `ctx.onThumbnailImage` IO registration (eliminating scroll full-DOM sweeps), `purgedHiddenPages` dedup, hidden SPA `<video>` decoder cleanup, watch-route `fetchPriority` fix, Shorts O(1) neighbor check, live-chat observer `addedNodes` guard.
  - `src/core/media-optimizer.js` & `dom-helpers.js`: trim paused background-tab MSE buffers on `visibilitychange`, fast 5s cooldown short-circuit in `onScrubHover`, fast-path `findPlayingVideo`.
  - `src/core/timer-scheduler.js`: single-pass `rebalanceIntervals` ticker sync (**7.5× faster**, 1 master ticker per visibility flip).
  - `src/core/flashbang-defender.js`, `spa-heap-guard.js`, `extension/live-chat.js`, `bridge.js`, `background.js`: lazy popover listeners, idle DOM-count refresh, `Range.deleteContents()` O(1) live-chat pruning, zero-timer sync `sendToMain`, deduplicated `hydrateOnWakeup()`.
  - `scripts/build.mjs`: shorthand-expanding mangler (`{ k }` → `{ k: a }`), var-only reserved pool, boolean folding (`!0`/`!1`), trailing-comma stripping (~15+ KB saved).
- **Regression tests**: added `tests/heavy-page-perf.test.mjs` (9 tests covering all new optimizations).
- **Automatic local telemetry & diagnostics (zero-overhead)**:
  - `src/core/telemetry-collector.js` + `bootstrap.js`: passive SPA/cold-load latency tracking (`yt-navigate-start/finish`, capturing `playing`), `longtask` counters, exact stat deltas, bounded ring buffers, idle/hide/pagehide batch flush.
  - `extension/bridge.js` + `extension/telemetry-store.js` + `extension/background.js` + `manifest.json` + `scripts/build.mjs`: serialized `storage.local` persistence (`ytHyperOptTelemetry`), p50/p95 percentiles, prefetch hit rates %, 14-day rolling daily window, 40-event diagnostic log.
  - `extension/popup.html` + `src/popup/{controls,render,lifecycle}.js` + `src/popup/styles/advanced.css`: summary + 1-click **Copier diagnostic JSON** & **Vider** inside *Avancé → Détails techniques*.
  - `tests/telemetry-collector.test.mjs` & `tests/bundle.test.mjs`: full unit & manifest coverage.
- **Shorts navigation, cold-load layout & comments reliability fixes**:
  - `src/core/ytcfg-patcher.js`: removed `desktop_delay_player_resizing: false` override — YouTube's inline script `t("desktop_delay_player_resizing")||F(#player.skeleton #player-api)` ran the 16:9 `/watch` flexy sizer on `<div id="player" class="skeleton shorts">`, stretching `#player-api` into a giant black 16:9 box on `/shorts/` cold loads & refreshes.
  - `src/core/watch-turbo/{body-utils,constants}.js`: excluded `/shorts/`, `ytm-shorts-lockup-view-model(-v2)`, and `.yt-core-attributed-string__link` from synthetic `pointerdown` FastClick so YouTube's SPA router intercepts Shorts clicks instead of triggering a hard document reload.
  - `src/core/watch-turbo/{extractors,interactions,prefetch,fetch-handlers}.js` & `watch-turbo.js`: require `disablePlayerResponse === true` for meta-only `reel_item_watch` cache hits (omitted defaults to `false`), forward/match `reelWatchEndpoint.params`, inspect opaque bodies before `navS` fallback, and clear `navS` on `yt-navigate-finish`.
  - `extension/content.css` & `src/core/memory-reclaimer.js`: excluded Shorts/comments engagement panels from `content-visibility: hidden`/`auto` and `contain: layout style` so `ytd-continuation-item-renderer` refreshes reliably across Shorts; preserved `#shorts-player` `<video>` on hidden SPA pages.

- **Extension Error Telemetry, Chromium E2E Log Check & Multi-Browser CLI Reader**:
  - Wired extension-scoped `error`/`unhandledrejection` capture in `telemetry-collector.js`, callback errors in `timer-scheduler.js`, and Service Worker `error`/`unhandledrejection` capture in `background.js` (`telemetryStore.ingest`).
  - Added real Chromium CDP E2E check (`tests/e2e/chromium-logs.mjs`) asserting 0 SW/popup exceptions, 0 `console.error`, and 0 telemetry error events, plus zero-dep `scripts/read-telemetry.mjs` (Firefox, Brave, Helium).

## Current state
- Build (`bg-build node scripts/build.mjs`), lint (`node scripts/lint.mjs`), unit suite (**208/208 passing**), and Chromium E2E logs check (`tests/e2e/chromium-logs.mjs`): all passing, zero warnings.
- Benchmarks: Heavy Home payload trim **6.7% → 38.7%** (5.8× more bloat removed), Heavy Watch trim **42.2% → 89.1%** (2.1× more bloat removed), `ytcfg` patch **8.2× faster**, `timer-scheduler` rebalance **7.5× faster**.

## Next
- Reload the rebuilt `dist/yt-hyperopt-firefox.xpi` / `dist/yt-hyperopt-chromium.zip` in the browser and verify clicking Shorts links and scrolling through Shorts comments live.
