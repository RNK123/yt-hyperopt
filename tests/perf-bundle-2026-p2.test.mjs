import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import { minifyJs } from '../scripts/build/js-minifier.mjs';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { readPopupSource } from '../src/popup/files.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const POPUP_SRC = readPopupSource(ROOT);

const flushMicrotasks = async (turns = 4) => {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
};

test('P2-3a: js-minifier drops newlines after function declarations while preserving ASI after function expressions', () => {
  const src = `(() => {
    function firstDecl(val) {
      return val + 1
    }
    function secondDecl(val) {
      return firstDecl(val) * 2
    }
    async function asyncDecl(val) {
      return secondDecl(val)
    }
    function* genDecl(val) {
      yield val
    }
    const exprAnon = function(val) {
      return val + 3
    }
    const exprNamed = function helper(val) {
      return val > 0 ? helper(val - 1) + 1 : 0
    }
    const obj = { fn: function() { return 5 } }
    const fromGen = [...genDecl(4)][0]
    return [secondDecl(2), exprAnon(2), exprNamed(3), obj.fn(), fromGen, typeof asyncDecl];
  })();`;

  const min = minifyJs(src);
  assert.doesNotThrow(() => new vm.Script(min));
  assert.deepEqual([...vm.runInNewContext(min)], [6, 5, 3, 5, 4, 'function']);

  // Newlines after function declarations must be dropped
  assert.equal(/\}\nfunction\b/.test(min), false, `expected newline dropped after function decl: ${min}`);
  assert.equal(/\}\nasync function\b/.test(min), false, `expected newline dropped after function decl before async function: ${min}`);
  assert.equal(/\}\nfunction\*/.test(min), false, `expected newline dropped before generator decl: ${min}`);
  // Function expressions without semicolons must preserve ASI newline before next const
  assert.ok(min.includes('}\nconst '), `expected ASI newline preserved after function expression: ${min}`);
});

test('P2-3b: scope-aware mangler reuses 1-char names across sibling scopes without shadowing captured outer vars', () => {
  const src = `(() => {
    const outerMultiplier = 10;
    const outerDefault = 99;

    function alphaCalc(firstLongParam, secondLongParam) {
      const localSum = firstLongParam + secondLongParam;
      return localSum * outerMultiplier;
    }

    function betaCalc(thirdLongParam, fourthLongParam) {
      const localDiff = thirdLongParam - fourthLongParam;
      return localDiff * outerMultiplier;
    }

    function recursiveSum(counterLong) {
      if (counterLong <= 0) return 0;
      return counterLong + recursiveSum(counterLong - 1);
    }

    // Inner unmangled 1-char param 'a' must NOT be shadowed by outer captured binding!
    function withDefaultDestruct({ a = outerDefault } = {}) {
      return a + outerMultiplier;
    }

    // var hoisting out of block into enclosing function
    function hoistCheck(flagLong) {
      if (flagLong) {
        var hoistedValue = 42;
      }
      return hoistedValue;
    }

    // Sibling block-scoped for loops
    let loopTotal = 0;
    for (let firstLoopIdx = 0; firstLoopIdx < 3; firstLoopIdx++) {
      loopTotal += firstLoopIdx;
    }
    for (let secondLoopIdx = 0; secondLoopIdx < 4; secondLoopIdx++) {
      loopTotal += secondLoopIdx;
    }

    // Chained & ternary expression-body arrows
    const adder = (leftArg) => (rightArg) => leftArg + rightArg + outerMultiplier;
    const pickFn = (useInc) => useInc ? itemVal => itemVal + 1 : itemVal => itemVal - 1;

    // Destructured params & shorthand destructuring
    const readPair = ({ keyA: aliasedA, longProp }) => aliasedA + longProp + longProp;

    return [
      alphaCalc(2, 3),
      betaCalc(7, 4),
      recursiveSum(4),
      withDefaultDestruct(),
      withDefaultDestruct({ a: 5 }),
      hoistCheck(true),
      loopTotal,
      adder(1)(2),
      pickFn(true)(10),
      pickFn(false)(10),
      readPair({ keyA: 3, longProp: 4 }),
    ];
  })();`;

  const min = minifyJs(src);
  assert.doesNotThrow(() => new vm.Script(min));
  assert.deepEqual([...vm.runInNewContext(min)], [50, 30, 10, 109, 15, 42, 9, 13, 11, 9, 11]);

  // Verify long local & param names were mangled
  for (const name of [
    'outerMultiplier',
    'outerDefault',
    'firstLongParam',
    'secondLongParam',
    'thirdLongParam',
    'fourthLongParam',
    'counterLong',
    'hoistedValue',
    'firstLoopIdx',
    'secondLoopIdx',
    'leftArg',
    'rightArg',
    'aliasedA',
  ]) {
    assert.equal(min.includes(name), false, `expected ${name} to be mangled`);
  }
  // Verify property keys are preserved
  assert.ok(min.includes('keyA:'), 'destructuring property key keyA must be preserved');
  assert.ok(min.includes('longProp:'), 'shorthand destructuring key longProp must be preserved');

  // Verify sibling functions actually reuse 1-char parameter names
  const fnParamMatches = [...min.matchAll(/function [a-zA-Z_$]\(([a-zA-Z_$]),([a-zA-Z_$])\)/g)];
  assert.ok(fnParamMatches.length >= 2, `expected >= 2 two-param functions with 1-char params, got: ${min}`);
  assert.equal(fnParamMatches[0][1], fnParamMatches[1][1], 'sibling functions should reuse the same 1-char first param name');
});

