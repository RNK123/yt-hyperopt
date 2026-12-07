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
  const player = { appendChild: () => {} };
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
  assert.ok(CONTENT_CSS.includes('html[data-ytho-fb="1"] .reel-video-in-sequence-thumbnail'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-fb="1"] .ytdShortsCarouselThumbnail'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-fb="1"] #shorts-player .ytp-cued-thumbnail-overlay-image'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-fb="1"] .html5-video-player .ytp-cued-thumbnail-overlay-image'));
  assert.ok(CONTENT_CSS.includes('var(--ytho-fb-bright, 0.55)'));
  assert.ok(CONTENT_CSS.includes('var(--ytho-fb-contrast, 1)'));
  assert.equal(rootAttrs.get('data-ytho-fb'), '1');
  assert.equal(rootStyleProps.get('--ytho-fb-bright'), '0.55');
  assert.equal(rootStyleProps.get('--ytho-fb-contrast'), '1.00');
  assert.equal(stats.fbEnabled, true);
  assert.equal(stats.fbBrightnessPct, 55);

  // Native player button mounted
  const btn = byId.get('yt-hyperopt-fb-btn');
  assert.ok(btn);
  assert.equal(btn.getAttribute('aria-pressed'), 'true');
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
    location: { href: 'https://www.youtube.com/shorts/abc12345678', pathname: '/shorts/abc12345678' },
    addEventListener() {},
  };
  win.top = win;

  installFlashbangDefender({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, flashbangDefender: true },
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
    },
  });

  // Trigger fullscreenchange (enter or exit fullscreen on a Short)
  for (const fn of docListeners.get('fullscreenchange') || []) fn();
  assert.equal(pendingTimeouts.filter((t) => !t.cleared).length, 2);

  // Fire first settle timer -> nudges compositor without removing filter (0 flashbang)
  pendingTimeouts[0].fn();
  assert.equal(shortsVideo.style.opacity, '0.999');
  assert.equal(shortsVideo.style.transform, 'translateZ(0)');

  // Fire next rAF -> cleanly restores original inline styles
  assert.equal(pendingRafs.length, 1);
  pendingRafs.shift()();
  assert.equal(shortsVideo.style.opacity, '');
  assert.equal(shortsVideo.style.transform, '');

  // Paused video is left untouched on second settle timer
  shortsVideo.paused = true;
  pendingTimeouts[1].fn();
  assert.equal(shortsVideo.style.opacity, '');
  assert.equal(shortsVideo.style.transform, '');
});
