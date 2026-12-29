import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { CORE_BOOT_FILES, CORE_DEFERRED_FILES, computeBootDeferredBridge, minifyJs } from '../scripts/build.mjs';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installPolymerOptimizer, poMarkWrapped, poWrapMethod } from '../src/core/polymer-optimizer.js';
import { installDeferredWatchUi } from '../src/core/polymer-optimizer/watch-ui.js';
import { createWatchCommentsHelpers } from '../src/core/polymer-optimizer/watch-comments.js';
import { installDeferredShortsSnap } from '../src/core/polymer-optimizer/shorts-snap.js';
import { createPageLoadWarmups } from '../src/core/page-load-accelerator/warmups.js';
import { createGoogleFontDeferrer } from '../src/core/page-load-accelerator/font-defer.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('1. Boot bundle diet: watch-ui.js and watch-panels.js are deferred and bootstrap.js does not eagerly install watch-ui', () => {
  assert.equal(CORE_BOOT_FILES.includes('src/core/polymer-optimizer/watch-ui.js'), false);
  assert.equal(CORE_BOOT_FILES.includes('src/core/polymer-optimizer/watch-panels.js'), false);
  assert.equal(CORE_DEFERRED_FILES.includes('src/core/polymer-optimizer/watch-ui.js'), true);
  assert.equal(CORE_DEFERRED_FILES.includes('src/core/polymer-optimizer/watch-panels.js'), true);

  const bridge = computeBootDeferredBridge();
  assert.ok(Array.isArray(bridge) && bridge.length > 0);
  assert.equal(bridge.includes('poWrapMethod'), true, 'bridge must expose poWrapMethod for deferred modules');
  assert.equal(bridge.includes('poPatchPolymerTarget'), true, 'bridge must expose poPatchPolymerTarget for deferred modules');

  const bootstrapSrc = fs.readFileSync(path.join(ROOT, 'src/core/bootstrap.js'), 'utf8');
  assert.equal(bootstrapSrc.includes('installDeferredWatchUi'), false, 'bootstrap.js must not import or call installDeferredWatchUi');
  assert.equal(bootstrapSrc.includes('ctx.installWatchUi()'), false, 'bootstrap.js must not eagerly invoke watch-ui at document_start');
});

test('2. Cold-watch LCP warmups: drops fetchpriority=high on www-player.css and removes redundant pre-DCL domReady warmMediaOrigin', () => {
  const preloads = [];
  const preconnects = [];
  let warmMediaCalls = 0;
  let domReadyScheduled = 0;

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=abc123', pathname: '/watch', origin: 'https://www.youtube.com' },
    navigator: { connection: { saveData: false } },
  };
  const doc = {
    readyState: 'loading',
    head: {},
    documentElement: {},
    addEventListener() {},
  };
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, cdnPreconnect: true },
    stats: createStats(),
    onDomReady() {
      domReadyScheduled += 1;
    },
  };

  const warmups = createPageLoadWarmups(
    ctx,
    (origin, anon, dyn) => preconnects.push({ origin, anon, dyn }),
    null,
    null,
    (asType, href, highPriority) => {
      preloads.push({ asType, href, highPriority });
      return true;
    },
    () => {
      warmMediaCalls += 1;
    }
  );

  warmups.onAssetsDiscovered('/s/player/abc123/base.js', '/s/player/abc123/www-player.css');
  assert.equal(preloads.length, 2);
  assert.equal(preloads[0].asType, 'script');
  assert.equal(preloads[0].highPriority, false, 'base.js preload must not use fetchpriority=high');
  assert.equal(preloads[1].asType, 'style');
  assert.equal(preloads[1].highPriority, false, 'www-player.css preload must not use fetchpriority=high');

  warmups.warmMediaFromResp({
    streamingData: {
      adaptiveFormats: [
        { height: 720, url: 'https://rr1---sn-test.googlevideo.com/videoplayback?id=1' },
      ],
    },
  });
  assert.equal(preconnects.length, 1, 'cold pre-DCL must attach preconnect synchronously');
  assert.equal(preconnects[0].origin, 'https://rr1---sn-test.googlevideo.com');
  assert.equal(domReadyScheduled, 0, 'cold pre-DCL must not schedule redundant runWhenDomReady warmMediaOrigin');
  assert.equal(warmMediaCalls, 0, 'cold pre-DCL must not invoke warmMediaOrigin redundantly');
});