test('P2-3c: boolean constant folding folds ternary branches while preserving object keys, member access, postfix calls, and class fields', () => {
  const src = `(() => {
    const cond = 1 > 0;
    const ternA = cond ? true : false;
    const ternB = !cond ? true : false;
    const obj = { true: 'yes', false: 'no' };
    const propA = obj.true;
    const propB = obj?.false;
    const strA = true.toString();
    const strB = false['toString']();
    const typeOk = typeof true === 'boolean' && typeof false === 'boolean';
    class BoolFields {
      true = 11
      false = 22
    }
    const inst = new BoolFields();
    return [ternA, ternB, propA, propB, strA, strB, typeOk, inst.true, inst.false];
  })();`;

  const min = minifyJs(src);
  assert.doesNotThrow(() => new vm.Script(min));
  assert.deepEqual([...vm.runInNewContext(min)], [true, false, 'yes', 'no', 'true', 'false', true, 11, 22]);

  // Ternary branches must fold to !0:!1
  assert.ok(min.includes('?!0:!1'), `expected ternary true/false to fold to ?!0:!1, got: ${min}`);
  // Object keys, member access, postfix calls, and class fields must NOT be corrupted
  assert.ok(min.includes('{true:'), 'object literal key true must be preserved');
  assert.ok(min.includes('.true'), 'property access .true must be preserved');
  assert.ok(min.includes('?.false'), 'optional property access ?.false must be preserved');
  assert.ok(min.includes('true.toString()'), 'true.toString() must not fold to !0.toString()');
  assert.ok(min.includes("false['toString']()"), "false['toString']() must not fold");
});

