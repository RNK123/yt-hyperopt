import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { installTelemetryCollector } from '../src/core/telemetry-collector.js';
import { installTimerScheduler } from '../src/core/timer-scheduler.js';
import { installSponsorBlock } from '../src/core/sponsorblock.js';
import { psWrapTextEncode } from '../src/core/player-shield/payload.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeEventRegistry() {
  const listeners = new Set();
  const addCalls = [];
  const removeCalls = [];
  return {
    listeners,
    addCalls,
    removeCalls,
    addListener(fn, extra) {
      addCalls.push({ fn, extra });
      listeners.add(fn);
    },
    removeListener(fn) {
      removeCalls.push(fn);
      listeners.delete(fn);
    },
    emit(...args) {
      for (const fn of [...listeners]) fn(...args);
    },
  };
}

test('1. MV3 background SW attaches tab listeners synchronously at boot, detaches when autoDiscard=false, and re-attaches idempotently', async () => {
  const onActivated = makeEventRegistry();
  const onUpdated = makeEventRegistry();
  const onRemoved = makeEventRegistry();
  const onChanged = makeEventRegistry();
  const onMessage = makeEventRegistry();
  const onInstalled = makeEventRegistry();
  const onStartup = makeEventRegistry();
  const onAlarm = makeEventRegistry();

  const localStore = { ytHyperOptConfig: { enabled: true, autoDiscardBackgroundTabs: false } };
  const sessionStore = {};

  const chromeMock = {
    runtime: {
      onInstalled,
      onStartup,
      onMessage,
      getManifest: () => ({ version: '1.0.0' }),
    },
    storage: {
      local: {
        get: async (k) => (typeof k === 'string' ? { [k]: localStore[k] } : { ...localStore }),
        set: async (obj) => Object.assign(localStore, obj),
      },
      session: {
        get: async (k) => (typeof k === 'string' ? { [k]: sessionStore[k] } : { ...sessionStore }),
        set: async (obj) => Object.assign(sessionStore, obj),
      },
      onChanged,
    },
    tabs: { onActivated, onUpdated, onRemoved, query: async () => [] },
    alarms: { onAlarm, create: async () => {}, clear: async () => true, get: async () => null },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    declarativeNetRequest: { updateEnabledRulesets: async () => {} },
  };

  const sandbox = {
    globalThis: null,
    chrome: chromeMock,
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Date,
    Object,
    Array,
    Map,
    Set,
    Number,
    Boolean,
    String,
    Math,
    URL,
    navigator: { userAgent: 'Chrome/130.0.0.0' },
  };
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'extension/telemetry-store.js'), 'utf8'), ctx);
  vm.runInContext(
    fs.readFileSync(path.join(ROOT, 'src/background/caches.js'), 'utf8') +
      '\n' +
      fs.readFileSync(path.join(ROOT, 'extension/background.js'), 'utf8'),
    ctx
  );

  // Synchronously attached at top level per MV3 spec
  assert.equal(onActivated.addCalls.length, 1);
  assert.equal(onUpdated.addCalls.length, 1);
  assert.equal(onRemoved.addCalls.length, 1);

  // Wait for hydrateOnWakeup -> initBackgroundState -> syncAllFromConfig(autoDiscard=false)
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(onActivated.listeners.size, 0, 'tabs.onActivated detached when autoDiscard=false');
  assert.equal(onUpdated.listeners.size, 0, 'tabs.onUpdated detached when autoDiscard=false');
  assert.equal(onRemoved.listeners.size, 0, 'tabs.onRemoved detached when autoDiscard=false');

  // Enable autoDiscardBackgroundTabs via storage.onChanged -> re-attaches idempotently
  onChanged.emit({ ytHyperOptConfig: { newValue: { enabled: true, autoDiscardBackgroundTabs: true } } }, 'local');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(onActivated.listeners.size, 1);
  assert.equal(onUpdated.listeners.size, 1);
  assert.equal(onRemoved.listeners.size, 1);

  // Repeated enable does not double-attach
  const prevAdds = onActivated.addCalls.length;
  onChanged.emit({ ytHyperOptConfig: { newValue: { enabled: true, autoDiscardBackgroundTabs: true } } }, 'local');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(onActivated.addCalls.length, prevAdds);
});

