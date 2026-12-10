import test from 'node:test';
import assert from 'node:assert/strict';
import { installFullscreenPanels, FSP_BTN_ID, FSP_OVERLAY_ID } from '../src/core/fullscreen-panels.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';

function createFakeNode(tagName, attrs = {}) {
  const attributes = new Map();
  const listeners = new Map();
  const node = {
    tagName: tagName.toUpperCase(),
    id: attrs.id || '',
    className: attrs.className || '',
    textContent: attrs.textContent || '',
    hidden: false,
    parentNode: null,
    children: [],
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur._isRoot) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 && idx + 1 < this.parentNode.children.length ? this.parentNode.children[idx + 1] : null;
    },
    setAttribute(k, v) {
      const s = String(v);
      attributes.set(k, s);
      if (k === 'id') this.id = s;
      if (k === 'class') this.className = s;
    },
    getAttribute(k) {
      if (k === 'id' && this.id) return this.id;
      if (k === 'class' && this.className) return this.className;
      return attributes.has(k) ? attributes.get(k) : null;
    },
    hasAttribute(k) {
      return attributes.has(k) || (k === 'id' && Boolean(this.id));
    },
    removeAttribute(k) {
      attributes.delete(k);
      if (k === 'id') this.id = '';
    },
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.children.indexOf(ref);
      child.parentNode = this;
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    },
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx !== -1) this.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    },
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    },
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    matches(selector) {
      const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
      return parts.some((sel) => matchesSimple(this, sel));
    },
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches?.(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    querySelector(selector) {
      for (const ch of this.children) {
        if (ch.matches?.(selector)) return ch;
        const found = ch.querySelector?.(selector);
        if (found) return found;
      }
      return null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const event = {
        type: ev.type,
        detail: ev.detail,
        target: ev.target || this,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; },
        ...ev,
      };
      for (const fn of listeners.get(ev.type) || []) fn(event);
      return event;
    },
  };
  for (const [k, v] of Object.entries(attrs)) {
    if (k !== 'id' && k !== 'className' && k !== 'textContent') {
      node.setAttribute(k, v);
    }
  }
  return node;
}