test('P2-2: manifest.json excludes non-app frames from content.css while keeping live_chat* covered', () => {
  const expectedExcludes = [
    'https://www.youtube.com/redirect*',
    'https://m.youtube.com/redirect*',
    'https://www.youtube.com/embed/*',
    'https://m.youtube.com/embed/*',
    'https://www.youtube.com/signin*',
    'https://m.youtube.com/signin*',
    'https://www.youtube.com/logout*',
    'https://m.youtube.com/logout*',
  ];

  for (const rel of [
    'extension/manifest.json',
    'dist/firefox-extension/manifest.json',
    'dist/chromium-extension/manifest.json',
  ]) {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    const cssEntry = manifest.content_scripts.find((cs) => Array.isArray(cs.css) && cs.css.includes('content.css'));
    assert.ok(cssEntry, `Missing content.css entry in ${rel}`);
    assert.equal(cssEntry.all_frames, false, `${rel}: content.css must isolate to top frame (all_frames: false)`);
    assert.equal(cssEntry.run_at, 'document_start');
    assert.equal(cssEntry.world, undefined);
    assert.ok(Array.isArray(cssEntry.exclude_matches), `${rel}: content.css must define exclude_matches`);
    for (const pat of expectedExcludes) {
      assert.ok(cssEntry.exclude_matches.includes(pat), `${rel}: missing exclude_matches pattern ${pat}`);
    }
    const liveChatCss = manifest.content_scripts.find((cs) => Array.isArray(cs.css) && cs.css.includes('live-chat.css'));
    assert.ok(liveChatCss, `Missing live-chat.css entry in ${rel}`);
    assert.equal(liveChatCss.all_frames, true, `${rel}: live-chat.css must run in all_frames for live_chat`);
    assert.equal(liveChatCss.run_at, 'document_start');
    assert.equal(liveChatCss.world, undefined);
  }
});

