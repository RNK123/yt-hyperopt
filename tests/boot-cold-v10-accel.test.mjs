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
import { bootHyperOptDeferred } from '../src/core/bootstrap-deferred.js';
import { installTimerScheduler } from '../src/core/timer-scheduler.js';
import { onSharedEvent } from '../src/core/dom-helpers/events.js';
import { isMobileYoutubeHost, psWrapTextEncode } from '../src/core/player-shield/payload.js';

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
  assert.equal(fullExp.web_logging_max_batch, 25);
  assert.equal(fullExp.web_watch_cinematics_disabled_by_default, true);
  const fullPlayer = buildPlayerFlagOverrideMap({ ...DEFAULT_CONFIG, enabled: true, patchYtcfg: true });
  assert.equal(fullPlayer.get('web_player_defer_modules'), undefined);
  assert.equal(fullPlayer.get('html5_preload_ads'), 'false');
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
  assert.equal(offsetHeightReads, 0, 'deferCommentsHint is a zero-prefetch no-op without reflows');
  assert.equal(idleScheduled, 0);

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

test('bootstrap + bootstrap-deferred: default FlashBang skips inline style writes and cold Home uses event-driven Phase B with no 3200ms dead timer', () => {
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
  // Fire DOMContentLoaded: no dead 3200ms Phase B timer on cold Home
  doc2.readyState = 'interactive';
  for (const fn of docListeners2.get('DOMContentLoaded') || []) fn();
  assert.equal(timers2.find((t) => t.ms === 3200), undefined, 'Phase B must not arm a 3200ms dead timer at DOMContentLoaded');

  // Fire window.load: no 3200ms dead Phase B timer on untouched static Home!
  doc2.readyState = 'complete';
  for (const fn of winListeners2.get('load') || []) fn();
  assert.equal(timers2.find((t) => t.ms === 3200), undefined, 'Phase B must not arm a 3200ms dead timer on untouched cold Home');

  // Triggering visibilitychange (hidden) wakes Phase B (telemetry flush on tab hide)
  let phaseBTriggered = false;
  const boot2 = win2[Symbol.for('ytho.boot.v1')];
  boot2.pageLoad.attachMenuHeightManager = () => { phaseBTriggered = true; };
  doc2.hidden = true;
  for (const fn of docListeners2.get('visibilitychange') || []) fn();
  assert.equal(phaseBTriggered, true, 'Phase B must wake on visibilitychange when doc.hidden === true');
});

