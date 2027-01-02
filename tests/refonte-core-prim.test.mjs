import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attachFullscreenListeners,
  monoNow,
  onSharedEvent,
} from '../src/core/dom-helpers.js';
import {
  createSharedMutationBus,
  observeSharedMutations,
} from '../src/core/dom-helpers/deferred-utils.js';
import { installDomWriteDedup } from '../src/core/dom-write-dedup.js';
import { installTimerScheduler } from '../src/core/timer-scheduler.js';
import {
  DEFAULT_CONFIG,
  getConfigKeySets,
  getConfigKeys,
  getSafeLocalStorage,
} from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test('onSharedEvent separates boolean capture opts (passive:false) from object passive:true', () => {
  const registered = [];
  const removed = [];
  const target = {
    addEventListener(type, fn, opts) {
      registered.push({ type, fn, opts });
    },
    removeEventListener(type, fn, opts) {
      removed.push({ type, fn, opts });
    },
  };

  const d1 = onSharedEvent(target, 'click', () => {}, true);
  const d2 = onSharedEvent(target, 'click', () => {}, { capture: true, passive: true });
  const d3 = onSharedEvent(target, 'click', () => {}, { capture: true, passive: false });

  assert.equal(registered.length, 2, 'boolean true and {capture:true,passive:false} share one listener; passive:true gets its own');
  assert.deepEqual(registered[0].opts, { capture: true, passive: false });
  assert.deepEqual(registered[1].opts, { capture: true, passive: true });

  d1();
  assert.equal(removed.length, 0, 'd3 still holds passive:false entry');
  d3();
  assert.equal(removed.length, 1);
  assert.deepEqual(removed[0].opts, { capture: true, passive: false });
  d2();
  assert.equal(removed.length, 2);
  assert.deepEqual(removed[1].opts, { capture: true, passive: true });
});

test('createSharedMutationBus multiplexes subscribers, batches microtask/raf/sync, and disconnects at 0', async () => {
  const created = [];
  const rafQueue = [];
  const cancelledRaf = [];

  class MockMO {
    constructor(cb) {
      this.cb = cb;
      this.observed = null;
      this.disconnected = false;
      created.push(this);
    }
    observe(target, opts) {
      this.observed = { target, opts };
    }
    disconnect() {
      this.disconnected = true;
    }
  }

  const win = {
    MutationObserver: MockMO,
    queueMicrotask: (fn) => Promise.resolve().then(fn),
    requestAnimationFrame: (fn) => {
      rafQueue.push(fn);
      return rafQueue.length;
    },
    cancelAnimationFrame: (id) => {
      cancelledRaf.push(id);
    },
  };

  const bus = createSharedMutationBus(win);
  const root = { id: 'root' };
  const syncHits = [];
  const microHits = [];
  const rafHits = [];

  const uSync = bus.observe(root, (r) => syncHits.push(r.length), { attributes: true, attributeFilter: ['b', 'a'], batch: 'sync' });
  const uMicro = bus.observe(root, (r) => microHits.push(r.length), { attributes: true, attributeFilter: ['a', 'b'], batch: 'microtask' });
  const uRaf = bus.observe(root, (r) => rafHits.push(r.length), { attributes: true, attributeFilter: ['a', 'b'], batch: 'raf' });

  assert.equal(created.length, 1, 'canonical sorted filter + batch buckets must share one MutationObserver');
  assert.equal(bus.getActiveCount(), 1);
  assert.deepEqual(created[0].observed.opts.attributeFilter, ['a', 'b']);

  created[0].cb([{ id: 1 }]);
  created[0].cb([{ id: 2 }, { id: 3 }]);
  assert.deepEqual(syncHits, [1, 2]);
  assert.deepEqual(microHits, []);
  assert.deepEqual(rafHits, []);

  await flushMicrotasks();
  assert.deepEqual(microHits, [3], 'microtask bucket batches records into one callback');
  assert.deepEqual(rafHits, []);

  assert.equal(rafQueue.length, 1, 'raf bucket schedules one frame');
  rafQueue.shift()();
  assert.deepEqual(rafHits, [3], 'raf bucket batches records into one frame callback');

  // Pending rAF cancellation on last unsubscribe
  created[0].cb([{ id: 4 }]);
  assert.equal(rafQueue.length, 1);

  uSync();
  uMicro();
  assert.equal(created[0].disconnected, false);
  uRaf();
  uRaf(); // idempotent
  assert.equal(created[0].disconnected, true);
  assert.equal(bus.getActiveCount(), 0);
  assert.equal(cancelledRaf.length, 1);
});

test('observeSharedMutations handles missing MutationObserver and disconnectAll', () => {
  const noop = observeSharedMutations({}, {}, () => {}, { childList: true });
  assert.equal(typeof noop, 'function');
  noop();

  let disconnected = 0;
  class MockMO {
    observe() {}
    disconnect() { disconnected += 1; }
  }
  const bus = createSharedMutationBus({ MutationObserver: MockMO });
  bus.observe({ a: 1 }, () => {}, { childList: true });
  bus.observe({ a: 2 }, () => {}, { childList: true });
  assert.equal(bus.getActiveCount(), 2);
  bus.disconnectAll();
  assert.equal(bus.getActiveCount(), 0);
  assert.equal(disconnected, 2);
});

