import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { installFlashbangDefender } from '../src/core/flashbang-defender.js';
import { installMemoryReclaimer, TRANSPARENT_1X1_GIF } from '../src/core/memory-reclaimer.js';
import { installDomWriteDedup } from '../src/core/dom-write-dedup.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

function createEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of listeners.get(type) || []) fn(event);
    },
  };
}

function makeTimerHarness() {
  let nextId = 1;
  const timers = new Map();
  const rafs = new Map();
  return {
    timers,
    rafs,
    natives: {
      setTimeout(fn, ms) {
        const id = nextId++;
        timers.set(id, { fn, ms });
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
      requestAnimationFrame(fn) {
        const id = nextId++;
        rafs.set(id, fn);
        return id;
      },
      cancelAnimationFrame(id) {
        rafs.delete(id);
      },
    },
    flushRafs() {
      const entries = Array.from(rafs.entries());
      rafs.clear();
      for (const [, fn] of entries) fn();
    },
    flushTimers() {
      const entries = Array.from(timers.entries());
      timers.clear();
      for (const [, t] of entries) t.fn();
    },
  };
}

function withMockedNow(fn) {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    fn((delta) => { now += delta; });
  } finally {
    Date.now = realNow;
  }
}

test('content.css does not toggle content-visibility: auto on watch [fullscreen] subtrees', () => {
  const css = fs.readFileSync(path.resolve('extension/content.css'), 'utf8');
  assert.doesNotMatch(css, /ytd-watch-flexy\[fullscreen\]\s+#below/);
  assert.doesNotMatch(css, /ytd-watch-flexy\[fullscreen\]\s+#secondary/);
  assert.doesNotMatch(css, /ytd-watch-grid\[fullscreen\]\s+:is\(#below,\s*#secondary\)/);
  assert.match(css, /contain:\s*layout style/);
});

test('flashbang-defender fullscreen refresh is a no-op on Chromium and when no CSS filter is active on Gecko', () => {
  function runCase({ userAgent, flashbangDefender, flashbangContrast }) {
    const winBus = createEventTarget();
    const docBus = createEventTarget();
    const harness = makeTimerHarness();
    const attrs = new Map();
    const styleProps = {};
    const video = {
      paused: false,
      ended: false,
      readyState: 4,
      style: { opacity: '', transform: '' },
    };
    const root = {
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: (k) => attrs.delete(k),
      getAttribute: (k) => attrs.get(k) ?? null,
      style: { setProperty: (k, v) => { styleProps[k] = v; } },
    };
    const win = {
      ...winBus,
      navigator: { userAgent },
      location: { href: 'https://www.youtube.com/watch?v=abc123', pathname: '/watch' },
    };
    const doc = {
      ...docBus,
      readyState: 'complete',
      documentElement: root,
      head: {},
      querySelector: (sel) => (sel.includes('video') ? video : null),
      querySelectorAll: () => [video],
    };
    const config = {
      ...DEFAULT_CONFIG,
      enabled: true,
      flashbangDefender,
      flashbangBrightness: 55,
      flashbangContrast,
    };
    installFlashbangDefender({ win, doc, config, stats: createStats(), natives: harness.natives });
    // Clear any UI mount retry timers before testing fullscreenchange
    harness.timers.clear();
    harness.rafs.clear();

    docBus.dispatch('fullscreenchange');
    return { harness, video };
  }

  // Chromium with contrast filter active: must be a complete no-op
  const chromeCase = runCase({
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    flashbangDefender: true,
    flashbangContrast: 115,
  });
  assert.equal(chromeCase.harness.rafs.size, 0);
  assert.equal(chromeCase.harness.timers.size, 0);
  assert.equal(chromeCase.video.style.transform, '');

  // Gecko with brightness-only (contrast === 100 -> filter: none !important): no-op
  const geckoNoFilter = runCase({
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
    flashbangDefender: true,
    flashbangContrast: 100,
  });
  assert.equal(geckoNoFilter.harness.rafs.size, 0);
  assert.equal(geckoNoFilter.harness.timers.size, 0);

  // Gecko with contrast filter active (contrast !== 100): single rAF nudge, zero setTimeout timers
  const geckoFiltered = runCase({
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
    flashbangDefender: true,
    flashbangContrast: 115,
  });
  assert.equal(geckoFiltered.harness.timers.size, 0);
  assert.equal(geckoFiltered.harness.rafs.size, 1);

  // First rAF applies the nudge and schedules restore rAF
  geckoFiltered.harness.flushRafs();
  assert.equal(geckoFiltered.video.style.opacity, '0.999');
  assert.equal(geckoFiltered.video.style.transform, 'translateZ(0)');
  assert.equal(geckoFiltered.harness.rafs.size, 1);

  // Second rAF restores original inline styles
  geckoFiltered.harness.flushRafs();
  assert.equal(geckoFiltered.video.style.opacity, '');
  assert.equal(geckoFiltered.video.style.transform, '');
});

test('memory-reclaimer defers restoreImage during fullscreen transition, dedupes, skips disconnected, and clears on teardown', () => {
  withMockedNow((advance) => {
    const winBus = createEventTarget();
    const docBus = createEventTarget();
    const harness = makeTimerHarness();
    let ioCallback = null;
    class MockIO {
      constructor(cb) { ioCallback = cb; }
      observe() {}
      unobserve() {}
      disconnect() {}
    }

    function makeImg(src, connected = true) {
      const attrs = new Map([['src', src]]);
      return {
        tagName: 'IMG',
        isConnected: connected,
        naturalWidth: 320,
        naturalHeight: 180,
        parentElement: null,
        getAttribute: (k) => attrs.get(k) ?? null,
        setAttribute: (k, v) => attrs.set(k, String(v)),
        removeAttribute: (k) => attrs.delete(k),
      };
    }

    const rootAttrs = new Map();
    const win = {
      ...winBus,
      IntersectionObserver: MockIO,
      location: { href: 'https://www.youtube.com/watch?v=abc123' },
    };
    const doc = {
      ...docBus,
      readyState: 'complete',
      fullscreenElement: null,
      documentElement: {
        setAttribute: (k, v) => rootAttrs.set(k, String(v)),
        removeAttribute: (k) => rootAttrs.delete(k),
      },
      querySelectorAll: () => [],
    };
    const config = {
      ...DEFAULT_CONFIG,
      enabled: true,
      offloadOffscreenImages: true,
    };
    const stats = createStats();
    const api = installMemoryReclaimer({ win, doc, config, stats, natives: harness.natives });
    harness.timers.clear();

    const img1 = makeImg('https://i.ytimg.com/vi/1/hqdefault.jpg', true);
    const img2 = makeImg('https://i.ytimg.com/vi/2/hqdefault.jpg', true);

    // Offload both while not in transition
    ioCallback([
      { target: img1, isIntersecting: false },
      { target: img2, isIntersecting: false },
    ]);
    assert.equal(img1.getAttribute('src'), TRANSPARENT_1X1_GIF);
    assert.equal(img2.getAttribute('src'), TRANSPARENT_1X1_GIF);

    // Enter fullscreen transition via fullscreenchange
    docBus.dispatch('fullscreenchange');

    // Intersecting during transition must NOT restore synchronously
    ioCallback([
      { target: img1, isIntersecting: true },
      { target: img1, isIntersecting: true }, // duplicate
      { target: img2, isIntersecting: true },
    ]);
    assert.equal(img1.getAttribute('src'), TRANSPARENT_1X1_GIF);
    assert.equal(img2.getAttribute('src'), TRANSPARENT_1X1_GIF);
    assert.equal(stats.imagesRestored, 0);
    assert.equal(harness.timers.size, 1);

    // Disconnect img2 before flush
    img2.isConnected = false;

    // Advance past seekPauseUntil + 250ms and flush
    advance(2500);
    harness.flushTimers();
    assert.equal(img1.getAttribute('src'), 'https://i.ytimg.com/vi/1/hqdefault.jpg');
    assert.equal(img2.getAttribute('src'), TRANSPARENT_1X1_GIF);
    assert.equal(stats.imagesRestored, 1);

    // Verify teardown clears pending deferred restore timer
    ioCallback([{ target: img1, isIntersecting: false }]);
    docBus.dispatch('fullscreenchange');
    ioCallback([{ target: img1, isIntersecting: true }]);
    assert.equal(harness.timers.size, 1);
    api.onNavigate();
    assert.equal(harness.timers.size, 0);
  });
});

test('dom-write-dedup resets dampening on fullscreenchange and bypasses on isDocumentFullscreen flip', () => {
  withMockedNow((advance) => {
    const winBus = createEventTarget();
    const docBus = createEventTarget();
    const harness = makeTimerHarness();
    let roCallback = null;
    class MockRO {
      constructor(cb) { roCallback = cb; }
      observe() {}
      unobserve() {}
      disconnect() {}
    }

    const win = {
      ...winBus,
      ResizeObserver: MockRO,
    };
    const doc = {
      ...docBus,
      fullscreenElement: null,
    };
    const config = {
      ...DEFAULT_CONFIG,
      enabled: true,
      resizeLoopGuard: true,
    };
    const stats = createStats();
    installDomWriteDedup({ win, doc, config, stats, natives: harness.natives });

    const delivered = [];
    const ro = new win.ResizeObserver((entries) => {
      delivered.push(entries);
    });
    const target = { id: 'player' };
    ro.observe(target);

    // Advance past initial 3000ms startup bypass
    advance(3500);

    // Trigger dampening (>= 12 calls within 500ms)
    for (let i = 0; i < 13; i++) {
      roCallback([{ target, seq: i }]);
    }
    assert.ok(stats.dampenedResizeLoops > 0, 'expected dampening to engage');
    const deliveredBeforeFlip = delivered.length;

    // 1. Flip doc.fullscreenElement WITHOUT firing fullscreenchange (e.g. browser-consumed Escape)
    doc.fullscreenElement = target;
    roCallback([{ target, seq: 'fs-flip' }]);
    assert.equal(delivered.length, deliveredBeforeFlip + 1);
    assert.equal(delivered.at(-1).at(-1).seq, 'fs-flip');

    // 2. Advance past bypass, re-trigger dampening, then fire fullscreenchange
    advance(2000);
    for (let i = 0; i < 13; i++) {
      roCallback([{ target, seq: 100 + i }]);
    }
    const deliveredBeforeEvent = delivered.length;
    docBus.dispatch('fullscreenchange');
    roCallback([{ target, seq: 'fs-event' }]);
    assert.equal(delivered.length, deliveredBeforeEvent + 1);
    assert.equal(delivered.at(-1).at(-1).seq, 'fs-event');
  });
});
