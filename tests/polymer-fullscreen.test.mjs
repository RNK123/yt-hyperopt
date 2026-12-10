import test from 'node:test';
import assert from 'node:assert/strict';
import { installPolymerOptimizer } from '../src/core/polymer-optimizer.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

function createFakeEnv(configOverrides = {}) {
  const listeners = new Map();
  const timers = [];
  const rafs = [];
  let now = 10_000;
  const origDateNow = Date.now;
  Date.now = () => now;

  const registry = new Map();
  const doc = {
    readyState: 'complete',
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, ev = {}) {
      for (const fn of listeners.get(type) || []) fn(ev);
    },
    querySelectorAll() {
      return [];
    },
  };

  const win = {
    location: { pathname: '/watch' },
    customElements: {
      define(name, ctor) {
        registry.set(name, ctor);
      },
      get(name) {
        return registry.get(name);
      },
    },
    addEventListener() {},
    removeEventListener() {},
    setTimeout(fn, ms = 0) {
      const entry = { fn, at: now + Math.max(0, ms), cancelled: false };
      timers.push(entry);
      return entry;
    },
    requestAnimationFrame(fn) {
      rafs.push(fn);
      return rafs.length;
    },
  };

  const config = { ...DEFAULT_CONFIG, ...configOverrides };
  const stats = createStats();
  installPolymerOptimizer({ win, doc, config, stats });

  function advanceTime(ms) {
    now += ms;
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (let i = 0; i < timers.length; i++) {
        const t = timers[i];
        if (!t.cancelled && t.at <= now) {
          timers.splice(i, 1);
          i--;
          progressed = true;
          t.fn();
        }
      }
    }
  }

  function flushRafs() {
    const batch = rafs.splice(0, rafs.length);
    for (const fn of batch) fn(now);
  }

  function cleanup() {
    Date.now = origDateNow;
  }

  return { win, doc, config, stats, advanceTime, flushRafs, rafs, timers, cleanup };
}

test('ytd-masthead updateMastheadBackgroundOpacity passes through outside fullscreen window', () => {
  const env = createFakeEnv();
  try {
    const calls = [];
    class YtdMasthead {
      updateMastheadBackgroundOpacity(a, b) {
        calls.push([a, b]);
        return 'ok';
      }
    }
    env.win.customElements.define('ytd-masthead', YtdMasthead);
    const el = new YtdMasthead();
    const res = el.updateMastheadBackgroundOpacity(0.5, true);
    assert.equal(res, 'ok');
    assert.deepEqual(calls, [[0.5, true]]);
  } finally {
    env.cleanup();
  }
});

test('ytd-masthead updateMastheadBackgroundOpacity coalesces during fullscreenchange window into one post-window rAF', () => {
  const env = createFakeEnv();
  try {
    const calls = [];
    class YtdMasthead {
      updateMastheadBackgroundOpacity(a, b) {
        calls.push([a, b]);
      }
    }
    env.win.customElements.define('ytd-masthead', YtdMasthead);
    const el = new YtdMasthead();

    env.doc.dispatch('fullscreenchange');
    el.updateMastheadBackgroundOpacity(0.1, 'first');
    env.advanceTime(50);
    el.updateMastheadBackgroundOpacity(0.2, 'second');
    env.advanceTime(50);
    el.updateMastheadBackgroundOpacity(1.0, 'last');

    // Still inside the 250ms window: nothing called yet, no rAF queued yet
    assert.equal(calls.length, 0);
    assert.equal(env.rafs.length, 0);

    // Advance past the 250ms window: 1 rAF queued, still not executed until rAF fires
    env.advanceTime(160);
    assert.equal(calls.length, 0);
    assert.equal(env.rafs.length, 1);

    env.flushRafs();
    assert.deepEqual(calls, [[1.0, 'last']]);

    // After window ends, calls pass through synchronously again
    el.updateMastheadBackgroundOpacity(0.75, 'sync');
    assert.deepEqual(calls, [[1.0, 'last'], [0.75, 'sync']]);
  } finally {
    env.cleanup();
  }
});

