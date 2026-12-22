import test from 'node:test';
import assert from 'node:assert/strict';
import { installPolymerOptimizer, installDeferredWatchUi, installDeferredFullscreen } from '../src/core/polymer-optimizer.js';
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
  const ctx = { win, doc, config, stats };
  installPolymerOptimizer(ctx);
  installDeferredFullscreen(ctx);
  installDeferredWatchUi(ctx);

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
    env.advanceTime(10);
    el.updateMastheadBackgroundOpacity(0.2, 'second');
    env.advanceTime(10);
    el.updateMastheadBackgroundOpacity(1.0, 'last');

    // Still inside the 32ms window: nothing called yet, no rAF queued yet
    assert.equal(calls.length, 0);
    assert.equal(env.rafs.length, 0);

    // Advance past the 32ms window: 1 rAF queued, still not executed until rAF fires
    env.advanceTime(20);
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

function createFakeFlexy(env, { expandedPanel = false, liveChat = false } = {}) {
  const listeners = new Map();
  let calls = 0;
  let sidebarCalls = 0;
  let mqCalls = 0;
  let panelExpanded = expandedPanel;
  const secondaryInner = { id: 'secondary-inner' };
  const fullBleedContainer = { id: 'panels-full-bleed-container' };
  const panelsEl = {
    id: 'panels',
    parentElement: secondaryInner,
    querySelector(sel) {
      if (sel.includes('ENGAGEMENT_PANEL_VISIBILITY_EXPANDED') && panelExpanded) return { id: 'panel-1' };
      return null;
    },
  };

  class YtdWatchFlexy {
    constructor() {
      this.fullscreen = false;
      this.theater = false;
      this.iMaxTheaterMode = false;
      this.isTwoColumns_ = true;
      this.liveChatPresentAndExpanded = liveChat;
      this.fixedPanelExpanded = false;
      this.centeredPlayerMode = false;
      this.fixedPanels = false;
    }
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    }
    dispatch(type, ev = {}) {
      for (const fn of listeners.get(type) || []) fn(ev);
    }
    querySelector(sel) {
      if (sel === '#panels') return panelsEl;
      if (sel === '#panels-full-bleed-container') return fullBleedContainer;
      return null;
    }
    updatePanelsLocation() {
      calls += 1;
      panelsEl.parentElement = this.fullscreen ? fullBleedContainer : secondaryInner;
    }
    updateEngagementPanelExpanded_() {}
    onYtEngagementPanelVisibleChanged() {}
    updateSidebarWidth() {
      sidebarCalls += 1;
    }
    updatePageMediaQueries() {
      mqCalls += 1;
    }
  }

  env.win.customElements.define('ytd-watch-flexy', YtdWatchFlexy);
  const el = new YtdWatchFlexy();
  return {
    el,
    panelsEl,
    secondaryInner,
    fullBleedContainer,
    setExpandedPanel(v) { panelExpanded = v; },
    getCalls: () => calls,
    getSidebarCalls: () => sidebarCalls,
    getMqCalls: () => mqCalls,
  };
}

test('ytd-watch-flexy defers updatePanelsLocation on fullscreen enter/exit when no panels are expanded', () => {
  const env = createFakeEnv();
  try {
    const f = createFakeFlexy(env);
    f.el.fullscreen = true;
    f.el.updatePanelsLocation();
    assert.equal(f.getCalls(), 0, 'enter fullscreen with hidden panels skips DOM reparenting');
    assert.equal(f.panelsEl.parentElement, f.secondaryInner);
    assert.equal(f.getSidebarCalls(), 0, 'skips redundant sidebar width recalc during fullscreen');
    assert.equal(f.getMqCalls(), 0);

    // YouTube fires yt-engagement-panel-visible-changed & updateEngagementPanelExpanded_ even when all panels remain hidden
    f.el.dispatch('yt-action', { detail: { actionName: 'yt-engagement-panel-visible-changed' } });
    f.el.updateEngagementPanelExpanded_();
    assert.equal(f.getCalls(), 0, 'hidden panel visibility events must not flush deferred panels');

    f.el.fullscreen = false;
    f.el.updatePanelsLocation();
    assert.equal(f.getCalls(), 0, 'exit fullscreen with unchanged layout also skips DOM reparenting');
    assert.equal(f.panelsEl.parentElement, f.secondaryInner);
  } finally {
    env.cleanup();
  }
});

