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

## Current state
- **Lint (`node scripts/lint.mjs`)**: **0 errors, 0 warnings**.
- **Build (`bg-build node scripts/build.mjs`)**: `dist/yt-hyperopt-firefox.xpi` & `dist/yt-hyperopt-chromium.zip`.
- **Unit tests (`bg-build node --test tests/*.test.mjs`)**: **261/261 passing**.
- **E2E (`bg-build node tests/e2e/chromium-logs.mjs`)**: **PASSED** (0 SW/popup/telemetry errors).

## Next
- Reload/reinstall `dist/yt-hyperopt-firefox.xpi` in Firefox to activate the new build.
