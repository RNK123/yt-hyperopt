# HANDOFF — yt-hyperopt

## Done
- **2x+ Site Performance Swarm Sweep (Two-Phase Boot, Cold `/watch`, SPA Watch-Turbo, INP/Fullscreen)**:
  - **Two-phase MV3 boot split**: `core.js` `329→141.7 KB` (`-56.9%` at `document_start`) + `core-deferred.js` `202.0 KB` (`document_idle`) with auto-generated 58-symbol bridge; `idle-scheduler.js` kept in boot for cold `/watch` `ytd-watch-flexy` speed.
  - **Global hook & leak elimination**: removed global `JSON.stringify` (`-10.5 ms`), `Node/Element.prototype` DOM insertion & `Document.createElement` (`iframe-guard.js`), and `customElements.define` leak (`polymer-optimizer.js`).
  - **Cold `/watch`**: deferred `onWatchCommentsHint` & sidebar `/next`, added LCP poster `fetchpriority="high"` preload, capped cold sidebar to 8, added `feedNudgeRenderer` strip → LCP `1296→772 ms` (`1.68x`, `-100 ms` vs `no-ext`), `core.js` CPU `53.3→31.45 ms` (`1.69x`), `cold-home`/`cold-watch` `coreCpuMs` `1.75–1.76x` faster.
  - **SPA Watch-Turbo & Media**: Top-2→Top-1 sidebar `/next`, playlist `keepKey` fix, `freshNav` fast-path with full `playbackContext`, `queueMicrotask` chunk delivery, `warmKnownGv()`, `media-optimizer` 30s/forward-buffer/5s post-seek cooldown, `spa-heap-guard` healthy-DOM reset guard → SPA Watch→Watch vs `no-ext`: `navFinishMs 1275→799 ms` (`1.60x`), `longTasksMs 364→205 ms` (`1.78x`), DOM `-25%`.
  - **Runtime INP/DOM/Fullscreen**: active-page offscreen DOM pruning + Watch→Watch nav-start pruning + hoisted idle IO image offloads (`memory_reclaimer` `3.25→2.64 ms`), leaf-only `:hover` `content-visibility`, `html[data-ytho-fs-trans="1"]` + player-only `ResizeObserver` bypass, comments `initialCount=6`, media-route pointerdown guard → Firefox fullscreen exit stall `259→76 ms` (`3.41x` vs `no-ext`), TBT `109→26 ms` (`4.19x`; zero-fade `6.68x` vs `no-ext`, `2.18–2.31x` vs baseline).
  - **New E2E harness**: `tests/e2e/site-perf-bench.mjs`.
- **Fast Firefox fullscreen + on-demand panels (`aa6685b`..`6de1254`)**: `fastFullscreen: true` default + `src/core/fullscreen-panels.js` in-player overlay; Firefox enter rAFmax `184→59 ms`, exit `199→57 ms`, exit TBT `251→2 ms`.
- **Earlier milestones (`1598e97`..`d859e1e`)**: 2x microbench sweep (`8c80fa7→882b6b2`), cold `/watch` ytcfg/preloads (`d859e1e`), fullscreen `[fullscreen]` fix (`0fec56e..2a6d572`), uBlock-grade sweep & Watch UI `< 100 ms`.

## Current state
- **Lint**: 0 errors, 0 warnings (`135` JS/MJS, `4` JSON).
- **Build**: `dist/*/core.js` **141.7 KB**, `dist/*/core-deferred.js` **202.0 KB**, `.xpi` **148.4 KB**, `.zip` **148.3 KB**.
- **Unit tests**: **482/482 passing**.
- **E2E (`bg-build node tests/e2e/chromium-logs.mjs`)**: **PASS** (SW=0, popup=0, telemetry=0).

## Next
- Reload `dist/yt-hyperopt-firefox.xpi` / `dist/yt-hyperopt-chromium.zip` in Firefox/Brave/Helium and verify live telemetry improvements (`node scripts/read-telemetry.mjs`).