test('ytd-watch-flexy flushes deferred updatePanelsLocation when a panel opens in fullscreen', () => {
  const env = createFakeEnv();
  try {
    const f = createFakeFlexy(env);
    f.el.fullscreen = true;
    f.el.updatePanelsLocation();
    assert.equal(f.getCalls(), 0);

    // User opens chapters/comments panel in fullscreen
    f.setExpandedPanel(true);
    f.el.dispatch('yt-action', { detail: { actionName: 'yt-show-engagement-panel' } });
    assert.equal(f.getCalls(), 1, 'opening panel in fullscreen flushes updatePanelsLocation synchronously');
    assert.equal(f.panelsEl.parentElement, f.fullBleedContainer);

    // Exiting fullscreen must now move panels back to secondary-inner
    f.el.fullscreen = false;
    f.el.updatePanelsLocation();
    assert.equal(f.getCalls(), 2);
    assert.equal(f.panelsEl.parentElement, f.secondaryInner);
  } finally {
    env.cleanup();
  }
});

test('ytd-watch-flexy runs updatePanelsLocation immediately when panel is already expanded or layout changes on exit', () => {
  const env = createFakeEnv();
  try {
    const f = createFakeFlexy(env, { expandedPanel: true });
    f.el.fullscreen = true;
    f.el.updatePanelsLocation();
    assert.equal(f.getCalls(), 1, 'expanded panel reparents immediately on enter');

    // Reset with hidden panels, then mutate isTwoColumns_ before exit
    f.setExpandedPanel(false);
    f.el.fullscreen = false;
    f.el.updatePanelsLocation();
    assert.equal(f.getCalls(), 2);

    f.el.fullscreen = true;
    f.el.updatePanelsLocation();
    assert.equal(f.getCalls(), 2);

    f.el.isTwoColumns_ = false;
    f.el.fullscreen = false;
    f.el.updatePanelsLocation();
    assert.equal(f.getCalls(), 3, 'layout change during fullscreen forces updatePanelsLocation on exit');
  } finally {
    env.cleanup();
  }
});

