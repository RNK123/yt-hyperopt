import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { performance } from 'node:perf_hooks';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CONFIG, loadConfig, saveConfig, sanitizeConfig } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installYtcfgPatcher, patchSerializedPlayerFlags } from '../src/core/ytcfg-patcher.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const CHROMIUM_CORE = path.join(ROOT, 'dist', 'chromium-extension', 'core.js');
const CHROMIUM_BG = path.join(ROOT, 'dist', 'chromium-extension', 'background.js');
const CHROMIUM_CFG = path.join(ROOT, 'dist', 'chromium-extension', 'config-shared.js');
const CHROMIUM_TS = path.join(ROOT, 'dist', 'chromium-extension', 'telemetry-store.js');

function median(arr) {
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = sorted.length >>> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function makeFakeElement(tag = 'div') {
  const attrs = new Map();
  const children = [];
  const styleMap = new Map();
  return {
    tagName: tag.toUpperCase(),
    nodeName: tag.toUpperCase(),
    nodeType: 1,
    children,
    childNodes: children,
    style: {
      setProperty(k, v) { styleMap.set(k, v); },
      removeProperty(k) { styleMap.delete(k); },
      getPropertyValue(k) { return styleMap.get(k) || ''; },
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    removeAttribute(k) { attrs.delete(k); },
    hasAttribute(k) { return attrs.has(k); },
    appendChild(child) { children.push(child); child.parentNode = this; return child; },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx !== -1) children.splice(idx, 1);
      return child;
    },
    insertBefore(child) { children.unshift(child); child.parentNode = this; return child; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getElementsByTagName() { return []; },
    addEventListener() {},
    removeEventListener() {},
    remove() {},
    contains() { return false; },
    cloneNode() { return makeFakeElement(tag); },
  };
}

function createDocumentStartSandbox(urlStr = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ') {
  const urlObj = new URL(urlStr);
  const store = new Map();
  const sstore = new Map();
  const listeners = new Map();
  const docListeners = new Map();

  const htmlEl = makeFakeElement('html');
  const headEl = makeFakeElement('head');
  htmlEl.appendChild(headEl);

  const doc = {
    readyState: 'loading',
    visibilityState: 'visible',
    hidden: false,
    documentElement: htmlEl,
    head: headEl,
    body: null,
    cookie: '',
    createElement(tag) { return makeFakeElement(tag); },
    createTextNode(t) { return { nodeType: 3, textContent: t }; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getElementById() { return null; },
    getElementsByTagName() { return []; },
    addEventListener(type, fn) {
      let arr = docListeners.get(type);
      if (!arr) { arr = []; docListeners.set(type, arr); }
      arr.push(fn);
    },
    removeEventListener(type, fn) {
      const arr = docListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx !== -1) arr.splice(idx, 1);
    },
    dispatchEvent() { return true; },
  };

  class FakeCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }
  class FakeMutationObserver {
    constructor(cb) { this._cb = cb; }
    observe() {}
    disconnect() {}
    takeRecords() { return []; }
  }
  class FakeIntersectionObserver {
    constructor(cb) { this._cb = cb; }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  class FakeResizeObserver {
    constructor(cb) { this._cb = cb; }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  class FakeXHR {
    open() {}
    send() {}
    setRequestHeader() {}
    addEventListener() {}
  }

  let nextTimerId = 1;
  const noopFetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () => '{}',
    json: async () => ({}),
    clone() { return this; },
  });

  const sandbox = {
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    Uint32Array,
    Int32Array,
    Float64Array,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Promise,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    TypeError,
    console: { log() {}, warn() {}, error() {}, debug() {}, info() {} },
    document: doc,
    location: {
      href: urlObj.href,
      origin: urlObj.origin,
      protocol: urlObj.protocol,
      host: urlObj.host,
      hostname: urlObj.hostname,
      pathname: urlObj.pathname,
      search: urlObj.search,
      hash: urlObj.hash,
    },
    navigator: {
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      hardwareConcurrency: 6,
      deviceMemory: 8,
      sendBeacon: () => true,
      mediaCapabilities: { decodingInfo: async () => ({ supported: true, smooth: true, powerEfficient: true }) },
    },
    performance: {
      now: () => performance.now(),
      timeOrigin: Date.now(),
      memory: { usedJSHeapSize: 48 * 1048576 },
      getEntriesByType: () => [],
      mark() {},
      measure() {},
    },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: (k) => { store.delete(k); },
    },
    sessionStorage: {
      getItem: (k) => (sstore.has(k) ? sstore.get(k) : null),
      setItem: (k, v) => { sstore.set(k, String(v)); },
      removeItem: (k) => { sstore.delete(k); },
    },
    history: {
      pushState() {},
      replaceState() {},
      state: null,
    },
    screen: { width: 1920, height: 1080 },
    innerWidth: 1920,
    innerHeight: 1080,
    devicePixelRatio: 1,
    setTimeout: () => nextTimerId++,
    clearTimeout: () => {},
    setInterval: () => nextTimerId++,
    clearInterval: () => {},
    requestAnimationFrame: () => nextTimerId++,
    cancelAnimationFrame: () => {},
    requestIdleCallback: () => nextTimerId++,
    cancelIdleCallback: () => {},
    queueMicrotask: () => {},
    fetch: noopFetch,
    XMLHttpRequest: FakeXHR,
    CustomEvent: FakeCustomEvent,
    Event: FakeCustomEvent,
    MutationObserver: FakeMutationObserver,
    IntersectionObserver: FakeIntersectionObserver,
    ResizeObserver: FakeResizeObserver,
    Response: globalThis.Response,
    Request: globalThis.Request,
    Headers: globalThis.Headers,
    AbortController: globalThis.AbortController,
    addEventListener(type, fn) {
      let arr = listeners.get(type);
      if (!arr) { arr = []; listeners.set(type, arr); }
      arr.push(fn);
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx !== -1) arr.splice(idx, 1);
    },
    dispatchEvent() { return true; },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };

  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.top = sandbox;
  sandbox.parent = sandbox;
  sandbox.globalThis = sandbox;
  return sandbox;
}

