# HANDOFF — yt-hyperopt

## Done
- **Zero-Compromise Shorts Acceleration (`src/core/watch-turbo/shorts-turbo.js`, `extractors.js`, `interactions.js`, `sidebar-prefetch.js`, `player-shield.js`, `ytcfg-patcher.js`)**:
  - **Dual Parallel Shorts Prefetch (`reel_item_watch` + `/youtubei/v1/player`)**: On Desktop (`disablePlayerResponse: true`), prefetches both metadata and `/player` in parallel, preconnects `googlevideo` + warms QUIC `/generate_204`, and serves both from 0 ms cache (including opaque gzipped `Request` bodies).
  - **Modern Shorts Cards & `reel_watch_sequence` Tapping**: Extracts `params` + `playerParams` from `ytm-shorts-lockup-view-model-v2` / `ytm-shorts-lockup-view-model` / `ytd-reel-item-renderer` / guide `/shorts`, removes the `hasPlayerParams` cache-miss bug, passively taps `reel_watch_sequence` to prefetch the next 2 Shorts, and raises `prefetch_coordinator_max_inflight_requests` to `3`.
  - **Player Shield Transition Guard**: Prevents `player-shield` from patching Shorts `/player` with `eAFgAQ` during Home/Watch -> Shorts transitions while keeping speculative `/watch` prefetches from `/shorts/` protected.
- **Instant Logo -> Home (`/`) Navigation (`sidebar-prefetch.js`, `prefetch.js`, `fetch-handlers.js`, `history-cache.js`, `warmups.js`, `memory-reclaimer.js`, `spa-heap-guard.js`, `config.js`)**:
  - **Proactive Pinned Home Pre-warm**: Pre-warms `FEwhat_to_watch` at low priority while on `/watch`, `/shorts/`, `/live/`, pins it against `brC` eviction, extends `historyCache` TTL to 5 min, preserves it across `like/`/`dislike/`/`comment/`, bypasses cache on Home self-refresh, and yields `sidebar-prefetch` on logo click.
  - **Instant Paint & No False Hard Resets**: Stages SPA Home `richGridRenderer` to 8 above-the-fold cards on `yt-page-data-fetched`, restores visible offloaded images immediately on `yt-navigate-finish`, excludes consecutive `/shorts/` swipes from `spaNavResetThreshold`, and bumps config v11 thresholds (`spaNavResetThreshold: 75`, `domNodeResetThreshold: 55000`).

## Current state
- **Lint (`node scripts/lint.mjs`)**: 88 JS/MJS + 4 JSON — **0 errors, 0 warnings**.
- **Build (`bg-build node scripts/build.mjs`)**: `dist/yt-hyperopt-firefox.xpi` & `dist/yt-hyperopt-chromium.zip`.
- **Unit tests (`bg-build node --test tests/*.test.mjs`)**: **253+ passing**.
- **E2E (`bg-build node tests/e2e/chromium-logs.mjs`)**: **PASSED** (0 SW/popup/telemetry errors).

## Next
- Reload/reinstall `dist/yt-hyperopt-firefox.xpi` in Firefox and test Shorts loading & Logo -> Home navigation.
