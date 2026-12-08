import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';

import { minifyJs, minifyCss, stripModuleSyntax } from '../scripts/build.mjs';
import { DEFAULT_CONFIG, CURRENT_CONFIG_VERSION, sanitizeConfig, migrateConfig } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { extractCurrentVideoId, hookWindowObjectProp } from '../src/core/dom-helpers.js';
import { installDomWriteDedup } from '../src/core/dom-write-dedup.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';
import { installYtcfgPatcher, patchSerializedPlayerFlags } from '../src/core/ytcfg-patcher.js';
import { installTimerScheduler } from '../src/core/timer-scheduler.js';
import { installTelemetrySilencer } from '../src/core/telemetry-silencer.js';
import { installTelemetryCollector } from '../src/core/telemetry-collector.js';
import { installMediaOptimizer } from '../src/core/media-optimizer.js';
import { installSponsorBlock } from '../src/core/sponsorblock.js';
import { readBackoffResult } from '../src/core/player-shield/constants.js';
import { cleanPlayerResponseObject } from '../src/core/player-shield/payload.js';
import { installPlayerShield } from '../src/core/player-shield.js';
import { createIdleSchedulerBoost } from '../src/core/watch-turbo/idle-scheduler.js';
import { extractWatchTarget } from '../src/core/watch-turbo/extractors.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { trimInitialDataObject, restoreStagedGrid } from '../src/core/payload-trimmer.js';
import { readPopupCssSource, readPopupSource } from '../src/popup/files.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

function runMinified(src) {
  const out = minifyJs(src);
  return vm.runInNewContext(out, {});
}

test('build.mjs mangler & CSS minifier handle switch/label blocks, .class, .catch, empty loops, hex/decimal, generators, bool methods, and @media pseudo selectors', () => {
  assert.equal(
    runMinified('(() => { function doWork(x) { return x + 1; } const fn = (m) => { switch (m) { case 1: { return doWork(5); } default: { return doWork(9); } } }; return fn(1) + fn(2); })()'),
    16
  );
  assert.equal(
    runMinified('(() => { function helper(x) { return x * 2; } let out = 0; lbl: { out = helper(7); break lbl; } return out; })()'),
    14
  );
  assert.equal(
    runMinified('(() => { const attrs = { class: "btn" }; const myVal = 99; const res = { myVal }; return attrs.class === "btn" ? res.myVal : 0; })()'),
    99
  );
  assert.equal(
    runMinified('(() => { function makeBase(o) { return class { getV() { return o.val; } }; } const val = 9; class Sub extends makeBase({ val }) { run() { return this.getV(); } } return new Sub().run(); })()'),
    9
  );
  const catchOut = minifyJs('(() => { const p = Promise.reject(new Error("x")); p.catch(reportError); return 1; })()');
  assert.ok(catchOut.includes('.catch(reportError)'), `External catch callback must not be mangled: ${catchOut}`);

  assert.equal(
    runMinified('(() => { let count = 3; if (true) { while (--count > 0); } return count; })()'),
    0
  );
  assert.equal(
    runMinified('(() => { const obj = { in: 10, of: 20 }; return obj.in / 2 + obj.of / 4; })()'),
    10
  );
  assert.equal(
    runMinified('(() => { const myVar = 5; return 0x1e+myVar + myVar; })()'),
    40
  );
  assert.equal(
    runMinified('(() => { const gen = 123; const o = { *gen() { yield gen; } }; return [...o.gen()][0]; })()'),
    123
  );
  assert.equal(
    runMinified('(() => { const bar = 10; class C { x = bar\n bar() { return this.x; } } return new C().bar(); })()'),
    10
  );
  assert.equal(
    runMinified('(() => { const o = { true() { return 42; } }; class C { true = 8; } return o.true() + new C().true; })()'),
    50
  );

  const css = minifyCss('@media (prefers-reduced-motion: reduce) { .parent :hover { color: red; } .parent :is(.a, .b) { display: none; } }');
  assert.ok(css.includes('.parent :hover{color:red}'), `Descendant space before :hover inside @media lost: ${css}`);
  assert.ok(css.includes('.parent :is(.a,.b){display:none}'), `Descendant space before :is inside @media lost: ${css}`);

  const stripped = stripModuleSyntax('/*\nimport foo\n*/\nimport { bar } from "./bar.js";\nexport const x = 1;');
  assert.ok(stripped.includes('/*\nimport foo\n*/'), 'Block comment containing import must remain intact');
  assert.ok(stripped.includes('const x = 1;'));
});

