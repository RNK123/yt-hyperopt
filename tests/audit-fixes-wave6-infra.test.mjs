import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const req = createRequire(import.meta.url);

// 1. sponsorblock source checks
test('sponsorblock: clearVideoWait/clearPrecisionTimer in detachVideo', () => {
  const src = readFileSync('src/core/sponsorblock.js', 'utf8');
  assert.match(src, /function detachVideo\(\) \{\n    clearPrecisionTimer\(\);\n    clearVideoWait\(\);/);
  assert.match(src, /function clearVideoWait\(\) \{\s*retryTimer = clearTimer\(natives, retryTimer\);\s*if \(videoWaitObserver\) \{\s*videoWaitObserver\.disconnect\(\);\s*videoWaitObserver = null;\s*\}\s*\}/);
  const ensureIdx = src.indexOf('function ensureVideoAttached');
  const moIdx = src.indexOf('videoWaitObserver = mo;', ensureIdx);
  assert.ok(moIdx > ensureIdx);
});

// 2. telemetry-collector: onNavigateStart resets unconditionally
test('telemetry: onNavigateStart resets lastCheckedVideo/Path', () => {
  const src = readFileSync('src/core/telemetry-collector.js', 'utf8');
  assert.match(src, /lastCheckedVideo = null;\s*lastCheckedPath = '';/);
});

// 3. title-antitranslate pruneTrackedElements
test('title-antitranslate: lazy prune + cap eviction', () => {
  const src = readFileSync('src/core/title-antitranslate.js', 'utf8');
  const applySrc = readFileSync('src/core/title-antitranslate/apply-title.js', 'utf8');
  assert.match(src, /if \(!force && trackedElements\.size < TAT_MAX_TRACKED && trackedInsertsSincePrune < 64\) return;/);
  assert.match(src, /if \(trackedElements\.size > TAT_MAX_TRACKED\) \{/);
  assert.match(
    applySrc,
    /(?:let|const) trackedInserts = getTrackedInsertsSincePrune\(\) \+ 1;\s*setTrackedInsertsSincePrune\(trackedInserts\);\s*if \(trackedElements\.size > TAT_MAX_TRACKED \|\| trackedInserts >= 64\) \{\s*pruneTrackedElements\(true\);\s*\}/
  );
});

// 4. memory-reclaimer strict equality
test('memory-reclaimer: isConnected strict equality', () => {
  const src = readFileSync('src/core/memory-reclaimer.js', 'utf8');
  assert.match(src, /if \(cachedPageManager && cachedPageManager\.isConnected === true\) return cachedPageManager;/);
});

// 5. spa-heap-guard hardReloadPreservingTime
test('spa-heap-guard: hardReloadPreservingTime catches invalid url', () => {
  const src = readFileSync('src/core/spa-heap-guard.js', 'utf8');
  const ctx = {
    win: { location: { href: 'not-a-url', reload() { ctx.reloaded = true; } } },
    doc: {},
    config: {},
    stats: { hardResetsTriggered: 0, spaNavCount: 0 },
    natives: {},
    recordDiagEvent: (m, c, msg) => { ctx.diag = { m, c, msg }; },
    onBeforeReset: () => {},
  };
  // extract function via eval by wrapping module? Instead source-check.
  assert.match(src, /try \{\n      url = new URL\(win\.location\.href\);\n    \} catch \(e\) \{\n      stats\.hardResetsTriggered \+= 1;\n      ctx\.recordDiagEvent\?\.\('spa-heap-guard', 'hard_reset', `manual,dom=\$\{cachedDomCount\},navs=\$\{stats\.spaNavCount\}`\);\n      win\.location\?\.reload\?\.\(\);\n      return;\n    \}/);
});

// 6. popup lifecycle copyTextToClipboard
test('popup lifecycle: copyTextToClipboard fallback', async () => {
  const src = readFileSync('src/popup/lifecycle.js', 'utf8');
  const fnMatch = src.match(/async function copyTextToClipboard\(text\) \{[\s\S]*?\n\}/);
  assert.ok(fnMatch);
  const code = fnMatch[0];
  const context = {
    navigator: { clipboard: { writeText: async () => { throw new Error('fail'); } } },
    document: {
      body: { appendChild: (el) => { context._appended = el; }, removeChild: () => {} },
      createElement: (tag) => {
        const el = { tag, value: '', style: {}, parentNode: null, setAttribute() {}, select() { context._selected = true; }, setSelectionRange() { context._range = true; }, remove() { context._removed = true; } };
        return el;
      },
      execCommand: (cmd) => { context._exec = cmd; return true; },
    },
    _removed: false,
  };
  const fn = vm.runInNewContext(`(${code})`, context);
  const res = await fn('hello');
  assert.equal(res, true);
  assert.equal(context._exec, 'copy');
  assert.equal(context._removed, true);
  // execCommand throws case
  const context2 = {
    navigator: { clipboard: { writeText: async () => { throw new Error('fail'); } } },
    document: {
      body: { appendChild: (el) => { context2._el = el; } },
      createElement: (tag) => {
        const el = { tag, value: '', style: {}, parentNode: null, setAttribute() {}, select() {}, setSelectionRange() {}, remove() { context2._removed = true; } };
        return el;
      },
      execCommand: () => { throw new Error('boom'); },
    },
    _removed: false,
  };
  const fn2 = vm.runInNewContext(`(${code})`, context2);
  const res2 = await fn2('hi');
  assert.equal(res2, false);
  assert.equal(context2._removed, true);
});

// 7. popup render isConfigShallowEqual
test('popup render: isConfigShallowEqual', () => {
  const src = readFileSync('src/popup/schema.js', 'utf8');
  const fnMatch = src.match(/function isConfigShallowEqual\(a, b\) \{[\s\S]*?\n\}/);
  assert.ok(fnMatch);
  const helpers = `
    function normalizeCategories(v){ return Array.isArray(v)?v:[]; }
    function clampAutoDiscardMinutes(v){ return v; }
    function clampMinRecViews(v){ return v; }
  `;
  const context = {};
  vm.runInNewContext(helpers, context);
  const fn = vm.runInNewContext(`(${fnMatch[0]})`, context);
  assert.equal(fn({a:1},{a:1}), true);
  assert.equal(fn({a:1,b:2},{a:1}), false);
  assert.equal(fn({a:1},{a:1,b:2}), false);
  assert.equal(fn(null,{a:1}), false);
  assert.equal(fn({a:1},'x'), false);
});

// 8. manifest
test('manifest: no duplicate excludes; live_chat excluded', () => {
  const m = JSON.parse(readFileSync('extension/manifest.json', 'utf8'));
  for (const cs of m.content_scripts) {
    if (cs.exclude_matches) {
      assert.equal(new Set(cs.exclude_matches).size, cs.exclude_matches.length);
    }
  }
  const find = (needle) => m.content_scripts.find(cs => (cs.js||[]).includes(needle) || (cs.css||[]).includes(needle));
  for (const f of ['core.js','core-deferred.js','bridge.js']) {
    const cs = find(f);
    assert.ok(cs.exclude_matches.includes('https://www.youtube.com/live_chat*'));
    assert.ok(cs.exclude_matches.includes('https://m.youtube.com/live_chat*'));
  }
  const css = find('content.css');
  assert.ok(css.exclude_matches.includes('https://www.youtube.com/live_chat*'));
  assert.ok(css.exclude_matches.includes('https://m.youtube.com/live_chat*'));
});

// 9. updater callRequestUpdateCheck
test('updater: callRequestUpdateCheck timeout + callback', async () => {
  const src = readFileSync('extension/updater.js', 'utf8');
  const fnMatch = src.match(/function callRequestUpdateCheck\(ext, timeoutMs = 15000\) \{[\s\S]*?\n  \}/);
  assert.ok(fnMatch);
  assert.equal(fnMatch[0].includes('.unref'), false, 'callRequestUpdateCheck must not call Node-only timer.unref()');
  // no callback, no thenable
  const ext1 = { runtime: { requestUpdateCheck: () => {} } };
  const ctx1 = { setTimeout, clearTimeout };
  const fn1 = vm.runInNewContext(`(${fnMatch[0]})`, ctx1);
  const r1 = await fn1(ext1, 25);
  assert.equal(r1, null);
  // synchronous callback clears timeout immediately
  let cleared = 0;
  const ctx2 = { setTimeout, clearTimeout: (id) => { cleared += 1; clearTimeout(id); } };
  const ext2 = { runtime: { requestUpdateCheck: (cb) => { cb('no_update', { version: '1.2.3' }); } } };
  const fn2 = vm.runInNewContext(`(${fnMatch[0]})`, ctx2);
  const r2 = await fn2(ext2, 1000);
  assert.equal(r2.status, 'no_update');
  assert.equal(r2.version, '1.2.3');
  assert.equal(cleared, 1);
});
