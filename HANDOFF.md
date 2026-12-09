# HANDOFF — yt-hyperopt

## Done
- **Fixed inconsistent video launch latency (200ms vs 1–2s+) (`src/core/net-pipeline.js`, `src/core/player-shield.js`, `src/core/bootstrap.js`, `src/core/watch-turbo.js`, `src/core/watch-turbo/{body-utils,fetch-handlers,prefetch,split-watch,autoplay-prefetch}.js`, `tests/watch-consistency.test.mjs`)**:
  - Kept `hyperUnifiedFetch` outermost via configurable `window.fetch` accessor with LIFO recursion-proof `downstreamWrappers` chaining, preventing post-boot wrappers (e.g. uBlock Origin `json-prune-fetch-response` in Firefox) from calling `response.text()`/`json()` on synthetic split `/get_watch` streams and blocking playback on `/next` (850–1600ms) while still executing downstream wrappers on non-intercepted requests.
  - Wired zero-cost synchronous `poToken` capture from `JSON.stringify` (`hyperShieldStringify`) + aging (>5m) async fallback tap on the `freshNav` shortcut so `pointerdown` `/player` prefetches always carry a fresh `serviceIntegrityDimensions.poToken`.
  - Sanitized captured Innertube API URLs in `getApiUrl()` (stripping per-request `t=`, `id=`, `cpn=` params from Shorts/preview `/player` URLs).
  - Fixed `warmAuth()` `_u` SAPISIDHASH race when `USER_SESSION_ID` arrives late, prevented stale (180–300s) auth from stalling `pointerdown` prefetches, allowed expired (>300s) post-refresh retry on same-video `navPending`, added proactive background refresh on `visibilitychange`/`timeupdate`, and cleared `ytSpecGw` on speculative split `/next` failure.
- **Fixed fullscreen chapters, comments & live chat panels (`src/core/config.js`, `extension/background.js`, `src/popup/schema.js`)**: Disabled `fastFullscreen` by default (`false`, `CURRENT_CONFIG_VERSION` 13 → 14), keeping YouTube's `externalFullscreen: true`.
- **Popup & Flash Bang Defender UI polish (`src/popup/*`, `src/core/flashbang-defender.js`, `extension/{popup.html,content.css}`)**: Atomic SponsorBlock category reveal, removed brightness/contrast sliders from popup, unified permanent percentage label on watch player, removed native hover tooltips.

## Current state
- **Lint (`node scripts/lint.mjs`)**: 0 errors, 0 warnings.
- **Build (`bg-build node scripts/build.mjs`)**: `dist/yt-hyperopt-firefox.xpi` & `dist/yt-hyperopt-chromium.zip` rebuilt cleanly.
- **Unit tests (`bg-build node --test tests/*.test.mjs`)**: 299/299 passing (including 5/5 in `tests/watch-consistency.test.mjs`).
- **E2E (`bg-build node tests/e2e/chromium-logs.mjs`)**: PASSED (0 SW/popup/telemetry errors).

## Next
- Reload/reinstall `dist/yt-hyperopt-firefox.xpi` (or `dist/chromium-extension/`) in the browser to apply the changes.