function buildRealisticYtcfg(flagCount = 1500) {
  const expFlags = {};
  const serParts = [];
  for (let i = 0; i < flagCount; i++) {
    const k = `web_experiment_flag_${i}_enabled`;
    expFlags[k] = i % 3 === 0;
    serParts.push(`${k}=${i % 3 === 0 ? 'true' : 'false'}`);
  }
  // Include real flags that ytcfg-patcher targets
  expFlags.enable_cinematic_lighting = true;
  expFlags.kevlar_watch_cinematics = true;
  expFlags.web_enable_lottie_animations = true;
  expFlags.html5_log_rebuffer_events = 10;
  expFlags.kevlar_use_ytd_player = true;
  serParts.push(
    'enable_cinematic_lighting=true',
    'kevlar_watch_cinematics=true',
    'html5_log_rebuffer_events=10',
    'html5_enable_qoe_pings=true',
    'web_player_enable_ambient_mode=true'
  );
  const data = {
    EXPERIMENT_FLAGS: expFlags,
    PLAYER_JS_URL: '/s/player/abcdef12/player_ias.vflset/en_US/base.js',
    PLAYER_CSS_URL: '/s/player/abcdef12/www-player.css',
    LOG_CLIENT_SIDE_EVENTS: true,
    CSI_SERVICE_NAME: 'youtube',
    WEB_PLAYER_CONTEXT_CONFIGS: {
      WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH: {
        jsUrl: '/s/player/abcdef12/player_ias.vflset/en_US/base.js',
        cssUrl: '/s/player/abcdef12/www-player.css',
        serializedExperimentFlags: serParts.join('&'),
      },
    },
  };
  return {
    data_: data,
    get(k) { return data[k]; },
    set(a, b) {
      if (typeof a === 'string') {
        data[a] = b;
      } else if (a && typeof a === 'object') {
        Object.assign(data, a);
      }
    },
  };
}

function benchSync(name, fn, { warmup = 5, iters = 25, setup = null } = {}) {
  for (let i = 0; i < warmup; i++) {
    const arg = setup ? setup() : undefined;
    fn(arg);
  }
  if (typeof globalThis.gc === 'function') globalThis.gc();
  const times = [];
  const memBefore = process.memoryUsage().heapUsed;
  for (let i = 0; i < iters; i++) {
    const arg = setup ? setup() : undefined;
    const t0 = performance.now();
    fn(arg);
    times.push(performance.now() - t0);
  }
  const memAfter = process.memoryUsage().heapUsed;
  return {
    name,
    msPerOp: median(times),
    heapBytesPerOp: Math.max(0, Math.round((memAfter - memBefore) / iters)),
  };
}

async function benchAsync(name, fn, { warmup = 3, iters = 15, setup = null } = {}) {
  for (let i = 0; i < warmup; i++) {
    const arg = setup ? setup() : undefined;
    await fn(arg);
  }
  if (typeof globalThis.gc === 'function') globalThis.gc();
  const times = [];
  const memBefore = process.memoryUsage().heapUsed;
  for (let i = 0; i < iters; i++) {
    const arg = setup ? setup() : undefined;
    const t0 = performance.now();
    await fn(arg);
    times.push(performance.now() - t0);
  }
  const memAfter = process.memoryUsage().heapUsed;
  return {
    name,
    msPerOp: median(times),
    heapBytesPerOp: Math.max(0, Math.round((memAfter - memBefore) / iters)),
  };
}

