# HANDOFF — yt-hyperopt

## Done
- **Zero-cheat / real-optimization pass (-1,243 net LOC in `src/`)**:
  - **Eliminated blind speculative traffic & buffer waste**: removed viewport/sidebar/scroll card scanning, `movie_player.preloadVideoByPlayerVars`, and Home pre-warming (`src/core/watch-turbo/sidebar-prefetch.js`), removed 15–30ms hover dwell + `elementFromPoint` scroll-settle prefetch (`src/core/watch-turbo/interactions.js`), gated T-18s autoplay prefetch on active playlist or `.ytp-autonav-toggle-button[aria-checked="true"]` (`src/core/watch-turbo/autoplay-prefetch.js`), tightened Shorts sequence lookahead from 2 to 1 (`src/core/watch-turbo/shorts-turbo.js`), and disabled YT idle buffer preloading (`html5_sabr_fetch_on_idle_network_preloaded_players: false`, `web_prefetch_preload_video: false` in `src/core/ytcfg-patcher.js`).
  - **Removed latency illusions & wasteful warmups**: removed Staged Grid Hydration & Home `base.js` `arrayBuffer()` fetch (`src/core/page-load-accelerator/warmups.js`), removed URL-guessed `/m=late,app`/`spf.js`/`network.js` preloads (`src/core/page-load-accelerator/cold-preload.js`), removed `googlevideo.com` `/generate_204` transport pings, `localStorage` origin guessing, 30s preconnect DOM churn (`src/core/page-load-accelerator.js`), scrub-bar hover prewarm (`src/core/media-optimizer.js`), and background SWR revalidation on browse history hits (`src/core/watch-turbo/history-cache.js`, `src/core/watch-turbo/fetch-handlers.js` — `historyCache` now strictly serves `popstate` only).
  - **Eliminated extension hot-path overhead**: removed `Function.prototype.call` monkey-patching during `/watch` cold load (`src/core/player-shield/sabr-probe.js`; real stalls still caught by `armWaitingStallWatchdog`), skipped opaque `Request` clone+gunzip+parse on `/get_watch` misses when no cache/flight/split is active (`src/core/watch-turbo/fetch-handlers.js`), and bumped `CURRENT_CONFIG_VERSION` to `12` (`apiResponseCache`, `fastPointerNavigation`, `warpCommentsPrefetch`, `warpHydrationBoost` now `false` by default in `src/core/config.js` & `src/popup/schema.js`).
  - **Kept genuine non-cheating optimizations**: telemetry silencing + DNR, removing YT artificial transition/UI delays/ambient/Lottie/blur + `content-visibility: auto`, in-place ad/bloat payload trimming, MSE past-buffer trimming, one-shot CDN + active `playerResponse` preconnects, above-the-fold hero thumbnail preloads, and confirmed-intent (`pointerdown`/`touchstart`/`Enter`/`submit`/`Shift+N`) prefetch.

## Current state
- **Lint (`node scripts/lint.mjs`)**: **0 errors, 0 warnings**.
- **Build (`bg-build node scripts/build.mjs`)**: `dist/yt-hyperopt-firefox.xpi` (131.2 KB) & `dist/yt-hyperopt-chromium.zip` (131.1 KB), `core.js` shrunk to 290.3 KB.
- **Unit tests (`bg-build node --test tests/*.test.mjs`)**: **270/270 passing**.
- **E2E (`bg-build node tests/e2e/chromium-logs.mjs`)**: **PASSED** (0 SW/popup/telemetry errors).

## Next
- Reload/reinstall `dist/yt-hyperopt-firefox.xpi` (or `dist/chromium-extension/`) and observe live telemetry (`node scripts/read-telemetry.mjs --browser=all`) to compare real cold/SPA latency and waste reduction.