test('bootstrap-deferred (non-eager): cold Home defers interaction Phase A until window capture wakeup with zero-drop delivery and ignores cold yt-navigate-start', () => {
  const winCapture = new Map();
  const winBubble = new Map();
  const docCapture = new Map();
  const docBubble = new Map();
  const timers = [];
  const idleCbs = [];
  const ceDefined = [];

  const addTo = (capMap, bubMap, type, fn, opts) => {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
    const targetMap = capture ? capMap : bubMap;
    if (!targetMap.has(type)) targetMap.set(type, []);
    targetMap.get(type).push(fn);
  };
  const removeFrom = (capMap, bubMap, type, fn, opts) => {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
    const targetMap = capture ? capMap : bubMap;
    const list = targetMap.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx !== -1) list.splice(idx, 1);
  };

  const doc = {
    readyState: 'loading',
    hidden: false,
    head: { children: [], appendChild() {} },
    documentElement: {
      style: { setProperty() {}, removeProperty() {} },
      setAttribute() {},
      getAttribute: () => null,
      removeAttribute() {},
    },
    createElement: () => ({ rel: '', href: '', style: {}, setAttribute() {}, addEventListener() {} }),
    addEventListener: (t, fn, o) => addTo(docCapture, docBubble, t, fn, o),
    removeEventListener: (t, fn, o) => removeFrom(docCapture, docBubble, t, fn, o),
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementsByTagName: () => ({ length: 10 }),
  };
  const win = {
    document: doc,
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', pathname: '/', search: '' },
    customElements: {
      define() {},
      get: () => undefined,
      whenDefined: (tag) => { ceDefined.push(tag); return Promise.resolve(); },
    },
    setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; },
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    requestIdleCallback(fn) { idleCbs.push(fn); return idleCbs.length; },
    cancelIdleCallback() {},
    addEventListener: (t, fn, o) => addTo(winCapture, winBubble, t, fn, o),
    removeEventListener: (t, fn, o) => removeFrom(winCapture, winBubble, t, fn, o),
    dispatchEvent: () => true,
  };
  win.top = win;

  bootHyperOpt(win, { skipDeferred: true });
  const boot = win[Symbol.for('ytho.boot.v1')];
  // In bundled browser core.js, polymer-optimizer strips installDeferredShortsSnap; reset ESM flag to simulate browser core.js
  delete boot.ctx.__ythoShortsSnapInstalled;
  let watchTurboRegistered = 0;
  const origRegWt = boot.netPipeline?.registerWatchTurbo;
  boot.netPipeline = {
    ...(boot.netPipeline || {}),
    registerWatchTurbo(wt) {
      watchTurboRegistered += 1;
      return origRegWt?.call(this, wt);
    },
  };
  bootHyperOptDeferred(win);

  // At document_end on cold Home: WatchTurbo, Fullscreen, ShortsSnap, WatchUi are NOT installed yet (WatchUi is deferred)
  assert.equal(boot.ctx.__ythoFsInstalled, undefined);
  assert.equal(boot.ctx.__ythoShortsSnapInstalled, undefined);
  assert.equal(watchTurboRegistered, 0);
  assert.equal(boot.ctx.__ythoWatchUiInstalled, undefined);
  assert.ok((winCapture.get('keydown') || []).length >= 1, 'window capture wakeup must be registered');

  // Cold yt-navigate-start during initial hydration MUST be ignored (no Phase A or Phase B leak)
  for (const fn of [...(winBubble.get('yt-navigate-start') || [])]) fn();
  assert.equal(boot.ctx.__ythoFsInstalled, undefined, 'cold yt-navigate-start must not trigger Phase A/B');
  assert.equal(watchTurboRegistered, 0);

  // Dispatch fullscreenchange in W3C capture order (window capture -> document capture):
  // window capture installs Phase A, cleans up wakeup listeners, and the SAME event reaches document listeners!
  const fsEv = { type: 'fullscreenchange', target: doc.documentElement };
  for (const fn of [...(winCapture.get('fullscreenchange') || [])]) fn(fsEv);
  assert.equal((winCapture.get('fullscreenchange') || []).length, 0, 'window capture wakeups must self-dispose on first interaction');
  assert.equal((winCapture.get('pointerover') || []).length, 0, 'all window capture wakeups must self-dispose');
  assert.equal((winCapture.get('mouseover') || []).length, 0, 'all window capture wakeups must self-dispose');
  assert.equal(boot.ctx.__ythoWatchUiInstalled, true, 'WatchUi installs on Phase A wakeup');
  assert.equal(boot.ctx.__ythoFsInstalled, true);
  assert.equal(boot.ctx.__ythoShortsSnapInstalled, true);
  assert.equal(watchTurboRegistered, 1);
  assert.ok((docCapture.get('fullscreenchange') || []).length >= 1, 'Fullscreen must attach to document during window capture');
  for (const fn of [...(docCapture.get('fullscreenchange') || [])]) fn(fsEv);
  assert.ok(boot.ctx.fsPolishUntil > 0, 'same first fullscreenchange event must be delivered to newly attached document listeners with zero drop');

  // Post-initial yt-navigate-finish + yt-navigate-start triggers Phase B
  let phaseBTriggered = false;
  boot.pageLoad.attachMenuHeightManager = () => { phaseBTriggered = true; };
  for (const fn of [...(winBubble.get('yt-navigate-finish') || [])]) fn();
  for (const fn of [...(winBubble.get('yt-navigate-start') || [])]) fn();
  assert.equal(phaseBTriggered, true, 'post-initial yt-navigate-start must trigger Phase B');
});