test('ytd-watch-flexy flushes deferred updatePanelsLocation on fullscreen comments command and expanded panel state', () => {
  // 1. Fullscreen quick-actions comments button dispatches yt-scroll-to-engagement-panel-command
  const env1 = createFakeEnv();
  try {
    const f1 = createFakeFlexy(env1);
    f1.el.fullscreen = true;
    f1.el.updatePanelsLocation();
    assert.equal(f1.getCalls(), 0);
    f1.el.dispatch('yt-action', { detail: { actionName: 'yt-scroll-to-engagement-panel-command' } });
    assert.equal(f1.getCalls(), 1, 'yt-scroll-to-engagement-panel-command flushes deferred panels into full-bleed container');
    assert.equal(f1.panelsEl.parentElement, f1.fullBleedContainer);
  } finally {
    env1.cleanup();
  }

  // 2. yt-engagement-panel-visible-changed with EXPANDED payload flushes even before DOM attribute reflects
  const env2 = createFakeEnv();
  try {
    const f2 = createFakeFlexy(env2);
    f2.el.fullscreen = true;
    f2.el.updatePanelsLocation();
    assert.equal(f2.getCalls(), 0);
    f2.el.dispatch('yt-action', {
      detail: {
        actionName: 'yt-engagement-panel-visible-changed',
        args: [{ visibility: 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN' }],
      },
    });
    assert.equal(f2.getCalls(), 0, 'HIDDEN visibility change must not flush');
    f2.el.dispatch('yt-action', {
      detail: {
        actionName: 'yt-engagement-panel-visible-changed',
        args: [{ visibility: 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED' }],
      },
    });
    assert.equal(f2.getCalls(), 1, 'EXPANDED visibility payload flushes deferred panels');
    assert.equal(f2.panelsEl.parentElement, f2.fullBleedContainer);
  } finally {
    env2.cleanup();
  }

  // 3. onYtEngagementPanelVisibleChanged with engagementPanelExpanded / isCommentsPanelVisible flushes
  const env3 = createFakeEnv();
  try {
    const f3 = createFakeFlexy(env3);
    f3.el.fullscreen = true;
    f3.el.updatePanelsLocation();
    assert.equal(f3.getCalls(), 0);
    f3.el.isCommentsPanelVisible = true;
    f3.el.onYtEngagementPanelVisibleChanged();
    assert.equal(f3.getCalls(), 1, 'onYtEngagementPanelVisibleChanged flushes when comments panel becomes visible');
    assert.equal(f3.panelsEl.parentElement, f3.fullBleedContainer);
  } finally {
    env3.cleanup();
  }
});

test('ytd-app updateNetworkStatusBannerDisplayStatus defers and coalesces during fullscreen window', () => {
  const env = createFakeEnv();
  try {
    let calls = 0;
    class YtdApp {
      updateNetworkStatusBannerDisplayStatus() {
        calls += 1;
      }
    }
    env.win.customElements.define('ytd-app', YtdApp);
    const app = new YtdApp();

    // Outside fullscreen window -> immediate
    app.updateNetworkStatusBannerDisplayStatus();
    assert.equal(calls, 1);

    // Inside fullscreen window -> deferred & coalesced
    env.doc.dispatch('fullscreenchange');
    app.updateNetworkStatusBannerDisplayStatus();
    app.updateNetworkStatusBannerDisplayStatus();
    assert.equal(calls, 1);

    env.advanceTime(260);
    env.flushRafs();
    assert.equal(calls, 2);
  } finally {
    env.cleanup();
  }
});

test('installDeferredFullscreen reconciles cold-load fullscreen entered before ytd-watch-flexy mounts and syncs exit', () => {
  const timers = [];
  let nextTid = 1;
  const docListeners = new Map();
  const winListeners = new Map();
  const docEl = { tagName: 'HTML' };
  let flexy = null;
  let mpMounted = false;
  let fauxFs = false;
  let sizeCalls = 0;
  let reduxUpdates = [];

  const mp = {
    isFullscreen: () => fauxFs,
    setFauxFullscreen: (v) => { fauxFs = Boolean(v); },
    setSize: () => { sizeCalls += 1; },
  };
  const doc = {
    documentElement: docEl,
    fullscreenElement: null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
    querySelector(sel) {
      if (sel.includes('ytd-watch-flexy')) return flexy;
      return null;
    },
    getElementById(id) { return id === 'movie_player' ? mp : null; },
  };
  const win = {
    location: { pathname: '/watch' },
    scrollY: 0,
    setTimeout(fn, ms) {
      const id = nextTid++;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { winListeners.get(type)?.delete(fn); },
  };
  const flushTimers = () => {
    const batch = timers.splice(0, timers.length);
    for (const t of batch) if (!t.cleared) t.fn();
  };
  const fireFs = () => {
    for (const fn of docListeners.get('fullscreenchange') || []) fn({});
  };

  installDeferredFullscreen({ win, doc, config: { enabled: true, cssContainment: true, disableHeavyTransitions: true } });

  // 1. User enters fullscreen while ytd-watch-flexy does not exist yet
  doc.fullscreenElement = docEl;
  fireFs();
  assert.equal(timers.length, 1, 'schedules cold-load reconcile timer when host is missing');

  // Tick 1: host still missing -> re-schedules
  flushTimers();
  assert.equal(timers.length, 1);

  // 2. ytd-watch-flexy mounts and adopts #movie_player
  const attrs = new Map();
  let normalSizeCalls = 0;
  flexy = {
    isConnected: true,
    active: true,
    contains: (node) => mpMounted && node === mp,
    hasAttribute: (k) => attrs.has(k),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => attrs.delete(k),
    onFullscreenReduxValueUpdate(v) {
      reduxUpdates.push(v);
      if (v) attrs.set('fullscreen', '');
      else attrs.delete('fullscreen');
    },
    calculateNormalPlayerSize_() { normalSizeCalls += 1; },
  };
  mpMounted = true;
  flushTimers();

  assert.deepEqual(reduxUpdates, [true], 'reconciles flexy fullscreen state via onFullscreenReduxValueUpdate(true)');
  assert.equal(flexy.hasAttribute('fullscreen'), true);
  assert.equal(fauxFs, true, 'syncs movie_player fullscreen state via setFauxFullscreen(true)');
  assert.equal(sizeCalls, 1, 'triggers movie_player.setSize() after reconcile');
  assert.equal(timers.length, 0, 'stops polling once reconciled');

  // 3. User exits fullscreen -> cleanly tears down reconciled state
  doc.fullscreenElement = null;
  fireFs();
  flushTimers();
  assert.deepEqual(reduxUpdates, [true, false], 'resets flexy fullscreen state on exit');
  assert.equal(flexy.hasAttribute('fullscreen'), false);
  assert.equal(fauxFs, false, 'resets movie_player faux fullscreen on exit');
  assert.ok(normalSizeCalls >= 1, 'recalculates normal player size on exit');
});

test('installDeferredFullscreen reconciles when document is already fullscreen at deferred boot, and skips normal fullscreen', () => {
  const timers = [];
  let nextTid = 1;
  const attrs = new Map();
  const docEl = { tagName: 'HTML' };
  let fauxFs = false;
  let reduxCalls = 0;
  const mp = {
    isFullscreen: () => fauxFs,
    setFauxFullscreen: (v) => { fauxFs = Boolean(v); },
    setSize: () => {},
  };
  const flexy = {
    isConnected: true,
    active: true,
    contains: (node) => node === mp,
    hasAttribute: (k) => attrs.has(k),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => attrs.delete(k),
    onFullscreenReduxValueUpdate(v) {
      reduxCalls += 1;
      if (v) attrs.set('fullscreen', '');
      else attrs.delete('fullscreen');
    },
  };
  const doc = {
    documentElement: docEl,
    fullscreenElement: docEl,
    addEventListener() {},
    removeEventListener() {},
    querySelector: (sel) => (sel.includes('ytd-watch-flexy') ? flexy : null),
    getElementById: (id) => (id === 'movie_player' ? mp : null),
  };
  const win = {
    location: { pathname: '/watch' },
    scrollY: 0,
    setTimeout(fn, ms) { const id = nextTid++; timers.push({ id, fn, ms, cleared: false }); return id; },
    clearTimeout(id) { const t = timers.find((x) => x.id === id); if (t) t.cleared = true; },
    addEventListener() {},
    removeEventListener() {},
  };

  // Case A: already fullscreen at boot without flexy[fullscreen] -> reconciles
  installDeferredFullscreen({ win, doc, config: { enabled: true } });
  assert.equal(timers.length, 1);
  timers.splice(0).forEach((t) => { if (!t.cleared) t.fn(); });
  assert.equal(reduxCalls, 1);
  assert.equal(fauxFs, true);

  // Case B: already fullscreen at boot WITH flexy[fullscreen] already set -> no-op
  let reduxCalls2 = 0;
  const timers2 = [];
  attrs.set('fullscreen', '');
  installDeferredFullscreen({
    win: { ...win, setTimeout: (fn, ms) => { timers2.push({ fn, ms }); return 1; } },
    doc: { ...doc, querySelector: () => ({ ...flexy, onFullscreenReduxValueUpdate: () => { reduxCalls2 += 1; } }) },
    config: { enabled: true },
  });
  assert.equal(timers2.length, 0, 'does not schedule reconcile when host already has fullscreen attribute');
  assert.equal(reduxCalls2, 0);
});

test('fullscreenchange dismisses stale progress-bar preview tooltips without interrupting active hover or scrubbing', () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const timers = [];
  let nextTid = 1;
  let now = 50_000;

  function makeClassList(initial = []) {
    const set = new Set(initial);
    return {
      contains: (c) => set.has(c),
      add: (c) => set.add(c),
      remove: (c) => set.delete(c),
    };
  }

  function FakeMouseEvent(type, init = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = Boolean(init.cancelable);
    this.relatedTarget = init.relatedTarget ?? null;
  }

  const dispatched = [];
  let pbHovered = false;
  let pbRect = { top: 995, bottom: 1001, height: 6 };
  let ttRect = { top: 508, bottom: 767, height: 259 };
  const tt = {
    style: { display: 'none' },
    getBoundingClientRect: () => ttRect,
  };
  const pb = {
    matches: (sel) => (sel === ':hover' ? pbHovered : false),
    getBoundingClientRect: () => pbRect,
    dispatchEvent(ev) {
      dispatched.push({ target: 'pb', type: ev.type, relatedTarget: ev.relatedTarget });
      if (ev.type === 'mouseout' && ev.relatedTarget === mp) {
        mp.classList.remove('ytp-progress-bar-hover');
        tt.style.display = 'none';
      }
      return true;
    },
  };
  const pbContainer = {
    classList: makeClassList(),
    matches: (sel) => (sel === ':hover' ? pbHovered : false),
    querySelector: (sel) => (sel === '.ytp-progress-bar' ? pb : null),
    dispatchEvent(ev) {
      dispatched.push({ target: 'pbContainer', type: ev.type, relatedTarget: ev.relatedTarget });
      return true;
    },
  };
  const mp = {
    isConnected: true,
    classList: makeClassList(['ytp-progress-bar-hover']),
    querySelector(sel) {
      if (sel === '.ytp-progress-bar-container') return pbContainer;
      if (sel === '.ytp-progress-bar') return pb;
      if (sel === '.ytp-tooltip.ytp-preview') return tt;
      return null;
    },
  };

  const docEl = { tagName: 'HTML' };
  const doc = {
    documentElement: docEl,
    fullscreenElement: docEl,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    querySelector: () => null,
    getElementById: (id) => (id === 'movie_player' ? mp : null),
  };
  const win = {
    location: { pathname: '/watch' },
    MouseEvent: FakeMouseEvent,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    setTimeout(fn, ms = 0) {
      const id = nextTid++;
      timers.push({ id, fn, at: now + ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
  };

  const fireDoc = (type, ev = {}) => {
    for (const fn of [...(docListeners.get(type) || [])]) fn(ev);
  };
  const fireWin = (type, ev = {}) => {
    for (const fn of [...(winListeners.get(type) || [])]) fn(ev);
  };
  const advance = (ms) => {
    now += ms;
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (let i = 0; i < timers.length; i++) {
        const t = timers[i];
        if (!t.cleared && t.at <= now) {
          timers.splice(i, 1);
          i -= 1;
          progressed = true;
          t.fn();
        }
      }
    }
  };

  installDeferredFullscreen({ win, doc, config: { enabled: true } });

  // 1. Immediate dismissal at fullscreenchange when tooltip is already showing
  tt.style.display = 'block';
  fireDoc('fullscreenchange');
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].target, 'pb');
  assert.equal(dispatched[0].type, 'mouseout');
  assert.equal(dispatched[0].relatedTarget, mp);
  assert.equal(mp.classList.contains('ytp-progress-bar-hover'), false);
  assert.equal(tt.style.display, 'none');

  // 2. Layout-shift hover firing 40ms later with stationary pointer -> dismissed at 80ms sweep
  mp.classList.add('ytp-progress-bar-hover');
  tt.style.display = 'block';
  fireDoc('pointermove', { clientX: 1135, clientY: 915 });
  fireDoc('pointermove', { clientX: 1135, clientY: 915 });
  advance(80);
  assert.equal(dispatched.length, 2);
  assert.equal(mp.classList.contains('ytp-progress-bar-hover'), false);
  assert.equal(tt.style.display, 'none');

  // 3. Genuine user movement onto progress bar with normal tooltip geometry -> NOT dismissed
  pbHovered = true;
  ttRect = { top: 810, bottom: 950, height: 140 }; // 45px above pb.top=995 (normal)
  mp.classList.add('ytp-progress-bar-hover');
  tt.style.display = 'block';
  fireDoc('pointermove', { clientX: 1135, clientY: 915 });
  fireDoc('pointermove', { clientX: 900, clientY: 998 });
  advance(150);
  assert.equal(dispatched.length, 2, 'preserves genuine hover after real pointer movement');
  assert.equal(mp.classList.contains('ytp-progress-bar-hover'), true);

  // 4. Detached tooltip geometry (> 110px above progress bar) IS dismissed even after pointer movement
  ttRect = { top: 508, bottom: 767, height: 259 }; // 228px gap above pb.top=995 (stale!)
  advance(250);
  assert.equal(dispatched.length, 3, 'dismisses detached stale tooltip coordinates');
  assert.equal(tt.style.display, 'none');
  assert.equal(docListeners.get('pointermove')?.size || 0, 0, 'removes temporary pointermove listener after final sweep');

  // 5. Active scrubbing/dragging is never interrupted
  mp.classList.add('ytp-scrubbing');
  mp.classList.add('ytp-progress-bar-hover');
  tt.style.display = 'block';
  fireDoc('fullscreenchange');
  assert.equal(dispatched.length, 3, 'does not dismiss while actively scrubbing');

  // 6. yt-navigate-start cleans up pending settle timers and pointermove listener
  mp.classList.remove('ytp-scrubbing');
  fireWin('yt-navigate-start');
  assert.equal(docListeners.get('pointermove')?.size || 0, 0);
  assert.equal(timers.every((t) => t.cleared), true);
});
