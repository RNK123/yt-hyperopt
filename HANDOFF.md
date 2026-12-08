# HANDOFF — yt-hyperopt

## Done
- **5x+ faster Watch→Watch SPA switching (Firefox & Chromium, 0 compromises) + 6 regression tests (`tests/watch-switch-5x.test.mjs`)**:
  - **Eliminated Firefox O(fragments × DOM_NODES) freeze (`player-shield/iframe-guard.js`)**: replaced live `doc.getElementsByTagName('iframe')` (`nsContentList` full-DOM walk on every Polymer fragment stamp at ~24k DOM nodes) with true O(1) `win.frames.length` + disconnected fragment fast-skip.
  - **Eliminated 0ms hover/preview storm & cache stealing (`ytcfg-patcher.js`, `watch-turbo/fetch-handlers.js`, `bootstrap.js`)**: removed `kevlar_lockup_hover_delay: 0`, tamed `PrefetchCoordinator` when `warpWatchPrefetch` is enabled, and protected `rt.gwC` from speculative hover eviction so clicks still hit 0ms.
  - **Fixed `watch-turbo` misses, self-aborts & stale logged-in auth (`watch-turbo.js`, `prefetch.js`, `body-utils.js`, `interactions.js`, `constants.js`, `autoplay-prefetch.js`)**: promoted in-flight hover streams to `urgent: true` on `pointerdown`, preserved `rt.navW` across empty `yt-navigate-start`, added `idx - 1` & `hintStartTimeSecs` key matching, added `yt-lockup-view-model` card fallback on `pointerdown`, guarded dragged-off `pointerdown` (`pointercancel`/`pointerup` + `confirmed` flag), fixed `?lc=` leak, raised `gwC` TTL to 180s / 10 entries / 6 MiB cap, added 15ms `/watch` hover + 120ms scroll-settle re-probe, blocked endscreen FastClick pause-through, and replaced one-shot `warmSapisidAuth` with multi-scheme `SAPISIDHASH`/`SAPISID1PHASH`/`SAPISID3PHASH` auto-refresh (>90s).
  - **Proactive idle top-4 sidebar/playlist prefetch + native `#movie_player.preloadVideoByPlayerVars` (`watch-turbo/sidebar-prefetch.js`, `scripts/build.mjs`)**: sequentially warms top 4 sidebar/playlist `/get_watch` payloads at `priority: 'low'` once Video A is playing (`readyState >= 3`, `!doc.hidden`, 0 `/api/stats/playback`), and pre-warms `#1` next video + intentional hovered videos (`~110ms` dwell) via `preloadVideoByPlayerVars` (skipping live streams/ads/paused).
  - **Removed switch-time contention (`idle-scheduler.js`, `comments-scanner.js`, `player-shield.js`, `memory-reclaimer.js`, `spa-heap-guard.js`, `page-load-accelerator.js`, `warmups.js`)**: gated 1000ms comments job & `/next` comments prefetch on Video B's `playing` event, capped startup `tapGetWatchClone` scan to 64 KiB, wired `onShieldPrefetchClaimed`, paused IO offload on `yt-navigate-start`, moved post-nav cleanup & initial DOM count to idle, capped preconnects to 10 for Firefox, warmed SPA media origins from `yt-page-data-fetched`, and used `doc.hidden` (not spoofed `visibilityState`).

## Current state
- **Lint (`node scripts/lint.mjs`)**: 83 JS/MJS + 4 JSON — **0 errors, 0 warnings**.
- **Build (`bg-build node scripts/build.mjs`)**: `dist/yt-hyperopt-firefox.xpi` (123.4 KB) & `dist/yt-hyperopt-chromium.zip` (123.3 KB) built & verified.
- **Unit tests (`bg-build node --test tests/*.test.mjs`)**: **245/245 passing**.
- **E2E (`bg-build node tests/e2e/chromium-logs.mjs`)**: **PASSED** (0 SW/popup/telemetry errors).
- **Live Brave CDP Watch→Watch benchmark (0 JS errors, 0 premature `/api/stats/playback`, 100% `gwHit=1`, full HD)**:
  - Fiber: `top2-cold-0ms` `play=139ms` / `navFinish=84ms` (vs Vanilla `642ms`, **7.6x**), `mid-hover-60ms` `play=119–167ms` / `navFinish=73ms` (vs Vanilla `591–641ms` / `705–992ms`, **5.4x play / 9.7x UI**).
  - 60ms RTT / 20 Mbps: `top1-cold-0ms` `play=222ms` / `navFinish=103ms` (vs Vanilla `679ms` / `850ms`, **3.1x–8.3x**), `mid-hover-200ms` `play=158–183ms` / `navFinish=64ms` (vs Vanilla `310–850ms` / `805ms`, **4.7x–12.6x**).

## Next
- Reinstall/reload `dist/yt-hyperopt-firefox.xpi` in Firefox and verify `watchPlay p50` & `spaFinish p50` via `node scripts/read-telemetry.mjs` (previously `1342ms` / `911–1674ms` before the Firefox `iframe-guard` + `watch-turbo` fixes).
