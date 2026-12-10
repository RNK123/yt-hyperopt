# HANDOFF — yt-hyperopt

## Done
- **Fast Firefox fullscreen + on-demand panels (`aa6685b`..`6de1254`)**: root cause of slow fullscreen = `e3de27b` defaulting `fastFullscreen` off (YouTube `externalFullscreen` reparents `#movie_player` → ~180 ms Polymer/ShadyDOM freeze, unfixable by CSS). Now `fastFullscreen: true` by default (config v15 migration) + new `src/core/fullscreen-panels.js`: chapters/description panel and comments moved on demand into an in-player overlay (button in `.ytp-right-controls`, chapter-title click, wheel-down, `P`), restored after exit. Masthead opacity deferral + closed-overlay `refit` gating in `polymer-optimizer`. Firefox 161 (N=5): enter rAFmax 184→59 ms, exit 199→57 ms, exit TBT 251→2 ms. Bench: `bench-run node tests/e2e/fullscreen-timing.mjs`.
- **Cold new-tab `/watch` speed (`d859e1e`)**: ytcfg no longer forces eager Polymer UI (`watch_stop_scheduler_on_player_response`, `defer_menus/overlays`, `wil_icon_render_when_idle`); cold `/watch` skips sidebar image preloads, defers comments prefetch to `canplay` (`priority:'low'`), SponsorBlock to DOM-ready+idle, 3 of 4 preconnects to DCL; fonts-warm flag in `localStorage` (24h); player-shield stall reload only after load+visible (5000 ms); O(1) fast-exits in iframe-guard / JSON.stringify / TextEncoder wrappers. Measured with `node tests/e2e/cold-watch-timing.mjs [--ext-dir=…]` (5 Brave runs vs no-ext): DCL +126→−18 ms, video playing −705→−872 ms, LCP +428→+328 ms, long tasks +19→−120 ms.
- **Slow fullscreen enter/exit fix (`0fec56e`..`2a6d572`)**: removed `[fullscreen]` `content-visibility:auto` toggle on `#below/#secondary` (`content.css`); flashbang compositor nudge now 1 rAF, Gecko + active filter only (was 32ms+180ms timers on all engines); `memory-reclaimer` defers image restores until ~250ms after the transition; `dom-write-dedup` resize guard resets dampening on fullscreen flips. Tests in `tests/fullscreen-perf.test.mjs` (427/427). Residual speculative suspect: `content.css` `transition-duration:0s` on `#full-bleed-container`.
- **2x Performance Swarm Sweep (`8c80fa7` → `882b6b2`)**:
  - **DOM (`e96610f` + `8b1f195`, 3.50x microbench)**: Binary-search SponsorBlock segments (`2.96x` session), WeakSet `verifiedNonExcluded` + ancestor walk in `memory-reclaimer`, fast `dom-helpers` URL/time parsing, `dom-write-dedup`, `flashbang-defender` (`1.96x`), `polymer-optimizer`, `timer-scheduler`.
  - **Net (`f280547`)**: Single-pass SIMD JSON range splicer (`ptTrySpliceFeedAds`) eliminating duplicate `JSON.parse`/`stringify` on ~1 MB browse/search payloads (**4.84x** session, **-99.6% heap**), aligned SWAR `extractGooglevideoOriginsFromBytes`, faster `extractors` (`-62%` heap) & `trimAccountMenuObject`, `telemetry-silencer` (`1.40x`).
  - **Watch-Turbo (`420d1d7`, 1.42x paired microbench, `-33%` to `-100%` heap)**: Zero-alloc `wt2ReadJsonStr`/`wt2ReadJsonBool` scalar readers with duplicate/escape fallback, inline `wt2FastApiEndpoint`, batched `flushMicroJobs` + connected video cache in `idle-scheduler`, `ytcfg.data_` + 5-tuple `authKey` reuse in `auth-context`, `wt2FastPlainWatchTarget` + `BROWSE_STATIC_MAP` hover fast paths.
  - **Startup (`591f981` + `b7f1cf0`)**: Lazy `SHARED_TELEMETRY_FLAGS`, cached top-level `ytcfg-patcher` plan (`-66.6%` heap under GC), lazy `boot2GetKeySets` in `bootstrap.js`, sparse `saveConfig`, `js-minifier` charCode/token polish (`build.mjs` **2.19x** faster).
  - **Benchmarks (`bench/{dom,net,turbo,startup,session}.bench.mjs`)**: Run via `bench-run node bench/<name>.bench.mjs`. Verified 7-pair interleaved clean-worktree session bench (`8c80fa7` vs `882b6b2`): **2.40x** total session CPU speedup excluding `memory_reclaimer` (`27.772 → 11.557 ms`, all 10/10 categories faster; `6.07x` raw including `memory_reclaimer`, whose `18.3x` reflects JS fake-DOM `closest()`).
- **Earlier milestones (`1598e97`..`83c92a4`)**: uBlock-grade full-stack sweep, `about:blank` WebPO/auto-translate captions fix, predictive browse/Home cache reuse & Watch UI `< 100ms` render.

## Current state
- **Branch**: `main` at `d859e1e` (+ this `HANDOFF.md` commit).
- **Lint**: 0 errors, 0 warnings (126 JS/MJS, 4 JSON).
- **Build**: `dist/*/core.js` **317.9 KB**, `.xpi` **138.2 KB**, `.zip` **138.1 KB**.
- **Unit tests**: **442/442 passing**.
- **E2E (`bg-build node tests/e2e/chromium-logs.mjs`)**: **PASS** (SW=0, popup=0, telemetry=0).

## Next
- Cold `/watch` residual gap: LCP still +328 ms and `ytd-watch-flexy` +176 ms vs no-ext; bisect showed watch-turbo (−522 ms flexy) and ytcfg-patcher as next targets; `core.js` parse ≈41 ms even when disabled.
- Reload `dist/yt-hyperopt-firefox.xpi` / `dist/yt-hyperopt-chromium.zip` in Firefox/Brave/Helium and verify live CPU/RAM telemetry (`node scripts/read-telemetry.mjs`).

