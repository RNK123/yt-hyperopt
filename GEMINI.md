# yt-hyperopt — Project Guide

MV3 Firefox & Chromium (Brave, Helium) YouTube optimizer: CPU, RAM, page-load acceleration, SponsorBlock, and Flash Bang Defender.

## Commands (`npm` is not installed; invoke `node` directly, wrap heavy runs with `bg-build`)
- Build: `bg-build node scripts/build.mjs`
- Lint: `node scripts/lint.mjs` (syntax, JSON, relative imports, MV3-unsafe/bug patterns)
- Full test suite: `bg-build node --test tests/*.test.mjs`
- E2E Chromium log/SW/telemetry check: `bg-build node tests/e2e/chromium-logs.mjs`
- E2E multi-scenario site perf bench (Chromium): `bench-run node tests/e2e/site-perf-bench.mjs`
- E2E multi-scenario site perf bench (Firefox): `bench-run node tests/e2e/firefox-perf-bench.mjs`
- Live browser telemetry (Firefox/Brave/Helium): `node scripts/read-telemetry.mjs [--browser=all|firefox|brave|helium] [--json]`
- Build + lint + test: `bg-build bash -c 'node scripts/lint.mjs && node scripts/build.mjs && node --test tests/*.test.mjs'`
- Targeted test: `node --test tests/<name>.test.mjs`

## Architecture & Module Layout
- `src/core/` (bundled into two-phase `dist/*/{core,core-deferred}.js` via `CORE_BOOT_FILES` / `CORE_DEFERRED_FILES` in `scripts/build.mjs`; no `export { }` blocks or circular imports):
  - `dom-helpers.js` + `dom-helpers/` (`primitives`, `events`, `deferred-utils`).
  - `ytcfg-patcher.js` + `ytcfg-patcher/` (`flags`).
  - `watch-turbo.js` + `watch-turbo/` (`constants`, `extractors`, `body-utils`, `auth-context`, `idle-scheduler`, `stream-scanner`, `history-cache`, `split-watch`, `shorts-turbo`, `predictive-browse`, `prefetch`, `predictive-next`, `optimistic-ui`, `browse-search-handler`, `fetch-handlers`, `interactions`).
  - `player-shield.js` + `player-shield/` (`payload`, `iframe-guard`, `dom-recovery`, `request-hooks`).
  - `page-load-accelerator.js` + `page-load-accelerator/` (`cold-preload`, `warmups`, `deferred-warmups`, `font-defer`, `menu-height`).
  - `payload-trimmer.js` + `payload-trimmer/` (`feed-ads`, `menus`, `raw-json`).
  - `polymer-optimizer.js` + `polymer-optimizer/` (`watch-comments`, `watch-ui`, `cold-feed`, `fullscreen`, `shorts-snap`).
  - Standalone modules: `sponsorblock.js`, `flashbang-defender.js`, `memory-reclaimer.js`, `telemetry-silencer.js`, `telemetry-collector.js`, `bootstrap.js`, `bootstrap-deferred.js`, `timer-scheduler.js`, `media-optimizer.js`, `config.js`, `spa-heap-guard.js`, `net-pipeline.js`, `dom-write-dedup.js`, `stats.js`.
- `src/popup/`: `files.mjs` manifest + JS (`schema`, `controls`, `render`, `lifecycle`) + `styles/` (`base.css`, `controls.css`, `advanced.css`) — bundled into `dist/*/popup.{js,css}`.
- `scripts/`: `build.mjs` + `build/` (`js-tokenizer`, `js-minifier`, `css-minifier`), `lint.mjs`, `read-telemetry.mjs`.
- `extension/`: `manifest.json`, `background.js`, `bridge.js`, `live-chat.js`, `telemetry-store.js`, `dnr-telemetry.json`, `content.css`, `popup.html`, `icons/`.
- `dist/`: generated build output — never edit directly.

## Working Rules
- `tests/` contains >500 KB of tests (`audit-2026-fixes.test.mjs`, `perf-optimizations.test.mjs`, `load-acceleration-v95.test.mjs`, etc.): never read them in full upfront; run `node --test` and inspect only relevant test sections.
- Keep `src/core/` entry re-exports via `export * from './<dir>/<pub>.js';` (unique top-level identifiers across all `CORE_FILES`; `scripts/build.mjs` strips ESM syntax into one IIFE).
- Preserve Chromium & Firefox MV3 parity and YouTube SPA / video / Shorts loading reliability.