test('attachFullscreenListeners omits dead vendor webkit/moz fullscreenchange listeners', () => {
  const types = [];
  const doc = {
    addEventListener(type) { types.push(type); },
    removeEventListener() {},
  };
  const dispose = attachFullscreenListeners(doc, { enabled: true }, () => {}, null, { skipPointer: true });
  assert.ok(types.includes('fullscreenchange'));
  assert.equal(types.includes('webkitfullscreenchange'), false);
  assert.equal(types.includes('mozfullscreenchange'), false);
  dispose();
});

test('monoNow caches bound performance.now per window without repeated getter access', () => {
  let perfReads = 0;
  const fakePerf = {
    val: 100,
    now() {
      return this.val;
    },
  };
  const win = {
    get performance() {
      perfReads += 1;
      return fakePerf;
    },
  };

  assert.equal(monoNow(win), 100);
  fakePerf.val = 142.5;
  assert.equal(monoNow(win), 142.5);
  assert.equal(monoNow(win), 142.5);
  assert.equal(perfReads, 1);

  assert.equal(typeof monoNow({}), 'number');
});

test('dom-write-dedup binds win on timers, drops detached targets, and bounds pending map', () => {
  let roCb = null;
  class MockRO {
    constructor(cb) { roCb = cb; }
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  let setTimeoutThis = null;
  let clearTimeoutThis = null;
  let lastTimerFn = null;
  const win = { ResizeObserver: MockRO };
  const natives = {
    setTimeout(fn) {
      setTimeoutThis = this;
      lastTimerFn = fn;
      return 77;
    },
    clearTimeout() {
      clearTimeoutThis = this;
    },
  };

  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    installDomWriteDedup({ win, doc: {}, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });
    now += 4000;

    let delivered = null;
    const ro = new win.ResizeObserver((entries) => { delivered = entries; });
    ro.observe({});

    const detached = { tagName: 'DIV', isConnected: false };
    const connectedEntries = Array.from({ length: 270 }, (_, i) => ({
      target: { tagName: 'DIV', id: `el-${i}`, isConnected: true },
    }));

    for (let i = 0; i < 12; i++) {
      roCb([{ target: detached }, ...connectedEntries]);
    }
    assert.equal(setTimeoutThis, win, 'natives.setTimeout must be called with win');
    assert.equal(typeof lastTimerFn, 'function');

    lastTimerFn();
    assert.ok(Array.isArray(delivered));
    assert.equal(delivered.length, 256, 'pending map must stay bounded at 256 targets');
    assert.equal(delivered.some((e) => e.target === detached), false, 'detached nodes must be dropped');

    // Verify clearTimer receives win
    roCb(connectedEntries.slice(0, 1));
    ro.disconnect();
    assert.equal(clearTimeoutThis, win, 'clearTimer must pass win');
  } finally {
    Date.now = realNow;
  }
});

test('timer-scheduler caches floor and throttle state and refreshes on updateConfig', () => {
  const realNow = Date.now;
  let now = 1000;
  Date.now = () => now;
  let floorReads = 0;
  const config = {
    ...DEFAULT_CONFIG,
    enabled: true,
    timerScheduler: true,
    get backgroundIntervalFloorMs() {
      floorReads += 1;
      return this._floor;
    },
    _floor: 1000,
  };
  let masterCb = null;
  const win = {
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: (fn) => { masterCb = fn; return 2; },
    clearInterval() {},
    performance: { now: () => now },
  };
  const doc = {
    readyState: 'complete',
    hidden: true,
    addEventListener() {},
    removeEventListener() {},
  };
  const natives = {
    setTimeout: win.setTimeout,
    clearTimeout: win.clearTimeout,
    setInterval: win.setInterval,
    clearInterval: win.clearInterval,
  };

  try {
    const handle = installTimerScheduler({ win, doc, config, stats: createStats(), natives });
    const readsAfterBoot = floorReads;
    win.setInterval(() => {}, 500);
    assert.ok(masterCb, 'master ticker should be scheduled');
    for (let i = 0; i < 10; i++) {
      now += 1000;
      masterCb();
    }
    assert.equal(floorReads, readsAfterBoot, 'ticks must use cached floor without re-reading config');

    config._floor = 2000;
    handle.updateConfig();
    assert.ok(floorReads > readsAfterBoot, 'updateConfig must refresh cached floor');
    handle.dispose();
  } finally {
    Date.now = realNow;
  }
});

test('config helpers expose cached key sets and safe localStorage getter', () => {
  const keys = getConfigKeys();
  assert.ok(Object.isFrozen(keys));
  assert.equal(keys, getConfigKeys());
  assert.equal(keys.length, Object.keys(DEFAULT_CONFIG).length);

  const sets = getConfigKeySets();
  assert.equal(sets, getConfigKeySets());
  assert.equal(sets.configKeys, keys);
  assert.ok(sets.ytcfg.has('patchYtcfg'));
  assert.ok(sets.timer.has('backgroundIntervalFloorMs'));
  assert.ok(sets.shield.has('proactiveAdShield'));
  assert.ok(sets.flashbang.has('flashbangBrightness'));
  assert.ok(sets.cssAttrs.has('cssContainment'));

  const fakeStorage = { getItem: () => null };
  assert.equal(getSafeLocalStorage({ localStorage: fakeStorage }), fakeStorage);
  assert.equal(getSafeLocalStorage({
    get localStorage() { throw new Error('SecurityError'); },
  }), null);
});
