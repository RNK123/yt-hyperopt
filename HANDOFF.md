# HANDOFF — yt-hyperopt

## Done
- **Fixed slow "Abonnements" (`FEsubscriptions`) & logged-in `/browse` double-RTT regression (`src/core/watch-turbo.js`, `src/core/watch-turbo/*`, `src/core/dom-helpers.js`, `src/core/polymer-optimizer.js`)**:
  - **Root cause (`USER_SESSION_ID` `_u` SAPISIDHASH)**: YouTube's `kevlar_base_module` hashes `${USER_SESSION_ID} ${sec} ${cookie} ${origin}` and appends `_u` when `USER_SESSION_ID` is present in `ytcfg`. Our `refreshSapisidAuth()` omitted `USER_SESSION_ID` / `_u`, causing urgent `/browse` (`FEsubscriptions`) prefetches to fail auth (401/403) after 1 full RTT while blocking YouTube's real `/browse` fetch in `rt.brF` — doubling load time to 2x RTT (~3.7s).
  - **EU EOM & Auth Headers**: Added `x-goog-eom-visitor-id` (`EOM_VISITOR_DATA`, omitting `x-goog-visitor-id` when set) and default `x-goog-authuser: '0'` for logged-in sessions; tracked `authSource` (`captured` vs `generated`) so real YouTube captures always supersede generated auth, and 401/403 on generated auth immediately invalidates it + backs off for 60s across `/browse`, `/get_watch`, split-watch, and Shorts.
  - **Browse Prefetch Hardening**: Added `AbortController` to `prefetchBrowse` wired to YouTube's `reqSignal` abort and `clearBrowseCaches()`, preserved `FEsubscriptions` `subscriptionSettingsState` (List/Grid), and added `ytd-guide-entry-renderer`/`ytd-mini-guide-entry-renderer` anchor fallback in `closestAnchor()`.
  - **Thumbnail Priority**: Prevented channel avatars (`yt-img-shadow`, `yt-avatar-shape`, `yt-decorated-avatar-view-model`) from consuming `feedThumbCount`, keeping `fetchpriority="high"` and eager loading on above-the-fold Subscriptions video thumbnails.

## Current state
- **Lint (`node scripts/lint.mjs`)**: 0 errors, 0 warnings.
- **Build (`bg-build node scripts/build.mjs`)**: `dist/yt-hyperopt-firefox.xpi` & `dist/yt-hyperopt-chromium.zip` rebuilt cleanly.
- **Unit tests (`bg-build node --test tests/*.test.mjs`)**: 291/291 passing (4 new regression tests in `tests/live-home-and-ui-perf.test.mjs`).
- **E2E (`bg-build node tests/e2e/chromium-logs.mjs`)**: PASSED (0 SW/popup/telemetry errors).
- **Pre-existing unstaged files**: `src/core/flashbang-defender.js` and `tests/flashbang-defender.test.mjs` left untouched.

## Next
- Reload/reinstall `dist/yt-hyperopt-firefox.xpi` (or `dist/chromium-extension/`) in the browser to pick up the fix.