test('2. Telemetry collector uses 180s interval, skips visibilitychange below threshold, flushes on alert/pagehide; store flushes onSuspend', async () => {
  const listeners = new Map();
  const dispatched = [];
  let intervalDelay = null;
  const doc = {
    hidden: false,
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    removeEventListener() {},
  };
  const win = {
    location: { pathname: '/watch' },
    performance: { now: () => 1000 },
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    dispatchEvent(ev) {
      dispatched.push(ev);
      return true;
    },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    removeEventListener() {},
  };
  win.top = win;

  const stats = { telemetrySilenced: 0, playerShieldRecoveries: 0, hardResetsTriggered: 0 };
  const natives = {
    setInterval(fn, ms) {
      intervalDelay = ms;
      return 1;
    },
    clearInterval() {},
  };

  const collector = installTelemetryCollector({ win, doc, stats, natives });
  assert.equal(intervalDelay, 180_000, 'TELEMETRY_FLUSH_INTERVAL_MS should be 180_000');

  // Below threshold (3 dirty counters) -> visibilitychange to hidden skips flush
  stats.telemetrySilenced = 3;
  doc.hidden = true;
  for (const fn of listeners.get('visibilitychange') || []) fn();
  assert.equal(dispatched.length, 0, 'should skip flush on visibilitychange below threshold');

  // Reach threshold (>= 10) -> visibilitychange flushes
  stats.telemetrySilenced = 12;
  for (const fn of listeners.get('visibilitychange') || []) fn();
  assert.equal(dispatched.length, 1, 'should flush on visibilitychange at/above threshold');

  // Alert/event -> visibilitychange flushes even with 0 counter delta
  collector.recordEvent('runtime', 'error', 'test');
  for (const fn of listeners.get('visibilitychange') || []) fn();
  assert.equal(dispatched.length, 2, 'should flush on visibilitychange when alert/event exists');

  // pagehide always flushes
  stats.telemetrySilenced = 13;
  for (const fn of listeners.get('pagehide') || []) fn();
  assert.equal(dispatched.length, 3, 'pagehide must always flush');
  collector.destroy();

  // telemetry-store.js: 15s debounce + onSuspend flush
  const onSuspend = makeEventRegistry();
  let setCalls = 0;
  const storeExt = {
    runtime: { onSuspend, getManifest: () => ({ version: '1.0.0' }) },
    storage: {
      local: {
        get: async () => ({}),
        set: async () => { setCalls += 1; },
      },
    },
  };
  const storeSandbox = { globalThis: null, setTimeout, clearTimeout, Date, Object, Array, Set, Number, Boolean, String, Math, Promise, navigator: { userAgent: 'Chrome/130' } };
  storeSandbox.globalThis = storeSandbox;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'extension/telemetry-store.js'), 'utf8'), storeSandbox);
  const store = storeSandbox.__YTHO_TELEMETRY_STORE__.createTelemetryStore(storeExt);
  await store.ingest({ ts: Date.now(), newSession: true, deltas: { telemetrySilenced: 1 } });
  assert.equal(setCalls, 0, 'write should be debounced');
  onSuspend.emit();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(setCalls, 1, 'onSuspend must flush pending telemetry write');
});

test('3. extension/dnr-telemetry.json is valid 31-rule JSON and leaves /generate_204 and log_event unblocked at DNR layer', () => {
  const raw = fs.readFileSync(path.join(ROOT, 'extension/dnr-telemetry.json'), 'utf8');
  const rules = JSON.parse(raw);
  assert.ok(Array.isArray(rules));
  assert.equal(rules.length, 31, 'dnr-telemetry.json must maintain the 31-rule schema');
  const ids = new Set(rules.map((r) => r.id));
  assert.equal(ids.size, rules.length, 'all DNR rule IDs must be unique');
  assert.equal(rules.some((r) => String(r.condition?.urlFilter || '').includes('generate_204')), false, 'must not block /generate_204 in DNR (handled in MAIN world so offline probes pass)');
  assert.equal(rules.some((r) => String(r.condition?.urlFilter || '').includes('log_event')), false);
});

test('4. Foreground setInterval 500-5000ms coalesces on master ticker at exact cadence; <500ms stays unbucketed', () => {
  let now = 1000;
  const nativeIntervals = new Map();
  let nextNativeId = 1;
  const doc = {
    hidden: false,
    readyState: 'complete',
    addEventListener() {},
    removeEventListener() {},
  };
  const win = {
    performance: { now: () => now },
  };
  const natives = {
    setInterval(fn, ms) {
      const id = nextNativeId++;
      nativeIntervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) {
      nativeIntervals.delete(id);
    },
    setTimeout() { return 1; },
    clearTimeout() {},
  };
  const config = { enabled: true, timerScheduler: true, backgroundIntervalFloorMs: 2000 };
  const stats = { backgroundTimersThrottled: 0, bucketedIntervalsActive: 0 };

  installTimerScheduler({ win, doc, config, stats, natives });

  let fastCalls = 0;
  let midCalls = 0;
  let slowCalls = 0;

  win.setInterval(() => { fastCalls += 1; }, 100);
  win.setInterval(() => { midCalls += 1; }, 500);
  win.setInterval(() => { slowCalls += 1; }, 1000);

  // 1 native interval for 100ms + 1 shared master ticker at 500ms (NOT clamped to 2000ms background floor!)
  assert.equal(nativeIntervals.size, 2);
  assert.equal(stats.bucketedIntervalsActive, 2);
  const delays = [...nativeIntervals.values()].map((v) => v.ms).sort((a, b) => a - b);
  assert.deepEqual(delays, [100, 500]);

  const master = [...nativeIntervals.values()].find((v) => v.ms === 500);
  now = 1500;
  master.fn();
  assert.equal(midCalls, 1);
  assert.equal(slowCalls, 0);

  now = 2000;
  master.fn();
  assert.equal(midCalls, 2);
  assert.equal(slowCalls, 1);
  assert.equal(fastCalls, 0);
  assert.equal(stats.backgroundTimersThrottled, 0);
});

