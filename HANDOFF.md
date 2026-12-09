# HANDOFF — yt-hyperopt

## Done
- **Pure Shorts UI Speed (`ytcfg-patcher.js`, `shorts-turbo.js`, `fetch-handlers.js`, `watch-turbo.js`, `content.css`)**:
  - Disabled YouTube Shorts UI deferral flags (`web_shorts_stop_scheduler_on_player_response`, `mweb_shorts_stop_scheduler_on_player_response`, `web_shorts_cow_defer_overlay_until_playback`, `web_shorts_cow_overlay_defer_max_ms`, `web_seeded_shorts_idle_initial_data`, `web_shorts_show_overlay_when_rendering_finished`, `web_shorts_fade_overlay`) and set `web_shorts_overlay_render_priority: 'IMMEDIATE'`.
  - Decoupled seeded `reel/reel_watch_sequence` from blocking Shorts navigation (`oOd`), returning `200 {}` immediately and asynchronously hydrating `ytd-shorts.reelWatchSequenceResponse` / `cachedReelWatchSequenceResponse` once `firstShortsData` is ready (with `yt-navigate-start` cancellation and strict guards against seedless `/shorts` and `continuation` requests).
  - Added COW Shorts UI selectors (`ytd-reel-player-overlay-renderer-cow`, `yt-reel-player-overlay-view-model`, `yt-reel-channel-bar-view-model`, `yt-shorts-video-title-view-model`, `desktop-shorts-player-controls`) to `extension/content.css`.
- **Tests (`tests/ytcfg-patcher.test.mjs`, `tests/shorts-and-home-perf.test.mjs`)**:
  - Added unit tests for the new Shorts `EXPERIMENT_FLAGS`, seeded `reel_watch_sequence` decoupling (string & opaque `Request` bodies, `yt-navigate-finish` hydration, seedless/continuation bypass, navigation cancellation), and `content.css` COW selectors.

## Current state
- **Lint (`node scripts/lint.mjs`)**: **0 errors, 0 warnings**.
- **Build (`bg-build node scripts/build.mjs`)**: `dist/yt-hyperopt-firefox.xpi` & `dist/yt-hyperopt-chromium.zip` built cleanly.
- **Unit tests (`bg-build node --test tests/*.test.mjs`)**: **270/270 passing**.
- **E2E (`bg-build node tests/e2e/chromium-logs.mjs`)**: **PASSED** (0 SW/popup/telemetry errors).
- **Live Chromium (Brave) check (`warpWatchPrefetch: false`)**: Shorts UI (`action-bar`, `metapanel`, `like-btn`) renders in **157ms** (vs 421ms baseline, ~2.7× faster, before `video:playing` at 273ms), swipe down works (`seqLen: 10`), and seedless `/shorts` sidebar navigation works.

## Next
- Reload/reinstall `dist/yt-hyperopt-firefox.xpi` (or `dist/chromium-extension/`) to activate the new build.