function matchesSimple(node, sel) {
  // Supports tag, #id, .class, [attr], [attr="val"], [attr^="val"]
  let rest = sel;
  const tagMatch = /^[a-z0-9-]+/i.exec(rest);
  if (tagMatch) {
    if (node.tagName !== tagMatch[0].toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  while (rest.length > 0) {
    if (rest[0] === '#') {
      const m = /^#([a-z0-9_-]+)/i.exec(rest);
      if (!m || node.id !== m[1]) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '.') {
      const m = /^\.([a-z0-9_-]+)/i.exec(rest);
      const classes = String(node.className || '').split(/\s+/);
      if (!m || !classes.includes(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '[') {
      const m = /^\[([a-z0-9_-]+)(?:(\^?=)"([^"]*)")?\]/i.exec(rest);
      if (!m) return false;
      const [, attr, op, val] = m;
      const actual = node.getAttribute(attr);
      if (!op) {
        if (actual === null) return false;
      } else if (op === '=') {
        if (actual !== val) return false;
      } else if (op === '^=') {
        if (!actual || !actual.startsWith(val)) return false;
      }
      rest = rest.slice(m[0].length);
    } else {
      return false;
    }
  }
  return true;
}

function createHarness(configOverrides = {}) {
  const html = createFakeNode('html');
  html._isRoot = true;
  const app = createFakeNode('ytd-app');
  const watchFlexy = createFakeNode('ytd-watch-flexy');
  const player = createFakeNode('div', { id: 'movie_player', className: 'html5-video-player' });
  const rightControls = createFakeNode('div', { className: 'ytp-right-controls' });
  const fsBtn = createFakeNode('button', { className: 'ytp-fullscreen-button ytp-button' });
  const chapterBtn = createFakeNode('button', { className: 'ytp-chapter-title ytp-button' });
  const video = createFakeNode('video', { className: 'html5-main-video' });
  video.currentTime = 0;

  const seekCalls = [];
  player.seekTo = (sec, allowSeekAhead) => {
    seekCalls.push({ sec, allowSeekAhead });
    video.currentTime = sec;
  };

  rightControls.appendChild(fsBtn);
  player.appendChild(video);
  player.appendChild(chapterBtn);
  player.appendChild(rightControls);

  const panelsContainer = createFakeNode('div', { id: 'panels' });
  const panelBefore = createFakeNode('div', { id: 'panel-before' });
  const chaptersPanel = createFakeNode('ytd-engagement-panel-section-list-renderer', {
    'target-id': 'engagement-panel-macro-markers-description-chapters',
    visibility: 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN',
  });
  const panelAfter = createFakeNode('div', { id: 'panel-after' });
  panelsContainer.appendChild(panelBefore);
  panelsContainer.appendChild(chaptersPanel);
  panelsContainer.appendChild(panelAfter);

  const below = createFakeNode('div', { id: 'below' });
  const belowBefore = createFakeNode('div', { id: 'below-before' });
  const comments = createFakeNode('ytd-comments', { id: 'comments' });
  const belowAfter = createFakeNode('div', { id: 'below-after' });
  below.appendChild(belowBefore);
  below.appendChild(comments);
  below.appendChild(belowAfter);

  watchFlexy.appendChild(player);
  watchFlexy.appendChild(panelsContainer);
  watchFlexy.appendChild(below);
  app.appendChild(watchFlexy);
  html.appendChild(app);

  const ytActions = [];
  app.addEventListener('yt-action', (ev) => ytActions.push(ev.detail));
  watchFlexy.addEventListener('yt-action', (ev) => ytActions.push(ev.detail));

  const docListeners = new Map();
  const winListeners = new Map();
  let nextId = 1;
  const rafs = new Map();
  const timers = new Map();

  const doc = {
    readyState: 'complete',
    documentElement: html,
    fullscreenElement: null,
    getElementById(id) {
      return html.querySelector(`#${id}`);
    },
    querySelector(sel) {
      return html.querySelector(sel);
    },
    createElement(tag) {
      return createFakeNode(tag);
    },
    createElementNS(_ns, tag) {
      return createFakeNode(tag);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatch(type, ev = {}) {
      const event = {
        type,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; },
        ...ev,
      };
      for (const fn of docListeners.get(type) || []) fn(event);
      return event;
    },
  };

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ', origin: 'https://www.youtube.com', pathname: '/watch' },
    CustomEvent: class FakeCustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
        this.bubbles = Boolean(init.bubbles);
      }
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatch(type, ev = {}) {
      for (const fn of winListeners.get(type) || []) fn(ev);
    },
  };

  const natives = {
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
  };

  const config = { ...DEFAULT_CONFIG, enabled: true, fastFullscreen: true, ...configOverrides };
  const handle = installFullscreenPanels({ win, doc, config, natives });

  return {
    html, app, watchFlexy, player, rightControls, fsBtn, chapterBtn, video,
    panelsContainer, panelBefore, chaptersPanel, panelAfter,
    below, belowBefore, comments, belowAfter,
    doc, win, config, natives, handle, seekCalls, ytActions, rafs, timers,
    flushOneRaf() {
      const entries = Array.from(rafs.entries());
      rafs.clear();
      for (const [, fn] of entries) fn();
    },
  };
}

test('no-op when fullscreenElement is null or not #movie_player', () => {
  const h = createHarness();
  assert.equal(h.html.getAttribute('data-ytho-fsp'), '1');
  assert.ok(h.doc.getElementById(FSP_BTN_ID), 'toggle button mounted in .ytp-right-controls');

  // Not in fullscreen -> open, key, wheel, chapter click all no-op
  assert.equal(h.handle.open(), false);
  h.doc.dispatch('keydown', { key: 'p', code: 'KeyP', target: h.player });
  h.doc.dispatch('wheel', { deltaY: 80, target: h.player });
  h.doc.dispatch('click', { target: h.chapterBtn });
  assert.equal(h.handle.isOpen(), false);
  assert.equal(h.doc.getElementById(FSP_OVERLAY_ID), null);

  // Fullscreen element is <html> (externalFullscreen: true) -> still strict no-op
  h.doc.fullscreenElement = h.html;
  h.doc.dispatch('fullscreenchange');
  assert.equal(h.handle.open(), false);
  h.doc.dispatch('keydown', { key: 'p', code: 'KeyP', target: h.player });
  h.doc.dispatch('wheel', { deltaY: 80, target: h.player });
  assert.equal(h.handle.isOpen(), false);
  assert.equal(h.doc.getElementById(FSP_OVERLAY_ID), null);
  assert.equal(h.chaptersPanel.parentNode, h.panelsContainer);
  assert.equal(h.comments.parentNode, h.below);
});

test('fullscreen enter/exit without opening overlay does zero overlay/reparenting work', () => {
  const h = createHarness();
  h.doc.fullscreenElement = h.player;
  h.doc.dispatch('fullscreenchange');
  assert.equal(h.doc.getElementById(FSP_OVERLAY_ID), null);
  assert.equal(h.rafs.size, 0);
  assert.equal(h.timers.size, 0);

  h.doc.fullscreenElement = null;
  h.doc.dispatch('fullscreenchange');
  assert.equal(h.rafs.size, 0);
  assert.equal(h.chaptersPanel.parentNode, h.panelsContainer);
  assert.equal(h.comments.parentNode, h.below);
});

test('open moves chapters + comments into overlay inside #movie_player and close restores exact parent/nextSibling/visibility', () => {
  const h = createHarness();
  h.doc.fullscreenElement = h.player;
  h.doc.dispatch('fullscreenchange');

  assert.equal(h.handle.open(), true);
  assert.equal(h.handle.isOpen(), true);
  assert.equal(h.player.getAttribute('data-ytho-fsp-open'), '1');

  const overlay = h.doc.getElementById(FSP_OVERLAY_ID);
  assert.ok(overlay);
  assert.equal(overlay.parentNode, h.player);
  assert.equal(overlay.hidden, false);

  // Chapters panel expanded & moved; comments moved
  assert.equal(h.chaptersPanel.getAttribute('visibility'), 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED');
  assert.equal(overlay.contains(h.chaptersPanel), true);
  assert.equal(overlay.contains(h.comments), true);
  assert.equal(h.ytActions.length, 1);
  assert.equal(h.ytActions[0].actionName, 'yt-change-engagement-panel-visibility-action');

  // Close immediately restores exact original parent, nextSibling, and visibility
  h.handle.close();
  assert.equal(h.handle.isOpen(), false);
  assert.equal(overlay.hidden, true);
  assert.equal(h.player.getAttribute('data-ytho-fsp-open'), null);
  assert.equal(h.chaptersPanel.parentNode, h.panelsContainer);
  assert.equal(h.chaptersPanel.nextSibling, h.panelAfter);
  assert.deepEqual(h.panelsContainer.children, [h.panelBefore, h.chaptersPanel, h.panelAfter]);
  assert.equal(h.chaptersPanel.getAttribute('visibility'), 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN');
  assert.equal(h.comments.parentNode, h.below);
  assert.equal(h.comments.nextSibling, h.belowAfter);
  assert.deepEqual(h.below.children, [h.belowBefore, h.comments, h.belowAfter]);
});

test('fullscreen exit defers restore by 2 rAFs and restores nodes cleanly afterwards', () => {
  const h = createHarness();
  h.doc.fullscreenElement = h.player;
  h.doc.dispatch('fullscreenchange');
  h.handle.open();
  assert.equal(h.handle.isOpen(), true);

  // Exit fullscreen: restore must NOT run synchronously inside fullscreenchange
  h.doc.fullscreenElement = null;
  h.doc.dispatch('fullscreenchange');
  assert.equal(h.handle.isOpen(), false);
  assert.equal(h.chaptersPanel.parentNode !== h.panelsContainer, true, 'not restored synchronously on exit');
  assert.equal(h.rafs.size, 1, 'scheduled rAF #1');

  // After rAF #1, schedules rAF #2 (still not restored yet)
  h.flushOneRaf();
  assert.equal(h.rafs.size, 1, 'scheduled rAF #2');
  assert.equal(h.chaptersPanel.parentNode !== h.panelsContainer, true);

  // After rAF #2, nodes are restored to exact original positions
  h.flushOneRaf();
  assert.equal(h.rafs.size, 0);
  assert.equal(h.chaptersPanel.parentNode, h.panelsContainer);
  assert.equal(h.chaptersPanel.nextSibling, h.panelAfter);
  assert.equal(h.chaptersPanel.getAttribute('visibility'), 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN');
  assert.equal(h.comments.parentNode, h.below);
  assert.equal(h.comments.nextSibling, h.belowAfter);
});

test('triggers: .ytp-chapter-title click, wheel-down, and plain P key (ignoring modifiers & editable inputs)', () => {
  const h = createHarness();
  h.doc.fullscreenElement = h.player;
  h.doc.dispatch('fullscreenchange');

  // 1. .ytp-chapter-title click opens chapters and stops propagation so YouTube does not fight visibility
  const chEv = h.doc.dispatch('click', { target: h.chapterBtn });
  assert.equal(h.handle.isOpen(), true);
  assert.equal(chEv.propagationStopped, true);
  assert.equal(chEv.defaultPrevented, true);

  // Plain 'p' toggles closed
  const pClose = h.doc.dispatch('keydown', { key: 'p', code: 'KeyP', target: h.player });
  assert.equal(h.handle.isOpen(), false);
  assert.equal(pClose.defaultPrevented, true);

  // Shift+P (YouTube previous video) and Ctrl+P and editable input must NOT toggle
  h.doc.dispatch('keydown', { key: 'P', code: 'KeyP', shiftKey: true, target: h.player });
  assert.equal(h.handle.isOpen(), false);
  h.doc.dispatch('keydown', { key: 'p', code: 'KeyP', ctrlKey: true, target: h.player });
  assert.equal(h.handle.isOpen(), false);
  const input = createFakeNode('input');
  h.doc.dispatch('keydown', { key: 'p', code: 'KeyP', target: input });
  assert.equal(h.handle.isOpen(), false);

  // Wheel down opens overlay
  h.doc.dispatch('wheel', { deltaY: 60, target: h.player });
  assert.equal(h.handle.isOpen(), true);

  // SPA navigation immediately closes & restores
  h.win.dispatch('yt-navigate-start');
  assert.equal(h.handle.isOpen(), false);
  assert.equal(h.comments.parentNode, h.below);
});

test('chapter link click inside overlay seeks player and does not bubble to #movie_player', () => {
  const h = createHarness();
  const item = createFakeNode('ytd-macro-markers-list-item-renderer');
  const link = createFakeNode('a', { href: '/watch?v=aqz-KE-bpKQ&t=125s' });
  item.appendChild(link);
  h.chaptersPanel.appendChild(item);

  h.doc.fullscreenElement = h.player;
  h.doc.dispatch('fullscreenchange');
  h.handle.open('chapters');

  const overlay = h.doc.getElementById(FSP_OVERLAY_ID);
  const clickEv = overlay.dispatchEvent({ type: 'click', target: link });
  assert.equal(clickEv.defaultPrevented, true);
  assert.equal(clickEv.propagationStopped, true);
  assert.equal(h.seekCalls.length, 1);
  assert.equal(h.seekCalls[0].sec, 125);
  assert.equal(h.video.currentTime, 125);
});
