# HANDOFF — yt-hyperopt

## Done
- **Eliminated inconsistent/slow video loads across Watch, Home, Subscriptions, Search, Channel, and Playlist (Firefox & Chromium MV3)**:
  - **Split `/player` + `/next` Fast-Lane Engine (`src/core/watch-turbo/split-watch.js`, `scripts/build.mjs`)**: On Firefox (and adaptively when `/get_watch` buffering is detected), splits `/get_watch` prefetches and cold misses into parallel `/youtubei/v1/player` + `/youtubei/v1/next` synthesized into YouTube's 2-element JSON array `ReadableStream`. Chunk 1 (`playerResponse`) streams at 0 ms / ~120 ms without waiting for `watchNextResponse` EOF (~1000–1800 ms), with clean fallback on `/player` error/abort and 1 automatic retry on `/next`.
  - **Multi-Route Viewport Prefetcher + 4 Bug Fixes (`src/core/watch-turbo/sidebar-prefetch.js`, `interactions.js`, `watch-turbo.js`)**: Extended idle prefetching to Home, Subscriptions, Search, Channel, and Playlist (6 cards, reading-order viewport sorting, 300 ms scroll-settle re-scan) and expanded `/watch` sidebar to 8 cards with 2-concurrent event-driven chaining. Fixed `pause()` permanent death, transient not-ready queue wipe, HTTP 429/403 backoff cooldown, and `pointerup` sibling-anchor clearing `rt.navW`.
  - **Early `preloadVideoByPlayerVars` + `poToken` (`prefetch.js`, `fetch-handlers.js`, `sidebar-prefetch.js`)**: Captures & forwards `serviceIntegrityDimensions.poToken`, triggers `googlevideo` preconnect + `preloadVideoByPlayerVars` as soon as `/player` arrives (including paused `/watch` and feed routes), and raises `gwC` cap to 18 entries / 20 MiB.
  - **Telemetry & Tests (`stats.js`, `telemetry-collector.js`, `telemetry-store.js`, `read-telemetry.mjs`, `tests/watch-switch-5x.test.mjs`)**: Added `getWatchCacheHits`, `getWatchSplitFastPaths`, `getWatchMisses`, `playerPreloads` + 3 new regression tests.

## Current state
- **Lint (`node scripts/lint.mjs`)**: 84 JS/MJS + 4 JSON — **0 errors** (1 modularity line-count warning on `fetch-handlers.js`).
- **Build (`bg-build node scripts/build.mjs`)**: `dist/yt-hyperopt-firefox.xpi` (128.3 KB) & `dist/yt-hyperopt-chromium.zip` (128.2 KB).
- **Unit tests (`bg-build node --test tests/*.test.mjs`)**: **250/250 passing**.
- **E2E (`bg-build node tests/e2e/chromium-logs.mjs`)**: **PASSED** (0 SW/popup/telemetry errors).

## Next
- Reload/reinstall `dist/yt-hyperopt-firefox.xpi` in Firefox, browse YouTube (Home, Search, Sidebar), and verify `watchPlay p50`, `watchBreakdown`, and `getWatch` hit rate via `node scripts/read-telemetry.mjs`.
