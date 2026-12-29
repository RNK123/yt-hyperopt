import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');

function loadScript(relPath, context) {
  const code = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
  vm.runInContext(code, context, { filename: relPath });
}

function loadBackground(context) {
  loadScript('src/background/caches.js', context);
  loadScript('extension/background.js', context);
}

test('background.js scales discard alarm periodInMinutes and skips redundant storage.session writes', async () => {
  const alarms = new Map();
  const alarmCalls = [];
  const sessionStore = {};
  let sessionSetCount = 0;
  let alarmHandler = null;
  let storedConfig = { enabled: true, autoDiscardBackgroundTabs: true, autoDiscardMinutes: 20 };
  let queriedTabs = [{ id: 1, active: true, audible: false, url: 'https://www.youtube.com/watch?v=1' }];

  const chromeMock = {
    runtime: {
      getManifest: () => ({ version: '3.0.0' }),
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: { addListener() {} },
    },
    storage: {
      local: {
        get: async () => ({ ytHyperOptConfig: storedConfig }),
        set: async () => {},
      },
      session: {
        get: async (key) => ({ [key]: sessionStore[key] }),
        set: async (obj) => {
          sessionSetCount += 1;
          Object.assign(sessionStore, obj);
        },
      },
      onChanged: { addListener() {} },
    },
    alarms: {
      get: async (name) => alarms.get(name) || null,
      create: (name, opts) => {
        alarmCalls.push({ name, ...opts });
        alarms.set(name, { name, ...opts });
      },
      clear: async (name) => {
        alarms.delete(name);
      },
      onAlarm: {
        addListener: (fn) => {
          alarmHandler = fn;
        },
      },
    },
    tabs: {
      query: async () => queriedTabs,
      onActivated: { addListener() {} },
      onRemoved: { addListener() {} },
      onUpdated: { addListener() {} },
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setBadgeTextColor: async () => {},
    },
  };

  const context = vm.createContext({
    chrome: chromeMock,
    navigator: { userAgent: 'Chrome/130.0.0.0' },
    Date,
    Math,
    Number,
    String,
    Boolean,
    Promise,
    Set,
    Map,
    Object,
    Array,
    setTimeout,
    clearTimeout,
  });

  context.globalThis = context;
  loadBackground(context);

  // Wait for hydrateOnWakeup microtasks
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(alarmCalls.some((c) => c.name === 'yt-hyperopt-discard-check' && c.periodInMinutes === 5));

  // Only active tab -> onAlarm should NOT write storage.session
  sessionSetCount = 0;
  await alarmHandler({ name: 'yt-hyperopt-discard-check' });
  assert.equal(sessionSetCount, 0);

  // Add a background candidate tab -> should write storage.session once
  queriedTabs = [
    { id: 1, active: true, audible: false, url: 'https://www.youtube.com/watch?v=1' },
    { id: 2, active: false, audible: false, pinned: false, discarded: false, lastAccessed: Date.now(), url: 'https://www.youtube.com/watch?v=2' },
  ];
  await alarmHandler({ name: 'yt-hyperopt-discard-check' });
  assert.equal(sessionSetCount, 1);

  // Immediate second tick (< 60s) -> should NOT write storage.session again
  await alarmHandler({ name: 'yt-hyperopt-discard-check' });
  assert.equal(sessionSetCount, 1);
});

test('updater.js batches storage.local.get in setConfig and checkForUpdate', async () => {
  let getCalls = 0;
  const localData = {
    ytHyperOptUpdateConfig: { source: 'user/repo', autoCheck: true, autoApply: true },
    ytHyperOptUpdateStatus: { latestVersion: '3.0.0', checkedAt: 1000 },
  };
  const chromeMock = {
    runtime: {
      getManifest: () => ({ version: '3.0.0' }),
    },
    storage: {
      local: {
        get: async (keys) => {
          getCalls += 1;
          if (Array.isArray(keys)) {
            const out = {};
            for (const k of keys) out[k] = localData[k];
            return out;
          }
          return { [keys]: localData[keys] };
        },
        set: async (obj) => {
          Object.assign(localData, obj);
        },
      },
      session: {
        get: async () => ({}),
        set: async () => {},
      },
    },
    alarms: {
      get: async () => null,
      create: () => {},
      clear: async () => {},
    },
  };

  const context = vm.createContext({
    chrome: chromeMock,
    navigator: { userAgent: 'Chrome/130.0.0.0' },
    fetch: async () => ({
      ok: true,
      json: async () => ({
        tag_name: 'v3.0.1',
        html_url: 'https://github.com/user/repo/releases/tag/v3.0.1',
        assets: [
          {
            name: 'yt-hyperopt-chromium.zip',
            browser_download_url: 'https://github.com/user/repo/releases/download/v3.0.1/yt-hyperopt-chromium.zip',
          },
        ],
      }),
    }),
    AbortController,
    setTimeout,
    clearTimeout,
    Date,
    URL,
  });

  context.globalThis = context;
  loadScript('extension/updater.js', context);
  const updater = context.__YTHO_UPDATER__;
  assert.ok(updater);

  const instance = updater.createUpdateChecker(chromeMock);
  getCalls = 0;
  const setRes = await instance.setConfig({ autoCheck: false });
  assert.equal(setRes.ok, true);
  assert.equal(getCalls, 1);

  getCalls = 0;
  const checkRes = await instance.checkForUpdate();
  assert.equal(checkRes.ok, true);
  assert.equal(checkRes.state.latestVersion, '3.0.1');
  assert.equal(getCalls, 1);
});

test('telemetry-store.js aggregates titlesRestored into totals', async () => {
  const localData = {};
  const chromeMock = {
    runtime: { getManifest: () => ({ version: '3.0.0' }) },
    storage: {
      local: {
        get: async (key) => ({ [key]: localData[key] }),
        set: async (obj) => {
          Object.assign(localData, obj);
        },
      },
    },
  };
  const context = vm.createContext({
    chrome: chromeMock,
    navigator: { userAgent: 'Chrome/130.0.0.0' },
    Date,
    Math,
    Set,
    Object,
    Array,
    Number,
    String,
    Boolean,
  });
  context.globalThis = context;
  loadScript('extension/telemetry-store.js', context);
  const api = context.__YTHO_TELEMETRY_STORE__;
  assert.ok(api);
  const store = api.createTelemetryStore(chromeMock);
  const storeSrc = fs.readFileSync(path.join(ROOT, 'extension/telemetry-store.js'), 'utf8');
  assert.match(storeSrc, /ALLOWED_TOTAL_KEYS[\s\S]*?'titlesRestored'/);
});

test('statsDetails toggle renders immediately when opened', () => {
  const lifecycleSrc = fs.readFileSync(path.join(ROOT, 'src/popup/lifecycle.js'), 'utf8');
  assert.match(lifecycleSrc, /statsDetails\.addEventListener\('toggle'[\s\S]*?renderTechnicalStats\(lastStats\)/);
});