test('P2-1: popup defers Advanced tab DOM until first selectTab("advanced") and syncs config/reset/storage consistently', async () => {
  const els = new Map();
  const createEl = (tagName, id = '') => {
    const classes = new Set();
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      tagName: String(tagName || 'div').toUpperCase(),
      id,
      type: '',
      value: '',
      textContent: '',
      checked: false,
      disabled: false,
      open: false,
      children: [],
      parentNode: null,
      get className() { return [...classes].join(' '); },
      set className(val) {
        classes.clear();
        for (const p of String(val || '').split(/\s+/)) if (p) classes.add(p);
      },
      classList: {
        add(...ns) { for (const n of ns) if (n) classes.add(n); },
        remove(...ns) { for (const n of ns) classes.delete(n); },
        contains(n) { return classes.has(n); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); if (k === 'open') el.open = true; },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      appendChild(child) { child.parentNode = el; el.children.push(child); return child; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, ev = {}) {
        for (const fn of listeners.get(type) || []) fn({ type, target: el, preventDefault() {}, ...ev });
      },
      queryAll(pred, out = []) {
        for (const c of el.children) {
          if (pred(c)) out.push(c);
          c.queryAll(pred, out);
        }
        return out;
      },
    };
    return el;
  };
  const reg = (id, tag = 'div', init = {}) => {
    const el = createEl(tag, id);
    if (init.classes) el.className = init.classes;
    if (init.attrs) for (const [k, v] of Object.entries(init.attrs)) el.setAttribute(k, v);
    if (init.value !== undefined) el.value = init.value;
    els.set(id, el);
    return el;
  };

  for (const [id, tag, init] of [
    ['toggle-enabled', 'input'],
    ['status-pill', 'span', { classes: 'status-pill is-inactive' }],
    ['status-text', 'span'],
    ['tab-essential', 'button', { attrs: { 'data-tab': 'essential', 'aria-selected': 'true' } }],
    ['tab-advanced', 'button', { attrs: { 'data-tab': 'advanced', 'aria-selected': 'false' } }],
    ['panel-essential', 'section'],
    ['panel-advanced', 'section', { classes: 'hidden' }],
    ['main-content', 'main'],
    ['inactive-banner', 'div', { classes: 'hidden' }],
    ['kpi-strip', 'div', { classes: 'hidden' }],
    ['kpi-mem-val', 'span'],
    ['kpi-mem-sub', 'span'],
    ['kpi-sb-val', 'span'],
    ['kpi-sb-sub', 'span'],
    ['kpi-boost-val', 'span'],
    ['kpi-boost-sub', 'span'],
    ['essential-list', 'div'],
    ['sb-categories', 'div', { classes: 'is-collapsed' }],
    ['sb-categories-grid', 'div'],
    ['sb-cat-hint', 'span'],
    ['codec-select', 'select', { value: 'auto' }],
    ['advanced-groups', 'div'],
    ['stats-box', 'pre'],
    ['btn-reset', 'button'],
    ['btn-purge', 'button'],
    ['btn-reload', 'button'],
  ]) {
    reg(id, tag, init);
  }

  let idleId = 1;
  const idleCbs = new Map();
  const canceledIdleIds = [];
  const storageListeners = [];
  const winListeners = new Map();

  let storedState = {
    ...DEFAULT_CONFIG,
    warpWatchPrefetch: false,
    instantWatchPaint: true,
    autoDiscardBackgroundTabs: true,
    autoDiscardMinutes: 45,
  };

  const doc = {
    getElementById: (id) => {
      if (els.has(id)) return els.get(id);
      for (const root of [els.get('essential-list'), els.get('advanced-groups')]) {
        const found = root?.queryAll((n) => n.id === id)[0];
        if (found) return found;
      }
      return null;
    },
    createElement: (tag) => createEl(tag),
  };

  const ctx = {
    URL,
    document: doc,
    window: {
      addEventListener(t, fn) {
        if (!winListeners.has(t)) winListeners.set(t, []);
        winListeners.get(t).push(fn);
      },
    },
    requestIdleCallback(fn) {
      const id = idleId++;
      idleCbs.set(id, fn);
      return id;
    },
    cancelIdleCallback(id) {
      canceledIdleIds.push(id);
      idleCbs.delete(id);
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    console,
    browser: {
      tabs: {
        query: async () => [{ id: 1, url: 'https://example.com/' }],
        sendMessage: async () => null,
      },
      storage: {
        local: {
          get: async () => ({ ytHyperOptConfig: { ...storedState } }),
          set: async (obj) => {
            if (obj?.ytHyperOptConfig) storedState = { ...obj.ytHyperOptConfig };
          },
        },
        onChanged: {
          addListener: (fn) => storageListeners.push(fn),
          removeListener: () => {},
        },
      },
    },
  };
  ctx.globalThis = ctx;

  vm.runInContext(POPUP_SRC, vm.createContext(ctx));
  await flushMicrotasks();

  // Essential tab is built immediately; Advanced tab DOM is deferred while idle callback is pending!
  assert.ok(els.get('essential-list').children.length >= 4, 'Essential list should build immediately');
  assert.equal(els.get('advanced-groups').children.length, 0, 'Advanced groups must NOT be built before opening Advanced tab or idle');
  assert.equal(idleCbs.size, 1, 'Idle build should be scheduled after init');

  // External storage update arrives BEFORE Advanced tab is opened
  storageListeners[0](
    {
      ytHyperOptConfig: {
        newValue: {
          ...storedState,
          disableAmbientMode: false,
          autoDiscardBackgroundTabs: true,
          autoDiscardMinutes: 45,
        },
      },
    },
    'local'
  );
  assert.equal(els.get('advanced-groups').children.length, 0, 'Storage sync should not eagerly build hidden Advanced DOM');

  // Clicking Advanced tab builds DOM synchronously, cancels pending idle callback, and syncs all controls!
  els.get('tab-advanced').dispatch('click');
  assert.equal(els.get('advanced-groups').children.length, 4, 'Advanced groups must build on first selectTab("advanced")');
  assert.equal(canceledIdleIds.length, 1, 'Pending idle build should be canceled once built on demand');

  const findAdvCb = (key) =>
    els.get('advanced-groups').queryAll((n) => n.tagName === 'INPUT' && n.getAttribute('data-key') === key)[0];

  assert.equal(findAdvCb('warpWatchPrefetch').checked, false, 'Hydrated false value must sync on lazy build');
  assert.equal(findAdvCb('instantWatchPaint').checked, true, 'Hydrated true value must sync on lazy build');
  assert.equal(findAdvCb('disableAmbientMode').checked, false, 'Pre-build storage.onChanged value must sync on lazy build');
  assert.equal(findAdvCb('autoDiscardBackgroundTabs').checked, true);

  const discardSel = doc.getElementById('auto-discard-min');
  assert.ok(discardSel, '#auto-discard-min should exist after opening Advanced tab');
  assert.equal(discardSel.disabled, false);
  assert.equal(discardSel.value, '45', 'Custom autoDiscardMinutes must sync on lazy build');

  // Re-clicking Advanced tab must NOT duplicate groups
  els.get('tab-essential').dispatch('click');
  els.get('tab-advanced').dispatch('click');
  assert.equal(els.get('advanced-groups').children.length, 4, 'Advanced groups must only be built once');

  // Reset updates newly built Advanced controls cleanly
  els.get('btn-reset').dispatch('click');
  await flushMicrotasks();
  assert.equal(findAdvCb('warpWatchPrefetch').checked, DEFAULT_CONFIG.warpWatchPrefetch);
  assert.equal(findAdvCb('instantWatchPaint').checked, DEFAULT_CONFIG.instantWatchPaint);
  assert.equal(findAdvCb('autoDiscardBackgroundTabs').checked, false);
  assert.equal(discardSel.disabled, true);
});

