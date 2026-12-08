# HANDOFF — yt-hyperopt

## Done
- **Stabilized video load latency (eliminated bimodal 200ms vs 1.2–2.6s watch/Shorts load variance) + 8 regression tests (`tests/load-stability.test.mjs`)**:
  - **Prefetch concurrency & abort control (`src/core/watch-turbo/prefetch.js`, `watch-turbo.js`, `interactions.js`)**: attached `AbortController` to unclaimed `/get_watch` prefetches, aborted stale hover streams when sweeping thumbnails or navigating (`yt-navigate-start`), bypassed `actPf`/`seekUntil` for confirmed `pointerdown` clicks (`urgent: true`), and raised `gwC` cap/TTL (`3→6`, `30s→45s`).
  - **Cache key & anchor extraction (`src/core/watch-turbo/extractors.js`, `body-utils.js`, `fetch-handlers.js`, `interactions.js`)**: added `extractWatchTargetFromAnchor()` (reads Polymer/Wiz `watchEndpoint.startTimeSeconds`/`playlistId`/0-based `index` while preserving `?lc=`), added `ytd-video-preview` `a#media-container-link` lookup, fixed 1-based `?index=N` vs 0-based `watchNextRequest.playlistIndex` off-by-one miss, and added `startTimeSecs: null` fallback so inline-preview `&t=Ns` clicks hit hover-cached `get_watch` without duplicate fetches.
  - **Post-scroll hover, cold-start auth & Shorts adaptation (`src/core/watch-turbo/*`, `watch-turbo.js`)**: re-armed hover immediately on post-scroll `pointermove` unlock inside the same thumbnail (`STATIONARY_HOVER_GUARD_MS` `600→350ms`), added non-blocking `SAPISID` SHA-1 warmup for fresh logged-in tabs, delayed full cache wipe on `visibilitychange` by 60s (preserving caches across brief Alt-Tabs), and adapted `prefetchShorts` `disablePlayerResponse` from real `reel_item_watch` calls.
  - **Player Shield, CDN keep-warm & SPA cleanup (`src/core/player-shield.js`, `page-load-accelerator.js`, `bootstrap.js`, `spa-heap-guard.js`)**: sanitized stale `/shorts/` `graftUrl` in `get_watch` prefetches, allowed `{ speculative: true }` Player Shield patching from `/shorts/` pages, lowered dynamic `googlevideo.com` preconnect TTL to 30s with `warmLastMediaOrigin()` on watch hover/pointerdown, and cancelled pending `spa-heap-guard` cleanup timers on `yt-navigate-start`.

## Current state
- Lint (`node scripts/lint.mjs`): **79 JS/MJS + 4 JSON — 0 errors, 0 warnings**.
- Build (`bg-build node scripts/build.mjs`): **Firefox `.xpi` (116.9 KB) & Chromium `.zip` (116.8 KB) built & syntax-checked**.
- Full unit test suite (`bg-build node --test tests/*.test.mjs`): **233/233 passing**.

## Next
- Reload the rebuilt `dist/yt-hyperopt-firefox.xpi` / `dist/yt-hyperopt-chromium.zip` in Firefox/Chromium and re-check `node scripts/read-telemetry.mjs` after a browsing session to confirm `getWatch` hit rate and `watchPlay` p50/p95 stabilization.
