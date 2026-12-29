import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import { minifyJs } from '../scripts/build/js-minifier.mjs';
import { minifyCss } from '../scripts/build/css-minifier.mjs';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { readPopupSource } from '../src/popup/files.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

const flushMicrotasks = async (turns = 4) => {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
};

test('DNR telemetry rules preserve full host parity for /pcs/activeview and /error_204 without blocking /youtubei/v1/ paths', () => {
  const rules = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension/dnr-telemetry.json'), 'utf8'));
  const r11 = rules.find((r) => r.id === 11);
  const r13 = rules.find((r) => r.id === 13);
  const r31 = rules.find((r) => r.id === 31);
  const r32 = rules.find((r) => r.id === 32);
  assert.equal(r11?.condition?.urlFilter, '||youtube.com/pcs/activeview');
  assert.equal(r13?.condition?.urlFilter, '||youtube.com/error_204');
  assert.equal(r31?.condition?.urlFilter, '||google.com/pcs/activeview');
  assert.equal(r32?.condition?.urlFilter, '||google.com/error_204');
  for (const r of [r11, r13, r31, r32]) {
    assert.equal(r.condition.regexFilter, undefined, `rule ${r.id} should use fast urlFilter instead of regexFilter`);
    assert.equal(r.condition.urlFilter.includes('/youtubei/'), false);
  }
});

test('background.js: early-returns non-audible/non-complete tabs.onUpdated, skips double hydrate, and flushes sbL2Writer on onSuspend', async () => {
  const bgSrc =
    fs.readFileSync(path.join(ROOT, 'src/background/caches.js'), 'utf8') +
    '\n' +
    fs.readFileSync(path.join(ROOT, 'extension/background.js'), 'utf8');
  let sessionGetCount = 0;
  let sessionSetCount = 0;
  const sessionStore = { ytHyperOptBgInit: { autoDiscardEnabled: false } };
  let tabUpdatedCb = null;
  let onStartupCb = null;
  let onSuspendCb = null;
  let onMessageCb = null;
  const timeouts = new Map();
  let tid = 1;

  const ext = {
    runtime: {
      onInstalled: { addListener() {} },
      onStartup: { addListener(fn) { onStartupCb = fn; } },
      onSuspend: { addListener(fn) { onSuspendCb = fn; } },
      onMessage: { addListener(fn) { onMessageCb = fn; } },
      getManifest: () => ({ version: '9.9.1' }),
    },
    storage: {
      local: {
        async get() { return { ytHyperOptConfig: { ...DEFAULT_CONFIG } }; },
        async set() {},
      },
      session: {
        async get(key) {
          sessionGetCount += 1;
          return key in sessionStore ? { [key]: structuredClone(sessionStore[key]) } : {};
        },
        async set(obj) {
          sessionSetCount += 1;
          Object.assign(sessionStore, structuredClone(obj));
        },
      },
      onChanged: { addListener() {} },
    },
    tabs: {
      onActivated: { addListener() {} },
      onUpdated: { addListener(fn) { tabUpdatedCb = fn; } },
      onRemoved: { addListener() {} },
      query: async () => [],
    },
    alarms: { get: async () => null, create() {}, clear: async () => {}, onAlarm: { addListener() {} } },
    declarativeNetRequest: { updateEnabledRulesets: async () => {} },
    action: { setBadgeText: async () => {} },
  };

  const ctx = {
    URL,
    TextEncoder,
    crypto: globalThis.crypto,
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => [{ videoID: 'vidSuspend1', segments: [{ UUID: 'u1', category: 'sponsor', actionType: 'skip', segment: [1, 5] }] }],
    }),
    setTimeout: (fn, ms) => { const id = tid++; timeouts.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => timeouts.delete(id),
    browser: ext,
    console,
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(bgSrc, ctx);
  await flushMicrotasks();

  const getsAfterBoot = sessionGetCount;
  // Calling onStartup when already hydrated must not re-read storage.session
  onStartupCb();
  await flushMicrotasks();
  assert.equal(sessionGetCount, getsAfterBoot, 'hydrateOnWakeup must short-circuit when already hydrated');

  // Irrelevant tabs.onUpdated (title/favIconUrl/loading) must not touch tab.url getter or storage
  let urlReadCount = 0;
  const fakeTab = {
    get url() {
      urlReadCount += 1;
      return 'https://example.com/';
    },
  };
  tabUpdatedCb(99, { title: 'New Title' }, fakeTab);
  tabUpdatedCb(99, { status: 'loading' }, fakeTab);
  assert.equal(urlReadCount, 0, 'irrelevant tabs.onUpdated must early-return before reading tab.url');

  // SponsorBlock L2 pending throttled write must flush on runtime.onSuspend
  // First fetch writes immediately (lastWriteAt=0); second fetch within 1500ms is throttled/pending
  await new Promise((resolve) => {
    onMessageCb({ type: 'SB_FETCH_SEGMENTS', videoId: 'vidSuspend1', categories: ['sponsor'] }, {}, resolve);
  });
  await flushMicrotasks();
  const setsAfterFirst = sessionSetCount;
  assert.equal(setsAfterFirst, 1);

  await new Promise((resolve) => {
    onMessageCb({ type: 'SB_FETCH_SEGMENTS', videoId: 'vidSuspend2', categories: ['sponsor'] }, {}, resolve);
  });
  await flushMicrotasks();
  assert.equal(sessionSetCount, setsAfterFirst, 'second SB fetch within throttle window should be pending');

  onSuspendCb();
  await flushMicrotasks();
  assert.equal(sessionSetCount, setsAfterFirst + 1, 'runtime.onSuspend must flush pending sbL2Writer');
});

