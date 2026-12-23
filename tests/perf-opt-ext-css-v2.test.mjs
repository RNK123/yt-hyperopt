import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function splitTopLevelCommas(str) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(str.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(str.slice(start).trim());
  return parts.filter(Boolean);
}

function extractHasArgs(selector, marker) {
  const args = [];
  let idx = 0;
  while ((idx = selector.indexOf(marker, idx)) !== -1) {
    const open = idx + marker.length - 1;
    let depth = 0;
    let close = -1;
    for (let i = open; i < selector.length; i += 1) {
      if (selector[i] === '(') depth += 1;
      else if (selector[i] === ')') {
        depth -= 1;
        if (depth === 0) {
          close = i;
          break;
        }
      }
    }
    assert.ok(close > open, `Unbalanced :has() after ${marker}`);
    args.push(selector.slice(open + 1, close));
    idx = close + 1;
  }
  return args;
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test('extension/content.css: ytd-rich-item-renderer :has() uses only child combinators, #title extracted, ad-badge direct-hidden', () => {
  const css = readText('extension/content.css');
  const hasArgs = extractHasArgs(css, 'ytd-rich-item-renderer:has(');
  assert.ok(hasArgs.length >= 1, 'Expected ytd-rich-item-renderer:has() rule to remain present');

  for (const arg of hasArgs) {
    for (const branch of splitTopLevelCommas(arg)) {
      assert.ok(
        branch.startsWith('>'),
        `Expected shallow child combinator inside ytd-rich-item-renderer:has(), got: "${branch}"`
      );
    }
  }

  assert.ok(
    css.includes('html[data-ytho-contain="1"] ytd-watch-metadata #title,'),
    'ytd-watch-metadata #title must be extracted to its own standalone selector line'
  );
  const bigContainMatch = css.match(/html\[data-ytho-contain="1"\] :is\(([^)]*ytd-rich-item-renderer[^)]*)\)/);
  assert.ok(bigContainMatch, 'Expected main containment :is(...) rule');
  assert.equal(
    bigContainMatch[1].includes('ytd-watch-metadata #title'),
    false,
    'ytd-watch-metadata #title must not remain inside the 50+ branch :is(...) rule'
  );

  const trimDirectLine = css
    .split('\n')
    .find((line) => line.startsWith('html[data-ytho-trim="1"] :is('));
  assert.ok(trimDirectLine, 'Expected direct html[data-ytho-trim="1"] :is(...) hide rule');
  assert.ok(
    trimDirectLine.includes('ad-badge-view-model'),
    'ad-badge-view-model must be included in the direct html[data-ytho-trim="1"] :is(...) hide rule'
  );
});

test('extension/bridge.js: leading-edge write, 100ms burst coalescing, and immediate pagehide flush', async () => {
  const bridgeSrc = readText('extension/bridge.js');
  const listeners = new Map();
  const timers = new Map();
  let nextTimerId = 1;
  let stored = { enabled: true, flashbangBrightness: 30, codecPolicy: 'auto' };
  let getCalls = 0;
  const setCalls = [];

  const win = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(ev) {
      const list = listeners.get(ev?.type) || [];
      for (const fn of [...list]) fn(ev);
      if (ev?.type === 'yt-hyperopt:cmd') {
        const msg = JSON.parse(ev.detail);
        win.dispatchEvent({
          type: 'yt-hyperopt:res',
          detail: JSON.stringify({ id: msg.id, result: { ok: true } }),
        });
      }
      return true;
    },
  };

  const doc = {
    documentElement: {
      getAttribute(name) {
        if (name === 'data-ytho-ready') return '1';
        return null;
      },
    },
  };

  const ext = {
    storage: {
      local: {
        async get(key) {
          getCalls += 1;
          return { [key]: { ...stored } };
        },
        async set(obj) {
          const val = obj.ytHyperOptConfig;
          stored = { ...val };
          setCalls.push({ ...val });
        },
      },
      onChanged: { addListener() {} },
    },
    runtime: {
      onMessage: { addListener() {} },
      sendMessage: async () => ({ ok: true }),
    },
  };

  const ctx = vm.createContext({
    window: win,
    document: doc,
    chrome: ext,
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    Promise,
    JSON,
    Object,
    Array,
    Set,
    Map,
    Math,
    Number,
    String,
    Boolean,
  });
  ctx.globalThis = ctx;

  vm.runInContext(bridgeSrc, ctx, { filename: 'extension/bridge.js' });
  await flushMicrotasks();

  const postBootGets = getCalls;
  assert.equal(postBootGets, 1, 'Expected single initial boot storage.local.get');

  for (const brightness of [40, 45, 50, 55]) {
    win.dispatchEvent({
      type: 'yt-hyperopt:config-updated',
      detail: JSON.stringify({ partial: { flashbangBrightness: brightness } }),
    });
  }
  await flushMicrotasks();

  // Leading edge wrote immediately (1 set, 1 get); trailing 3 coalesced in memory
  assert.equal(setCalls.length, 1);
  assert.equal(setCalls[0].flashbangBrightness, 40);
  assert.equal(getCalls - postBootGets, 1);

  // Flushing on pagehide writes coalesced final value (55) with zero extra storage.local.get
  win.dispatchEvent({ type: 'pagehide' });
  await flushMicrotasks();

  assert.equal(setCalls.length, 2);
  assert.equal(setCalls[1].flashbangBrightness, 55);
  assert.equal(getCalls - postBootGets, 1, 'Trailing coalesced burst must not trigger extra storage.local.get');
});

