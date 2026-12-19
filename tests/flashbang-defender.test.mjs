import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { installFlashbangDefender } from '../src/core/flashbang-defender.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

const CONTENT_CSS = fs.readFileSync(
  path.resolve(import.meta.dirname, '../extension/content.css'),
  'utf8'
);

test('flashbang-defender uses pure-CSS fixed dimming (0% CPU, no canvas/setInterval) and native player button', () => {
  const controlsChildren = [];
  const controls = {
    firstChild: null,
    insertBefore(el) { controlsChildren.unshift(el); this.firstChild = el; },
    appendChild(el) { controlsChildren.push(el); },
  };
  const player = {
    children: [],
    appendChild(el) { el.parentNode = this; this.children.push(el); },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720, bottom: 720 }),
  };
  const byId = new Map();
  const rootAttrs = new Map();
  const rootStyleProps = new Map();

  function makeNode(tag) {
    const listeners = new Map();
    const attrs = new Map();
    return {
      tagName: tag.toUpperCase(),
      style: {},
      children: [],
      parentNode: null,
      set id(v) { this._id = v; byId.set(v, this); },
      get id() { return this._id; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      appendChild(c) { c.parentNode = this; this.children.push(c); },
      addEventListener(t, fn) { listeners.set(t, fn); },
      dispatch(t, ev = {}) { listeners.get(t)?.({ stopPropagation() {}, preventDefault() {}, ...ev }); },
      remove() { byId.delete(this._id); },
    };
  }

  const head = makeNode('head');
  const documentElement = {
    style: {
      setProperty(k, v) { rootStyleProps.set(k, v); },
    },
    setAttribute(k, v) { rootAttrs.set(k, String(v)); },
    getAttribute(k) { return rootAttrs.get(k) ?? null; },
    removeAttribute(k) { rootAttrs.delete(k); },
  };

  let setIntervalCalls = 0;
  const doc = {
    head,
    documentElement,
    getElementById: (id) => byId.get(id) || null,
    querySelector: (sel) => {
      if (sel === '.ytp-right-controls') return controls;
      if (sel === '.html5-video-player') return player;
      return null;
    },
    createElement: makeNode,
    createElementNS: (_ns, tag) => makeNode(tag),
    addEventListener: () => {},
  };

  const config = { ...DEFAULT_CONFIG };
  const stats = createStats();
  const win = { addEventListener: () => {} };
  win.top = win;

  const handle = installFlashbangDefender({
    win,
    doc,
    config,
    stats,
    natives: {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      setInterval: () => { setIntervalCalls += 1; return 1; },
    },
    onConfigChange: (partial) => {
      Object.assign(config, partial);
      handle.updateConfig();
    },
  });

  // Zero setInterval polling!
  assert.equal(setIntervalCalls, 0);

  // Native MV3 content.css provides the Flash Bang rules (no runtime <style> injection),
  // while flashbang-defender toggles data-ytho-fb + CSS variables on <html> in O(1)
  assert.equal(byId.get('yt-hyperopt-fb-css'), undefined);
  assert.ok(CONTENT_CSS.includes('html[data-ytho-fb="1"]'));
  assert.ok(
    !CONTENT_CSS.match(/html\[data-ytho-fb="1"\][^{]*\.reel-video-in-sequence-new[^{]*\{[^}]*background-color\s*:\s*#000/i),
    'outer Shorts slide wrapper .reel-video-in-sequence-new must not get a #000 background frame'
  );
  assert.ok(CONTENT_CSS.includes('html[data-ytho-fb="1"] .reel-video-in-sequence-thumbnail'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-fb="1"] .ytdShortsCarouselThumbnail'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-fb="1"] #shorts-player .ytp-cued-thumbnail-overlay-image'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-fb="1"] .html5-video-player .ytp-cued-thumbnail-overlay-image'));
  assert.ok(
    !CONTENT_CSS.match(/html\[data-ytho-fb="1"\][^{]*\.reel-video-in-sequence-thumbnail[^{]*\{[^}]*opacity\s*:/i),
    'Shorts thumbnail must use filter (not opacity !important) so YouTube opacity:0 hides it during comments panel transitions'
  );
  assert.ok(CONTENT_CSS.includes('var(--ytho-fb-bright, 0.55)'));
  assert.ok(CONTENT_CSS.includes('var(--ytho-fb-contrast, 1)'));
  assert.equal(rootAttrs.get('data-ytho-fb'), '1');
  assert.equal(rootStyleProps.get('--ytho-fb-bright'), '0.55');
  assert.equal(rootStyleProps.get('--ytho-fb-contrast'), '1.00');
  assert.equal(stats.fbEnabled, true);
  assert.equal(stats.fbBrightnessPct, 55);

  // Native player button mounted (no native browser title tooltip)
  const btn = byId.get('yt-hyperopt-fb-btn');
  assert.ok(btn);
  assert.equal(btn.getAttribute('aria-pressed'), 'true');
  assert.equal(btn.title, undefined);
  assert.equal(controlsChildren.length, 1);

  // Left-click toggles off cleanly
  btn.dispatch('click');
  assert.equal(config.flashbangDefender, false);
  assert.equal(rootAttrs.get('data-ytho-fb'), undefined);
  assert.equal(btn.getAttribute('aria-pressed'), 'false');
  assert.equal(stats.fbEnabled, false);

  // Right-click opens popover
  btn.dispatch('contextmenu');
  assert.ok(byId.get('yt-hyperopt-fb-popover'));
});

test('flashbang-defender refreshes playing Shorts video compositor on fullscreenchange without flashbang or clobbering styles', () => {
  const docListeners = new Map();
  const pendingTimeouts = [];
  const pendingRafs = [];
  let nextTimerId = 1;

  const shortsVideo = {
    paused: false,
    ended: false,
    readyState: 4,
    style: { opacity: '', transform: '' },
  };
  const root = {
    style: { setProperty() {} },
    setAttribute() {},
    removeAttribute() {},
  };
  const doc = {
    head: {},
    documentElement: root,
    querySelector: (sel) => (sel === '#shorts-player video.html5-main-video' ? shortsVideo : null),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
  };
  const win = {
    navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0' },
    location: { href: 'https://www.youtube.com/shorts/abc12345678', pathname: '/shorts/abc12345678' },
    addEventListener() {},
  };
  win.top = win;

  installFlashbangDefender({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, flashbangDefender: true, flashbangContrast: 115 },
    stats: createStats(),
    natives: {
      setTimeout(fn, delay) {
        const id = nextTimerId++;
        pendingTimeouts.push({ id, fn, delay, cleared: false });
        return id;
      },
      clearTimeout(id) {
        const entry = pendingTimeouts.find((t) => t.id === id);
        if (entry) entry.cleared = true;
      },
      requestAnimationFrame(fn) {
        pendingRafs.push(fn);
        return pendingRafs.length;
      },
      cancelAnimationFrame() {},
    },
  });

  // Trigger fullscreenchange (enter or exit fullscreen on a Short)
  for (const fn of docListeners.get('fullscreenchange') || []) fn();
  assert.equal(pendingTimeouts.filter((t) => !t.cleared).length, 0);
  assert.equal(pendingRafs.length, 1);

  // Fire rAF -> nudges compositor without removing filter (0 flashbang)
  pendingRafs.shift()();
  assert.equal(shortsVideo.style.opacity, '0.999');
  assert.equal(shortsVideo.style.transform, 'translateZ(0)');

  // Fire next rAF -> cleanly restores original inline styles
  assert.equal(pendingRafs.length, 1);
  pendingRafs.shift()();
  assert.equal(shortsVideo.style.opacity, '');
  assert.equal(shortsVideo.style.transform, '');

  // Paused video is left untouched on fullscreenchange
  shortsVideo.paused = true;
  for (const fn of docListeners.get('fullscreenchange') || []) fn();
  assert.equal(pendingRafs.length, 1);
  pendingRafs.shift()();
  assert.equal(shortsVideo.style.opacity, '');
  assert.equal(shortsVideo.style.transform, '');
});

test('flashbang-defender adjusts brightness via mouse wheel on hover without clicking', () => {
  const controlsChildren = [];
  const controls = {
    firstChild: null,
    insertBefore(el) { controlsChildren.unshift(el); this.firstChild = el; },
    appendChild(el) { controlsChildren.push(el); },
  };
  const player = {
    children: [],
    appendChild(el) { el.parentNode = this; this.children.push(el); },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720, bottom: 720 }),
  };
  const byId = new Map();
  const rootAttrs = new Map();
  const rootStyleProps = new Map();
  const pendingTimeouts = [];
  let nextTimerId = 1;

  function makeNode(tag) {
    const listeners = new Map();
    const listenerOpts = new Map();
    const attrs = new Map();
    return {
      tagName: tag.toUpperCase(),
      style: {},
      children: [],
      parentNode: null,
      textContent: '',
      set id(v) { this._id = v; byId.set(v, this); },
      get id() { return this._id; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      appendChild(c) { c.parentNode = this; this.children.push(c); },
      addEventListener(t, fn, opts) { listeners.set(t, fn); listenerOpts.set(t, opts); },
      getListenerOpts(t) { return listenerOpts.get(t); },
      dispatch(t, ev = {}) {
        const eventObj = {
          prevented: false,
          stopped: false,
          preventDefault() { this.prevented = true; },
          stopPropagation() { this.stopped = true; },
          ...ev,
        };
        listeners.get(t)?.(eventObj);
        return eventObj;
      },
      remove() { byId.delete(this._id); },
    };
  }

  const doc = {
    head: makeNode('head'),
    documentElement: {
      style: { setProperty(k, v) { rootStyleProps.set(k, v); } },
      setAttribute(k, v) { rootAttrs.set(k, String(v)); },
      getAttribute(k) { return rootAttrs.get(k) ?? null; },
      removeAttribute(k) { rootAttrs.delete(k); },
    },
    getElementById: (id) => byId.get(id) || null,
    querySelector: (sel) => {
      if (sel === '.ytp-right-controls') return controls;
      if (sel === '.html5-video-player') return player;
      return null;
    },
    createElement: makeNode,
    createElementNS: (_ns, tag) => makeNode(tag),
    addEventListener: () => {},
  };

  const config = { ...DEFAULT_CONFIG, flashbangDefender: false, flashbangBrightness: 55 };
  const stats = createStats();
  const win = { location: { href: 'https://www.youtube.com/watch?v=abc', pathname: '/watch' }, addEventListener: () => {} };
  win.top = win;
  const savedPartials = [];

  const handle = installFlashbangDefender({
    win,
    doc,
    config,
    stats,
    natives: {
      setTimeout(fn, delay) {
        const id = nextTimerId++;
        pendingTimeouts.push({ id, fn, delay, cleared: false });
        return id;
      },
      clearTimeout(id) {
        const entry = pendingTimeouts.find((t) => t.id === id);
        if (entry) entry.cleared = true;
      },
    },
    onConfigChange(partial) {
      savedPartials.push(partial);
      Object.assign(config, partial);
      handle.updateConfig();
    },
  });

  const btn = byId.get('yt-hyperopt-fb-btn');
  const label = byId.get('yt-hyperopt-fb-label');
  assert.ok(btn);
  assert.ok(label);
  assert.equal(label.parentNode, btn);
  assert.equal(label.textContent, 'Off');
  assert.deepEqual(btn.getListenerOpts('wheel'), { passive: false });
  assert.equal(btn.getAttribute('aria-pressed'), 'false');

  // Horizontal-only wheel (deltaY === 0) is ignored
  const horizEv = btn.dispatch('wheel', { deltaY: 0, deltaX: 50 });
  assert.equal(horizEv.prevented, false);
  assert.equal(stats.fbEnabled, false);

  // Wheel up while disabled auto-enables and increases brightness 55% -> 60%
  const upEv = btn.dispatch('wheel', { deltaY: -100 });
  assert.equal(upEv.prevented, true);
  assert.equal(upEv.stopped, true);
  assert.equal(rootAttrs.get('data-ytho-fb'), '1');
  assert.equal(rootStyleProps.get('--ytho-fb-bright'), '0.60');
  assert.equal(stats.fbEnabled, true);
  assert.equal(stats.fbBrightnessPct, 60);
  assert.equal(btn.getAttribute('aria-pressed'), 'true');
  assert.equal(savedPartials.length, 0); // debounced 150ms

  // Wheel down twice: 60% -> 55% -> 50%
  btn.dispatch('wheel', { deltaY: 100 });
  btn.dispatch('wheel', { deltaY: 100 });
  assert.equal(rootStyleProps.get('--ytho-fb-bright'), '0.50');
  assert.equal(stats.fbBrightnessPct, 50);

  // Permanent Shorts-style percentage label next to the shield icon updates live on wheel scroll
  assert.equal(label.textContent, '50%');
  assert.equal(label.style.color, '#ffb300');
  assert.equal(byId.get('yt-hyperopt-fb-wheel-badge'), undefined);

  // Clamps at lower bound (20%) and upper bound (95%)
  for (let i = 0; i < 10; i++) btn.dispatch('wheel', { deltaY: 100 });
  assert.equal(rootStyleProps.get('--ytho-fb-bright'), '0.20');
  assert.equal(stats.fbBrightnessPct, 20);
  assert.equal(label.textContent, '20%');
  for (let i = 0; i < 20; i++) btn.dispatch('wheel', { deltaY: -100 });
  assert.equal(rootStyleProps.get('--ytho-fb-bright'), '0.95');
  assert.equal(stats.fbBrightnessPct, 95);
  assert.equal(label.textContent, '95%');

  // Fire debounced 150ms save timer -> commits once
  const saveTimer = pendingTimeouts.find((t) => !t.cleared && t.delay === 150);
  assert.ok(saveTimer);
  saveTimer.fn();
  assert.equal(savedPartials.length, 1);
  assert.equal(config.flashbangDefender, true);
  assert.equal(config.flashbangBrightness, 95);

  // Left-click toggles off and updates label back to Off (just like Shorts)
  btn.dispatch('click');
  assert.equal(config.flashbangDefender, false);
  assert.equal(label.textContent, 'Off');
});

test('flashbang-defender mounts interactive Shorts button with wheel control and relocates on next Short', () => {
  const byId = new Map();
  const rootAttrs = new Map();
  const rootStyleProps = new Map();
  const winListeners = new Map();

  function makeNode(tag) {
    const listeners = new Map();
    const attrs = new Map();
    return {
      tagName: tag.toUpperCase(),
      style: {},
      children: [],
      parentNode: null,
      textContent: '',
      firstChild: null,
      set id(v) { this._id = v; byId.set(v, this); },
      get id() { return this._id; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      insertBefore(c) {
        if (c.parentNode && c.parentNode.children) {
          c.parentNode.children = c.parentNode.children.filter((x) => x !== c);
        }
        c.parentNode = this;
        this.children.unshift(c);
        this.firstChild = c;
      },
      appendChild(c) {
        if (c.parentNode && c.parentNode.children) {
          c.parentNode.children = c.parentNode.children.filter((x) => x !== c);
        }
        c.parentNode = this;
        this.children.push(c);
        if (!this.firstChild) this.firstChild = c;
      },
      addEventListener(t, fn) { listeners.set(t, fn); },
      dispatch(t, ev = {}) {
        const eventObj = {
          prevented: false,
          stopped: false,
          preventDefault() { this.prevented = true; },
          stopPropagation() { this.stopped = true; },
          ...ev,
        };
        listeners.get(t)?.(eventObj);
        return eventObj;
      },
      remove() { byId.delete(this._id); },
    };
  }

  const actions1 = makeNode('reel-action-bar-view-model');
  const actions2 = makeNode('reel-action-bar-view-model');
  const shortsPlayer = makeNode('div');
  let activeActions = actions1;

  const doc = {
    head: makeNode('head'),
    documentElement: {
      style: { setProperty(k, v) { rootStyleProps.set(k, v); } },
      setAttribute(k, v) { rootAttrs.set(k, String(v)); },
      getAttribute(k) { return rootAttrs.get(k) ?? null; },
      removeAttribute(k) { rootAttrs.delete(k); },
    },
    getElementById: (id) => byId.get(id) || null,
    querySelector: (sel) => {
      if (sel === 'ytd-reel-video-renderer[is-active] reel-action-bar-view-model') return activeActions;
      if (sel === '#shorts-player') return shortsPlayer;
      return null;
    },
    createElement: makeNode,
    createElementNS: (_ns, tag) => makeNode(tag),
    addEventListener: () => {},
  };

  const config = { ...DEFAULT_CONFIG, flashbangDefender: true, flashbangBrightness: 55 };
  const stats = createStats();
  const win = {
    location: { href: 'https://www.youtube.com/shorts/short1', pathname: '/shorts/short1' },
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, new Set());
      winListeners.get(t).add(fn);
    },
  };
  win.top = win;

  const handle = installFlashbangDefender({
    win,
    doc,
    config,
    stats,
    natives: {
      setTimeout: () => 1,
      clearTimeout() {},
    },
    onConfigChange(partial) {
      Object.assign(config, partial);
      handle.updateConfig();
    },
  });

  const shortsWrap = byId.get('yt-hyperopt-fb-shorts-wrap');
  const shortsBtn = byId.get('yt-hyperopt-fb-shorts-btn');
  const shortsLabel = byId.get('yt-hyperopt-fb-shorts-label');
  assert.ok(shortsWrap);
  assert.ok(shortsBtn);
  assert.equal(shortsWrap.parentNode, actions1);
  assert.equal(shortsLabel.textContent, '55%');
  assert.equal(shortsBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(shortsBtn.title, undefined);
  // Shorts button already displays a permanent percentage label beneath it — no redundant floating wheel badge
  assert.equal(shortsBtn.children.filter((c) => c.tagName === 'SPAN').length, 0);

  // Wheel scroll on Shorts button changes brightness and prevents Shorts feed scrolling
  const ev = shortsBtn.dispatch('wheel', { deltaY: -120 });
  assert.equal(ev.prevented, true);
  assert.equal(ev.stopped, true);
  assert.equal(rootStyleProps.get('--ytho-fb-bright'), '0.60');
  assert.equal(shortsLabel.textContent, '60%');
  assert.equal(shortsBtn.children.filter((c) => c.tagName === 'SPAN').length, 0);

  // Left-click toggles off and updates Shorts label to Off
  shortsBtn.dispatch('click');
  assert.equal(config.flashbangDefender, false);
  assert.equal(shortsLabel.textContent, 'Off');
  assert.equal(shortsBtn.getAttribute('aria-pressed'), 'false');

  // Right-click opens settings popover inside #shorts-player
  shortsBtn.dispatch('contextmenu');
  const pop = byId.get('yt-hyperopt-fb-popover');
  assert.ok(pop);
  assert.equal(pop.parentNode, shortsPlayer);

  // Navigating to next Short relocates the same wrapper to the new active action bar
  // even when slide 0 still exists in DOM with duplicate id="reel-video-renderer" (without is-active)
  const staleSlide0 = makeNode('ytd-reel-video-renderer');
  staleSlide0.id = 'reel-video-renderer';
  staleSlide0.hasAttribute = () => false;
  staleSlide0.querySelector = () => actions1;
  activeActions = actions2;
  win.location.href = 'https://www.youtube.com/shorts/short2';
  win.location.pathname = '/shorts/short2';
  for (const fn of winListeners.get('yt-navigate-finish') || []) fn();
  assert.equal(shortsWrap.parentNode, actions2);
  assert.equal(actions1.children.length, 0);
  assert.equal(actions2.children.length, 1);
});
