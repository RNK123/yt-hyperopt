# HANDOFF — yt-hyperopt

## Done
- **Fixed slow Live -> Home logo navigation and slow watch UI hydration (Firefox telemetry showed `spaNavToFinishMs` regressed from 51–229ms to 764–1511ms)**:
  - **Stale `SAPISIDHASH` live-stream double-RTT fix**: `canPrefetch(urgent)` previously allowed expired (>5–10m) `SAPISIDHASH` headers on `pointerdown` during long live streams, poisoning `rt.brF`/`rt.gwF` and blocking YouTube's real fetch until the stale request failed. `refreshSapisidAuth` now returns a Promise (~0.2ms WebCrypto SHA-1) awaited before firing urgent prefetches, and expired auth without refresh refuses prefetch instead of blocking YouTube (`src/core/watch-turbo.js`, `src/core/watch-turbo/prefetch.js`).
  - **Unthrottled YouTube's native `PrefetchCoordinator` & deduped `pointerdown`**: Removed the leftover 800ms/600ms hover throttle (`web_imp_prefetch_hover_delay_ms`, `web_imp_prefetch_pointer_intent_settle_delay_ms` -> `30`) in `src/core/ytcfg-patcher.js`, tracked native speculative `/get_watch` hits in `rt.ytSpecGw` to prevent duplicate `pointerdown` split-watch fetches, and aborted unclaimed `gwF` on `yt-navigate-finish`.
  - **Zero-copy streaming for `/browse` & Firefox `split-watch` `/next`**: Claimed in-flight `/browse` returns the raw streaming `Response` directly to `hist.tap` when `ctx.hasJsonParseHook` is true (eliminating 600KB `res.text()` + `JSON.parse`/`JSON.stringify`), `prefetchSearch`/`prefetchWatchNext` skip string re-serialization under `hasJsonParseHook`, and `splitWatchFetchNext` uses zero-copy `Uint8Array` framing + fresh auth headers on retry (`src/core/watch-turbo/prefetch.js`, `fetch-handlers.js`, `split-watch.js`).
  - **Live `/live/` route & DOM/hydration fixes**: Added `/live/` `graftUrl` rewrite and watch-route handling + Text-node `closestAnchor` (`prefetch.js`, `interactions.js`, `watch-turbo.js`); fixed `memory-reclaimer.js` passing the `yt-navigate-finish` Event object as `scanAfter=true`; bumped config v12 -> v13 restoring `warpHydrationBoost: true` (removes YouTube's 1000ms comments delay once video is ready, keeping `boostIdleCallbacks: false`).

## Current state
- **Lint (`node scripts/lint.mjs`)**: 0 errors, 0 warnings.
- **Build (`bg-build node scripts/build.mjs`)**: `dist/yt-hyperopt-firefox.xpi` & `dist/yt-hyperopt-chromium.zip` rebuilt cleanly.
- **Unit tests (`bg-build node --test tests/*.test.mjs`)**: 278/278 passing (including 5 new regression tests in `tests/live-home-and-ui-perf.test.mjs`).
- **E2E (`bg-build node tests/e2e/chromium-logs.mjs`)**: PASSED (0 SW/popup/telemetry errors).
- **Pre-existing unstaged files**: `src/core/flashbang-defender.js` and `tests/flashbang-defender.test.mjs` left untouched.

## Next
- Reload/reinstall `dist/yt-hyperopt-firefox.xpi` (or `dist/chromium-extension/`) and verify `spaNavToFinishMs` in `node scripts/read-telemetry.mjs --browser=firefox`.
- Optional user trade-off if Home return from a live stream still needs to be <200ms (cold Home `/browse` RTT is ~600–1000ms on YouTube's server): explicit hover prefetch on `a#logo` or short-TTL Home feed reuse on logo click.