test('3. font-defer: skips MutationObserver when patchYtcfg + (instantWatchPaint|warpHydrationBoost) is enabled, unless ytcfg sets flag false', () => {
  let moConstructed = 0;
  class CountingMO {
    constructor() { moConstructed += 1; }
    observe() {}
    disconnect() {}
  }

  // Existing SSR font link should still be deferred via scanExistingHeadLinks() without attaching MO
  const ssrLink = {
    tagName: 'LINK',
    rel: 'stylesheet',
    media: 'all',
    attrs: new Map([['href', 'https://fonts.googleapis.com/css2?family=Roboto']]),
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    setAttribute(k, v) { this.attrs.set(k, v); },
    addEventListener() {},
  };

  const d1 = createGoogleFontDeferrer({
    win: { location: { href: 'https://www.youtube.com/watch?v=abc' }, MutationObserver: CountingMO },
    doc: { readyState: 'loading', head: { children: [ssrLink] }, addEventListener() {} },
    config: { ...DEFAULT_CONFIG, patchYtcfg: true, instantWatchPaint: true },
    natives: { setTimeout: () => 1, clearTimeout() {} },
  });
  d1.init();
  assert.equal(moConstructed, 0, 'must skip head MutationObserver when patchYtcfg + instantWatchPaint is active');
  assert.equal(ssrLink.media, 'print', 'must still defer already-present SSR Google Font links');

  // Explicit false in win.ytcfg must fall back to MutationObserver
  const d2 = createGoogleFontDeferrer({
    win: {
      location: { href: 'https://www.youtube.com/watch?v=abc' },
      ytcfg: { data_: { EXPERIMENT_FLAGS: { kevlar_prevent_polymer_dynamic_font_load: false } }, d() { return this.data_; } },
      MutationObserver: CountingMO,
    },
    doc: { readyState: 'loading', head: { children: [] }, addEventListener() {} },
    config: { ...DEFAULT_CONFIG, patchYtcfg: true, instantWatchPaint: true },
    natives: { setTimeout: () => 1, clearTimeout() {} },
  });
  d2.init();
  assert.equal(moConstructed, 1, 'must attach MutationObserver when ytcfg explicitly has kevlar_prevent_polymer_dynamic_font_load=false');

  // patchYtcfg=false must still attach MutationObserver
  const d3 = createGoogleFontDeferrer({
    win: { location: { href: 'https://www.youtube.com/watch?v=abc' }, MutationObserver: CountingMO },
    doc: { readyState: 'loading', head: { children: [] }, addEventListener() {} },
    config: { ...DEFAULT_CONFIG, patchYtcfg: false, instantWatchPaint: true },
    natives: { setTimeout: () => 1, clearTimeout() {} },
  });
  d3.init();
  assert.equal(moConstructed, 2, 'must attach MutationObserver when patchYtcfg is disabled');
});

