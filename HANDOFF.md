# HANDOFF — yt-hyperopt

## Done
- **Cold & SPA Page Load Speed (`sabr-probe.js`, `player-shield.js`, `page-load-accelerator.js`, `cold-preload.js`, `warmups.js`, `ytcfg-patcher.js`, `dnr-telemetry.json`)**:
  - Deferred `sabr-probe` `Function.prototype.call` hook from `document_start` to `ytInitialPlayerResponse` (eliminates cold-boot JIT deopt across Polymer/`base.js`).
  - Persisted `rr*.googlevideo.com` origins in `localStorage` (30m TTL) for `document_start` preconnect, preloaded `www-player.css` + Shorts player assets, consolidated `<head>` `MutationObserver`, removed `html5_webpo_idle_priority_job`, and expanded `dnr-telemetry.json` to 28 rules.
  - Added `NATIVE_JSON_PARSE`/`NATIVE_JSON_STRINGIFY` bypass and zero-copy live `/browse`/`/search`/`/next` trimming via `hyperShieldParse`.
- **Video & Shorts Load Speed (`split-watch.js`, `fetch-handlers.js`, `sidebar-prefetch.js`, `comments-scanner.js`, `idle-scheduler.js`, `sponsorblock.js`)**:
  - Added 2-chunk `ReadableStream` delivery on `rt.gwC` hits, skipped redundant `/next` re-trim on claimed split-watch, gated cold `comments` & `Home` prewarm on actual playback, tightened sidebar fan-out (`4`/`4`), and moved `sponsorblock` hot-loop check before `getVideoData()`.
- **GPU, RAM & CPU Reduction (`content.css`, `flashbang-defender.js`, `media-optimizer.js`, `memory-reclaimer.js`, `polymer-optimizer.js`, `dom-recovery.js`, `manifest.json`, `telemetry-collector.js`)**:
  - Flash Bang Defender uses `opacity` over `#000` on `<video>` at 100% contrast (zero 60fps offscreen FBO filter pass), expanded `noblur`/`noambient`/`contain`/`data-ytho-hidden="1"` rules.
  - Added `navigator.mediaCapabilities.decodingInfo` smart HW-AV1 auto-selection, live-stream (`Infinity`) & disjoint forward MSE buffer trimming, Polymer-aware `gridEl.splice` hidden SPA pruning, 20s hidden-tab image offload, `exclude_matches` on non-app routes, and `querySelectorAll('*')` in place of live `getElementsByTagName('*')`.

- **Flash Bang Defender UX (`flashbang-defender.js`, `content.css`)**:
  - Added mouse-wheel brightness control on hover (5% steps, `[20%, 95%]`, `{ passive: false }` with `preventDefault`/`stopPropagation`, auto-enables if disabled, debounced 150ms save, transient `%` badge).
  - Added dedicated Shorts button (`#yt-hyperopt-fb-shorts-btn`) in the active Shorts action bar (`reel-action-bar-view-model` / `#actions`) with live `%`/`Off` label, wheel control, right-click popover, and automatic relocation across Shorts navigations.

- **Codebase Minimization & Deduplication (`src/`, `extension/`, `scripts/`, `build.mjs`)**:
  - Reduced `src/` + `extension/` + `scripts/` from **27,764 LOC (918,486 B)** to **~25,200 LOC (~844 KB)** across 6 atomic phases with zero behavioral changes.
  - Reduced compiled `dist/*/core.js` from **349,450 B (341.3 KB)** to **307.5 KB (-33.8 KB)**, `content.css` **16.5 KB -> 12.7 KB**, `popup.{js,css,html}` **48.4 KB -> 45.2 KB**, `.xpi` **139.8 KB -> 136.3 KB**, `.zip` **139.7 KB -> 136.2 KB**.

## Current state
- **Lint (`node scripts/lint.mjs`)**: **0 errors, 0 warnings**.
- **Build (`bg-build node scripts/build.mjs`)**: `dist/yt-hyperopt-firefox.xpi` (136.3 KB) & `dist/yt-hyperopt-chromium.zip` (136.2 KB).
- **Unit tests (`bg-build node --test tests/*.test.mjs`)**: **263/263 passing**.
- **E2E (`bg-build node tests/e2e/chromium-logs.mjs`)**: **PASSED** (0 SW/popup/telemetry errors).

## Next
- Reload/reinstall `dist/yt-hyperopt-firefox.xpi` in Firefox to activate the new build.
