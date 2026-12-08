# HANDOFF — yt-hyperopt

## Done
- **Fixed bimodal video loading (~200–400ms vs ~1200–2400ms) across Watch, Home, Subscriptions, Search, and Channel + 2 regression tests (`tests/watch-switch-5x.test.mjs`)**:
  - **Fixed logged-in auth & payload fidelity (`watch-turbo.js`, `telemetry-silencer.js`, `watch-turbo/prefetch.js`, `watch-turbo/extractors.js`)**: always include `x-origin` when logged in (+ XHR capture), fixed 90s vs 120s auth window mismatch (re-capture real YT auth at 45s, synthesize SAPISID fallback only after 180s), forward nested card `watchEndpoint.params` (preserving `YAHI`), normalize `startTimeSeconds` with `Math.floor`, and scrub stale non-`/watch` `graftUrl` + `clickTracking`.
  - **Fixed `sidebar-prefetch` stalls & `#1` eviction (`watch-turbo.js`, `watch-turbo/sidebar-prefetch.js`, `watch-turbo/prefetch.js`, `watch-turbo/constants.js`)**: clear `rt.navW` on `yt-navigate-finish` (no more 15s idle block after cache miss), make `pause()` suspend & resume instead of permanently wiping `queue`, scan `#secondary` first (up to 40 cards so hidden `#below #related` never exhausts the scan), trim streaming `watchNextResponse` before caching into `rt.gwC`, and raise `MAX_GET_WATCH_TOTAL_CACHE_BYTES` to 12 MiB.
  - **Stopped `PrefetchCoordinator` cache stealing across all routes (`watch-turbo/fetch-handlers.js`, `watch-turbo.js`, `ytcfg-patcher.js`)**: track `rt.navPending` (cleared on `yt-navigate-finish`) + `popUntil`, treat uninitiated `Request` fetches as speculative on Home/Subs/Search/Channel/Watch alike without evicting `rt.gwC` on repeated hovers, and raise `web_imp_prefetch_hover_delay_ms` to 800ms / `settle_delay_ms` to 600ms when `warpWatchPrefetch` is enabled.
  - **Fixed watch cache key misses & hover coverage (`watch-turbo/body-utils.js`, `watch-turbo/interactions.js`, `watch-turbo/prefetch.js`, `watch-turbo.js`)**: added `findMatchingWatchKey` fallback for logged-in resume progress & inline-preview `&t=` drift + `playlistIndex` `0` vs `null`, enabled 120ms scroll-settle hover re-probe on all routes (not only `/watch`), preserved same-video/playlist streams on `yt-navigate-start`, and allowed 2 concurrent hover streams before aborting.

## Current state
- **Lint (`node scripts/lint.mjs`)**: 83 JS/MJS + 4 JSON — **0 errors, 0 warnings**.
- **Build (`bg-build node scripts/build.mjs`)**: `dist/yt-hyperopt-firefox.xpi` (124.1 KB) & `dist/yt-hyperopt-chromium.zip` (124.0 KB).
- **Unit tests (`bg-build node --test tests/*.test.mjs`)**: **247/247 passing**.
- **E2E (`bg-build node tests/e2e/chromium-logs.mjs`)**: **PASSED** (0 SW/popup/telemetry errors).

## Next
- Reload/reinstall `dist/yt-hyperopt-firefox.xpi` in Firefox, browse YouTube (Home, Search, Sidebar), and verify `watchPlay p50`, `spaFinish p50/p95`, and `getWatch` hit rate via `node scripts/read-telemetry.mjs`.
- Note: on Firefox, uBlock Origin's `json-prune-fetch-response` / `webRequest.filterResponseData` on `/youtubei/v1/get_watch` can still buffer uncached streams until full completion; with `rt.gwC` hit rate fixed, cached clicks bypass that buffering.
