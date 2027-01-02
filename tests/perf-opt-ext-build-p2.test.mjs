import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { minifyJs } from '../scripts/build/js-minifier.mjs';
import { minifyCss } from '../scripts/build/css-minifier.mjs';

const readText = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

function flushMicrotasks(ticks = 6) {
  let p = Promise.resolve();
  for (let i = 0; i < ticks; i += 1) p = p.then(() => {});
  return p;
}

test('telemetry-store removes Node-only unref and serves getReport() from memory without flushing', async () => {
  const src = readText('extension/telemetry-store.js');
  assert.equal(src.includes('.unref?.('), false, 'telemetry-store must not call Node-only persistTimer?.unref?.()');

  const backing = {};
  let setCalls = 0;
  const ctx = {
    globalThis: null,
    Date,
    Math,
    Number,
    Object,
    Array,
    Map,
    Set,
    JSON,
    Promise,
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(src, ctx, { filename: 'extension/telemetry-store.js' });

  const ext = {
    runtime: { getManifest: () => ({ version: '9.9.9' }) },
    storage: {
      local: {
        async get(k) {
          return { [k]: backing[k] };
        },
        async set(obj) {
          setCalls += 1;
          Object.assign(backing, obj);
        },
      },
    },
  };
  const store = ctx.__YTHO_TELEMETRY_STORE__.createTelemetryStore(ext);
  await store.ingest({ ts: Date.UTC(2026, 11, 19, 10, 0, 0), newSession: true, deltas: { spaNavCount: 3 } });
  const report = await store.getReport();
  assert.equal(report.totals.spaNavCount, 3);
  assert.equal(setCalls, 0, 'getReport() must not force storage.local.set');

  await store.flush();
  assert.equal(setCalls, 1, 'explicit flush() must persist dirty state once');
});

test('background.js guards session init marker, deduplicates URL check, coalesces tab activity, and caches SB categories in a bounded Map', async () => {
  const src = readText('src/background/caches.js') + '\n' + readText('extension/background.js');
  assert.ok(src.includes('lastInitSessionValue'), 'persistInitSessionMarker must guard last written value');
  assert.ok(src.includes('CAT_CACHE_MAX = 8') && src.includes('encodedCatCache = new Map()'));
  assert.equal(
    (src.match(/function onTabUpdated[\s\S]*?\n  \}/)?.[0].match(/isSupportedYouTubeUrl\(/g) || []).length,
    1,
    'onTabUpdated should call isSupportedYouTubeUrl at most once'
  );

  const sessionStore = {};
  const sessionSets = [];
  const onChangedListeners = [];
  const onUpdatedListeners = [];
  const localConfig = { configVersion: 17, enabled: true, autoDiscardBackgroundTabs: true, autoDiscardMinutes: 20 };
  let nowMs = 1_000_000;

  const ext = {
    runtime: { onInstalled: { addListener() {} }, onStartup: { addListener() {} }, onSuspend: { addListener() {} }, onMessage: { addListener() {} } },
    storage: {
      local: { async get(k) { return { [k]: localConfig }; }, async set() {} },
      session: {
        async get(k) { return { [k]: sessionStore[k] }; },
        async set(obj) {
          sessionSets.push(obj);
          Object.assign(sessionStore, obj);
        },
      },
      onChanged: { addListener(fn) { onChangedListeners.push(fn); } },
    },
    tabs: {
      onActivated: { addListener() {} },
      onUpdated: { addListener(fn) { onUpdatedListeners.push(fn); } },
      onRemoved: { addListener() {} },
      query: async () => [],
    },
    alarms: { get: async () => null, create() {}, clear: async () => {}, onAlarm: { addListener() {} } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setBadgeTextColor: async () => {} },
    declarativeNetRequest: { updateEnabledRulesets: async () => {} },
  };

  const ctx = {
    globalThis: null,
    browser: ext,
    chrome: ext,
    Date: Object.assign(function FakeDate() { return new Date(nowMs); }, { now: () => nowMs }),
    Map,
    Set,
    Math,
    Number,
    Object,
    Array,
    JSON,
    URL,
    Promise,
    RegExp,
    String,
    Boolean,
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(src, ctx, { filename: 'extension/background.js' });
  await flushMicrotasks(24);

  const initWritesAfterBoot = sessionSets.filter((s) => 'ytHyperOptBgInit' in s).length;
  assert.equal(initWritesAfterBoot, 1, 'boot writes session init marker once');

  // Redundant config change with identical autoDiscardEnabled must not rewrite ytHyperOptBgInit
  onChangedListeners[0]({ ytHyperOptConfig: { newValue: { ...localConfig, flashbangBrightness: 60 } } }, 'local');
  await flushMicrotasks(10);
  const initWritesAfterNoop = sessionSets.filter((s) => 'ytHyperOptBgInit' in s).length;
  assert.equal(initWritesAfterNoop, 1, 'unchanged autoDiscardEnabled must not rewrite session init marker');

  // Coalesce duplicate onTabUpdated activity within 1000ms
  onUpdatedListeners[0](42, { status: 'complete' }, { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
  await flushMicrotasks(10);
  const tabWritesFirst = sessionSets.filter((s) => 'ytHyperOptTabActivity' in s).length;
  assert.equal(tabWritesFirst, 1);

  nowMs += 500;
  onUpdatedListeners[0](42, { status: 'complete' }, { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
  await flushMicrotasks(10);
  const tabWritesCoalesced = sessionSets.filter((s) => 'ytHyperOptTabActivity' in s).length;
  assert.equal(tabWritesCoalesced, 1, 'duplicate activity within 1000ms should be coalesced');

  nowMs += 1000;
  onUpdatedListeners[0](42, { status: 'complete' }, { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
  await flushMicrotasks(10);
  const tabWritesAfterWindow = sessionSets.filter((s) => 'ytHyperOptTabActivity' in s).length;
  assert.equal(tabWritesAfterWindow, 2, 'activity after 1000ms window should record again');
});

test('live-chat.js stops 25s periodic fallback when retryTimer is exhausted and no chat container exists', async () => {
  const src = readText('extension/live-chat.js');
  const intervals = new Map();
  let nextId = 1;
  let clearedCount = 0;

  const ctx = {
    globalThis: null,
    chrome: {
      storage: {
        local: { async get() { return { ytHyperOptConfig: { enabled: true, pruneLiveChat: true } }; } },
        onChanged: { addListener() {} },
      },
    },
    document: {
      hidden: false,
      documentElement: { setAttribute() {}, removeAttribute() {} },
      getElementById: () => null,
      querySelector: () => null,
      addEventListener() {},
    },
    window: { addEventListener() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: () => 99,
    clearTimeout: () => {},
    setInterval: (fn) => {
      const id = nextId++;
      intervals.set(id, fn);
      return id;
    },
    clearInterval: (id) => {
      if (intervals.delete(id)) clearedCount += 1;
    },
    Promise,
    Map,
    Set,
    WeakSet,
    Array,
    Object,
    Number,
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(src, ctx, { filename: 'extension/live-chat.js' });
  await flushMicrotasks(8);

  assert.equal(intervals.size, 1, 'fallback interval should start when container is missing');
  const [, tick] = [...intervals.entries()][0];
  // Simulate retryTimer already exhausted before the 25s tick (fake setTimeout never fired; clear retry via retryTimer=null check on source)
  assert.ok(src.includes('if (domObserver || retryTimer === null) stopPeriodicFallback();'));
  // Simulate retryTimer queue draining until attempts are exhausted, then fire 25s tick
  const pendingTimeouts = [];
  const ctx2 = {
    ...ctx,
    setTimeout: (fn) => {
      pendingTimeouts.push(fn);
      return pendingTimeouts.length;
    },
  };
  intervals.clear();
  clearedCount = 0;
  ctx2.globalThis = ctx2;
  vm.runInNewContext(src, ctx2, { filename: 'extension/live-chat.js' });
  await flushMicrotasks(8);
  while (pendingTimeouts.length > 0) pendingTimeouts.shift()();
  assert.equal(intervals.size, 1);
  const [, tick2] = [...intervals.entries()][0];
  tick2();
  assert.equal(intervals.size, 0, 'periodic fallback must stop once retries are exhausted and no container exists');
  assert.equal(clearedCount, 1);
});

test('updater.js caches lastAlarmScheduled to skip redundant alarms.get calls', async () => {
  const src = readText('extension/updater.js');
  let alarmGetCalls = 0;
  let alarmCreateCalls = 0;
  const ctx = {
    globalThis: null,
    Date,
    Math,
    Number,
    Object,
    Array,
    JSON,
    URL,
    Promise,
    RegExp,
    String,
    Boolean,
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(src, ctx, { filename: 'extension/updater.js' });

  const ext = {
    runtime: { getManifest: () => ({ version: '9.9.9' }) },
    storage: {
      local: {
        async get() {
          return {
            ytHyperOptUpdateConfig: { source: 'owner/yt-hyperopt', autoCheck: true, autoApply: false },
          };
        },
        async set() {},
      },
    },
    alarms: {
      async get() {
        alarmGetCalls += 1;
        return null;
      },
      create() {
        alarmCreateCalls += 1;
      },
      async clear() {},
    },
  };
  const checker = ctx.__YTHO_UPDATER__.createUpdateChecker(ext);
  await checker.syncAlarm();
  assert.equal(alarmGetCalls, 1);
  assert.equal(alarmCreateCalls, 1);

  await checker.syncAlarm();
  assert.equal(alarmGetCalls, 1, 'second syncAlarm with unchanged state must skip alarms.get');
  assert.equal(alarmCreateCalls, 1);
});

test('content.css replaces promo :has() rule with :empty wrapper collapse and preserves section 8b [extract-overlay] centering', () => {
  const css = readText('extension/content.css');
  assert.ok(
    css.includes('html[data-ytho-trim="1"] ytd-rich-section-renderer > #content:empty'),
    'promo section rule must use zero-:has() :empty wrapper collapse'
  );
  assert.ok(
    css.includes('ytd-shorts[extract-overlay]:not([small-screen-persistent-panel]) #error-screen'),
    'section 8b [extract-overlay] #error-screen centering rule must be preserved'
  );
});

test('scripts/lint.mjs includes circular ESM import detection and passes on repo', () => {
  const lintSrc = readText('scripts/lint.mjs');
  assert.ok(lintSrc.includes('function detectImportCycles()'), 'lint.mjs must define detectImportCycles');
  const out = execFileSync(process.execPath, ['scripts/lint.mjs'], { encoding: 'utf8' });
  assert.match(out, /0 error\(s\)/);
});

test('js-minifier avoids rescanning findOuterIifeBody in loop and css-minifier drops dead identity replace', () => {
  const jsMinSrc = readText('scripts/build/js-minifier/dead-code.mjs');
  const fnBody = jsMinSrc.match(/function stripDeadTopLevelIifeDecls[\s\S]*?\n\}/)?.[0] || '';
  assert.equal(
    (fnBody.match(/findOuterIifeBody\(/g) || []).length,
    1,
    'stripDeadTopLevelIifeDecls should call findOuterIifeBody only once outside the while loop'
  );

  const sample = `(() => {
    const unusedA = 123;
    function unusedHelper() { return unusedA + 1; }
    globalThis.__ok = 42;
  })();`;
  const min = minifyJs(sample);
  assert.equal(min.includes('unusedA'), false);
  assert.equal(min.includes('unusedHelper'), false);
  assert.ok(min.includes('__ok=42'));

  const cssMinSrc = readText('scripts/build/css-minifier.mjs');
  assert.equal(cssMinSrc.includes('(m) => m'), false, 'css-minifier must not contain dead identity replace');
  assert.equal(minifyCss('.a { width: calc(100% - 0px); margin: 0px; }'), '.a{width:calc(100% - 0px);margin:0}');
});