test('4. watch-ui: tears down polymerController/inst traps and createElement even with applyCtrlInstance, and runs applyCtrlInstance via created/attached', async () => {
  const registry = new Map();
  const resolvers = new Map();
  const win = {
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=abc' },
    customElements: {
      get: (t) => registry.get(t),
      define(t, ctor) {
        registry.set(t, ctor);
        const r = resolvers.get(t);
        if (r) { resolvers.delete(t); r(ctor); }
      },
      whenDefined: (t) => (registry.has(t) ? Promise.resolve(registry.get(t)) : new Promise((res) => { resolvers.set(t, res); })),
    },
    addEventListener() {},
  };
  const doc = {
    readyState: 'loading',
    addEventListener() {},
    querySelectorAll: () => [],
  };

  installDeferredWatchUi({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, maxInlinePreviewPlayers: 0 },
    stats: createStats(),
  });

  // PolySi-style ytd-compact-video-renderer (has applyCtrlInstance = primeCompactSidebarCardInstance)
  class CompactCtrl {
    constructor(host) {
      this.hostElement = host;
      this.stampDom = {
        movingThumbnail: { renderPriority: 4, initialRenderPriority: 4 },
      };
    }
    created() { return 'created'; }
    attached() { return 'attached'; }
    rendererStamperApplyChangeRecord_(prop, cid) { return `${prop}:${cid}`; }
  }
  class CompactWrapper {
    createElement() {
      const ctrl = new CompactCtrl(this);
      this.polymerController = ctrl;
      ctrl.created();
      return ctrl;
    }
    mountComponent() {
      return this.polymerController;
    }
  }
  const origCreateElement = CompactWrapper.prototype.createElement;
  const origMountComponent = CompactWrapper.prototype.mountComponent;

  win.customElements.define('ytd-compact-video-renderer', CompactWrapper);
  await Promise.resolve();

  // First card triggers trap -> patches CompactCtrl.prototype + wraps created/attached -> tears down traps
  const host1 = new CompactWrapper();
  const ctrl1 = host1.createElement();
  assert.equal(ctrl1.stampDom.movingThumbnail.renderPriority, 0, 'first card must have dead preview slot deferred');
  assert.equal(CompactWrapper.prototype.createElement, origCreateElement, 'createElement must be restored after first card');
  assert.equal(CompactWrapper.prototype.mountComponent, origMountComponent, 'mountComponent must be restored after first card');
  assert.equal(Object.getOwnPropertyDescriptor(CompactWrapper.prototype, 'polymerController'), undefined, 'polymerController trap must be torn down');
  assert.equal(Object.getOwnPropertyDescriptor(CompactWrapper.prototype, 'inst'), undefined, 'inst trap must be torn down');

  // Second card after teardown must STILL get applyCtrlInstance via wrapped created() hook
  const host2 = new CompactWrapper();
  const ctrl2 = host2.createElement();
  assert.equal(ctrl2.stampDom.movingThumbnail.renderPriority, 0, 'second card must still run applyCtrlInstance via wrapped created()');
  assert.equal(ctrl2.stampDom.movingThumbnail.initialRenderPriority, undefined);
});

