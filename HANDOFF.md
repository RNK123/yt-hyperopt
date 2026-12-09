# HANDOFF — yt-hyperopt

## Done
- **Drastic zero-compromise RAM, CPU & GPU reduction across CSS, `ytcfg`, Polymer, `memory-reclaimer`, `watch-turbo`, `media-optimizer`, `live-chat`, `background`, and `player-shield`**:
  - **GPU / Compositor (`extension/content.css`, `extension/live-chat.js`)**: Eliminated 2026 `ytSpecTouchFeedbackShape*` / `yt-interaction .fill/.stroke` `will-change` layer explosion (Watch `837 -> 16`, Search `202 -> 2`, Shorts `182 -> 2`); removed `contribYtLightShapeStaticWashLight` & `player-container-background-image` blur filters (`filterTotal` Watch `45 -> 23`, Shorts `75 -> 25`); switched FlashBang Defender thumbnails to GPU-cheap `opacity` over `#000` at 100% contrast; paused animations and hid offscreen `#below`/`#secondary`/`#item-scroller` on hidden tabs.
  - **YouTube `ytcfg` & Telemetry (`src/core/ytcfg-patcher.js`, `src/core/telemetry-silencer.js`)**: Disabled 2026 `csi_on_gel`, `networkless_logging`, `web_tracing_max_spans_per_trace`, `html5_transfer_processing_logs_interval`, `html5_allow_software_decoded_sdr_av1_for_live`, and background prefetch/hover tracking; added `get_midroll_info` & `ad_status` to `telemetry-silencer.js`.
  - **RAM & Image Decoding (`src/core/polymer-optimizer.js`, `src/core/memory-reclaimer.js`, `src/core/watch-turbo/*`, `extension/background.js`, `src/core/media-optimizer.js`)**: Hooked `render()` on `yt-image`/`yt-thumbnail-view-model`/`yt-img-shadow` for `decoding="async"`; decoupled hidden-page DOM pruning from `offloadOffscreenImages`, pruned multi-grid `YTD-BROWSE`/`YTD-CHANNEL-PAGE` (6 `richGridRow`s), added `ytd-video-preview` hover-end observer, released stale `ytInitialPlayerResponse`/`ytInitialData` & `performance` resource entries on SPA nav, and cut hidden-tab offload delay to 5s; zero-copy `subarray()` in `split-watch.js`, tightened `watch-turbo` cache caps (`gwC` 6 MiB/6, `shC` 6, `nextC` 4, `brC` 3, `srC` 2, hidden purge 15s), `localStorage` `ytho:hw_av1_v2` cache, and `tabs.onRemoved` cleanup.
  - **CPU Hot-Paths (`src/core/bootstrap.js`, `src/core/telemetry-collector.js`, `src/core/player-shield/dom-recovery.js`, `src/core/dom-write-dedup.js`, `src/core/timer-scheduler.js`)**: Preferred live `getElementsByTagName('*')`, narrowed `ytd-popup-container` `MutationObserver`, tightened `ResizeObserver` loop threshold (`20 -> 12`), and added early-return in `rebalanceIntervals`.

## Current state
- **Lint (`node scripts/lint.mjs`)**: 0 errors, 0 warnings.
- **Build (`bg-build node scripts/build.mjs`)**: `dist/yt-hyperopt-firefox.xpi` & `dist/yt-hyperopt-chromium.zip` rebuilt cleanly.
- **Unit tests (`bg-build node --test tests/*.test.mjs`)**: 287/287 passing (including `tests/resource-hyperopt.test.mjs`).
- **E2E (`bg-build node tests/e2e/chromium-logs.mjs`)**: PASSED (0 SW/popup/telemetry errors).
- **Pre-existing unstaged files**: `src/core/flashbang-defender.js` and `tests/flashbang-defender.test.mjs` left untouched.

## Next
- Reload/reinstall `dist/yt-hyperopt-firefox.xpi` or `dist/chromium-extension/` in the browser.