test('lint.mjs resolves ROOT independent of cwd and does not blind itself on /// strings or regex quotes', () => {
  const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts/lint.mjs')], {
    cwd: '/tmp',
    encoding: 'utf8',
  });
  assert.match(out, /checked \d+ JS\/MJS and \d+ JSON files — 0 error\(s\)/);
});

test('popup CSS has no invalid `font: ... inherit` declarations and content.css uses data-ytho-noripples & yt-live-chat-header-renderer', () => {
  const popupCss = readPopupCssSource(ROOT);
  assert.equal(/font\s*:[^;]*\binherit\b/.test(popupCss), false, 'Invalid CSS font shorthand with inherit found in popup CSS');
  const contentCss = fs.readFileSync(path.join(ROOT, 'extension/content.css'), 'utf8');
  assert.ok(contentCss.includes('html[data-ytho-noripples="1"] tp-yt-paper-ripple'));
  assert.equal(contentCss.includes('ytd-live-chat-header-renderer'), false);
  assert.ok(contentCss.includes('html[data-ytho-noblur="1"] yt-live-chat-header-renderer'));
});

test('telemetry-store rejects prototype/unknown keys, invalid Date timestamps, and computes nearest-rank p95', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'extension/telemetry-store.js'), 'utf8');
  const sandbox = { globalThis: null, navigator: { userAgent: 'Firefox/140.0' }, Date, Math, Number, Object, Array, Set, String, Promise };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);

  const backing = {};
  const ext = {
    runtime: { getManifest: () => ({ version: '9.9.1' }) },
    storage: {
      local: {
        async get(k) { return { [k]: backing[k] }; },
        async set(obj) { Object.assign(backing, obj); },
      },
    },
  };
  const store = sandbox.__YTHO_TELEMETRY_STORE__.createTelemetryStore(ext);
  await store.ingest({
    ts: 1e20, // out-of-range finite timestamp -> Invalid Date
    deltas: { toString: 1, __proto__: 5, arbitraryBloatKey: 9, getWatchHits: 2 },
    timings: { spaNavToWatchPlayingMs: [150, 2400] },
  });
  const report = await store.getReport();
  assert.equal(report.totals.getWatchHits, 2);
  assert.equal(Object.hasOwn(report.totals, 'toString'), false);
  assert.equal(Object.hasOwn(report.totals, 'arbitraryBloatKey'), false);
  assert.equal(Object.keys(report.daily).some((k) => k.includes('NaN')), false);
  assert.equal(report.timings.spaNavToWatchPlayingMs.p95Ms, 2400);
});

test('background.js handles waking tabs events before hydrateOnWakeup finishes and guards missing tabs.discard on Firefox Android', async () => {
  const bgSrc = fs.readFileSync(path.join(ROOT, 'extension/background.js'), 'utf8');
  let resolveSessionGet;
  const sessionStore = { ytHyperOptBgInit: { autoDiscardEnabled: true }, ytHyperOptTabActivity: { '42': 1000 } };
  const tabListeners = {};
  let alarmListener = null;
  let sessionWrites = 0;

  const ext = {
    runtime: { id: 'test', onInstalled: { addListener() {} }, onStartup: { addListener() {} }, onMessage: { addListener() {} }, getManifest: () => ({ version: '9.9.1' }) },
    storage: {
      local: {
        async get() { return { ytHyperOptConfig: { ...DEFAULT_CONFIG, enabled: true, autoDiscardBackgroundTabs: true, autoDiscardMinutes: 1 } }; },
        async set() {},
      },
      session: {
        get(key) {
          if (key === 'ytHyperOptBgInit') {
            return new Promise((r) => { resolveSessionGet = () => r({ [key]: sessionStore[key] }); });
          }
          return Promise.resolve({ [key]: sessionStore[key] });
        },
        async set(obj) {
          sessionWrites += 1;
          Object.assign(sessionStore, obj);
        },
      },
      onChanged: { addListener() {} },
    },
    tabs: {
      onActivated: { addListener(fn) { tabListeners.activated = fn; } },
      onUpdated: { addListener(fn) { tabListeners.updated = fn; } },
      onRemoved: { addListener(fn) { tabListeners.removed = fn; } },
      async query() {
        return [
          { id: 10, active: false, audible: false, pinned: false, discarded: false, lastAccessed: Date.now() - 120_000 },
          { id: 11, active: true, audible: false, pinned: false, discarded: false },
        ];
      },
      // Note: tabs.discard intentionally omitted (Firefox for Android)
    },
    alarms: {
      async get() { return null; },
      create() {},
      async clear() {},
      onAlarm: { addListener(fn) { alarmListener = fn; } },
    },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {}, async setBadgeTextColor() {} },
    commands: { onCommand: { addListener() {} } },
  };

  const sandbox = {
    browser: ext,
    globalThis: null,
    __YTHO_CONFIG__: { CURRENT_CONFIG_VERSION, DEFAULT_CONFIG, sanitizeConfig, migrateConfig },
    Date, Math, Number, Object, Array, Map, Set, String, Promise, URL, Boolean,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(bgSrc, sandbox);

  // Fire onRemoved BEFORE hydrateOnWakeup resolves!
  tabListeners.removed(42);
  resolveSessionGet();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(Object.hasOwn(sessionStore.ytHyperOptTabActivity, '42'), false, 'Waking tabs.onRemoved must delete stale tab entry after hydration');

  // Fire alarm without tabs.discard: must not throw and must still persist active tab 11
  const writesBefore = sessionWrites;
  await alarmListener({ name: 'yt-hyperopt-discard-check' });
  assert.ok(sessionWrites > writesBefore, 'Alarm must still persist tab activity when tabs.discard is absent');
});

