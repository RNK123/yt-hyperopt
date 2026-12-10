# HANDOFF — yt-hyperopt

## Done
- **Firefox 161 A-to-Z Acceleration Sweep (Waves 1–8, `547/547` unit tests, `0` lint warnings)**:
  - **SPA Navigation & Video Startup**:
    - `spa-watch-home`: **12.30x** `navFinishMs` (`1599 -> 130 ms`), **8.90x** `clickToFeedVisibleMs` (`1683 -> 189 ms`), **5.64x** fewer jank ms (`536 -> 95 ms`).
    - `spa-home-watch`: **6.55x** `navFinishMs` (`950 -> 145 ms`; **9.70x** `clickToVideoReadyMs` vs `no-ext`: `2755 -> 284 ms`).
    - `spa-watch-watch`: **4.50x–5.30x** `navFinishMs` (`557 -> 105 ms`), **1.97x–2.93x** `clickToUiMs`, **-43%** DOM nodes.
    - Key mechanisms: O(1) lazy `ytInitialData` Home snapshot, `wtScheduleIdlePreparse` (`rIC(1200)` + on-demand resolve), `loadeddata`+`playing` dedup, zero-rIC SPA sidebar prewarm, 2026 Wiz `.ytLockupViewModel` selectors + `pointerdown` optimistic UI, live `googlevideo.com/generate_204` warmup, and `core-deferred.js` at `document_end` with hero-image-gated feed/player prewarm.
  - **Cold/Warm Boot & Gecko UI Responsiveness**:
    - `ui-responsiveness`: **6.00x** `uiToggleMs` (`132 -> 22 ms`), **2.56x** Theater `layoutToggleMs` (`164 -> 64 ms`), **-28%** DOM nodes.
    - `warm-home` **1.81x** DCL, `cold-home` **1.41x** DCL, `warm-watch` **1.37x** FCP, `cold-watch` **1.22x** less jank / **-21%** DOM nodes.
    - Key mechanisms: `watch-ui.js` + split `watch-comments.js` promoted to `CORE_BOOT_FILES` (`document_start`) with sync pre-upgrade `ce.define` hook, `watchMetadata` (`above-the-fold`) priority-4 stamper promotion, capture-phase `yt-action` 4-item rAF comments continuation slicing with active-scroll deferral, `live-chat.css` isolation, 32-rule `urlFilter` DNR, O(1) `getElementsByTagName('*')`, and `dom-write-dedup` player resize bypass.
  - **Firefox E2E Bench Harness**: Added modular `tests/e2e/firefox-perf-bench.mjs` + `tests/e2e/firefox-bench-driver.mjs` (both `< 550` lines) supporting interleaved A/B and `no-ext` vs `ext` runs.

## Current state
- **Lint**: `0 errors, 0 warnings` (`150` JS/MJS, `4` JSON; all modified/new files `< 800` lines).
- **Build**: `core.js` `145.5 KB`, `core-deferred.js` `255.7 KB`, `content.css` `17.8 KB`, `yt-hyperopt-firefox.xpi` `166.4 KB`, `yt-hyperopt-chromium.zip` `166.3 KB`.
- **Unit tests**: `547/547 passing` (`node --test tests/*.test.mjs`).
- **E2E (`chromium-logs.mjs`)**: `PASS` (SW=0, popup=0, telemetry=0).

## Next
- Reload `dist/yt-hyperopt-firefox.xpi` / `dist/yt-hyperopt-chromium.zip` in Firefox/Brave/Helium and inspect live telemetry (`node scripts/read-telemetry.mjs`).
