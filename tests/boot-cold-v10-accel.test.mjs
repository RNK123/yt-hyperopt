import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { CORE_BOOT_FILES, CORE_DEFERRED_FILES, computeBootDeferredBridge } from '../scripts/build.mjs';
import { installDeferredShortsSnap } from '../src/core/polymer-optimizer/shorts-snap.js';
import { buildExperimentFlags, buildPlayerFlagOverrideMap } from '../src/core/ytcfg-patcher/flags.js';
import { installPlayerShield } from '../src/core/player-shield.js';
import { cleanPlayerResponseObject } from '../src/core/player-shield/payload.js';
import { createHeadNodeObserver } from '../src/core/page-load-accelerator/cold-preload.js';
import { createPageLoadWarmups } from '../src/core/page-load-accelerator/warmups.js';
import { installDomWriteDedup } from '../src/core/dom-write-dedup.js';
import { bootHyperOpt } from '../src/core/bootstrap.js';

const ROOT = path.resolve(import.meta.dirname, '..');

test('bundle split: shorts-snap.js lives in CORE_DEFERRED_FILES, excluded from built core.js, and idempotent', () => {
  assert.equal(CORE_BOOT_FILES.includes('src/core/polymer-optimizer/shorts-snap.js'), false);
  assert.equal(CORE_DEFERRED_FILES.includes('src/core/polymer-optimizer/shorts-snap.js'), true);
  assert.ok(Array.isArray(computeBootDeferredBridge()));

  const coreBundle = fs.readFileSync(path.join(ROOT, 'dist/chromium-extension/core.js'), 'utf8');
  const deferredBundle = fs.readFileSync(path.join(ROOT, 'dist/chromium-extension/core-deferred.js'), 'utf8');
  assert.equal(coreBundle.includes('tp-yt-iron-dropdown'), false, 'overlay refit must not be in boot core.js');
  assert.equal(coreBundle.includes('ytd-shorts-carousel'), false, 'shorts-snap must not be in boot core.js');
  assert.equal(deferredBundle.includes('tp-yt-iron-dropdown'), true, 'overlay refit must be in core-deferred.js');
  assert.equal(deferredBundle.includes('ytd-shorts-carousel'), true, 'shorts-snap must be in core-deferred.js');

  let whenDefinedCalls = 0;
  const ce = {
    define() {},
    get: () => undefined,
    whenDefined: () => {
      whenDefinedCalls += 1;
      return Promise.resolve();
    },
  };
  const ctx = {
    win: { customElements: ce, location: { pathname: '/' }, addEventListener() {} },
    doc: { readyState: 'loading' },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
  };
  installDeferredShortsSnap(ctx);
  assert.equal(ctx.__ythoShortsSnapInstalled, true);
  const firstCount = whenDefinedCalls;
  assert.equal(firstCount, 5);
  installDeferredShortsSnap(ctx);
  assert.equal(whenDefinedCalls, firstCount, 'second call must be a no-op');
});

test('ytcfg-patcher/flags: 512 boolean flag combos decode cleanly with zero unexpanded uppercase tokens', () => {
  const keys = [
    'instantWatchPaint',
    'warpHydrationBoost',
    'warpWatchPrefetch',
    'disableAmbientMode',
    'disableLottieAnimations',
    'trimWatchPayload',
    'silenceTelemetry',
    'reduceBlurFilters',
    'disableHeavyTransitions',
  ];
  for (let mask = 0; mask < 512; mask += 1) {
    const cfg = { ...DEFAULT_CONFIG, enabled: true, patchYtcfg: true };
    for (let b = 0; b < keys.length; b += 1) {
      cfg[keys[b]] = Boolean(mask & (1 << b));
    }
    const exp = buildExperimentFlags(cfg);
    for (const k of Object.keys(exp)) {
      assert.equal(/[A-Z]/.test(k), false, `unexpanded token in experiment flag key: ${k}`);
    }
    const pmap = buildPlayerFlagOverrideMap(cfg);
    for (const k of pmap.keys()) {
      assert.equal(/[A-Z]/.test(k), false, `unexpanded token in player flag key: ${k}`);
    }
  }
  const fullExp = buildExperimentFlags({ ...DEFAULT_CONFIG, enabled: true, patchYtcfg: true });
  assert.equal(fullExp.kevlar_prevent_polymer_dynamic_font_load, true);
  assert.equal(fullExp.web_logging_max_batch, 500);
  assert.equal(fullExp.web_watch_cinematics_disabled_by_default, true);
  const fullPlayer = buildPlayerFlagOverrideMap({ ...DEFAULT_CONFIG, enabled: true, patchYtcfg: true });
  assert.equal(fullPlayer.get('web_player_defer_modules'), 'true');
  assert.equal(fullPlayer.get('log_heartbeat_with_lifecycles'), 'false');
});