test('popup updateConfig on fresh install persists configVersion so migrateConfig keeps speculativePrefetch=true', async () => {
  const popupSrc = readPopupSource(ROOT);
  const stored = {};
  const els = new Map();
  const makeEl = (id = '') => {
    const listeners = new Map();
    const el = {
      id,
      type: '',
      checked: false,
      value: '',
      disabled: false,
      textContent: '',
      dataset: {},
      style: {},
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      setAttribute() {},
      getAttribute: () => null,
      appendChild: (c) => c,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener(t, fn) { listeners.set(t, fn); },
      removeEventListener() {},
      dispatch(t) { listeners.get(t)?.({ target: el, currentTarget: el, preventDefault() {} }); },
    };
    return el;
  };
  const doc = {
    hidden: false,
    body: makeEl('body'),
    getElementById(id) {
      if (!els.has(id)) els.set(id, makeEl(id));
      return els.get(id);
    },
    createElement: (tag) => makeEl(tag),
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const sandbox = {
    document: doc,
    window: { addEventListener() {}, close() {} },
    navigator: {},
    chrome: {
      runtime: { getManifest: () => ({ version: '9.9.1' }), sendMessage: async () => ({ ok: true }) },
      tabs: { query: async () => [], sendMessage: async () => null },
      storage: {
        local: {
          async get(k) { return stored[k] ? { [k]: { ...stored[k] } } : {}; },
          async set(o) { Object.assign(stored, o); },
        },
      },
    },
    __YTHO_CONFIG__: { CURRENT_CONFIG_VERSION, DEFAULT_CONFIG, sanitizeConfig, migrateConfig },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
    Date, Math, Number, Object, Array, Map, Set, String, Promise, Boolean, JSON,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`${popupSrc}\nglobalThis.__testUpdateConfig = updateConfig;`, sandbox);
  await new Promise((r) => setTimeout(r, 15));

  await sandbox.__testUpdateConfig({ speculativePrefetch: true });
  assert.equal(stored.ytHyperOptConfig.configVersion, CURRENT_CONFIG_VERSION);
  assert.equal(stored.ytHyperOptConfig.speculativePrefetch, true);
  assert.equal(migrateConfig(stored.ytHyperOptConfig).speculativePrefetch, true);
});

test('page-load-accelerator invalidateGroup deletes SWR-keyed inFlight entries', async () => {
  let resolveFirst;
  let callCount = 0;
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/' },
    ytcfg: { data_: { LOGGED_IN: true, SESSION_INDEX: '0', HL: 'en', GL: 'US' } },
    sessionStorage: {
      _m: new Map(),
      get length() { return this._m.size; },
      key(i) { return [...this._m.keys()][i] ?? null; },
      getItem(k) { return this._m.get(k) ?? null; },
      setItem(k, v) { this._m.set(k, String(v)); },
      removeItem(k) { this._m.delete(k); },
    },
    Response,
    Headers,
    fetch(url) {
      callCount += 1;
      if (callCount === 1) {
        return new Promise((r) => {
          resolveFirst = () => r(new Response(JSON.stringify({ v: 1 }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        });
      }
      return Promise.resolve(new Response(JSON.stringify({ v: callCount }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    },
    addEventListener() {},
  };
  const doc = {
    head: { appendChild() {} },
    readyState: 'complete',
    createElement: () => ({ rel: '', href: '', crossOrigin: '', setAttribute() {} }),
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const config = { ...DEFAULT_CONFIG, enabled: true, apiResponseCache: true, cleanMenus: false };
  const stats = createStats();
  const natives = { fetch: win.fetch.bind(win), setTimeout, clearTimeout, requestIdleCallback: (fn) => fn() };

  installPageLoadAccelerator({ win, doc, config, stats, natives });

  const p1 = win.fetch('https://www.youtube.com/youtubei/v1/guide', { method: 'POST', body: '{}' });
  // Trigger mutation in 'guide' group while p1 is in-flight
  await win.fetch('https://www.youtube.com/youtubei/v1/subscription/subscribe', { method: 'POST', body: '{}' });
  // Next guide fetch must NOT deduplicate onto stale p1
  const p2 = win.fetch('https://www.youtube.com/youtubei/v1/guide', { method: 'POST', body: '{}' });
  const r2 = await p2;
  assert.equal((await r2.json()).v, 3);
  resolveFirst();
  await p1;
});

test('dom-write-dedup cancels pending debounce on immediate delivery, merges multi-target entries, and handles unobserve', async () => {
  let nativeCb = null;
  class MockRO {
    constructor(cb) { nativeCb = cb; }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  const scheduled = [];
  let nextTid = 1;
  const win = { ResizeObserver: MockRO, addEventListener() {} };
  const doc = { addEventListener() {}, removeEventListener() {} };
  const config = { ...DEFAULT_CONFIG, enabled: true, resizeLoopGuard: true };
  const stats = createStats();
  const natives = {
    setTimeout(fn) { const id = nextTid++; scheduled.push({ id, fn, cleared: false }); return id; },
    clearTimeout(id) { const item = scheduled.find((x) => x.id === id); if (item) item.cleared = true; },
  };

  // Shift Date.now past initial 3000ms fullscreenBypassUntil
  const origNow = Date.now;
  let fakeNow = origNow();
  Date.now = () => fakeNow;
  try {
    installDomWriteDedup({ win, doc, config, stats, natives });
    fakeNow += 5000; // advance past initial 3000ms fullscreenBypassUntil
    const delivered = [];
    const ro = new win.ResizeObserver((entries) => delivered.push(entries));
    const elA = { id: 'A' };
    const elB = { id: 'B' };
    ro.observe(elA);
    ro.observe(elB);

    // Trigger dampening (20 calls within 500ms)
    for (let i = 0; i < 20; i++) nativeCb([{ target: elA, w: i }]);
    // Dampened: merge target A and target B, then unobserve A
    nativeCb([{ target: elA, w: 100 }]);
    nativeCb([{ target: elB, w: 200 }]);
    ro.unobserve(elA);
    assert.equal(scheduled.length, 1);
    scheduled[0].fn();
    assert.deepEqual(delivered.at(-1), [{ target: elB, w: 200 }]);

    // Now test out-of-order cancel when dampening expires
    nativeCb([{ target: elB, w: 500 }]); // schedules timer #2
    assert.equal(scheduled.length, 2);
    fakeNow += 2000; // past dampenedUntil
    nativeCb([{ target: elB, w: 800 }]); // immediate delivery MUST clear timer #2
    assert.equal(scheduled[1].cleared, true);
    assert.deepEqual(delivered.at(-1), [{ target: elB, w: 800 }]);
  } finally {
    Date.now = origNow;
  }
});

test('ytcfg-patcher patches duplicate serializedExperimentFlags keys, uses null-proto top, and wraps late ytcfg.set', () => {
  const res = patchSerializedPlayerFlags('foo=false&bar=1&foo=true&foo', { foo: 'false' });
  assert.equal(res.text, 'foo=false&bar=1&foo=false&foo=false');
  assert.equal(res.changed, 1);

  const win = { ytcfg: { data_: {} } }; // no .set yet
  const config = { ...DEFAULT_CONFIG, enabled: true, patchYtcfg: true, elementPoolCap: 40 };
  const stats = createStats();
  const handle = installYtcfgPatcher({ win, config, stats });
  let capturedArg = null;
  win.ytcfg.set = function (k, v) { capturedArg = [k, v]; };
  handle.updateConfig();
  win.ytcfg.set('toString', 'safeVal');
  assert.deepEqual(capturedArg, ['toString', 'safeVal'], 'Prototype key must not match top-level overrides');
  win.ytcfg.set('ELEMENT_POOL_DEFAULT_CAP', 75);
  assert.deepEqual(capturedArg, ['ELEMENT_POOL_DEFAULT_CAP', 40]);
});

test('timer-scheduler cancels stale rAF and clears synthetic interval given stringified ID', () => {
  const rafCbs = [];
  const win = {
    setTimeout: (fn) => { return 1; },
    clearTimeout: () => {},
    setInterval: () => 2,
    clearInterval: () => {},
    addEventListener() {},
  };
  const doc = { hidden: false, addEventListener() {}, removeEventListener() {} };
  const config = { ...DEFAULT_CONFIG, enabled: true, timerScheduler: true, coalesceVisibleTimeouts: true };
  const stats = createStats();
  const natives = {
    setTimeout: () => 10,
    clearTimeout: () => {},
    setInterval: () => 20,
    clearInterval: () => {},
    requestAnimationFrame: (cb) => { rafCbs.push(cb); return rafCbs.length; },
    cancelAnimationFrame: () => {},
  };

  const origNow = Date.now;
  let fakeNow = origNow();
  Date.now = () => fakeNow;
  try {
    installTimerScheduler({ win, doc, config, stats, natives });
    fakeNow += 5000; // advance past initial 3000ms fastLaneUntil
    const calls = [];
    win.setTimeout(() => calls.push('first'), 16);
    assert.equal(rafCbs.length, 1);
    // Simulate visibilitychange flushing before rAF #1 fires
    doc.hidden = true;
    // Schedule interval while hidden (bucketed)
    const id = win.setInterval(() => calls.push('iv'), 500);
    assert.equal(stats.bucketedIntervalsActive, 1);
    // Clear using stringified ID!
    win.clearInterval(String(id));
    assert.equal(stats.bucketedIntervalsActive, 0);

    // Flush via visibility becoming visible, then queue second timeout, then fire stale rAF #1
    doc.hidden = false;
    rafCbs[0](); // executes first
    assert.deepEqual(calls, ['first']);
    win.setTimeout(() => calls.push('second'), 16);
    assert.equal(rafCbs.length, 2);
    // Re-firing stale rAF #1 must be a no-op
    rafCbs[0]();
    assert.deepEqual(calls, ['first']);
    rafCbs[1]();
    assert.deepEqual(calls, ['first', 'second']);
  } finally {
    Date.now = origNow;
  }
});

test('dom-helpers extractCurrentVideoId handles /shorts and /live with /watch in query; hookWindowObjectProp drains callbacks with prevSet', () => {
  assert.equal(extractCurrentVideoId('https://www.youtube.com/shorts/dQw4w9WgXcQ?from=/watch'), 'dQw4w9WgXcQ');
  assert.equal(extractCurrentVideoId('https://www.youtube.com/live/abc123XYZ00?ref=/shorts/foo'), 'abc123XYZ00');

  const win = {};
  let stored = null;
  let prevSetCalls = 0;
  Object.defineProperty(win, 'ytInitialData', {
    configurable: true,
    enumerable: true,
    get: () => stored,
    set: (v) => { prevSetCalls += 1; stored = v; },
  });
  let cbCalls = 0;
  hookWindowObjectProp(win, 'ytInitialData', () => { cbCalls += 1; });
  win.ytInitialData = { a: 1 };
  win.ytInitialData = { a: 2 };
  assert.equal(prevSetCalls, 2);
  assert.equal(cbCalls, 1, 'One-shot callback must drain and unhook even when prevSet existed');
});

test('telemetry-silencer completes silenced synchronous XHR synchronously', () => {
  class MockXHR {
    constructor() { this.readyState = 0; this.status = 0; this.responseText = ''; this.responseType = ''; }
    open() { this.readyState = 1; }
    send() { throw new Error('Should not reach network'); }
    abort() {}
    setRequestHeader() {}
  }
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/' },
    XMLHttpRequest: MockXHR,
    Event: class { constructor(type) { this.type = type; } },
  };
  const config = { ...DEFAULT_CONFIG, enabled: true, silenceTelemetry: true };
  const stats = createStats();
  installTelemetrySilencer({ win, config, stats, natives: { fetch: null } });

  const xhr = new win.XMLHttpRequest();
  xhr.open('POST', 'https://www.youtube.com/youtubei/v1/log_event', false);
  xhr.send('{}');
  assert.equal(xhr.readyState, 4);
  assert.equal(xhr.status, 200);
  assert.equal(xhr.responseText, '{}');
});

test('telemetry-collector ignores #inline-preview-player playing and preserves real watch spaNavToWatchPlayingMs', () => {
  const docListeners = new Map();
  const winListeners = new Map();
  let perfNow = 1000;
  const dispatched = [];
  const win = {
    location: { pathname: '/' },
    performance: { now: () => perfNow },
    CustomEvent: class { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
    dispatchEvent: (ev) => dispatched.push(ev),
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
  };
  win.top = win;
  const doc = {
    hidden: false,
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
  };
  const handle = installTelemetryCollector({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setInterval: () => 1, clearInterval: () => {} },
  });

  // Start SPA nav from Home to Watch
  winListeners.get('yt-navigate-start').forEach((fn) => fn());
  perfNow = 1050;
  // Hover preview playing while still on '/' must NOT consume activeNavPlayRecorded
  docListeners.get('playing').forEach((fn) =>
    fn({ target: { tagName: 'VIDEO', closest: (s) => (s === '#inline-preview-player' ? {} : null) } })
  );
  // Real navigation reaches /watch and main video plays at 1300ms
  win.location.pathname = '/watch';
  perfNow = 1300;
  docListeners.get('playing').forEach((fn) =>
    fn({ target: { tagName: 'VIDEO', closest: () => null } })
  );

  handle.flush();
  const batch = JSON.parse(dispatched[0].detail);
  assert.deepEqual(batch.timings.spaNavToWatchPlayingMs, [300]);
  handle.destroy();
});

test('media-optimizer does not trim other MediaSource buffers and counts actual buffered overlap', () => {
  class MockMS {
    constructor() { this.readyState = 'open'; this.sourceBuffers = []; }
    addSourceBuffer() {
      const sb = {
        updating: false,
        removed: [],
        buffered: { length: 0, start: () => 0, end: () => 0 },
        remove(s, e) { this.removed.push([s, e]); },
      };
      this.sourceBuffers.push(sb);
      return sb;
    }
  }
  let urlSeq = 0;
  const activeVideo = {
    paused: false,
    ended: false,
    seeking: false,
    readyState: 4,
    currentTime: 200,
    duration: 400,
    currentSrc: 'blob:https://www.youtube.com/ms-2',
  };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=abc' },
    MediaSource: MockMS,
    WeakRef,
    URL: { createObjectURL: () => `blob:https://www.youtube.com/ms-${++urlSeq}` },
    addEventListener() {},
  };
  const doc = {
    hidden: false,
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === 'video' ? [activeVideo] : []),
    addEventListener() {},
    removeEventListener() {},
  };
  let trimFn = null;
  const config = { ...DEFAULT_CONFIG, enabled: true, trimMediaBuffer: true, keepPastBufferSeconds: 30 };
  const stats = createStats();
  installMediaOptimizer({
    win,
    doc,
    config,
    stats,
    natives: { setInterval: (fn) => { trimFn = fn; return 1; }, clearInterval: () => {} },
  });

  const mainMs = new win.MediaSource();
  win.URL.createObjectURL(mainMs); // ms-1 (paused main video)
  const mainSb = mainMs.addSourceBuffer('video/mp4');
  mainSb.buffered = { length: 1, start: () => 0, end: () => 300 };

  const activeMs = new win.MediaSource();
  win.URL.createObjectURL(activeMs); // ms-2 (currently playing video)
  const activeSb = activeMs.addSourceBuffer('video/mp4');
  // Disjoint buffered ranges: [0, 10] and [150, 250]; safeCutoff = 170 -> actual overlap = 10 + 20 = 30s (not 170s)
  activeSb.buffered = {
    length: 2,
    start: (i) => (i === 0 ? 0 : 150),
    end: (i) => (i === 0 ? 10 : 250),
  };

  trimFn();
  assert.equal(mainSb.removed.length, 0, 'Must NOT trim buffer belonging to a different MediaSource');
  assert.equal(activeSb.removed.length, 1);
  assert.equal(stats.mseSecondsFreed, 30, 'Must sum actual buffered overlap instead of raw safeCutoff - start');
});

test('sponsorblock skips readyState=0, re-arms <1.5s intro on loop/ended, and cleans state on disable', async () => {
  const videoListeners = new Map();
  const video = {
    readyState: 0,
    currentTime: 0,
    duration: 120,
    paused: false,
    playbackRate: 1,
    isConnected: true,
    addEventListener(t, fn) { videoListeners.set(t, fn); },
    removeEventListener(t) { videoListeners.delete(t); },
  };
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=introVid123' },
    crypto: globalThis.crypto,
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => [{ videoID: 'introVid123', segments: [{ UUID: 'u1', category: 'intro', segment: [0, 15] }] }],
    }),
    addEventListener() {},
  };
  const doc = {
    readyState: 'complete',
    querySelector: (s) => (s === '#movie_player video' || s === 'video' ? video : null),
    querySelectorAll: () => [],
    getElementById: () => null,
    createElement: () => ({ style: {}, appendChild() {}, addEventListener() {} }),
  };
  const config = { ...DEFAULT_CONFIG, enabled: true, sponsorBlock: true, sponsorBlockCategories: ['intro'] };
  const stats = createStats();
  const handle = installSponsorBlock({
    win,
    doc,
    config,
    stats,
    natives: { fetch: win.fetch, setTimeout, clearTimeout },
  });
  await new Promise((r) => setTimeout(r, 20));

  // At readyState === 0, intro must NOT have been skipped prematurely
  assert.equal(stats.sponsorsSkipped, 0);
  assert.equal(video.currentTime, 0);

  // Once metadata loads, intro skips to 15s
  video.readyState = 4;
  videoListeners.get('loadedmetadata')?.();
  assert.equal(stats.sponsorsSkipped, 1);
  assert.equal(video.currentTime, 15);

  // Rewind to 0s (loop/replay) must re-arm the [0, 15] intro and skip again!
  video.currentTime = 0;
  videoListeners.get('seeking')?.();
  assert.equal(stats.sponsorsSkipped, 2);
  assert.equal(video.currentTime, 15);

  // Disable cleans up without throwing
  config.sponsorBlock = false;
  handle.updateConfig(new Set(['sponsorBlock']));
});

test('player-shield constants, sabr-probe, frozen pr.messages, and exhaustion/#error-screen recovery', () => {
  assert.equal(readBackoffResult({ backoffTimeMs: '-1' }).hasBackoff, false);
  assert.equal(readBackoffResult({ backoffTimeMs: 'NaN' }).hasBackoff, false);
  assert.equal(readBackoffResult({ backoffTimeMs: {} }).hasBackoff, false);
  assert.equal(readBackoffResult({ backoffTimeMs: Symbol('x') }).hasBackoff, false);
  assert.equal(readBackoffResult({ backoffTimeMs: '250' }).hasBackoff, true);

  // Frozen pr.messages does not throw
  const frozenPr = Object.freeze({
    playabilityStatus: { status: 'OK' },
    messages: Object.freeze([{ youThereRenderer: {} }]),
  });
  assert.doesNotThrow(() => cleanPlayerResponseObject(frozenPr, 'param_first', true));

  // Throwing getter on thisArg during Function.prototype.call SABR probe must not throw
  const origCall = Function.prototype.call;
  try {
    const errScreenStyles = new Map();
    const errScreen = {
      style: {
        setProperty(k, v) { errScreenStyles.set(k, v); },
        removeProperty(k) { errScreenStyles.delete(k); },
      },
    };
    const docListeners = new Map();
    const win = {
      location: { href: 'https://www.youtube.com/watch?v=testVid9999' },
      Function,
      Reflect,
      JSON,
      addEventListener() {},
    };
    const doc = {
      readyState: 'loading',
      visibilityState: 'visible',
      querySelector: (sel) => (sel === 'yt-playability-error-supported-renderers#error-screen' ? errScreen : null),
      querySelectorAll: () => [],
      getElementById: (id) =>
        id === 'movie_player'
          ? {
              getVideoData: () => ({ video_id: 'otherOldVid', errorCode: 1 }),
              getCurrentTime: () => 500,
              getPlayerResponse: () => ({ videoDetails: { videoId: 'testVid9999' }, playabilityStatus: { status: 'UNPLAYABLE' } }),
              loadVideoById(vid, t) { win.__lastLoad = [vid, t]; },
            }
          : null,
      addEventListener(t, fn) { docListeners.set(t, fn); },
    };
    const handle = installPlayerShield({
      win,
      doc,
      config: { ...DEFAULT_CONFIG, enabled: true, proactiveAdShield: true },
      stats: createStats(),
      natives: { setTimeout: () => 1, clearTimeout: () => {} },
    });
    const hostileProxy = new Proxy({}, { get() { throw new Error('SecurityError'); } });
    assert.doesNotThrow(() => (function () { return 7; }).call(hostileProxy));

    // Error reload must NOT adopt stale 500s currentTime from otherOldVid, and must hide #error-screen
    handle.checkPlayerErrorState();
    assert.deepEqual(win.__lastLoad, ['testVid9999', 0]);
    assert.equal(errScreenStyles.get('display'), 'none');

    // On playback resume, #error-screen display must be restored!
    docListeners.get('playing')?.({ target: { tagName: 'VIDEO' } });
    assert.equal(errScreenStyles.has('display'), false);
    handle.stopSabrProbe();
  } finally {
    Function.prototype.call = origCall;
  }
});

test('watch-turbo idle-scheduler no double-schedule, empty &index=, opaque browse no navB hijack, and payload-trimmer chip-feed guard', async () => {
  // 1. idle-scheduler: over-budget callback re-scheduling itself must only trigger 1 continuation flush
  let triggerCount = 0;
  const queuedFlushes = [];
  const idleWin = {
    location: { pathname: '/watch' },
    addEventListener() {},
  };
  const idleBoot = createIdleSchedulerBoost({
    win: idleWin,
    config: { ...DEFAULT_CONFIG, enabled: true, boostIdleCallbacks: true, warpHydrationBoost: true },
    stats: createStats(),
    natives: {
      requestIdleCallback: () => 1,
      cancelIdleCallback: () => {},
      setTimeout: (fn) => { triggerCount += 1; queuedFlushes.push(fn); return triggerCount; },
    },
  });
  idleBoot.ensure();
  const origNow = Date.now;
  let nowVal = origNow();
  Date.now = () => nowVal;
  try {
    let runs = 0;
    idleWin.requestIdleCallback(() => {
      runs += 1;
      nowVal += 15; // exceed 10ms slice budget
      idleWin.requestIdleCallback(() => { runs += 1; });
    });
    assert.equal(triggerCount, 1);
    queuedFlushes.shift()();
    assert.equal(runs, 1);
    assert.equal(triggerCount, 2, 'Over-budget re-scheduling callback must post exactly 1 continuation flush (not 2)');
  } finally {
    Date.now = origNow;
  }

  // 2. extractWatchTarget empty &index= -> null (not 0)
  assert.equal(extractWatchTarget('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123&index=').playlistIndex, null);
  assert.equal(extractWatchTarget('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123&index=%20').playlistIndex, null);

  // 3. watch-turbo: opaque browse continuation does not consume navB / poison historyCache, and trimWatchPayload works with warpBrowsePrefetch=false
  const netCalls = [];
  const docListeners = new Map();
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/', search: '' },
    ytcfg: { data_: { LOGGED_IN: false, INNERTUBE_CONTEXT: { client: { clientName: 'WEB' } } } },
    Response,
    Headers,
    Request,
    TextDecoder,
    TextEncoder,
    addEventListener() {},
    fetch: (input) => {
      netCalls.push(typeof input === 'string' ? input : input.url);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            responseContext: { serviceTrackingParams: [{ service: 'GFEEDBACK', params: [] }] },
            contents: { ok: true },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
    },
  };
  const doc = {
    hidden: false,
    readyState: 'complete',
    addEventListener(t, fn) { docListeners.set(t, fn); },
    removeEventListener() {},
  };
  const config = { ...DEFAULT_CONFIG, enabled: true, warpBrowsePrefetch: false, trimWatchPayload: true };
  const stats = createStats();
  installWatchTurbo({ win, doc, config, stats, natives: { fetch: win.fetch.bind(win), setTimeout, clearTimeout } });

  const trimmedRes = await win.fetch('https://www.youtube.com/youtubei/v1/browse', {
    method: 'POST',
    body: JSON.stringify({ browseId: 'FEwhat_to_watch' }),
  });
  const trimmedBody = await trimmedRes.json();
  assert.equal(trimmedBody.responseContext.serviceTrackingParams, undefined, 'trimWatchPayload must trim /browse even when warpBrowsePrefetch=false');

  // 4. payload-trimmer: restoreStagedGrid must not inject stale "All" items into a chip-filtered replaced grid
  const realVideos = Array.from({ length: 24 }, (_, i) => ({
    richItemRenderer: { content: { videoRenderer: { videoId: `all_${i}` } } },
  }));
  const initialData = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{ tabRenderer: { selected: true, content: { richGridRenderer: { contents: [...realVideos] } } } }],
      },
    },
  };
  const trimRes = trimInitialDataObject(initialData, { enabled: true, trimWatchPayload: true }, { stageGrid: true });
  assert.ok(trimRes.stashedGrid);
  const chipVideos = [{ richItemRenderer: { content: { videoRenderer: { videoId: 'gaming_0' } } } }];
  let chipSpliced = false;
  const chipGridEl = { data: { contents: chipVideos }, splice() { chipSpliced = true; } };
  const chipDoc = { querySelectorAll: () => [chipGridEl] };
  restoreStagedGrid(trimRes.stashedGrid, chipDoc);
  assert.equal(chipSpliced, false, 'Must not splice stashed All-feed items into replaced chip-filtered grid');
  assert.equal(chipVideos.length, 1);
});
