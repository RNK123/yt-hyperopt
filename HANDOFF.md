# HANDOFF — yt-hyperopt

## Done
- **Predictive Browse / Home Acceleration (`predictiveWatchUi` + `warpBrowsePrefetch`)**:
  - **Explicit-click recent cache reuse** (`browse-search-handler.js`, `interactions.js`): `FEwhat_to_watch` (150 s) & `FEsubscriptions` (75 s) hit `hiC` on forward clicks; self-refresh on `/` & `/feed/subscriptions` clears cache and fetches fresh; `FEhistory`/`VLLL` excluded; opaque `Request` continuations never cloned without `freshNavB`.
  - **Stabilized hover `/browse` + calm `/watch` Home warm-up** (`src/core/watch-turbo/predictive-browse.js`): 135 ms hover dwell (logo, guide, channels, `yt-tab-shape`, `yt-chip-cloud-chip-renderer`, 250 ms scroll/nav cooldown, max 1 in-flight `priority: 'low'`) + calm `/watch` background `FEwhat_to_watch` warm-up (2.5 s settle, `actPf === 0`, 4 min cooldown).
  - **Zero-waste SPA Browse/Search hero thumbnail preload** (`cold-preload.js`, `page-load-accelerator.js`): wired on `yt-page-data-fetched` with `WeakSet` dedup.
  - **Live A/B (`bench-run`)**: `0` `/browse` on click for cached/warmed/hovered Home & channel navs (`56–82 ms` explicit Home cache paint vs `120–135 ms` baseline; `120–124 ms` cold `/watch` warmed Home vs `182–199 ms`/`1136 ms` cold conn; `0` PageErrors).
- **Predictive Watch UI & Sub-100ms Watch Render (`57115ef`)**: hover/Top-2 `/next`-only prefetch (`predictive-next.js`), `< 16 ms` optimistic title/channel (`optimistic-ui.js`), `watch-ui.js` priority-2 unblock (`82–88 ms` warm paint).
- **Earlier milestones (`1aec578`..`f76ff67`)**: Phase 1–3 perf sweeps, split-watch `/next` priority fix, O(1) comments continuation prefetch, Shorts fullscreen.

## Current state
- **Lint (`node scripts/lint.mjs`)**: 0 errors, 0 warnings (118 JS/MJS, 4 JSON).
- **Build (`bg-build node scripts/build.mjs`)**: `dist/*/core.js` **307.6 KB**; `dist/yt-hyperopt-firefox.xpi` **131.9 KB**; `dist/yt-hyperopt-chromium.zip` **131.8 KB**.
- **Unit tests (`bg-build node --test tests/*.test.mjs`)**: **363/363 passing**, 0 failed.
- **E2E (`bg-build node tests/e2e/chromium-logs.mjs`)**: **PASSED** (0 SW/popup/telemetry errors).

## Next
- Reinstall/reload `dist/yt-hyperopt-firefox.xpi` (or `dist/chromium-extension/`) in browser and verify live Home/Subs/Channel & Watch switching telemetry (`node scripts/read-telemetry.mjs`).