test('timer-scheduler: foreground setInterval passes fn directly to nativeSetInterval without wrapper and reconciles on visibility flip', () => {
  const docListeners = new Map();
  const nativeCalls = new Map();
  let nextId = 1;
  const win = {
    setTimeout: () => nextId++,
    clearTimeout() {},
    setInterval(fn, delay) {
      const id = nextId++;
      nativeCalls.set(id, { fn, delay });
      return id;
    },
    clearInterval(id) {
      nativeCalls.delete(id);
    },
    console,
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    addEventListener(t, fn) { docListeners.set(t, fn); },
    removeEventListener() {},
  };
  const natives = {
    setTimeout: win.setTimeout,
    clearTimeout: win.clearTimeout,
    setInterval: win.setInterval,
    clearInterval: win.clearInterval,
  };
  const stats = createStats();
  installTimerScheduler({ win, doc, config: { ...DEFAULT_CONFIG }, stats, natives });

  const userFn = () => {};
  const synthId = win.setInterval(userFn, 100);
  assert.equal(nativeCalls.size, 1);
  const firstEntry = [...nativeCalls.values()][0];
  assert.equal(firstEntry.fn, userFn, 'unbucketed foreground setInterval with 0 extra args must pass userFn directly');
  assert.equal(firstEntry.delay, 100);

  // Background -> switches to bucketed master ticker
  doc.hidden = true;
  docListeners.get('visibilitychange')();
  assert.equal(stats.bucketedIntervalsActive, 1);
  assert.notEqual([...nativeCalls.values()][0].fn, userFn);

  // Foreground -> restores direct userFn fast-path
  doc.hidden = false;
  docListeners.get('visibilitychange')();
  assert.equal(stats.bucketedIntervalsActive, 0);
  assert.equal([...nativeCalls.values()][0].fn, userFn);

  // clearInterval(synthId) cleans up native interval
  win.clearInterval(synthId);
  assert.equal(nativeCalls.size, 0);
});

test('onSharedEvent: zero-allocation array dispatcher handles single-listener fast path and copy-on-write mid-dispatch removal', () => {
  const listeners = new Map();
  let removeCalls = 0;
  const target = {
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); removeCalls += 1; },
  };
  const order = [];
  let d1;
  let d2;
  d1 = onSharedEvent(target, 'click', () => {
    order.push('a');
    d1();
    d2();
  });
  d2 = onSharedEvent(target, 'click', () => {
    order.push('b');
  });
  const d3 = onSharedEvent(target, 'click', () => {
    order.push('c');
  });

  listeners.get('click')({ type: 'click' });
  assert.deepEqual(order, ['a', 'b', 'c'], 'copy-on-write snapshot must deliver to all listeners present at dispatch start');

  // Next dispatch only hits 'c' (single-listener fast path)
  order.length = 0;
  listeners.get('click')({ type: 'click' });
  assert.deepEqual(order, ['c']);

  d3();
  assert.equal(removeCalls, 1);
});

test('player-shield/payload: fast prefix exits in psWrapTextEncode and isMobileYoutubeHost', () => {
  assert.equal(isMobileYoutubeHost('https://www.youtube.com/watch?v=abc12345678'), false);
  assert.equal(isMobileYoutubeHost('https://m.youtube.com/watch?v=abc12345678'), true);

  let isActiveCalls = 0;
  const teProto = {
    encode(str) { return new Uint8Array(String(str).length); },
  };
  const config = { enabled: true, proactiveAdShield: true };
  psWrapTextEncode(teProto, config, {
    isActive: () => { isActiveCalls += 1; return true; },
    patchJsonStringBody: (s) => s,
    hasRecentJson: () => false,
    onEncoded: (b) => b,
  });

  teProto.encode('short');
  teProto.encode('not-json-string-longer-than-48-characters-12345678901234567890');
  config.proactiveAdShield = false;
  teProto.encode('{"contentPlaybackContext":{"html5Preference":"HTML5_PREF_WANTS"}}');
  assert.equal(isActiveCalls, 0, 'fast exits must skip isActive() on short, non-JSON, or disabled calls');
});