test('P2-3d: js-minifier scopes braceless for/for-of/for-await and nested braceless loops without leaking bindings', async () => {
  // (a) Exact verifier repro: braceless `for (let outer = ...)` must not shadow captured outer var
  const reproSrc = `(function(){
    const pad = 1;
    const outer = 42;
    function inner(){
      for (let outer = 0; outer < 2; outer++) pad;
      return outer + pad;
    }
    return inner();
  })()`;
  const reproMin = minifyJs(reproSrc);
  assert.doesNotThrow(() => new vm.Script(reproMin));
  assert.equal(vm.runInNewContext(reproMin), 43, `braceless for leaked binding: ${reproMin}`);

  // (b) Braceless `for (const x of arr)` and `for await (const x of asyncIter)` shadowing outer captured var
  const forOfAsyncSrc = `(async () => {
    const outerVal = 100;
    const padVal = 5;
    let sum = 0;
    function syncCheck(listItems) {
      for (const outerVal of listItems) sum += outerVal;
      return outerVal + padVal + sum;
    }
    async function asyncCheck(makeAsyncItems) {
      let asyncSum = 0;
      for await (const outerVal of makeAsyncItems()) asyncSum += outerVal;
      for await (const outerVal of makeAsyncItems()) {
        asyncSum += outerVal * 2;
      }
      return outerVal + asyncSum;
    }
    async function* makeGen() {
      yield 2;
      yield 3;
    }
    const syncRes = syncCheck([1, 2, 3]);
    const asyncRes = await asyncCheck(makeGen);
    return [syncRes, asyncRes];
  })()`;
  const forOfAsyncMin = minifyJs(forOfAsyncSrc);
  assert.doesNotThrow(() => new vm.Script(forOfAsyncMin));
  const [syncRes, asyncRes] = await vm.runInNewContext(forOfAsyncMin);
  assert.equal(syncRes, 111, `braceless for-of leaked binding: ${forOfAsyncMin}`);
  assert.equal(asyncRes, 115, `for-await leaked binding: ${forOfAsyncMin}`);

  // (c) Nested braceless `for`/`for`, `for`/`if`/`else`, and ASI-terminated braceless `for`
  const nestedSrc = `(function(){
    const outerI = 50;
    const outerJ = 7;
    const outerX = 200;
    function runNested() {
      let acc = 0;
      for (let outerI = 0; outerI < 3; outerI++)
        for (let outerJ = 0; outerJ < 2; outerJ++)
          acc += outerI + outerJ;
      for (let outerX = 0; outerX < 4; outerX++)
        if (outerX % 2 === 0) acc += outerX;
        else acc += 1;
      for (let outerX = 0; outerX < 2; outerX++)
        acc += outerX
      return [acc, outerI, outerJ, outerX];
    }
    return runNested();
  })()`;
  const nestedMin = minifyJs(nestedSrc);
  assert.doesNotThrow(() => new vm.Script(nestedMin));
  assert.deepEqual([...vm.runInNewContext(nestedMin)], [14, 50, 7, 200], `nested braceless for leaked: ${nestedMin}`);
});