test('player-shield: hyperShieldParse fast-exits primitives/short strings without regex and strips adBreakParams', () => {
  const jsonObj = { parse: JSON.parse, stringify: JSON.stringify };
  const win = {
    JSON: jsonObj,
    location: { pathname: '/watch', search: '?v=abc12345678', href: 'https://www.youtube.com/watch?v=abc12345678' },
    addEventListener() {},
  };
  let menuCalls = 0;
  const ctx = {
    win,
    doc: { readyState: 'loading', addEventListener() {} },
    config: { ...DEFAULT_CONFIG, enabled: true, proactiveAdShield: true, cleanMenus: true },
    stats: createStats(),
    natives: { setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {} },
    onMenuParsed: () => { menuCalls += 1; },
  };
  installPlayerShield(ctx);

  // Fast-exit short/primitive strings
  assert.deepEqual(jsonObj.parse('{"a":1}'), { a: 1 });
  assert.deepEqual(jsonObj.parse('  "hello world string value long enough"'), 'hello world string value long enough');
  assert.equal(menuCalls, 0);

  // Leading-whitespace object with menu actions still triggers onMenuParsed
  const menuObj = jsonObj.parse('  {"actions":[{"openPopupAction":{}}]}');
  assert.equal(Array.isArray(menuObj.actions), true);
  assert.equal(menuCalls, 1);

  // PlayerResponse strips adBreakParams alongside adPlacements/adSlots/playerAds
  const pr = {
    playabilityStatus: { status: 'OK' },
    videoDetails: { videoId: 'abc12345678' },
    adPlacements: [{}],
    adBreakParams: 'opaque_midroll_params',
  };
  const res = cleanPlayerResponseObject(pr, 'param_first', true);
  assert.equal(res.cleaned, true);
  assert.equal('adPlacements' in pr, false);
  assert.equal('adBreakParams' in pr, false);
});

test('warmups + cold-preload: onScrollIntent avoids sync offsetHeight reflow and head observer filters by tagName', () => {
  let offsetHeightReads = 0;
  let idleScheduled = 0;
  const winListeners = new Map();
  const win = {
    location: { pathname: '/watch' },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener() {},
  };
  const flexy = {
    get offsetHeight() {
      offsetHeightReads += 1;
      return 600;
    },
  };
  const doc = {
    readyState: 'complete',
    querySelector: (sel) => (sel === 'ytd-watch-flexy' ? flexy : null),
  };
  const warmups = createPageLoadWarmups(
    {
      win,
      doc,
      config: { ...DEFAULT_CONFIG },
      stats: createStats(),
      natives: {
        setTimeout: () => 1,
        clearTimeout() {},
        requestIdleCallback: () => { idleScheduled += 1; return 1; },
        cancelIdleCallback() {},
      },
      onWatchCommentsHint() {},
    },
    () => {}
  );
  warmups.deferCommentsHint({ contents: {} });
  for (const fn of winListeners.get('wheel') || []) fn();
  assert.equal(offsetHeightReads, 0, 'onScrollIntent must not read flexy.offsetHeight synchronously');
  assert.equal(idleScheduled, 1);

  const seen = [];
  let obsCb = null;
  const headObs = createHeadNodeObserver(
    {
      MutationObserver: class {
        constructor(cb) { obsCb = cb; }
        observe() {}
        disconnect() {}
      },
    },
    {
      readyState: 'loading',
      head: { children: [{ nodeType: 1, tagName: 'META' }, { nodeType: 1, tagName: 'LINK', id: 'l0' }] },
      addEventListener() {},
    },
    (node) => seen.push(node.id),
    { stopOnDcl: true, tagName: 'LINK' }
  );
  headObs.init();
  obsCb([{ addedNodes: [{ nodeType: 3 }, { nodeType: 1, tagName: 'SCRIPT' }, { nodeType: 1, tagName: 'LINK', id: 'l1' }] }]);
  assert.deepEqual(seen, ['l0', 'l1']);
});

