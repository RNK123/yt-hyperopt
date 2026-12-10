# HANDOFF — yt-hyperopt

## Done
- **Zero-Compromise Site Performance Acceleration Sweep (Phases 1–4, 494/494 tests, 0 lint warnings)**:
  - **Boot CPU & Cold Load (`core.js` `141.7→118.2 KB`, `-16.6%`; `cold-watch` `coreCpuMs` `28.62→19.02 ms`, `1.50x`)**:
    - Deferred `watch-ui.js`, `fullscreen.js` (new), `iframe-guard.js`, `raw-json.js` (new), and `deferred-warmups.js` (new) to `CORE_DEFERRED_FILES` with staged Phase A/B `bootstrap-deferred.js`; compacted `ytcfg-patcher/flags.js` (`-1.85 KB`, 512/512 combos identical).
    - Eliminated `customElements.define` boot wrap (`whenDefined` fast-path), `ResizeObserver` non-FS ancestor walks, `idle-scheduler` cold `addJob` overhead, chained `ytInitialPlayerResponse` trap, redundant `bridge.js` cold config IPC (`data-ytho-cfg` FNV-1a digest), sync `font-defer` `sessionStorage` I/O, and hot `callFetch`/`telemetry-silencer`/`hyperShieldParse` overhead; fused `ytInitialData` watchNext trim+extract; added `fonts.gstatic.com` `document_start` preconnect & DNR rule 29 (`||play.google.com/log`).
    - Fixed cold `/watch` extra `/next` calls (`1–2→0`, `-100%`) → `cold-home` DCL `1054→503 ms` (`2.10x`), heap `-22%`; `cold-watch` DCL `1480→1220 ms` (`1.21x`), FCP `1076→812 ms` (`1.33x`), `flexyMs` `-202 ms`, `playMs` `-294 ms` (`1.22x`).
  - **SPA Watch-Turbo, Media & Stability**:
    - Replaced `setTimeout(0)` in `splitWatchBuildStreamResponse` with `queueMicrotask`; enabled desktop hover `/next`+`/player` warming before `rt.isStream()` with `ytcfg` fallback context, `#inline-preview-player` hover preservation, `80 ms` post-update cooldown, `click`-capture split-watch fallback, and `pointerdown`/`pointerup`/`popstate` `rt.navW` preservation; deferred `prefetchWatchComments` & sidebar prefetch (`1500/3500 ms` + idle); expanded `history-cache` (`UC*`/`VL*`, cap 6) & `shorts-turbo` (`count=2`, `30→60→120 ms` backoff).
    - Conservative `media-optimizer` (20s hidden debounce, `readyState>=4`, `>=25s` forward, `>=60s` freed, removed future-range deletion), `spa-heap-guard` reclaim-before-reset (`0.85` healthy ratio, wired `onBeforeReset`), `sponsorblock` `renderMarkers` memoization → `spa-watch-watch` `longTasksMs` `422→274 ms` (`1.54x`), DOM `-19%`, heap `-13%`.
  - **Native Fullscreen, Scroll & INP (100% native YouTube UI, Chromium + Firefox parity)**:
    - Removed `html[data-ytho-fs-trans]` full-doc restyle (`fsChangeMs` `60→11–12 ms`, `5.0x`), fixed `HyperResizeObserver` `fsEl.contains` page-container bug, cut polish window `250→32 ms`, scoped pure-CSS fullscreen `#below`/`#secondary` insulation + `#below`-only exit insulation, single-pass exit resize nudge + bounded `idle-scheduler` exit promotion → Firefox FS EXIT `size` `406→155 ms` (`2.62x` / `2.79x` vs `no-ext`), `postFs` `384→143 ms` (`2.69x` / `2.94x` vs `no-ext`), ENTER `tbt` `77→40 ms` (`1.93x` / `3.13x` vs `no-ext`), Watch DOM `9468→4749` (`-50%`).
    - Patched actual Kevlar Polymer controller prototypes (`el.inst`/`polymerController`) for `numberOfGhostCommentsChanged` (`<=3`) and rAF-batched `ytd-expander.calculateCanCollapse`, removed `:focus-within` / restricted `:hover` to 4 feed cards, deferred `pruneStaleWatchOnNavStart`, fixed `ytd-rich-grid-row` `isRow` pruning + 100ms post-nav hidden-page prune + Shorts reel pruning → `scroll-inp` `inpP95Ms` `344→16 ms` (`21.5x`), `rafMaxMs` `366.6→116.6 ms` (`3.14x`), `rafP95Ms` `116.7→50.1 ms` (`2.33x`; `16.8 ms` 60 FPS in P3), `peakDomNodes` `-22%`.
- **Previous milestones (`e8ea304`, `aa6685b`..`6de1254`, `1598e97`..`d859e1e`)**: two-phase MV3 split, fullscreen `[fullscreen]` fix, telemetry LCP/INP/seek/rebuffer tracking.

## Current state
- **Lint**: 0 errors, 0 warnings (`138` JS/MJS, `4` JSON).
- **Build**: `dist/{firefox,chromium}-extension/core.js` **118.2 KB**, `core-deferred.js` **244.4 KB**, `.xpi` **154.8 KB**, `.zip` **154.7 KB**.
- **Unit tests**: **494/494 passing** (`node --test tests/*.test.mjs`).
- **E2E (`bg-build node tests/e2e/chromium-logs.mjs`)**: **PASS** (SW=0, popup=0, telemetry=0).

## Next
- Reload `dist/yt-hyperopt-firefox.xpi` / `dist/yt-hyperopt-chromium.zip` in Firefox/Brave/Helium and inspect live telemetry improvements (`node scripts/read-telemetry.mjs`).
