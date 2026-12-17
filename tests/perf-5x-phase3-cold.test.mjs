import test from 'node:test';
import assert from 'node:assert/strict';

import { CORE_BOOT_FILES, CORE_DEFERRED_FILES, computeBootDeferredBridge } from '../scripts/build.mjs';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { poMarkWrapped, poWrapMethod } from '../src/core/polymer-optimizer.js';
import { installDeferredWatchUi } from '../src/core/polymer-optimizer/watch-ui.js';
import { createWatchCommentsHelpers } from '../src/core/polymer-optimizer/watch-comments.js';
import { createIdleSchedulerBoost } from '../src/core/watch-turbo/idle-scheduler.js';
import { bootHyperOptDeferred } from '../src/core/bootstrap-deferred.js';

function makeEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    emit(type, ev = { type }) {
      const set = listeners.get(type);
      if (!set) return;
      for (const fn of [...set]) fn(ev);
    },
  };
}

test('1. Boot bundle diet: cold-pages.js and cold-feed.js are deferred before watch-ui.js', () => {
  assert.equal(CORE_BOOT_FILES.includes('src/core/polymer-optimizer/cold-pages.js'), false);
  assert.equal(CORE_BOOT_FILES.includes('src/core/polymer-optimizer/cold-feed.js'), false);

  const idxPages = CORE_DEFERRED_FILES.indexOf('src/core/polymer-optimizer/cold-pages.js');
  const idxFeed = CORE_DEFERRED_FILES.indexOf('src/core/polymer-optimizer/cold-feed.js');
  const idxUi = CORE_DEFERRED_FILES.indexOf('src/core/polymer-optimizer/watch-ui.js');
  assert.ok(idxPages !== -1 && idxFeed !== -1 && idxUi !== -1);
  assert.ok(idxPages < idxFeed && idxFeed < idxUi, 'cold-pages and cold-feed must precede watch-ui in deferred bundle');

  const bridge = computeBootDeferredBridge();
  assert.ok(Array.isArray(bridge) && bridge.includes('poWrapMethod'));
});

test('2. watch-ui: hooks customElements.define synchronously at document_end (readyState=interactive) but not on complete', () => {
  const makeEnv = (readyState) => {
    const registry = new Map();
    const origDefine = (name, ctor) => { registry.set(name, ctor); };
    const ce = {
      define: origDefine,
      get: (name) => registry.get(name),
      whenDefined: () => new Promise(() => {}),
    };
    const syncPatched = [];
    const win = {
      location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=test123' },
      customElements: ce,
      addEventListener() {},
      removeEventListener() {},
    };
    const doc = { readyState, querySelectorAll: () => [], addEventListener() {} };
    const ctx = {
      win,
      doc,
      config: { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true },
      stats: createStats(),
      __ythoColdThumbSyncPatches: new Map([['ytd-custom-thumb', () => { syncPatched.push('ytd-custom-thumb'); }]]),
    };
    installDeferredWatchUi(ctx);
    return { ce, origDefine, ctx, syncPatched };
  };

  const interactive = makeEnv('interactive');
  assert.notEqual(interactive.ce.define, interactive.origDefine, 'interactive document_end must synchronously wrap ce.define');
  assert.equal(interactive.ctx.__ythoColdThumbSyncPatches.size, 0, 'interactive document_end must drain cold thumb sync patches');
  interactive.ce.define('ytd-custom-thumb', class {});
  assert.deepEqual(interactive.syncPatched, ['ytd-custom-thumb']);

  const complete = makeEnv('complete');
  assert.equal(complete.ce.define, complete.origDefine, 'complete document must use ce.whenDefined without wrapping ce.define');
});

