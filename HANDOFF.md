# HANDOFF — yt-hyperopt

## Done
- **Popup menu cleanup & optimization**:
  - Removed the 5 unused/deprecated v12 toggles from the `Avancé` tab (`fastPointerNavigation`, `warpCommentsPrefetch`, `warpHydrationBoost`, `apiResponseCache`, `speculativePrefetch`) and removed dead counters (`FastClick`, `Coms`, `Scheduler`, `Cache API`) from technical stats (`src/popup/schema.js`, `src/popup/render.js`).
  - Split the 9-item `Mémoire & Lecteur` accordion into compact `Interface & Effets` (5) and `Mémoire & Lecteur` (4) groups, added native exclusive accordion (`name="adv-accordion"`), tightened spacing/1-line descriptions, added top hairline separation + clickable label cursor (`src/popup/styles/*.css`).
  - Optimized popup runtime: O(1) group counter updates via `groupByKey`, zero-allocation fast-path in `isConfigShallowEqual`, skipped redundant `applyConfigToControls` when hydrated config already matches, skipped SW `TELEMETRY_GET_REPORT` wakeups when `stats-details` is closed, reset `scrollTop` on tab switch (`src/popup/controls.js`, `render.js`, `lifecycle.js`).
  - Synced `extension/background.js` fallback config block to v12 and updated `tests/popup-ui.test.mjs`.
- **Real hot-path optimization pass (measured before/after on Node + 27k-node headless Chromium)**:
  - **Zero-copy JSON trimming & mobile parity**: removed `serviceTrackingParams` from `FEED_AD_SUBSTRING_RE` and skipped `JSON.stringify` when `uiTrimmed === 0` (`src/core/payload-trimmer.js`, `src/core/payload-trimmer/feed-ads.js`, `src/core/payload-trimmer/menus.js`); added zero-copy in-place `/guide` & `/account_menu` trimming via `res.json()` + `hyperShieldParse` (`src/core/page-load-accelerator.js`, `menu-heights.js`, `player-shield.js`); shared `ctx.trimmedFeedObjs` WeakSet across `bootstrap`, `player-shield`, `history-cache`, and `warmups` + added `cleanedPlayerObjs` WeakSet; added mobile `singleColumnWatchNextResults` watch-next trimming.
  - **Eliminated wasteful Request/Response cloning**: gated `rt.hiC` opaque body inspection on `Date.now() < rt.popUntil` (`src/core/watch-turbo/fetch-handlers.js`, cutting infinite-scroll `/browse` `Request.clone()` from 200 -> 0); bounded non-Shorts `/player` poToken body probes (`src/core/watch-turbo/shorts-turbo.js`); capped non-comments `/get_watch` clone scan to 128 KB (`src/core/watch-turbo/comments-scanner.js`).
  - **Real DOM node reclamation & reclaimer speedups**: added safe hidden-page pruning for `ytd-watch-flexy`/`ytd-watch-grid` comments & sidebar and `ytd-search`/`ytd-browse` section lists using Polymer `splice` or `Range.deleteContents()` (preserving top items + continuation renderers — reclaimed **10,248 / 27,159** DOM nodes in benchmark while cutting `purgeNow` from 5.5ms -> 2.9ms); simplified `IMG_SELECTOR` to `img[src]` with `ytd-masthead` exclusion; fixed `visibilitychange` hidden tab calling `restoreVisibleOffloaded`; replaced 60–120Hz scroll `clearTimeout`/`setTimeout` churn with deadline debouncing; reused `spa-heap-guard` cached DOM count in `telemetry-collector`.
  - **CSS & hot-path micro-optimizations**: merged duplicated `:nth-child` `content-visibility`/`contain-intrinsic-block-size` rules in `extension/content.css` (-11% CSS size, -11% style recalc on 27k DOM), narrowed bare `[hidden]` and `button` rightmost selectors; O(1) `isEditableTarget` + lazy `handleKeyDown` check (`dom-helpers.js`); inlined fast-path in `iframe-guard.js`; fast-pathed native IDs in `timer-scheduler.js`; skipped idle `<head>` `MutationObserver` & dead code in `cold-preload.js`/`warmups.js`; guarded storage reads in `menu-heights.js`/`font-defer.js`.

## Current state
- **Lint (`node scripts/lint.mjs`)**: 0 errors, 0 warnings.
- **Build (`bg-build node scripts/build.mjs`)**: `dist/yt-hyperopt-firefox.xpi` & `dist/yt-hyperopt-chromium.zip` rebuilt cleanly.
- **Unit tests (`bg-build node --test tests/*.test.mjs`)**: 273/273 passing (including 3 new real-perf regression tests).
- **E2E (`bg-build node tests/e2e/chromium-logs.mjs`)**: PASSED (0 SW/popup/telemetry errors).
- **Pre-existing unstaged files**: `src/core/flashbang-defender.js` and `tests/flashbang-defender.test.mjs` left untouched.

## Next
- Reload/reinstall `dist/yt-hyperopt-firefox.xpi` or `dist/chromium-extension/` and observe live telemetry (`node scripts/read-telemetry.mjs --browser=all`) — specifically `peakDomNodes` and `spaFinishP95` / `coldLoadP50`.
