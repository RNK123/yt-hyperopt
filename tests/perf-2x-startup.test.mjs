import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import { DEFAULT_CONFIG, sanitizeConfig, migrateConfig, loadConfig, saveConfig } from '../src/core/config.js';
import { getCachedExperimentFlagEntries, getCachedPlayerFlagOverrideMap } from '../src/core/ytcfg-patcher/flags.js';
import { patchSerializedPlayerFlags } from '../src/core/ytcfg-patcher.js';
import { bootHyperOpt } from '../src/core/bootstrap.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { createStats } from '../src/core/stats.js';

const ROOT = path.resolve(import.meta.dirname, '..');

test('perf-2x-startup: config clampInt fast-path and SB_CAT_BITS dedup preserve semantics', () => {
  const sanitized = sanitizeConfig({
    backgroundIntervalFloorMs: 1500,
    flashbangBrightness: 10, // clamped to 20
    flashbangContrast: 200, // clamped to 130
    codecPolicy: 'blockAV1',
    sponsorBlockCategories: ['sponsor', 'sponsor', 'intro', 'invalid_cat', 'outro'],
  });
  assert.equal(sanitized.backgroundIntervalFloorMs, 1500);
  assert.equal(sanitized.flashbangBrightness, 20);
  assert.equal(sanitized.flashbangContrast, 130);
  assert.equal(sanitized.codecPolicy, 'blockAV1');
  assert.deepEqual(sanitized.sponsorBlockCategories, ['sponsor', 'intro', 'outro']);

  const map = new Map();
  const storage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };
  assert.equal(saveConfig(sanitized, storage), true);
  const loaded = loadConfig(storage);
  assert.equal(loaded.backgroundIntervalFloorMs, 1500);
  assert.equal(loaded.codecPolicy, 'blockAV1');
  assert.deepEqual(loaded.sponsorBlockCategories, ['sponsor', 'intro', 'outro']);

  const migrated = migrateConfig({ configVersion: 9, fastFullscreen: true, keepPastBufferSeconds: 60 });
  assert.equal(migrated.configVersion, DEFAULT_CONFIG.configVersion);
  assert.equal('fastFullscreen' in migrated, false);
  assert.equal(migrated.keepPastBufferSeconds, DEFAULT_CONFIG.keepPastBufferSeconds);
});

test('perf-2x-startup: ytcfg flag caches reuse instances per config signature and patchSerializedPlayerFlags is exact', () => {
  const cfgA = { ...DEFAULT_CONFIG };
  const cfgB = { ...DEFAULT_CONFIG };
  const cfgC = { ...DEFAULT_CONFIG, disableAmbientMode: false };

  assert.strictEqual(getCachedExperimentFlagEntries(cfgA), getCachedExperimentFlagEntries(cfgB));
  assert.notStrictEqual(getCachedExperimentFlagEntries(cfgA), getCachedExperimentFlagEntries(cfgC));
  assert.strictEqual(getCachedPlayerFlagOverrideMap(cfgA), getCachedPlayerFlagOverrideMap(cfgB));
  assert.notStrictEqual(getCachedPlayerFlagOverrideMap(cfgA), getCachedPlayerFlagOverrideMap(cfgC));

  const overrides = new Map([
    ['foo_flag', 'false'],
    ['bar_flag', '123'],
    ['missing_flag', 'true'],
    ['bare_flag', 'on'],
  ]);
  const res = patchSerializedPlayerFlags('alpha=1&foo_flag=true&bar_flag=123&bare_flag&omega=9', overrides);
  assert.equal(res.changed, 3);
  assert.ok(res.text.includes('foo_flag=false'));
  assert.ok(res.text.includes('bar_flag=123'));
  assert.ok(res.text.includes('bare_flag=on'));
  assert.ok(res.text.endsWith('&missing_flag=true'));

  // Idempotent second pass
  const res2 = patchSerializedPlayerFlags(res.text, overrides);
  assert.equal(res2.changed, 0);
  assert.equal(res2.text, res.text);
});

test('perf-2x-startup: bootstrap defers telemetry-collector while loading and dispatches yt-hyperopt:cmd switch', () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const dispatched = [];
  const doc = {
    readyState: 'loading',
    hidden: false,
    documentElement: { setAttribute() {}, style: { setProperty() {}, removeProperty() {} } },
    head: { appendChild() {}, querySelector: () => null },
    createElement: () => ({ setAttribute() {}, style: {} }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, fn) {
      docListeners.set(type, fn);
    },
    removeEventListener() {},
  };
  const win = {
    document: doc,
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/' },
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    CustomEvent: class { constructor(t, i) { this.type = t; this.detail = i?.detail; } },
    addEventListener(type, fn) { winListeners.set(type, fn); },
    removeEventListener() {},
    dispatchEvent(ev) { dispatched.push(ev); return true; },
  };
  win.top = win;
  win.window = win;

  const api = bootHyperOpt(win);
  assert.ok(api);
  assert.ok(docListeners.has('DOMContentLoaded'));
  assert.ok(winListeners.has('yt-hyperopt:cmd'));

  // Dispatch GET_SNAPSHOT command through switch handler
  winListeners.get('yt-hyperopt:cmd')({ detail: JSON.stringify({ id: 'req-1', type: 'GET_SNAPSHOT' }) });
  const resEv = dispatched.find((e) => e.type === 'yt-hyperopt:res');
  assert.ok(resEv);
  const parsed = JSON.parse(resEv.detail);
  assert.equal(parsed.id, 'req-1');
  assert.equal(parsed.result.config.enabled, true);
});

test('perf-2x-startup: page-load-accelerator preloads player assets once and skips redundant intent warmups', () => {
  let createCount = 0;
  const head = { appendChild() {}, querySelector: () => null };
  const doc = {
    readyState: 'loading',
    documentElement: { style: { setProperty() {}, removeProperty() {} } },
    head,
    createElement(tag) {
      createCount += 1;
      return { tagName: tag.toUpperCase(), setAttribute() {}, style: {} };
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const win = {
    document: doc,
    location: { href: 'https://www.youtube.com/watch?v=abc12345678', origin: 'https://www.youtube.com', pathname: '/watch' },
    navigator: {},
    setTimeout: () => 1,
    clearTimeout() {},
    addEventListener() {},
  };
  const pla = installPageLoadAccelerator({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout: win.setTimeout, clearTimeout: win.clearTimeout },
    onDomReady() {},
  });
  const before = createCount;
  pla.onPlayerAssetsDiscovered('/s/player/abcdef12/base.js', '/s/player/abcdef12/www-player.css');
  assert.equal(createCount, before, 'cold /watch onPlayerAssetsDiscovered must not inject redundant preloads during ytcfg.set');
  pla.warmPlayerAssetsForIntent();
  const afterIntent = createCount;
  assert.equal(afterIntent - before, 2);
  pla.warmPlayerAssetsForIntent();
  assert.equal(createCount, afterIntent, 'second intent warmup should skip already-preloaded assets');
});

test('perf-2x-startup: dist bundles exist and parse cleanly in node:vm', () => {
  for (const rel of [
    'dist/chromium-extension/core.js',
    'dist/chromium-extension/core-deferred.js',
    'dist/firefox-extension/core.js',
    'dist/firefox-extension/core-deferred.js',
  ]) {
    const abs = path.join(ROOT, rel);
    assert.ok(fs.existsSync(abs), `${rel} should exist`);
    const src = fs.readFileSync(abs, 'utf8');
    assert.doesNotThrow(() => new vm.Script(src, { filename: rel }));
  }
});