test('bridge.js: deduplicates identical SYNC_STORED_CONFIG while keeping cross-tab updates working', async () => {
  const bridgeSrc = fs.readFileSync(path.join(ROOT, 'extension/bridge.js'), 'utf8');
  const dispatched = [];
  const winListeners = new Map();
  let storageOnChangedCb = null;
  let runtimeOnMessageCb = null;

  const baseCfg = { configVersion: 14, enabled: true, codecPolicy: 'auto', sponsorBlockCategories: ['sponsor'] };

  const dispatchWinEvent = (ev) => {
    if (ev.type === 'yt-hyperopt:cmd') {
      const req = JSON.parse(ev.detail);
      dispatched.push(req);
      dispatchWinEvent({
        type: 'yt-hyperopt:res',
        detail: JSON.stringify({
          id: req.id,
          result: req.type === 'UPDATE_CONFIG' ? { stats: {}, config: { ...baseCfg, ...req.payload } } : { ok: true },
        }),
      });
    }
    for (const fn of [...(winListeners.get(ev.type) || [])]) fn(ev);
  };

  const ctx = {
    setTimeout,
    clearTimeout,
    document: { documentElement: { getAttribute: () => '1' } },
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, new Set());
      winListeners.get(t).add(fn);
    },
    removeEventListener: (t, fn) => winListeners.get(t)?.delete(fn),
    dispatchEvent: dispatchWinEvent,
    browser: {
      storage: {
        local: { get: async () => ({ ytHyperOptConfig: { ...baseCfg } }), set: async () => {} },
        onChanged: { addListener: (cb) => { storageOnChangedCb = cb; } },
      },
      runtime: {
        onMessage: { addListener: (cb) => { runtimeOnMessageCb = cb; } },
        sendMessage: async () => ({ ok: true }),
      },
    },
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInNewContext(bridgeSrc, ctx);
  await flushMicrotasks();

  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].type, 'SYNC_STORED_CONFIG');

  // Identical storage.onChanged must be deduplicated
  storageOnChangedCb({ ytHyperOptConfig: { newValue: { ...baseCfg, sponsorBlockCategories: ['sponsor'] } } }, 'local');
  await flushMicrotasks();
  assert.equal(dispatched.length, 1, 'identical SYNC_STORED_CONFIG should be skipped');

  // UPDATE_CONFIG updates lastAppliedConfig so matching storage.onChanged is skipped
  await new Promise((resolve) => {
    runtimeOnMessageCb({ type: 'UPDATE_CONFIG', payload: { codecPolicy: 'blockAV1' } }, {}, resolve);
  });
  await flushMicrotasks();
  assert.equal(dispatched.length, 2);
  storageOnChangedCb({ ytHyperOptConfig: { newValue: { ...baseCfg, codecPolicy: 'blockAV1' } } }, 'local');
  await flushMicrotasks();
  assert.equal(dispatched.length, 2, 'storage.onChanged matching UPDATE_CONFIG result should be skipped');

  // Genuine change from another tab MUST still propagate
  storageOnChangedCb({ ytHyperOptConfig: { newValue: { ...baseCfg, codecPolicy: 'forceH264' } } }, 'local');
  await flushMicrotasks();
  assert.equal(dispatched.length, 3);
  assert.equal(dispatched[2].type, 'SYNC_STORED_CONFIG');
  assert.equal(dispatched[2].payload.codecPolicy, 'forceH264');
});