test('ytd-masthead respects config.enabled and config.disableHeavyTransitions gates', () => {
  const env = createFakeEnv({ disableHeavyTransitions: false });
  try {
    const calls = [];
    class YtdMasthead {
      updateMastheadBackgroundOpacity(v) {
        calls.push(v);
      }
    }
    env.win.customElements.define('ytd-masthead', YtdMasthead);
    const el = new YtdMasthead();

    env.doc.dispatch('fullscreenchange');
    el.updateMastheadBackgroundOpacity(0.4);
    assert.deepEqual(calls, [0.4]);

    env.config.disableHeavyTransitions = true;
    env.config.enabled = false;
    el.updateMastheadBackgroundOpacity(0.8);
    assert.deepEqual(calls, [0.4, 0.8]);
  } finally {
    env.cleanup();
  }
});

test('Polymer overlays no-op refit() when closed and coalesce when opened during fullscreen transition', () => {
  const env = createFakeEnv();
  try {
    for (const tag of ['tp-yt-iron-dropdown', 'tp-yt-paper-dialog']) {
      const calls = [];
      class OverlayHost {
        constructor() {
          this.opened = false;
        }
        refit(arg) {
          calls.push(arg);
          return 'refit';
        }
      }
      env.win.customElements.define(tag, OverlayHost);
      const el = new OverlayHost();

      // Closed outside fullscreen -> no-op
      assert.equal(el.refit('closed-1'), undefined);
      assert.equal(calls.length, 0);

      // Opened outside fullscreen -> immediate pass-through
      el.opened = true;
      assert.equal(el.refit('open-sync'), 'refit');
      assert.deepEqual(calls, ['open-sync']);

      // Opened during fullscreen window -> coalesced to 1 post-window rAF
      env.doc.dispatch('fullscreenchange');
      el.refit('fs-1');
      el.refit('fs-2');
      assert.deepEqual(calls, ['open-sync']);
      env.advanceTime(260);
      assert.equal(env.rafs.length, 1);
      env.flushRafs();
      assert.deepEqual(calls, ['open-sync', 'fs-2']);

      // Opened during fullscreen window, then closed before rAF -> skipped
      env.doc.dispatch('fullscreenchange');
      el.refit('fs-closed-later');
      el.opened = false;
      env.advanceTime(260);
      env.flushRafs();
      assert.deepEqual(calls, ['open-sync', 'fs-2']);
    }
  } finally {
    env.cleanup();
  }
});

test('Polymer overlay refit() still runs when host has no opened property', () => {
  const env = createFakeEnv();
  try {
    const calls = [];
    class IronDropdownNoOpened {
      refit(arg) {
        calls.push(arg);
        return 'ran';
      }
    }
    env.win.customElements.define('tp-yt-iron-dropdown', IronDropdownNoOpened);
    const el = new IronDropdownNoOpened();

    // No `opened` property -> must NOT be treated as closed
    assert.equal(el.refit('sync'), 'ran');
    assert.deepEqual(calls, ['sync']);

    // During fullscreen window -> coalesces and still runs in post-window rAF
    env.doc.dispatch('fullscreenchange');
    el.refit('fs-a');
    el.refit('fs-b');
    assert.deepEqual(calls, ['sync']);
    env.advanceTime(260);
    env.flushRafs();
    assert.deepEqual(calls, ['sync', 'fs-b']);
  } finally {
    env.cleanup();
  }
});

test('Polymer overlay refit() respects config gates and does not touch unrelated player resize', () => {
  const env = createFakeEnv({ disableHeavyTransitions: false });
  try {
    const overlayCalls = [];
    class IronDropdown {
      constructor() {
        this.opened = false;
      }
      refit() {
        overlayCalls.push('refit');
      }
    }
    env.win.customElements.define('tp-yt-iron-dropdown', IronDropdown);
    const dd = new IronDropdown();
    dd.refit();
    assert.deepEqual(overlayCalls, ['refit']);

    env.config.disableHeavyTransitions = true;
    const playerCalls = [];
    class FakePlayer {
      setSize(w, h) {
        playerCalls.push([w, h]);
      }
    }
    env.win.customElements.define('ytd-player', FakePlayer);
    const player = new FakePlayer();
    env.doc.dispatch('fullscreenchange');
    player.setSize(1920, 1080);
    assert.deepEqual(playerCalls, [[1920, 1080]]);
  } finally {
    env.cleanup();
  }
});