test('5. SponsorBlock detaches timeupdate past last segment and re-attaches on rewind to skip reliably', async () => {
  const videoListeners = new Map();
  const video = {
    currentTime: 0,
    duration: 120,
    readyState: 4,
    paused: false,
    playbackRate: 1,
    isConnected: true,
    addEventListener(ev, fn) {
      if (!videoListeners.has(ev)) videoListeners.set(ev, new Set());
      videoListeners.get(ev).add(fn);
    },
    removeEventListener(ev, fn) {
      videoListeners.get(ev)?.delete(fn);
    },
    emit(ev) {
      for (const fn of [...(videoListeners.get(ev) || [])]) fn();
    },
  };

  const doc = {
    hidden: false,
    readyState: 'complete',
    body: { appendChild() {} },
    documentElement: { appendChild() {} },
    createElement: () => ({
      style: {},
      className: '',
      textContent: '',
      appendChild() {},
      addEventListener() {},
      remove() {},
      setAttribute() {},
    }),
    getElementById: (id) =>
      id === 'movie_player' ? { appendChild() {}, classList: { contains: () => false }, querySelector: () => null } : null,
    querySelector: (sel) => (sel.includes('video') ? video : null),
    addEventListener() {},
    removeEventListener() {},
  };
  const win = {
    crypto: globalThis.crypto,
    location: { href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', pathname: '/watch', search: '?v=dQw4w9WgXcQ' },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
  };
  const config = { enabled: true, sponsorBlock: true, sponsorBlockCategories: ['sponsor'] };
  const stats = { sponsorsSkipped: 0, sponsorSecondsSaved: 0 };
  const natives = {
    setTimeout: () => 1,
    clearTimeout() {},
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => [{ videoID: 'dQw4w9WgXcQ', segments: [{ UUID: 'seg-1', category: 'sponsor', segment: [10, 20] }] }],
    }),
  };

  installSponsorBlock({ win, doc, config, stats, natives });
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(videoListeners.get('timeupdate')?.size || 0, 1, 'timeupdate attached while segment ahead');

  // Move past last segment (25s > 20s) -> timeupdate should detach
  video.currentTime = 25;
  video.emit('timeupdate');
  assert.equal(videoListeners.get('timeupdate')?.size || 0, 0, 'timeupdate detached past last segment');

  // Rewind before segment (5s) -> seeking re-attaches timeupdate
  video.currentTime = 5;
  video.emit('seeking');
  assert.equal(videoListeners.get('timeupdate')?.size || 0, 1, 'timeupdate re-attached on seeking before segment');

  // Enter segment (11s) -> skips to 20s and detaches again
  video.currentTime = 11;
  video.emit('timeupdate');
  assert.equal(video.currentTime, 20, 'segment skipped after rewind');
  assert.equal(stats.sponsorsSkipped, 1);
  assert.equal(videoListeners.get('timeupdate')?.size || 0, 0, 'timeupdate detached again after skipping last segment');
});

test('6. psWrapTextEncode fast-rejects short and non-context JSON while still patching valid player payloads', () => {
  let patchCalls = 0;
  class MockTE {
    encode(str) {
      return new TextEncoder().encode(str);
    }
  }
  const config = { enabled: true, proactiveAdShield: true };
  psWrapTextEncode(MockTE.prototype, config, {
    isActive: () => true,
    patchJsonStringBody(str) {
      patchCalls += 1;
      return str.replace('"videoId":"abc"', '"videoId":"patched"');
    },
    hasRecentJson: () => false,
    onEncoded: (out) => out,
  });

  const te = new MockTE();
  // Short JSON (< 120 chars) -> fast-rejected
  te.encode('{"context":{"client":{}},"contentPlaybackContext":{}}');
  assert.equal(patchCalls, 0);

  // Large JSON without "context" -> fast-rejected
  const nonContext = JSON.stringify({ events: 'x'.repeat(200), contentPlaybackContext: {} });
  assert.ok(nonContext.length >= 120);
  te.encode(nonContext);
  assert.equal(patchCalls, 0);

  // Valid player JSON with "context" and "contentPlaybackContext" (>= 120 chars) -> patched
  const validPlayer = JSON.stringify({
    context: { client: { clientName: 'WEB', clientVersion: '2.20260101.00.00' } },
    videoId: 'abc',
    playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
  });
  assert.ok(validPlayer.length >= 120);
  const out = te.encode(validPlayer);
  assert.equal(patchCalls, 1);
  assert.ok(new TextDecoder().decode(out).includes('"videoId":"patched"'));
});