test('5. polymer-optimizer: neutralizes yt-lottie-player, lottie-player, and yt-animated-rolling-number under disableHeavyTransitions', () => {
  const registry = new Map();
  const config = { ...DEFAULT_CONFIG, enabled: true, disableHeavyTransitions: true };
  const win = {
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=abc' },
    customElements: {
      get: (t) => registry.get(t),
      define(t, ctor) { registry.set(t, ctor); },
      whenDefined: () => Promise.resolve(),
    },
    addEventListener() {},
  };
  const doc = { readyState: 'complete', addEventListener() {}, querySelectorAll: () => [] };

  let lottiePlays = 0;
  let lottieLoads = 0;
  class LottiePlayer {
    play() { lottiePlays += 1; return 'played'; }
    load() { lottieLoads += 1; return 'loaded'; }
  }
  class GenericLottie {
    play() { lottiePlays += 1; return 'played'; }
    load() { lottieLoads += 1; return 'loaded'; }
  }

  let rollAnimCalls = 0;
  const updateCalls = [];
  class RollingNumber {
    constructor() {
      this.textContent = '100';
      this.shouldAnimate = true;
    }
    animateTo(v) { rollAnimCalls += 1; this.textContent = String(v); }
    updateValue(v, animate) {
      updateCalls.push({ v, animate, shouldAnimate: this.shouldAnimate });
      this.textContent = String(v);
    }
  }

  registry.set('yt-lottie-player', LottiePlayer);
  registry.set('lottie-player', GenericLottie);
  registry.set('yt-animated-rolling-number', RollingNumber);

  installPolymerOptimizer({ win, doc, config, stats: createStats() });

  const lp = new LottiePlayer();
  const gl = new GenericLottie();
  assert.equal(lp.play(), undefined);
  assert.equal(lp.load(), undefined);
  assert.equal(gl.play(), undefined);
  assert.equal(gl.load(), undefined);
  assert.equal(lottiePlays, 0, 'lottie play must be no-op under disableHeavyTransitions');
  assert.equal(lottieLoads, 0, 'lottie load must be no-op under disableHeavyTransitions');

  const rn = new RollingNumber();
  rn.animateTo('101');
  assert.equal(rollAnimCalls, 0, 'rolling number animateTo must skip rolling animation');
  assert.equal(rn.textContent, '101', 'rolling number must preserve displayed value');

  rn.updateValue('102', true);
  assert.equal(updateCalls.length, 1);
  assert.equal(updateCalls[0].animate, false, 'updateValue must force animate=false under disableHeavyTransitions');
  assert.equal(rn.textContent, '102');

  // Re-enabling animations when disableHeavyTransitions is false
  config.disableHeavyTransitions = false;
  assert.equal(lp.play(), 'played');
  assert.equal(lottiePlays, 1);
  rn.updateValue('103', true);
  assert.equal(updateCalls[1].animate, true);
});

test('6. watch-comments: hoists nativeRaf without per-call .bind() and reuses empty args array for 0-arg menu reflows', () => {
  const rafQueue = [];
  let bindCalls = 0;
  function fakeRaf(cb) {
    rafQueue.push(cb);
    return rafQueue.length;
  }
  fakeRaf.bind = function () {
    bindCalls += 1;
    return Function.prototype.bind.apply(this, arguments);
  };

  const win = {
    requestAnimationFrame: fakeRaf,
    performance: { now: () => 0 },
  };
  const helpers = createWatchCommentsHelpers(
    {
      win,
      doc: {},
      config: { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true },
      natives: { requestAnimationFrame: fakeRaf },
    },
    {
      wrapMethod: poWrapMethod,
      markWrapped: poMarkWrapped,
      markOwn: () => true,
      hasOwnMarker: () => false,
      setSidebarInitialCount: () => {},
    }
  );

  let expanderCalls = 0;
  const expanderProto = {
    calculateCanCollapse() { expanderCalls += 1; },
  };
  helpers.applyExpanderProto(expanderProto);

  const menuArgsSeen = [];
  const menuProto = {
    onResize() { menuArgsSeen.push(Array.from(arguments)); },
  };
  helpers.applyMenuLayoutCoalesceProto(menuProto);

  const expInst = Object.create(expanderProto);
  expInst.isConnected = true;
  expInst.calculateCanCollapse();
  expInst.calculateCanCollapse();

  const menuInst = Object.create(menuProto);
  menuInst.isConnected = true;
  menuInst.onResize();
  menuInst.onResize();

  assert.equal(bindCalls, 0, 'watch-comments must not call requestAnimationFrame.bind per invocation');
  while (rafQueue.length > 0) rafQueue.shift()();
  assert.equal(expanderCalls, 1);
  assert.equal(menuArgsSeen.length, 1);
  assert.deepEqual(menuArgsSeen[0], []);

  const commentsSrc = fs.readFileSync(path.join(ROOT, 'src/core/polymer-optimizer/watch-comments.js'), 'utf8');
  assert.equal(commentsSrc.includes('requestAnimationFrame.bind('), false, 'watch-comments.js must not bind rAF per call');
  assert.equal(commentsSrc.includes('WATCH_COMMENTS_EMPTY_ARGS'), true, 'watch-comments.js must reuse constant empty args');
});