test('extension/telemetry-store.js: skips persistence on empty/no-op batches', async () => {
  const storeSrc = readText('extension/telemetry-store.js');
  let setCalls = 0;
  const g = {
    Object, Array, Set, Map, Math, Number, String, Boolean, Date, JSON, Promise, RegExp,
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  g.globalThis = g;

  vm.runInNewContext(storeSrc, g, { filename: 'extension/telemetry-store.js' });
  const ext = {
    runtime: { getManifest: () => ({ version: '9.9.54' }) },
    storage: {
      local: {
        async get() { return {}; },
        async set() { setCalls += 1; },
      },
    },
  };

  const store = g.__YTHO_TELEMETRY_STORE__.createTelemetryStore(ext);
  const noopRes = await store.ingest({
    ver: '9.9.54',
    newSession: false,
    deltas: { spaNavCount: 0 },
    timings: { spaNavToFinishMs: [] },
    resources: {},
    events: [],
  });
  await store.flush();
  assert.equal(noopRes.ok, false);
  assert.equal(setCalls, 0, 'Empty/no-op batch must not trigger storage.local.set');

  const realRes = await store.ingest({
    ver: '9.9.54',
    newSession: false,
    deltas: { spaNavCount: 2 },
  });
  await store.flush();
  assert.equal(realRes.ok, true);
  assert.equal(setCalls, 1, 'Non-empty batch must persist once on flush');
});

test('src/core/telemetry-collector.js & src/popup/{render,lifecycle}.js: hot-path guards intact', () => {
  const tc = readText('src/core/telemetry-collector.js');
  const keyFnMatch = tc.match(/function onFsKeyIntent\(ev\) \{([\s\S]*?)\n  \}/);
  assert.ok(keyFnMatch, 'Expected onFsKeyIntent');
  const earlyExitIdx = keyFnMatch[1].indexOf("if (key !== 'f' && key !== 'F' && key !== 'Escape' && key !== ' ' && key !== 'k' && key !== 'K') return;");
  const monoNowIdx = keyFnMatch[1].indexOf('monoNow(win)');
  assert.ok(earlyExitIdx > 0 && monoNowIdx > earlyExitIdx, 'onFsKeyIntent must exit before calling monoNow(win)');

  const pageHideMatch = tc.match(/function onPageHide\(\) \{([\s\S]*?)\n  \}/);
  assert.ok(pageHideMatch, 'Expected onPageHide');
  assert.ok(pageHideMatch[1].includes('finalizeColdLcp()') && pageHideMatch[1].includes('flushNow()'));

  const renderSrc = readText('src/popup/render.js');
  const eqMatch = renderSrc.match(/function isConfigShallowEqual\(a, b\) \{([\s\S]*?)\n\}/);
  assert.ok(eqMatch, 'Expected isConfigShallowEqual');
  assert.equal(eqMatch[1].includes(".join(',')"), false, 'isConfigShallowEqual must not allocate .join(",")');

  assert.ok(renderSrc.includes("setTextIfChanged(statusText, 'statusText'"));
  assert.ok(renderSrc.includes("'btnUpdateInstall'"));
  assert.ok(renderSrc.includes("'btnUpdateDownload'"));
  assert.ok(renderSrc.includes('skipNextSbUiSync && snap.config.sponsorBlock === currentConfig.sponsorBlock'));

  const lifecycleSrc = readText('src/popup/lifecycle.js');
  assert.ok(lifecycleSrc.includes('skipNextSbUiSync = true;'));
});