test('3. idle-scheduler: skips QUZ priority-0->3 promotion during active scroll burst on /watch', () => {
  const et = makeEventTarget();
  const scheduled = [];
  const ytSchedInst = {
    addJob(fn, priority, delayMs) {
      scheduled.push({ priority, delayMs });
      return scheduled.length;
    },
    cancelJob() {},
    clearPriorityThreshold() {},
  };
  const win = {
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=abc' },
    yt: { scheduler: { instance: ytSchedInst } },
    addEventListener: et.addEventListener,
    removeEventListener: et.removeEventListener,
  };
  const doc = {
    readyState: 'complete',
    querySelector: () => ({ readyState: 4, paused: false, currentTime: 1.2 }),
  };
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, warpHydrationBoost: true },
    stats: createStats(),
    natives: { setTimeout: () => 1, clearTimeout() {} },
  };

  const boost = createIdleSchedulerBoost(ctx);
  boost.wrapYt();
  boost.markNavPlaying(true);

  // When NOT scrolling, QUZ (priority=0, delayMs=1000) is promoted to priority=3, delay=30
  ytSchedInst.addJob(() => {}, 0, 1000);
  assert.deepEqual(scheduled[0], { priority: 3, delayMs: 30 });

  // During active scroll burst, QUZ job must NOT be promoted (passes through as priority=0, delay=1000)
  et.emit('scroll');
  ytSchedInst.addJob(() => {}, 0, 1000);
  assert.deepEqual(scheduled[1], { priority: 0, delayMs: 1000 });
});

test('4. idle-scheduler: pauses watch UI slice flushing during active scroll once watch UI is painted', () => {
  const et = makeEventTarget();
  const timers = [];
  const microtasks = [];
  let ranCount = 0;

  const ytSchedInst = {
    addJob() { return 1; },
    cancelJob() {},
    clearPriorityThreshold() {},
  };
  const win = {
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=abc' },
    yt: { scheduler: { instance: ytSchedInst } },
    addEventListener: et.addEventListener,
    removeEventListener: et.removeEventListener,
    queueMicrotask: (fn) => microtasks.push(fn),
    performance: { now: () => 10 },
  };
  const ctx = {
    win,
    doc: { readyState: 'complete' },
    config: { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true, warpHydrationBoost: true },
    stats: createStats(),
    natives: {
      setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimeout() {},
    },
  };

  const boost = createIdleSchedulerBoost(ctx);
  boost.wrapYt();

  // Mark watch UI painted and trigger active scroll burst
  et.emit('yt-page-data-updated');
  et.emit('scroll');

  boost.runWithWatchUiUpdate(() => {
    ytSchedInst.addJob(() => { ranCount += 1; }, 2, 0);
  });

  // Initial MessageChannel/setTimeout(0) flush fires while scroll is active -> must defer via pause timer
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 0);
  timers.shift().fn();
  assert.equal(ranCount, 0, 'watch UI slice job must pause during active scroll');
  assert.equal(timers.length, 1, 'scroll pause timer must be scheduled');
  assert.ok(timers[0].ms > 0 && timers[0].ms <= 220);
});

test('5. bootstrap-deferred: defers passive pointerover Phase A wakeup during active scroll while keeping click synchronous', () => {
  const makeBootWin = () => {
    const et = makeEventTarget();
    const timers = [];
    let watchUiCalls = 0;
    const win = {
      location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=abc' },
      addEventListener: et.addEventListener,
      removeEventListener: et.removeEventListener,
      customElements: { get: () => null, whenDefined: () => new Promise(() => {}), define() {} },
    };
    const doc = {
      readyState: 'complete',
      documentElement: { setAttribute() {}, removeAttribute() {}, style: {} },
      addEventListener() {},
      querySelectorAll: () => [],
      querySelector: () => null,
    };
    const ctx = {
      win,
      doc,
      config: { ...DEFAULT_CONFIG, enabled: true, flashbangDefender: true, disableAutoTranslateTitles: false },
      stats: createStats(),
      natives: {
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout() {},
        requestIdleCallback: () => 1,
      },
      onDomReady: (fn) => fn(),
      installWatchUi: () => { watchUiCalls += 1; },
      __ythoDwdInstalled: true,
    };
    win[Symbol.for('ytho.boot.v1')] = {
      ctx,
      isSubFrame: false,
      isBlankSubFrame: false,
      wasCompleteAtBoot: true,
      deferredBooted: false,
      domReadyFlushed: () => true,
      playerShield: null,
      pageLoad: null,
      netPipeline: null,
      registerDeferred(h) { this.handlers = h; },
      drainEarlyHints: () => null,
      drainEarlyDiagEvents: () => null,
    };
    bootHyperOptDeferred(win, { eager: false });
    return { win, et, timers, boot: win[Symbol.for('ytho.boot.v1')], getWatchUiCalls: () => watchUiCalls };
  };

  // Hover during active scroll must defer Phase A instead of running synchronously
  const hoverRun = makeBootWin();
  hoverRun.et.emit('scroll');
  hoverRun.et.emit('pointerover');
  assert.equal(hoverRun.boot.handlers.hasFlashbang(), false, 'pointerover during scroll must defer Phase A');

  // Direct click during active scroll must still wake Phase A synchronously
  const clickRun = makeBootWin();
  clickRun.et.emit('scroll');
  clickRun.et.emit('click');
  assert.equal(clickRun.boot.handlers.hasFlashbang(), true, 'direct click must wake Phase A synchronously');
});