test('popup lifecycle: pauses live stats polling on Advanced tab when stats-details is closed, resumes when opened or on Essential tab', async () => {
  const popupSrc = readPopupSource(ROOT);
  const els = new Map();
  const makeEl = (tag, id = '') => {
    const classes = new Set();
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      id,
      type: '',
      value: '',
      textContent: '',
      checked: false,
      disabled: false,
      open: false,
      children: [],
      parentNode: null,
      classList: {
        add(...ns) { for (const n of ns) if (n) classes.add(n); },
        remove(...ns) { for (const n of ns) classes.delete(n); },
        contains(n) { return classes.has(n); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      appendChild(c) { c.parentNode = el; el.children.push(c); return c; },
      addEventListener(t, fn) {
        if (!listeners.has(t)) listeners.set(t, []);
        listeners.get(t).push(fn);
      },
      dispatch(t, ev = {}) {
        for (const fn of listeners.get(t) || []) fn({ type: t, target: el, preventDefault() {}, ...ev });
      },
    };
    return el;
  };
  const reg = (id, tag = 'div', cls = '') => {
    const el = makeEl(tag, id);
    for (const c of cls.split(/\s+/).filter(Boolean)) el.classList.add(c);
    els.set(id, el);
    return el;
  };

  for (const [id, tag, cls] of [
    ['toggle-enabled', 'input'],
    ['status-pill', 'span'],
    ['status-text', 'span'],
    ['tab-essential', 'button'],
    ['tab-advanced', 'button'],
    ['panel-essential', 'section'],
    ['panel-advanced', 'section', 'hidden'],
    ['main-content', 'main'],
    ['inactive-banner', 'div', 'hidden'],
    ['kpi-strip', 'div', 'hidden'],
    ['kpi-mem-val', 'span'],
    ['kpi-mem-sub', 'span'],
    ['kpi-sb-val', 'span'],
    ['kpi-sb-sub', 'span'],
    ['kpi-boost-val', 'span'],
    ['kpi-boost-sub', 'span'],
    ['essential-list', 'div'],
    ['sb-categories', 'div', 'is-collapsed'],
    ['sb-categories-grid', 'div'],
    ['sb-cat-hint', 'span'],
    ['codec-select', 'select'],
    ['advanced-groups', 'div'],
    ['stats-details', 'details'],
    ['stats-box', 'pre'],
    ['btn-reset', 'button'],
    ['btn-purge', 'button'],
    ['btn-reload', 'button'],
  ]) {
    reg(id, tag, cls);
  }
  els.get('tab-essential').setAttribute('data-tab', 'essential');
  els.get('tab-advanced').setAttribute('data-tab', 'advanced');

  const intervals = new Map();
  let iid = 1;
  const ctx = {
    URL,
    document: {
      hidden: false,
      getElementById: (id) => els.get(id) || null,
      createElement: (tag) => makeEl(tag),
      addEventListener() {},
      removeEventListener() {},
    },
    window: { addEventListener() {} },
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: (fn, ms) => { const id = iid++; intervals.set(id, { fn, ms }); return id; },
    clearInterval: (id) => intervals.delete(id),
    console,
    browser: {
      tabs: {
        query: async () => [{ id: 1, url: 'https://www.youtube.com/watch?v=abc' }],
        sendMessage: async () => ({ stats: { domNodes: 100 }, config: { ...DEFAULT_CONFIG } }),
      },
      storage: {
        local: { get: async () => ({}), set: async () => {} },
        onChanged: { addListener() {}, removeListener() {} },
      },
      runtime: { sendMessage: async () => ({ ok: true, report: null }) },
    },
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(popupSrc, ctx);
  await flushMicrotasks();

  assert.equal(intervals.size, 1, 'polling active on Essential tab');

  // Switch to Advanced tab with stats-details closed -> polling pauses
  els.get('tab-advanced').dispatch('click');
  assert.equal(intervals.size, 0, 'polling must pause on Advanced tab when stats-details is closed');

  // Open stats-details -> polling resumes
  els.get('stats-details').open = true;
  els.get('stats-details').dispatch('toggle');
  assert.equal(intervals.size, 1, 'polling must resume when stats-details opens');

  // Close stats-details -> polling pauses again
  els.get('stats-details').open = false;
  els.get('stats-details').dispatch('toggle');
  assert.equal(intervals.size, 0, 'polling must pause when stats-details closes on Advanced tab');

  // Switch back to Essential -> polling resumes
  els.get('tab-essential').dispatch('click');
  assert.equal(intervals.size, 1, 'polling must resume on Essential tab');
});

test('js-minifier: merges adjacent const/let statements and strips unreferenced top-level IIFE functions & pure consts', () => {
  const src = `(() => {
    const DEAD_RE = /unused-pattern/i;
    const DEAD_SET = new Set(['dead_a', 'dead_b']);
    const DEAD_ARR = Object.freeze([1, 2, 3]);
    const deadArrow = (v) => DEAD_RE.test(v) && DEAD_SET.has(v);
    let sideEffectCount = 0;
    const keepSideEffect = (sideEffectCount += 1);
    function deadHelperA(x) { return deadHelperB(x) + (deadArrow('x') ? DEAD_ARR.length : 0); }
    function deadHelperB(x) { return x * 2; }
    function liveHelper(x) { return x + 10; }
    const firstVal = 1;
    const secondVal = 2;
    const [thirdVal] = [3];
    let accA = firstVal + secondVal;
    let accB = thirdVal;
    for (let i = 0; i < 2; i++) {
      const innerX = i;
      const innerY = i + 1;
      accA += innerX + innerY;
    }
    return liveHelper(accA + accB) + sideEffectCount;
  })();`;

  const min = minifyJs(src);
  assert.doesNotThrow(() => new vm.Script(min));
  assert.equal(vm.runInNewContext(min), 21);
  // Dead top-level IIFE functions & pure consts stripped (fixed-point)
  assert.equal(min.includes('unused-pattern'), false, `DEAD_RE should be stripped: ${min}`);
  assert.equal(min.includes('dead_a'), false, `DEAD_SET should be stripped: ${min}`);
  assert.equal(min.includes('*2'), false, `deadHelperB should be stripped: ${min}`);
  // Side-effecting const initializer MUST be preserved
  assert.ok(min.includes('+=1'), `sideEffectCount increment must be preserved: ${min}`);
  // Adjacent const/let merged
  assert.equal(/const [^;]+;const /.test(min), false, `adjacent const should be merged: ${min}`);
  assert.equal(/let [^;]+;let /.test(min), false, `adjacent let should be merged: ${min}`);
  assert.ok(min.includes(',[') && min.includes('let ') && /let [a-z_$]+=[^;]+,[a-z_$]+=/.test(min), `expected merged const & let: ${min}`);

  // ASI-terminated const/let must NOT mis-merge following statements into the declaration
  const asiSrc = `(() => {
    let calls = 0;
    const bump = () => { calls += 1; };
    const alpha = 1
    bump(); const beta = 2;
    const obj = { x: 3 }
    bump(); const gamma = 4;
    let delta = 5
    bump(); let eps = 6;
    return [alpha, beta, obj.x, gamma, delta, eps, calls];
  })();`;
  const asiMin = minifyJs(asiSrc);
  assert.doesNotThrow(() => new vm.Script(asiMin));
  assert.deepEqual([...vm.runInNewContext(asiMin)], [1, 2, 3, 4, 5, 6, 3]);
});

test('css-minifier: strips safe 0px units while preserving calc(), @keyframes, and custom properties', () => {
  const css = `
    :root { --ytho-offset: 0px; }
    .box { margin: 0px 10px 0em 0rem; padding: 0px !important; width: calc(100% - 0px); transform: translate3d(0px, 0px, 0px); }
    @keyframes fade { 0% { opacity: 0; transform: translateY(0px); } 100% { opacity: 1; } }
  `;
  const min = minifyCss(css);
  assert.ok(min.includes('--ytho-offset:0px'), `custom property must preserve 0px: ${min}`);
  assert.ok(min.includes('margin:0 10px 0 0'), `margin 0px/0em/0rem should fold to 0: ${min}`);
  assert.ok(min.includes('padding:0!important'), `padding 0px !important should fold to 0: ${min}`);
  assert.ok(min.includes('calc(100% - 0px)'), `calc() must preserve 0px: ${min}`);
  assert.ok(min.includes('translate3d(0,0,0)'), `translate3d(0px,...) should fold to 0: ${min}`);
  assert.ok(min.includes('@keyframes fade{0%{opacity:0;transform:translateY(0px)}100%{opacity:1}}'), `@keyframes must preserve 0px: ${min}`);
});