function createSwSandbox(cfgSrc, tsSrc) {
  const storageData = new Map();
  const sessionData = new Map();
  const msgListeners = [];
  const noopEvent = () => ({ addListener() {}, removeListener() {} });

  const chromeStub = {
    runtime: {
      id: 'bench-ext-id',
      lastError: null,
      onMessage: { addListener: (fn) => msgListeners.push(fn) },
      onInstalled: noopEvent(),
      onStartup: noopEvent(),
      onSuspend: noopEvent(),
      getManifest: () => ({ version: '1.0.0' }),
    },
    storage: {
      local: {
        get: (keys, cb) => {
          const out = {};
          const list = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys || {});
          for (const k of list) if (storageData.has(k)) out[k] = storageData.get(k);
          if (cb) cb(out);
          return Promise.resolve(out);
        },
        set: (obj, cb) => {
          for (const [k, v] of Object.entries(obj || {})) storageData.set(k, v);
          if (cb) cb();
          return Promise.resolve();
        },
        remove: (keys, cb) => {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) storageData.delete(k);
          if (cb) cb();
          return Promise.resolve();
        },
      },
      session: {
        get: (keys, cb) => {
          const out = {};
          const list = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys || {});
          for (const k of list) if (sessionData.has(k)) out[k] = sessionData.get(k);
          if (cb) cb(out);
          return Promise.resolve(out);
        },
        set: (obj, cb) => {
          for (const [k, v] of Object.entries(obj || {})) sessionData.set(k, v);
          if (cb) cb();
          return Promise.resolve();
        },
      },
      onChanged: noopEvent(),
    },
    tabs: {
      query: (_q, cb) => { if (cb) cb([]); return Promise.resolve([]); },
      onUpdated: noopEvent(),
      onRemoved: noopEvent(),
      onActivated: noopEvent(),
      sendMessage: () => Promise.resolve({}),
    },
    alarms: {
      create: () => Promise.resolve(),
      clear: () => Promise.resolve(true),
      get: () => Promise.resolve(null),
      onAlarm: noopEvent(),
    },
    declarativeNetRequest: {
      updateEnabledRulesets: () => Promise.resolve(),
      getEnabledRulesets: () => Promise.resolve(['telemetry_rules']),
    },
  };

  const sandbox = {
    console: { log() {}, warn() {}, error() {}, debug() {}, info() {} },
    chrome: chromeStub,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    fetch: async () => ({ ok: true, status: 200, json: async () => [], text: async () => '[]' }),
    URL,
    URLSearchParams,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Promise,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    importScripts(file) {
      if (file === 'config-shared.js') vm.runInContext(cfgSrc, ctx, { filename: 'config-shared.js' });
      if (file === 'telemetry-store.js') vm.runInContext(tsSrc, ctx, { filename: 'telemetry-store.js' });
    },
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  return { ctx, msgListeners };
}