test('dom-write-dedup: O(1) fast-path uses cached isDocFs without reading doc.fullscreenElement on every RO callback', () => {
  let fsReads = 0;
  let roCb = null;
  const doc = {
    get fullscreenElement() {
      fsReads += 1;
      return null;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  const win = {
    ResizeObserver: class {
      constructor(cb) { roCb = cb; }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    addEventListener() {},
  };
  installDomWriteDedup({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout: () => 1, clearTimeout() {} },
  });
  let delivered = 0;
  const ro = new win.ResizeObserver(() => { delivered += 1; });
  ro.observe({ id: 'card' });
  const readsAfterInit = fsReads;
  for (let i = 0; i < 20; i += 1) roCb([{ target: { id: 'card' } }]);
  assert.equal(delivered, 20);
  assert.equal(fsReads, readsAfterInit, 'RO fast-path must not cross C++ doc.fullscreenElement binding');
});

test('bootstrap + bootstrap-deferred: default FlashBang skips inline style writes and cold Home defers Phase B until load+3200ms+idle or yt-navigate-start', () => {
  const winListeners = new Map();
  const docListeners = new Map();
  const timers = [];
  const idleCbs = [];
  let styleWrites = 0;
  const rootAttrs = new Map();
  const doc = {
    readyState: 'loading',
    hidden: false,
    head: { children: [], appendChild() {} },
    documentElement: {
      style: { setProperty() { styleWrites += 1; }, removeProperty() {} },
      setAttribute(k, v) { rootAttrs.set(k, String(v)); },
      getAttribute(k) { return rootAttrs.get(k) ?? null; },
      removeAttribute(k) { rootAttrs.delete(k); },
    },
    createElement: () => ({ rel: '', href: '', style: {}, setAttribute() {}, addEventListener() {} }),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementsByTagName: () => ({ length: 10 }),
  };
  const win = {
    document: doc,
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/', search: '' },
    setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; },
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    requestIdleCallback(fn) { idleCbs.push(fn); return idleCbs.length; },
    cancelIdleCallback() {},
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener() {},
    dispatchEvent: () => true,
  };
  win.top = win;

  const api = bootHyperOpt(win, { skipDeferred: true });
  assert.equal(rootAttrs.get('data-ytho-fb'), '1');
  assert.equal(styleWrites, 0, 'default 55/100 FlashBang must skip 3 inline style.setProperty calls at document_start');

  // Changing brightness to non-default writes inline styles
  api.updateConfig({ flashbangBrightness: 40 });
  assert.ok(styleWrites >= 3, 'non-default FlashBang must write CSS vars');

  // Now test deferred staging on cold Home (boot with deferred enabled)
  const timers2 = [];
  const idleCbs2 = [];
  const winListeners2 = new Map();
  const docListeners2 = new Map();
  const doc2 = {
    ...doc,
    addEventListener(type, fn) {
      if (!docListeners2.has(type)) docListeners2.set(type, []);
      docListeners2.get(type).push(fn);
    },
  };
  const win2 = {
    document: doc2,
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/', search: '' },
    setTimeout(fn, ms) { timers2.push({ fn, ms }); return timers2.length; },
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    requestIdleCallback(fn) { idleCbs2.push(fn); return idleCbs2.length; },
    cancelIdleCallback() {},
    addEventListener(type, fn) {
      if (!winListeners2.has(type)) winListeners2.set(type, []);
      winListeners2.get(type).push(fn);
    },
    removeEventListener() {},
    dispatchEvent: () => true,
  };
  win2.top = win2;

  bootHyperOpt(win2);
  // Fire DOMContentLoaded: Phase B must NOT schedule yet on cold Home (waits for window.load + 3200ms)
  doc2.readyState = 'interactive';
  for (const fn of docListeners2.get('DOMContentLoaded') || []) fn();
  assert.equal(idleCbs2.length, 0, 'cold Home must not schedule Phase B idle work at DOMContentLoaded');

  // Fire window.load: schedules 3200ms settle timer
  doc2.readyState = 'complete';
  for (const fn of winListeners2.get('load') || []) fn();
  const settleTimer = timers2.find((t) => t.ms === 3200);
  assert.ok(settleTimer, 'Phase B must wait for 3200ms post-load settle timer');
  assert.equal(idleCbs2.length, 0);

  // Fire settle timer -> schedules requestIdleCallback
  settleTimer.fn();
  assert.equal(idleCbs2.length, 1);
});
