import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('Fix #1 bootstrap-deferred distinguishes nav/playback vs UI chrome', () => {
  const src = read('src/core/bootstrap-deferred.js') + '\n' + read('src/core/bootstrap-deferred/media-staging.js');
  assert.match(src, /yt-navigate-start/);
  assert.match(src, /\.ytp-play-button/);
  assert.match(src, /#guide-button/);
  assert.match(src, /\.ytp-size-button/);
  assert.match(src, /\.ytp-settings-button/);
  assert.match(src, /ensureInteractionPhaseA\(\{ sync: true \}\)/);
  assert.match(src, /natives\.setTimeout\(\(\) => \{\s*asyncPhaseATimer = null;\s*ensureInteractionPhaseA\(\{ sync: false \}\);/);
});

test('Fix #2 chromium split-watch and idle-scheduler behavior', () => {
  const fh = read('src/core/watch-turbo/fetch-handlers.js');
  const sw = read('src/core/watch-turbo/split-watch.js');
  const is = read('src/core/watch-turbo/idle-scheduler.js');
  assert.match(fh, /if \(opts\?\.parsedBody && splitAllowed\)/);
  assert.doesNotMatch(fh, /shouldUseSplitWatch\(win, rt\) \|\| claimNext/);
  assert.match(sw, /1200/);
  assert.match(is, /coldPreUi/);
  assert.match(is, /videoReady/);
  assert.match(is, /1000/);
});

test('Fix #3 serveOrLookupBrowse freshness handling', () => {
  const src = read('src/core/watch-turbo/browse-search-handler.js');
  assert.match(src, /nowTs - \(cachedRec\.ts \|\| 0\) <= 2500/);
  assert.match(src, /rt\.brC\.delete\(browseId\)/);
});

test('Fix #4 content.css overflow and no hover toggle', () => {
  const css = read('extension/content.css');
  assert.match(css, /overflow-clip-margin:\s*600px;/);
  assert.doesNotMatch(css, /overflow-clip-margin:\s*16px;/);
  assert.doesNotMatch(css, /:hover[^{]*content-visibility/);
});