test('7. shorts-snap: short-circuits wheel scrollability check inside #shorts-player and .reel-video-in-sequence-new without layout reads', () => {
  const registry = new Map();
  let getComputedStyleCalls = 0;
  let scrollHeightReads = 0;

  const win = {
    location: { pathname: '/shorts/abc123', href: 'https://www.youtube.com/shorts/abc123' },
    customElements: {
      get: (t) => registry.get(t),
      define(t, ctor) { registry.set(t, ctor); },
      whenDefined: () => Promise.resolve(),
    },
    getComputedStyle() {
      getComputedStyleCalls += 1;
      return { overflowY: 'auto' };
    },
    addEventListener() {},
  };

  let wheelListener = null;
  const scroller = {
    scrollTop: 0,
    scrollTo() {},
    addEventListener(type, fn) {
      if (type === 'wheel') wheelListener = fn;
    },
  };
  const shortsEl = {
    tagName: 'YTD-SHORTS',
    activeIndex: 0,
    querySelector(sel) {
      if (sel === '#shorts-container') return scroller;
      return null;
    },
    goToNextVideo() {},
  };
  const doc = {
    readyState: 'complete',
    addEventListener() {},
    querySelectorAll: () => [],
  };

  class YtdShorts {
    attached() {}
  }
  registry.set('ytd-shorts', YtdShorts);

  installDeferredShortsSnap({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, disableHeavyTransitions: true },
  });

  // Trigger attached() to bind the wheel listener
  YtdShorts.prototype.attached.call(shortsEl);
  assert.equal(typeof wheelListener, 'function', 'shorts-snap must bind wheel listener on #shorts-container');

  // Target inside .reel-video-in-sequence-new with an ancestor that would throw/count on scrollHeight
  const reelContainer = {
    tagName: 'DIV',
    classList: { contains: (c) => c === 'reel-video-in-sequence-new' },
    parentElement: scroller,
    get scrollHeight() { scrollHeightReads += 1; return 2000; },
    clientHeight: 500,
  };
  const innerEl = {
    tagName: 'DIV',
    parentElement: reelContainer,
    closest(sel) {
      if (sel.includes('.reel-video-in-sequence-new')) return reelContainer;
      return null;
    },
    get scrollHeight() { scrollHeightReads += 1; return 2000; },
    clientHeight: 500,
  };

  wheelListener({
    deltaY: 120,
    target: innerEl,
    defaultPrevented: false,
    preventDefault() {},
    stopImmediatePropagation() {},
  });

  assert.equal(scrollHeightReads, 0, 'must short-circuit before reading scrollHeight inside .reel-video-in-sequence-new');
  assert.equal(getComputedStyleCalls, 0, 'must short-circuit before calling getComputedStyle inside .reel-video-in-sequence-new');
});

test('8. js-minifier: hoists NON_EXPR_END_KW Set out of canEndExprToken() while preserving ASI semantics', () => {
  const minifierSrc = fs.readFileSync(path.join(ROOT, 'scripts/build/js-minifier/utils.mjs'), 'utf8');
  const constantsSrc = fs.readFileSync(path.join(ROOT, 'scripts/build/js-minifier/constants.mjs'), 'utf8');
  const fnMatch = minifierSrc.match(/function canEndExprToken[\s\S]*?\n\}/);
  assert.ok(fnMatch, 'canEndExprToken must exist');
  assert.ok(constantsSrc.includes('export const NON_EXPR_END_KW = new Set('), 'NON_EXPR_END_KW must be hoisted into constants.mjs');
  assert.equal(fnMatch[0].includes('new Set('), false, 'canEndExprToken must not allocate a new Set on every token');

  const sample = `
    function f(x) {
      const a = x + 1
      return
      a
    }
    const b = 10
    const c = 20
    globalThis.out = [f(5), b + c]
  `;
  const min = minifyJs(sample);
  const ref = {};
  const got = {};
  vm.runInNewContext(sample, ref);
  vm.runInNewContext(min, got);
  assert.equal(JSON.stringify(got.out), JSON.stringify(ref.out));
});
