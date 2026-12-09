# HANDOFF — yt-hyperopt

## Done
- **Zero-compromise performance sweep — Phase 1 (`1aec578`..`0db36a7`) + Phase 2 (`9be9000`..`b4f792a`)**:
  - Scope-aware 1-char local/param minifier, lazy popup Advanced tab DOM (-72.9% sync nodes), `content.css` `exclude_matches`, Gecko `nsContentList` removal, debounced `telemetry-store`, 200ms wheel memoization, single-pass `dom-recovery` MO, single-buffer split-watch framing, SIMD `Uint8Array.indexOf` byte scanner, raw `Uint8Array` Shorts prefetch, deferred `document_start` hooks.
- **Phase 3 root-cause bottleneck sweep (`095258b`..`0b57c34`)**:
  - **Network, streaming & SW (`c68a2e1`)**: Warm `rt.homeRec` no longer stalls `/browse` continuations on opaque `Request.clone().arrayBuffer()` + `JSON.parse` (**25.1× warm / 15.2× cold**); narrowed `history-cache` `res.clone()` to high-value back-button routes and skipped duplicate `FEwhat_to_watch` clone; length-indexed `recentPatchedJsons` + 128 KB skip + internal `ctx.nativeTextEncode` bypass (**1.22× warm non-player, 2.85× cold 256 KB**); 45s `captureHeaders` throttle for logged-out sessions; byte-level `prefetchGetWatch` fallback; debounced `background.js` `persistTabActivity` (1500ms + `onSuspend` flush).
  - **Runtime DOM, CSS & Live Chat (`095258b`, `0243bc6`)**: Removed sync `querySelectorAll('*')` in `spa-heap-guard` click (**66.2× warm / 3.6× cold**) and `telemetry-collector` flush/`visibilitychange`/`pagehide`; 20s + height-change gate on `memory-reclaimer` scroll `scanImages` and deferred `visibilitychange` `purgeNow()`; deduplicated/split hot rightmost-key CSS `:is(...)` rules in `content.css`; batched `live-chat` img hints via `requestIdleCallback` (**6.93× warm / 2.22× cold** on 100-msg burst).
  - **Startup, `ytcfg` & Popup (`c270413`, `0b57c34`)**: Cached DOM count in `bootstrap.js` `api.getStats()`; skipped redundant full-doc `querySelector` in `warmups.js` `isAssetAlreadyLoaded` during `ytcfg.set`; removed `cold-preload` head MO indirection & disconnected head MO on `doc.body`; cached/lazy `sessionStorage` in `font-defer.js`; optimistic popup hydration in `src/popup/lifecycle.js` guarded against in-flight toggle races.
  - All modified `src/`, `extension/`, `scripts/` files `< 800` lines (max: `background.js` 796L, `js-minifier.mjs` 793L, `shorts-turbo.js` 792L, `memory-reclaimer.js` 784L).

- **Watch UI load acceleration**:
  - Fixed `startSplitWatchPrefetch` urgent `/next` priority (`low` → `auto`) and `synthesizeColdSplitWatch` dispatch order (`/player` before `/next`), eliminating Firefox `/next` starvation (-404 ms `/next`, -418 ms metadata, -453 ms sidebar on live split-watch).
  - Added O(1) comments continuation `/next` prefetch on cold `ytInitialData` and SPA `yt-page-data-fetched` (0 ms hit on opaque `/next`, skipped on `?lc=`, cleared on `yt-navigate-start`).
  - Added watch hero image preload (`auto` priority: channel avatar + top 4 sidebar thumbs), restored normal priority for above-the-fold sidebar thumbs (`idx < 6`) in `polymer-optimizer.js`, moved `#secondary` `content-visibility: auto` to `:nth-child(n+9)`, promoted `/watch` 1000 ms comments job to `(3, 180)` during video swap (guarded by player `setPriorityThreshold(4)`), and added `mweb_watch_stop_scheduler_on_player_response: false`.

- **Shorts fullscreen UX**:
  - Restored `.ytdShortsPlayerControlsFullscreenButtonShape` / `#fullscreen-button-shape` visibility above 100% browser zoom (`html[data-ytho-enabled="1"]` in `extension/content.css`, synced via `memory-reclaimer.js`), overriding YouTube's `@media (max-height: 723px), (max-width: 552px)` hide rule.
  - Added left double-click fullscreen toggle on Shorts video playback surface in `src/core/polymer-optimizer.js` (clicks active slide fullscreen button with Fullscreen API fallback; excludes interactive controls while permitting cow-layout `#player-container[role="button"]`).

## Current state
- **Lint (`node scripts/lint.mjs`)**: 0 errors, 0 warnings (113 JS/MJS, 4 JSON).
- **Build (`bg-build node scripts/build.mjs`)**: `dist/*/core.js` **280.0 KB**; `dist/yt-hyperopt-firefox.xpi` **124.1 KB**; `dist/yt-hyperopt-chromium.zip` **124.0 KB**.
- **Unit tests (`bg-build node --test tests/*.test.mjs`)**: **350/350 passing**, 0 failed.
- **E2E (`bg-build node tests/e2e/chromium-logs.mjs` + live Shorts >100% zoom CDP check)**: **PASSED** (0 SW/popup/telemetry errors; fullscreen button visible at 1280×680 and left dblclick enters/exits fullscreen).

## Next
- Reload/reinstall `dist/yt-hyperopt-firefox.xpi` (or `dist/chromium-extension/`) in Firefox and verify live watch UI responsiveness & telemetry via `node scripts/read-telemetry.mjs`.
