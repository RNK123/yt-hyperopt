import test from 'node:test';
import assert from 'node:assert/strict';
import { installDomWriteDedup } from '../src/core/dom-write-dedup.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

function makeMockResizeObserver() {
  let callback = null;
  class MockRO {
    constructor(cb) { callback = cb; }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  return {
    ResizeObserver: MockRO,
    fire: (...args) => callback(...args),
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

test('dom-write-dedup dampens ResizeObserver loops without patching Element.setAttribute', () => {
  class MockElement {
    setAttribute() {}
  }

  const roMock = makeMockResizeObserver();
  const origSetAttr = MockElement.prototype.setAttribute;
  const win = {
    Element: MockElement,
    ResizeObserver: roMock.ResizeObserver,
  };
  const natives = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  const stats = createStats();

  withMockedNow((advance) => {
    installDomWriteDedup({ win, config: { ...DEFAULT_CONFIG }, stats, natives });
    advance(4000);

    assert.equal(MockElement.prototype.setAttribute, origSetAttr);

    let roRuns = 0;
    let receivedObserver = null;
    const ro = new win.ResizeObserver((_entries, obs) => {
      roRuns += 1;
      receivedObserver = obs;
    });
    for (let i = 0; i < 25; i++) {
      roMock.fire([], ro);
    }
    assert.ok(roRuns < 25);
    assert.equal(receivedObserver, ro);
    assert.ok(stats.dampenedResizeLoops >= 1);
    ro.disconnect();
  });
});

test('dom-write-dedup bypasses ResizeObserver dampening during fullscreen transitions', () => {
  const docListeners = new Map();
  const roMock = makeMockResizeObserver();
  let calls = 0;
  const win = { ResizeObserver: roMock.ResizeObserver };
  const doc = {
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };
  const natives = { setTimeout: () => 1, clearTimeout() {} };
  const stats = createStats();

  withMockedNow((advance) => {
    installDomWriteDedup({ win, doc, config: { ...DEFAULT_CONFIG }, stats, natives });
    advance(4000);

    const ro = new win.ResizeObserver(() => { calls += 1; });
    ro.observe({});
    // Trigger dampening (20 calls)
    for (let i = 0; i < 25; i++) roMock.fire([]);
    assert.ok(stats.dampenedResizeLoops > 0);
    const callsBeforeFs = calls;

    // Trigger fullscreenchange -> bypasses dampening immediately
    for (const fn of docListeners.get('fullscreenchange') || []) fn();
    roMock.fire([]);
    assert.equal(calls, callsBeforeFs + 1);
  });
});

test('dom-write-dedup clears stale debounce on Escape fullscreen exit and bypasses dampening', () => {
  const docListeners = new Map();
  const roMock = makeMockResizeObserver();
  let calls = 0;
  let cleared = 0;
  const win = { ResizeObserver: roMock.ResizeObserver };
  const doc = {
    fullscreenElement: { id: 'movie_player' },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };
  const natives = { setTimeout: () => 42, clearTimeout: () => { cleared += 1; } };
  const stats = createStats();

  withMockedNow((advance) => {
    installDomWriteDedup({ win, doc, config: { ...DEFAULT_CONFIG }, stats, natives });
    advance(4000);

    const ro = new win.ResizeObserver(() => { calls += 1; });
    ro.observe({});
    for (let i = 0; i < 25; i++) roMock.fire([]);
    const callsBeforeEscape = calls;

    for (const fn of docListeners.get('keydown') || []) {
      fn({ code: 'Escape', key: 'Escape', target: { tagName: 'BODY' } });
    }
    roMock.fire([]);
    assert.ok(cleared >= 1);
    assert.equal(calls, callsBeforeEscape + 1);
  });
});

test('dom-write-dedup bypasses ResizeObserver dampening during cold boot and SPA navigation', () => {
  const winListeners = new Map();
  const roMock = makeMockResizeObserver();
  let calls = 0;
  const win = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    ResizeObserver: roMock.ResizeObserver,
  };
  const doc = { addEventListener() {} };
  const natives = { setTimeout: () => 1, clearTimeout() {} };
  const stats = createStats();

  withMockedNow((advance) => {
    installDomWriteDedup({ win, doc, config: { ...DEFAULT_CONFIG }, stats, natives });
    const ro = new win.ResizeObserver(() => { calls += 1; });
    ro.observe({});

    // During cold boot (0..3000ms), 25 callbacks must NOT dampen
    for (let i = 0; i < 25; i++) roMock.fire([]);
    assert.equal(stats.dampenedResizeLoops, 0);
    assert.equal(calls, 25);

    // After cold boot expires, 25 callbacks trigger dampening
    advance(4000);
    for (let i = 0; i < 25; i++) roMock.fire([]);
    assert.ok(stats.dampenedResizeLoops > 0);
    const callsBeforeNav = calls;

    // yt-navigate-start re-enters bypass immediately
    for (const fn of winListeners.get('yt-navigate-start') || []) fn();
    roMock.fire([]);
    assert.equal(calls, callsBeforeNav + 1);
  });
});

test('dom-write-dedup resets expired fsPolishUntil so O(1) fast-path resumes after fullscreen exit', () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const roMock = makeMockResizeObserver();
  let calls = 0;
  let fsReads = 0;
  let fsEl = null;
  const win = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    ResizeObserver: roMock.ResizeObserver,
  };
  const doc = {
    get fullscreenElement() {
      fsReads += 1;
      return fsEl;
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };
  const natives = { setTimeout: () => 1, clearTimeout() {} };
  const stats = createStats();

  withMockedNow((advance) => {
    installDomWriteDedup({ win, doc, config: { ...DEFAULT_CONFIG }, stats, natives });
    const ro = new win.ResizeObserver(() => { calls += 1; });
    ro.observe({});

    // Enter and exit fullscreen, then let the 32ms polish window expire
    fsEl = { id: 'movie_player' };
    for (const fn of docListeners.get('fullscreenchange') || []) fn();
    fsEl = null;
    for (const fn of docListeners.get('fullscreenchange') || []) fn();
    advance(60);

    // One observation expires fsPolishUntil -> 0; subsequent calls during nav bypass hit O(1) fast-path (no fullscreenElement reads)
    for (const fn of winListeners.get('yt-navigate-start') || []) fn();
    roMock.fire([]);
    const readsAfterExpiry = fsReads;
    roMock.fire([]);
    roMock.fire([]);
    assert.equal(fsReads, readsAfterExpiry);
    assert.equal(calls, 3);
  });
});