test('wave3: PolySi host own-method wrapping + single-scan DOM batch + cross-route playing scheduler unfreeze + card-aware WatchTurbo', async () => {
  const { installDeferredWatchUi } = await import('../src/core/polymer-optimizer/watch-ui.js');
  const { createIdleSchedulerBoost } = await import('../src/core/watch-turbo/idle-scheduler.js');

  // 1) PolySi own-method wrapping on pre-mounted ytd-page-manager & single combined querySelectorAll
  let updatePageDataCalls = 0;
  let runWithWatchCalls = 0;
  class PageMgr {
    constructor() {
      this.tagName = 'YTD-PAGE-MANAGER';
      // Own bound method copied onto host element by Kevlar PolySi
      this.updatePageData = (data) => {
        updatePageDataCalls += 1;
        return data;
      };
    }
  }
  class Flexy {
    constructor() {
      this.tagName = 'YTD-WATCH-FLEXY';
    }
  }
  const mountedPm = new PageMgr();
  const mountedFlexy = new Flexy();
  const qsaCalls = [];
  const registry = new Map([
    ['ytd-page-manager', PageMgr],
    ['ytd-watch-flexy', Flexy],
  ]);
  const uiDoc = {
    readyState: 'complete',
    querySelectorAll(sel) {
      qsaCalls.push(sel);
      return [mountedPm, mountedFlexy];
    },
    addEventListener() {},
  };
  const uiWin = {
    location: { pathname: '/watch' },
    customElements: {
      get: (t) => registry.get(t),
      whenDefined: () => new Promise(() => {}),
    },
    addEventListener() {},
  };
  installDeferredWatchUi({
    win: uiWin,
    doc: uiDoc,
    config: { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true },
    runWithWatchPageDataUpdate(fn) {
      runWithWatchCalls += 1;
      return fn();
    },
  });
  assert.equal(qsaCalls.length, 1, 'Sync ce.get loop must batch all mounted tags into a single querySelectorAll scan');
  assert.equal(mountedPm.updatePageData.__ytHyperOptWrapped, true, 'Own bound host.updatePageData must be wrapped');
  mountedPm.updatePageData({ page: 'watch', filler: false });
  assert.equal(updatePageDataCalls, 1);
  assert.equal(runWithWatchCalls, 1, 'Wrapped own host.updatePageData must invoke runWithWatchPageDataUpdate');

  // 2) Cross-route playing unfreezes scheduler even while pathname is still /results
  let cleared = 0;
  const idleBoost = createIdleSchedulerBoost({
    win: {
      location: { pathname: '/results' },
      yt: { scheduler: { instance: { clearPriorityThreshold: () => { cleared += 1; } } } },
    },
    doc: { readyState: 'complete' },
    config: { ...DEFAULT_CONFIG, enabled: true, warpHydrationBoost: true },
    stats: createStats(),
    isWatchNavActive: () => false,
  });
  idleBoost.markNavStart();
  idleBoost.markNavPlaying(true);
  assert.equal(cleared, 1, 'Cross-route playing during active nav must unfreeze YouTube scheduler');
});

test('bootstrap-deferred (non-eager): cold /shorts/* skips watch-ui/comments and arms watchTurbo promptly without waiting for window.load', () => {
  const timers = [];
  const idleCbs = [];
  let watchTurboRegistered = 0;
  const doc = {
    readyState: 'interactive',
    hidden: false,
    documentElement: {
      style: { setProperty() {}, removeProperty() {} },
      setAttribute() {},
      removeAttribute() {},
    },
    head: { children: [], appendChild() {} },
    createElement: (tag) => ({ tagName: tag.toUpperCase(), style: {}, setAttribute() {}, remove() {} }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/shorts/abc12345678', pathname: '/shorts/abc12345678', protocol: 'https:' },
    document: doc,
    customElements: {
      get: () => undefined,
      define() {},
      whenDefined: () => new Promise(() => {}),
    },
    addEventListener() {},
    removeEventListener() {},
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout() {},
    setInterval() { return 1; },
    clearInterval() {},
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
    requestIdleCallback: (cb) => { idleCbs.push(cb); return idleCbs.length; },
    cancelIdleCallback() {},
    fetch: async () => new Response('{}'),
    console,
  };
  win.top = win;
  bootHyperOpt(win, { skipDeferred: true });
  const boot = win[Symbol.for('ytho.boot.v1')];
  delete boot.ctx.__ythoWatchUiInstalled;
  const origRegWt = boot.netPipeline?.registerWatchTurbo;
  boot.netPipeline = {
    ...(boot.netPipeline || {}),
    registerWatchTurbo(wt) {
      watchTurboRegistered += 1;
      return origRegWt?.call(this, wt);
    },
  };
  bootHyperOptDeferred(win);

  assert.equal(boot.ctx.__ythoWatchUiInstalled, undefined, 'Cold /shorts/* must NOT install /watch-only watch-ui');
  assert.equal(watchTurboRegistered, 1, 'Cold /shorts/* must arm watchTurbo promptly without waiting for window.load or 900ms timer');
  assert.equal(timers.find((t) => t.ms === 900), undefined, 'Cold /shorts/* must not defer watchTurbo behind 900ms fallback timer');
});
