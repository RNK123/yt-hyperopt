# yt-hyperopt — Project Guide

MV3 Firefox & Chromium (Brave, Helium) YouTube optimizer: CPU, RAM, page-load acceleration, SponsorBlock, and Flash Bang Defender.

## Commands (`npm` is not installed; invoke `node` directly, wrap heavy runs with `bg-build`)
- Build: `bg-build node scripts/build.mjs`
- Full test suite: `bg-build node --test tests/*.test.mjs`
- Build + test: `bg-build bash -c 'node scripts/build.mjs && node --test tests/*.test.mjs'`
- Targeted test: `node --test tests/<name>.test.mjs`

## Architecture & Hot Paths
- `src/core/`:
  - Largest modules: `watch-turbo.js` (~129 KB), `player-shield.js` (~68 KB), `page-load-accelerator.js` (~47 KB), `payload-trimmer.js` (~34 KB).
  - Mid-size & utilities: `dom-helpers.js`, `ytcfg-patcher.js`, `sponsorblock.js`, `polymer-optimizer.js`, `flashbang-defender.js`, `memory-reclaimer.js`, `telemetry-silencer.js`, `bootstrap.js`, `timer-scheduler.js`, `media-optimizer.js`, `config.js`, `spa-heap-guard.js`, `net-pipeline.js`, `dom-write-dedup.js`, `stats.js`.
- `extension/`: `manifest.json`, `background.js`, `bridge.js`, `live-chat.js`, `dnr-telemetry.json`, `content.css`, `popup.{html,css,js}`.
- `dist/`: generated build output — never edit directly.

## Working Rules
- `tests/` contains >500 KB of tests (`audit-2026-fixes.test.mjs`, `perf-optimizations.test.mjs`, `load-acceleration-v95.test.mjs`, etc.): never read them in full upfront; run `node --test` and inspect only relevant test sections.
- Do not sequentially `read_file` all of `src/core/` into the main context; profile/grep first and delegate broad codebase audits to a `research` subagent, then read exact target code before editing.
- Preserve Chromium & Firefox MV3 parity and YouTube SPA / video / Shorts loading reliability.
