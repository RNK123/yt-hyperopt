# HANDOFF — yt-hyperopt

## Done
- **Zero-compromise performance sweep — Phase 1 (`1aec578`..`0db36a7`) + Phase 2 (`9be9000`..`b4f792a`)**:
  - Scope-aware 1-char local/param minifier, lazy popup Advanced tab DOM (-72.9% sync nodes), `content.css` `exclude_matches`, Gecko `nsContentList` removal, debounced `telemetry-store`, 200ms wheel memoization, single-pass `dom-recovery` MO, single-buffer split-watch framing, SIMD `Uint8Array.indexOf` byte scanner, raw `Uint8Array` Shorts prefetch, deferred `document_start` hooks.
- **Phase 3 root-cause bottleneck sweep (`095258b`..`0b57c34`)**:
  - **Network, streaming & SW (`c68a2e1`)**: Warm `rt.homeRec` no longer stalls `/browse` continuations on opaque `Request.clone().arrayBuffer()` + `JSON.parse` (**25.1× warm / 15.2× cold**); narrowed `history-cache` `res.clone()` to high-value back-button routes and skipped duplicate `FEwhat_to_watch` clone; length-indexed `recentPatchedJsons` + 128 KB skip + internal `ctx.nativeTextEncode` bypass (**1.22× warm non-player, 2.85× cold 256 KB**); 45s `captureHeaders` throttle for logged-out sessions; byte-level `prefetchGetWatch` fallback; debounced `background.js` `persistTabActivity` (1500ms + `onSuspend` flush).
  - **Runtime DOM, CSS & Live Chat (`095258b`, `0243bc6`)**: Removed sync `querySelectorAll('*')` in `spa-heap-guard` click (**66.2× warm / 3.6× cold**) and `telemetry-collector` flush/`visibilitychange`/`pagehide`; 20s + height-change gate on `memory-reclaimer` scroll `scanImages` and deferred `visibilitychange` `purgeNow()`; deduplicated/split hot rightmost-key CSS `:is(...)` rules in `content.css`; batched `live-chat` img hints via `requestIdleCallback` (**6.93× warm / 2.22× cold** on 100-msg burst).
  - **Startup, `ytcfg` & Popup (`c270413`, `0b57c34`)**: Cached DOM count in `bootstrap.js` `api.getStats()`; skipped redundant full-doc `querySelector` in `warmups.js` `isAssetAlreadyLoaded` during `ytcfg.set`; removed `cold-preload` head MO indirection & disconnected head MO on `doc.body`; cached/lazy `sessionStorage` in `font-defer.js`; optimistic popup hydration in `src/popup/lifecycle.js` guarded against in-flight toggle races.
  - All modified `src/`, `extension/`, `scripts/` files `< 800` lines (max: `background.js` 796L, `js-minifier.mjs` 793L, `shorts-turbo.js` 792L, `memory-reclaimer.js` 784L).

## Current state
- **Lint (`node scripts/lint.mjs`)**: 0 errors, 0 warnings (112 JS/MJS, 4 JSON).
- **Build (`bg-build node scripts/build.mjs`)**: `dist/*/core.js` **273.8 KiB** (`280,331 B`); `dist/yt-hyperopt-firefox.xpi` **122.4 KiB**; `dist/yt-hyperopt-chromium.zip` **122.3 KiB**.
- **Unit tests (`bg-build node --test tests/*.test.mjs`)**: **345/345 passing**, 0 failed (18 new Phase 3 regression tests).
- **E2E (`bg-build node tests/e2e/chromium-logs.mjs`)**: **PASSED** (0 SW/popup/telemetry errors).

## Next
- Reload/reinstall `dist/yt-hyperopt-firefox.xpi` (or `dist/chromium-extension/`) and verify live `coldFcpP50`, `coldLoadP50`, `spaFinishP95`, `watchPlayP50`, and `peakDOM` via `node scripts/read-telemetry.mjs`.
