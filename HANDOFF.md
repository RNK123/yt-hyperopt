# HANDOFF — yt-hyperopt

## Done
- **Firefox 161 Cold-Start ("À Froid") Waves 1–3 (`ffc21c9`, `559/559` unit tests, `0` lint warnings)**:
  - **Cold Watch & Cold UI** (`no-ext` vs `ext`, 3-round medians): `cold-watch` **2.08x** `postDclToUiMs` (`1872 -> 899 ms`), `-481 ms` `watchUiVisibleMs`, `-26%` jank, `-22%` DOM nodes; `cold-ui` **5.14x** `coldUiToggleMs` (`144 -> 28 ms`, **4.93x** vs `baseline`), **2.40x** `coldLayoutToggleMs` (`204 -> 85 ms`), `-38%` DOM nodes.
  - **Cold/Warm Home & Warm Watch**: `cold-home` **3.70x** `postDclToFirstCardMs` (`1058 -> 286 ms`), **3.62x** `postDclToHydratedMs` (`1398 -> 386 ms`), `-407 ms` LCP, lossless `31/31` cards; `warm-home` **3.56x** `postDclToHydratedMs`; `warm-watch` **3.96x** `postDclToVideoMs` (`2901 -> 732 ms`) & **2.24x** `postDclToUiMs` vs `baseline`.
  - Key mechanisms: pre-DCL `win.yt.scheduler.instance` setter trap + 96-job prio-1..3 micro-flush, PolySi inherited `polymerController`/`inst` accessor trap (`watch-ui.js`), 2026 `ytd-watch-metadata` stamper promotion, hero-paint-gated `cold-feed.js` 8-card slice + lossless `push('data.contents', ...)` rAF pump, scroll-quiet Phase B deferral (`bootstrap-deferred.js`), pre-DCL `/generate_204` deferral + normal-priority `base.js` preload (`warmups.js`), poster dedup (`cold-preload.js`), and `font-defer.js` observer skip.
- **Firefox 161 SPA & UI Acceleration Sweep (Waves 1–8)**:
  - `spa-watch-home` **12.30x–13.7x** `navFinishMs` / **8.34x–8.90x** `clickToFeedVisibleMs`; `spa-home-watch` **6.55x** `navFinishMs` (**9.70x** `clickToVideoReadyMs` vs `no-ext`); `spa-watch-watch` **4.50x–5.30x** `navFinishMs`; `ui-responsiveness` **6.00x** `uiToggleMs`.
  - Modular Firefox E2E bench harness (`tests/e2e/firefox-perf-bench.mjs`, `tests/e2e/firefox-bench-driver.mjs`) with `cold-ui` + post-DCL cold metrics.

## Current state
- **Lint**: `0 error(s), 0 warning(s)` (`149` JS/MJS, `4` JSON; all modified/new source files `< 800` lines).
- **Build**: `core.js` `153.6 KB`, `core-deferred.js` `256.7 KB`, `content.css` `17.8 KB`, `yt-hyperopt-firefox.xpi` `168.6 KB`, `yt-hyperopt-chromium.zip` `168.5 KB`.
- **Unit tests**: `559/559` passing (`node --test tests/*.test.mjs`).
- **E2E (`chromium-logs.mjs`)**: `PASSED` (SW=0, popup=0, telemetry=0).

## Next
- Reload `dist/yt-hyperopt-firefox.xpi` / `dist/yt-hyperopt-chromium.zip` in Firefox/Brave/Helium and inspect live telemetry (`node scripts/read-telemetry.mjs`).
