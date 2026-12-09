# HANDOFF — yt-hyperopt

## Done
- **Cold Video & Subscriptions / Browse Load Acceleration (Zero-Compromise)**:
  - **Firefox `PrefetchCoordinator` Split-Watch & `ytSpecGw` Abort Fix (`src/core/watch-turbo/fetch-handlers.js`, `src/core/watch-turbo/split-watch.js`)**: YouTube's speculative hover `/get_watch` (`PrefetchCoordinator`) previously bypassed `synthesizeColdSplitWatch` on Firefox (forcing 700–1200ms buffered `/get_watch`) and poisoned `rt.ytSpecGw` for 30s even when aborted. Now splits speculative `/get_watch` into parallel `/player` + `/next` (respecting `{ speculative: true }` for Player Shield and aborting cleanly on `reqSignal`) and clears `ytSpecGw` immediately on abort.
  - **Zero-Copy Chunk 1 & Browse Cache (`src/core/watch-turbo/split-watch.js`, `src/core/watch-turbo/prefetch.js`, `src/core/watch-turbo/history-cache.js`)**: Replaced `res.text()` + `TextEncoder.encode()` roundtrip on split-watch `/player` and `/browse` cache entries with zero-copy `Uint8Array` framing + ASCII byte-level `.googlevideo.com` origin scanning.
  - **Eager Cold SAPISID Auth (`src/core/ytcfg-patcher.js`, `src/core/watch-turbo.js`, `src/core/bootstrap.js`)**: Triggers `warmAuth()` as soon as `ytcfg` sets `LOGGED_IN`/`USER_SESSION_ID`/`INNERTUBE_CONTEXT` instead of waiting ~1.2s for `DOMContentLoaded`.
  - **Instant SPA Feed Hero Thumbnail Preload & Subscriptions List CSS (`src/core/page-load-accelerator/cold-preload.js`, `src/core/page-load-accelerator.js`, `extension/content.css`)**: Preloads top 4 above-the-fold thumbnails (both Grid and List `shelfRenderer` Subscriptions views) on parsed `/browse` JSON, cleaning `<link rel="preload">` on `yt-navigate-start`; adds `content-visibility: auto` on Subscriptions List `ytd-item-section-renderer:nth-child(n+6)`.
  - **Guide & Channel Browse Extractors (`src/core/watch-turbo/extractors.js`)**: Added `__data.data` guide host and `ytd-channel-name` runs fallback.

## Current state
- **Lint (`node scripts/lint.mjs`)**: 0 errors, 0 warnings.
- **Build (`bg-build node scripts/build.mjs`)**: `dist/yt-hyperopt-firefox.xpi` & `dist/yt-hyperopt-chromium.zip` rebuilt cleanly.
- **Unit tests (`bg-build node --test tests/*.test.mjs`)**: 294/294 passing (3 new regression tests in `tests/live-home-and-ui-perf.test.mjs`).
- **E2E (`bg-build node tests/e2e/chromium-logs.mjs`)**: PASSED (0 SW/popup/telemetry errors).
- **Live Brave CDP benchmark**: Cold SPA video click `video-loadeddata` 265ms vs 824ms vanilla (3.1x faster); heavy browse long tasks 180ms vs 265ms vanilla with live SPA hero thumbnail preloads.
- **Pre-existing unstaged files**: `extension/popup.html`, `src/core/flashbang-defender.js`, `src/popup/*`, `tests/flashbang-defender.test.mjs` left untouched.

## Next
- Reload/reinstall `dist/yt-hyperopt-firefox.xpi` (or `dist/chromium-extension/`) in Firefox.
- Decide with user whether to enable optional RTT-overlapping trade-offs for cold "Abonnements" (intentional ~80ms hover dwell prefetch with `pointerleave` abort, `fastPointerNavigation` on `pointerdown`, and/or `/guide`+`/account_menu` SWR cache).