test('6. watch-comments: pauses expander/menu reflow flushers during scroll and time-slices menu reflows across rAFs', () => {
  const et = makeEventTarget();
  const rafs = [];
  const timers = [];
  let now = 0;

  const win = {
    addEventListener: et.addEventListener,
    removeEventListener: et.removeEventListener,
    requestAnimationFrame: (cb) => { rafs.push(cb); return rafs.length; },
    cancelAnimationFrame() {},
    performance: { now: () => now },
  };
  const ctx = {
    win,
    doc: {},
    config: { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true },
    stats: createStats(),
    natives: {
      requestAnimationFrame: win.requestAnimationFrame,
      setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimeout() {},
    },
  };

  const helpers = createWatchCommentsHelpers(ctx, {
    wrapMethod: poWrapMethod,
    markWrapped: poMarkWrapped,
    markOwn: (obj, key) => { if (obj[key]) return false; obj[key] = true; return true; },
    hasOwnMarker: (obj, key) => Boolean(obj[key]),
    setSidebarInitialCount() {},
  });

  let expanderRuns = 0;
  const expProto = { calculateCanCollapse() { expanderRuns += 1; } };
  helpers.applyExpanderProto(expProto);

  let menuRuns = 0;
  const menuProto = { onResize() { menuRuns += 1; } };
  helpers.applyMenuLayoutCoalesceProto(menuProto);

  // Trigger scroll burst, then queue expander + menu reflow
  et.emit('scroll');
  const expInst = Object.create(expProto);
  expInst.calculateCanCollapse();
  const m0 = Object.create(menuProto);
  m0.onResize();

  // First rAF fires during active scroll -> both must defer via setTimeout without running
  while (rafs.length > 0) rafs.shift()();
  assert.equal(expanderRuns, 0, 'expander flush must pause during active scroll');
  assert.equal(menuRuns, 0, 'menu reflow flush must pause during active scroll');
  assert.equal(timers.length, 2, 'scroll pause timers must be scheduled for expander and menu reflows');

  // Time-slice test (no scroll active): queue 5 menu instances -> max 3 per rAF
  const ctx2 = { ...ctx, win: { ...win, addEventListener() {}, removeEventListener() {} } };
  const rafs2 = [];
  ctx2.natives = { ...ctx.natives, requestAnimationFrame: (cb) => { rafs2.push(cb); return rafs2.length; } };
  ctx2.win.requestAnimationFrame = ctx2.natives.requestAnimationFrame;
  const helpers2 = createWatchCommentsHelpers(ctx2, {
    wrapMethod: poWrapMethod,
    markWrapped: poMarkWrapped,
    markOwn: (obj, key) => { if (obj[key]) return false; obj[key] = true; return true; },
    hasOwnMarker: (obj, key) => Boolean(obj[key]),
    setSidebarInitialCount() {},
  });
  let sliceRuns = 0;
  const sliceProto = { onResize() { sliceRuns += 1; } };
  helpers2.applyMenuLayoutCoalesceProto(sliceProto);
  for (let i = 0; i < 5; i++) Object.create(sliceProto).onResize();

  assert.equal(rafs2.length, 1);
  rafs2.shift()();
  assert.equal(sliceRuns, 3, 'first rAF must process at most 3 menu reflows');
  assert.equal(rafs2.length, 1, 'remaining 2 menu reflows must be scheduled for next rAF');
  rafs2.shift()();
  assert.equal(sliceRuns, 5, 'second rAF must finish remaining menu reflows');
  assert.equal(rafs2.length, 0);
});
