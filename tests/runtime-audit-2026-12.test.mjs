import test from 'node:test';
import assert from 'node:assert/strict';
import { installTelemetryCollector } from '../src/core/telemetry-collector.js';
import { installDomWriteDedup } from '../src/core/dom-write-dedup.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

test('telemetry-collector reports counters incremented before its lazy DOMContentLoaded install', () => {
  const dispatched = [];
  const win = {
    location: { pathname: '/' },
    performance: { now: () => 1000 },
    CustomEvent: class { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
    dispatchEvent: (ev) => dispatched.push(ev),
    addEventListener: () => {},
  };
  win.top = win;
  const doc = { hidden: false, addEventListener: () => {} };
  const stats = createStats();
  // Incremented at document_start by ytcfg-patcher / page-load-accelerator, before the collector exists.
  stats.ytcfgFlagsPatched = 7;
  stats.preconnectsInjected = 3;
  const handle = installTelemetryCollector({
    win, doc, config: { ...DEFAULT_CONFIG }, stats, natives: { setInterval: () => 1, clearInterval: () => {} },
  });
  stats.ytcfgFlagsPatched += 1;
  handle.flush();
  const batch = JSON.parse(dispatched[0].detail);
  const { deltas } = batch;
  assert.equal(deltas.ytcfgFlagsPatched, 8);
  assert.equal(deltas.preconnectsInjected, 3);
  handle.destroy();
});

test('dom-write-dedup: leaving the dampened window still delivers pending sizes of other targets', () => {
  let nativeCb = null;
  class NativeRO {
    constructor(cb) { nativeCb = cb; }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  const timers = [];
  const win = { ResizeObserver: NativeRO, addEventListener: () => {} };
  const doc = { addEventListener: () => {} };
  const config = { ...DEFAULT_CONFIG, enabled: true, resizeLoopGuard: true };
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    installDomWriteDedup({
      win, doc, config, stats: createStats(),
      natives: { setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout: () => {} },
    });
    now += 5000; // past the 3s boot bypass
    const delivered = [];
    const ro = new win.ResizeObserver((entries) => delivered.push(entries.map((e) => e.target)));
    // 12 rapid callbacks in one window trigger dampening; the last one pends target A.
    for (let i = 0; i < 12; i++) nativeCb([{ target: i === 11 ? 'A' : 'B' }]);
    delivered.length = 0;
    // Dampening ends before the debounce timer fires; next batch only contains B.
    now += 2000;
    nativeCb([{ target: 'B' }]);
    assert.deepEqual(delivered, [['A', 'B']]);
    ro.disconnect();
  } finally {
    Date.now = realNow;
  }
});
