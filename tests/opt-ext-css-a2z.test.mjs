import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.cwd());

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

test('background.js hydrateOnWakeup and tabs.onUpdated filter', () => {
  const src = read('extension/background.js');
  assert.match(src, /migrateStoredConfigIfNeeded\(\)/);
  assert.match(src, /syncAllFromConfig\(cfg, true\)/);
  assert.match(src, /tabs\.onUpdated\.addListener\(onTabUpdated, \{ properties: \['status', 'audible'\] \}\)/);
  assert.match(src, /try \{[\s\S]*properties: \['status', 'audible'\][\s\S]*\} catch/);
});

test('bridge.js uses enqueueConfigApply, applyingDepth guard, sanitizeConfigSubset', () => {
  const src = read('extension/bridge.js');
  assert.match(src, /enqueueConfigApply/);
  assert.match(src, /applyingDepth > 0/);
  assert.match(src, /sanitizeConfigSubset/);
});

test('render.js declares skipNextSbUiSync before renderSnapshot; lifecycle has no duplicate', () => {
  const render = read('src/popup/render.js');
  const lifecycle = read('src/popup/lifecycle.js');
  const idx = render.indexOf("let skipNextSbUiSync = false;");
  const idxFn = render.indexOf("function renderSnapshot(");
  assert.ok(idx !== -1 && idx < idxFn);
  const count = (lifecycle.match(/let skipNextSbUiSync = false;/g) || []).length;
  assert.equal(count, 0);
});

test('live-chat.js checks document.hidden and timers/queue in detachObserverIfStale', () => {
  const src = read('extension/live-chat.js');
  assert.match(src, /document\.hidden/);
  assert.match(src, /clearTimer\(retryTimer\)/);
  assert.match(src, /clearTimer\(periodicTimer/);
  assert.match(src, /clearImgHintQueue\(\)/);
  assert.match(src, /function startPeriodicFallback\(\)[\s\S]*if \(periodicTimer !== null \|\| document\.hidden\) return;/);
});

test('telemetry-store.js tracks lastPersistedDigest and skips storage.local.set when unchanged', () => {
  const src = read('extension/telemetry-store.js');
  assert.match(src, /lastPersistedDigest/);
  assert.match(src, /if \(digest === lastPersistedDigest\) return;/);
});

test('manifest.json excludes live_chat from content.css entry', () => {
  const src = read('extension/manifest.json');
  const m = JSON.parse(src);
  const cssEntry = m.content_scripts.find((e) => Array.isArray(e.css) && e.css.includes('content.css'));
  assert.ok(cssEntry);
  assert.ok(cssEntry.exclude_matches.includes('https://www.youtube.com/live_chat*'));
  assert.ok(cssEntry.exclude_matches.includes('https://m.youtube.com/live_chat*'));
});

test('css rules present', () => {
  const base = read('src/popup/styles/base.css');
  const controls = read('src/popup/styles/controls.css');
  const advanced = read('src/popup/styles/advanced.css');
  assert.match(base, /\.main\.is-disabled[\s\S]*pointer-events:\s*none/);
  assert.match(controls, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(advanced, /\.text-input:focus-visible/);
});