export async function run() {
  if (!fs.existsSync(CHROMIUM_CORE)) {
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build.mjs')], { cwd: ROOT, stdio: 'ignore' });
  }
  const coreSrc = fs.readFileSync(CHROMIUM_CORE, 'utf8');
  const bgSrc = fs.readFileSync(CHROMIUM_BG, 'utf8');
  const cfgSrc = fs.readFileSync(CHROMIUM_CFG, 'utf8');
  const tsSrc = fs.readFileSync(CHROMIUM_TS, 'utf8');

  const results = [];

  // 1. Cold compile + evaluate + bootstrap on /watch at document_start (excluding vm.createContext harness)
  results.push(
    benchSync(
      'core_vm_compile_eval_watch',
      ({ sb, ctx }) => {
        vm.runInContext(coreSrc, ctx, { filename: 'core.js' });
        if (!sb.__YT_HYPEROPT_BOOTED__) throw new Error('core.js failed to boot');
      },
      {
        warmup: 3,
        iters: 15,
        setup: () => {
          const sb = createDocumentStartSandbox('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
          return { sb, ctx: vm.createContext(sb) };
        },
      }
    )
  );

  // 2. Cold compile + evaluate + bootstrap on / (home) at document_start (excluding vm.createContext harness)
  results.push(
    benchSync(
      'core_vm_compile_eval_home',
      ({ sb, ctx }) => {
        vm.runInContext(coreSrc, ctx, { filename: 'core.js' });
        if (!sb.__YT_HYPEROPT_BOOTED__) throw new Error('core.js failed to boot');
      },
      {
        warmup: 3,
        iters: 15,
        setup: () => {
          const sb = createDocumentStartSandbox('https://www.youtube.com/');
          return { sb, ctx: vm.createContext(sb) };
        },
      }
    )
  );

  // 3. ytcfg flag patching on realistic ~1500-flag ytcfg object (excluding fixture setup)
  results.push(
    benchSync(
      'ytcfg_patch_1500_flags',
      ({ sb, ctx }) => {
        const handle = installYtcfgPatcher(ctx);
        handle.patchNow?.();
        sb.ytcfg.set({ EXPERIMENT_FLAGS: { enable_cinematic_lighting: true, kevlar_watch_cinematics: true } });
      },
      {
        warmup: 5,
        iters: 40,
        setup: () => {
          const sb = createDocumentStartSandbox('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
          sb.ytcfg = buildRealisticYtcfg(1500);
          const ctx = {
            win: sb,
            doc: sb.document,
            config: { ...DEFAULT_CONFIG, sponsorBlockCategories: [...DEFAULT_CONFIG.sponsorBlockCategories] },
            stats: createStats(),
            natives: {
              setTimeout: sb.setTimeout,
              clearTimeout: sb.clearTimeout,
              setInterval: sb.setInterval,
              clearInterval: sb.clearInterval,
              fetch: sb.fetch,
            },
            onDomReady: () => {},
          };
          return { sb, ctx };
        },
      }
    )
  );

  // 4. page-load-accelerator warmup decisions (excluding sandbox setup)
  results.push(
    benchSync(
      'pla_warmup_decisions',
      (ctx) => {
        const pla = installPageLoadAccelerator(ctx);
        pla.injectPreconnect('https://i.ytimg.com');
        pla.injectPreconnect('https://rr1---sn-4g5e6nsz.googlevideo.com');
        pla.onPlayerAssetsDiscovered(
          '/s/player/abcdef12/player_ias.vflset/en_US/base.js',
          '/s/player/abcdef12/www-player.css'
        );
        pla.warmPlayerAssetsForIntent();
      },
      {
        warmup: 5,
        iters: 60,
        setup: () => {
          const sb = createDocumentStartSandbox('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
          return {
            win: sb,
            doc: sb.document,
            config: { ...DEFAULT_CONFIG, sponsorBlockCategories: [...DEFAULT_CONFIG.sponsorBlockCategories] },
            stats: createStats(),
            natives: {
              setTimeout: sb.setTimeout,
              clearTimeout: sb.clearTimeout,
              setInterval: sb.setInterval,
              clearInterval: sb.clearInterval,
              fetch: sb.fetch,
              requestIdleCallback: sb.requestIdleCallback,
              cancelIdleCallback: sb.cancelIdleCallback,
            },
            onDomReady: () => {},
          };
        },
      }
    )
  );

  // 5. config + stats load/save/sanitize
  results.push(
    benchSync(
      'config_stats_load_save',
      () => {
        const map = new Map();
        const storage = {
          getItem: (k) => (map.has(k) ? map.get(k) : null),
          setItem: (k, v) => map.set(k, String(v)),
        };
        const cfg = loadConfig(storage);
        const stats = createStats();
        cfg.backgroundIntervalFloorMs = 1500;
        saveConfig(cfg, storage);
        const cfg2 = loadConfig(storage);
        sanitizeConfig({ ...cfg2, codecPolicy: 'blockAV1' });
        if (!stats || cfg2.backgroundIntervalFloorMs !== 1500) throw new Error('config mismatch');
      },
      { warmup: 20, iters: 500 }
    )
  );

  // 6. SW cold start of background.js + message handling (excluding vm.createContext harness)
  results.push(
    await benchAsync(
      'sw_cold_start_and_msg',
      async ({ ctx, msgListeners }) => {
        vm.runInContext(bgSrc, ctx, { filename: 'background.js' });
        if (msgListeners.length === 0) throw new Error('SW did not register onMessage');
        await new Promise((resolve) => {
          let settled = false;
          const done = (res) => { if (!settled) { settled = true; resolve(res); } };
          const ret = msgListeners[0]({ type: 'GET_GLOBAL_CONFIG' }, {}, done);
          if (ret && typeof ret.then === 'function') ret.then(done);
          else if (ret !== true) done(ret);
        });
      },
      {
        warmup: 3,
        iters: 25,
        setup: () => createSwSandbox(cfgSrc, tsSrc),
      }
    )
  );

  // 7. Build script wall time (scripts/build.mjs)
  results.push(
    benchSync(
      'build_script_wall',
      () => {
        execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build.mjs')], {
          cwd: ROOT,
          stdio: 'ignore',
        });
      },
      { warmup: 1, iters: 5 }
    )
  );

  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const results = await run();
  console.log(JSON.stringify(results, null, 2));
}
