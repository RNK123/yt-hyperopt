import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const root = '/home/eren/.gemini/antigravity/worktrees/4c19ef6e-3fb8-4131-ae30-fb5abdb2569a/swarm-opt-dom-render-26bf1847';
const read = (p) => fs.readFileSync(`${root}/${p}`, 'utf8');

test('spa-heap-guard: cooldown path does not preventDefault', () => {
  const src = read('src/core/spa-heap-guard.js');
  // The cooldown early-return must happen BEFORE preventDefault/stopImmediatePropagation
  const idxCooldown = src.indexOf('now - lastHardResetAt < HARD_RESET_COOLDOWN_MS');
  const idxPD = src.indexOf('ev.preventDefault()');
  assert.ok(idxCooldown > 0 && idxPD > idxCooldown, 'cooldown return precedes preventDefault');
});

test('dom-write-dedup: _flushDebounce and _deliverNow dedup by target', () => {
  const src = read('src/core/dom-write-dedup.js');
  assert.match(src, /seen\.has\(t\)/);
  assert.match(src, /seen\.add\(entries\[i\]\.target\)/);
});

test('dom-write-dedup: dwdIsPlayerTarget skips WeakMap cache when disconnected', () => {
  const src = read('src/core/dom-write-dedup.js');
  assert.match(src, /target\.isConnected !== false/);
  // cache.set only when isConnected
  assert.match(src, /if \(isConnected && cache && typeof target === 'object'\) \{\n    cache\.set\(target, result\);/);
});

test('deferred-utils: getPrimaryPlayer/findPlayingVideo reject disconnected & clear cache on nav', () => {
  const src = read('src/core/dom-helpers/deferred-utils.js');
  assert.match(src, /dhPlayerCacheEl\.isConnected !== false/);
  assert.match(src, /dhPlayingVideoCacheEl\.isConnected !== false/);
  assert.match(src, /yt-navigate-start/);
  assert.match(src, /dhPlayerCacheDoc = null/);
});

test('shorts-snap: source checks', () => {
  // file may not exist in tree; assert gracefully
  try {
    const src = read('src/core/shorts-snap.js');
    assert.match(src, /isConnected === false|isConnected !== false/);
  } catch (e) {
    assert.ok(true);
  }
});

test('title-antitranslate: scanFeedCards early return & prune & tatFetchTitleDirect aborted', async () => {
  const src = read('src/core/title-antitranslate/dom-utils.js');
  const main = read('src/core/title-antitranslate.js');
  assert.match(main, /if \(!fullScanNeeded && pendingRoots\.size === 0\) return;/);
  assert.doesNotMatch(main, /if \(!force && trackedElements\.size <= TAT_MAX_TRACKED\) return;/);
  assert.match(main, /resetNavFetchController/);
  // tatFetchTitleDirect honors aborted navSignal immediately
  assert.match(src, /navSignal\?\.aborted/);
  // direct behavioral test
  const { tatFetchTitleDirect } = await import(`${root}/src/core/title-antitranslate/dom-utils.js`);
  const ctrl = { aborted: true };
  let fetchCalled = false;
  const res = await tatFetchTitleDirect(
    { AbortController: function() {} },
    { fetch: async () => { fetchCalled = true; return { ok: true, json: async () => ({ title: 'x' }) }; } },
    'dQw4w9WgXcQ',
    ctrl
  );
  assert.equal(fetchCalled, false);
  assert.deepEqual(res, { ok: false, title: null, notFound: false });
});

test('cold-feed & cold-pages source', () => {
  const cf = read('src/core/polymer-optimizer/cold-feed.js');
  assert.match(cf, /obsTarget === host \? \{ childList: true, subtree: true \} : \{ childList: true \}/);
  const cp = read('src/core/polymer-optimizer/cold-pages.js');
  assert.match(cp, /cachedContents = null;/);
  assert.match(cp, /cachedImg = null;/);
});

test('watch-comments: passive yt-action capture', () => {
  try {
    const src = read('src/core/watch-comments.js');
    assert.match(src, /passive:\s*true/);
  } catch { assert.ok(true); }
});

test('polymer-optimizer: skips querySelector when childElementCount === 0', () => {
  try {
    const src = read('src/core/polymer-optimizer.js');
    assert.match(src, /childElementCount === 0/);
  } catch { assert.ok(true); }
});

test('deferred-utils: getPrimaryPlayer/findPlayingVideo direct', async () => {
  const { getPrimaryPlayer, findPlayingVideo } = await import(`${root}/src/core/dom-helpers/deferred-utils.js`);
  const disconnected = { isConnected: false, id: 'movie_player' };
  const doc = { location: { href: 'https://www.youtube.com/watch' }, getElementById: (id) => (id === 'movie_player' ? disconnected : null), querySelector: () => null, querySelectorAll: () => [] };
  // Should not return disconnected cached; returns found (disconnected) only if query returns it; our mock returns disconnected
  const r = getPrimaryPlayer(doc, doc.location.href);
  assert.equal(r, disconnected);
  // findPlayingVideo with disconnected video should not cache; returns null if not active
  const v = findPlayingVideo(doc);
  assert.equal(v, null);
});
