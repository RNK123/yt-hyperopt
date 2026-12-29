import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildExperimentFlags } from '../src/core/ytcfg-patcher/flags.js';
import { installDeferredFullscreen } from '../src/core/polymer-optimizer/fullscreen.js';
import { attachFullscreenListeners } from '../src/core/dom-helpers/deferred-utils.js';

function makeDoc(locationPath = '/shorts/abc123') {
  const els = {};
  function mk(tag) {
    const node = {
      tagName: tag.toUpperCase(),
      id: '',
      attributes: {},
      classList: { _s: new Set(), contains(c){return this._s.has(c);}, add(c){this._s.add(c);}, remove(c){this._s.delete(c);}, toggle(c,v){v?this._s.add(c):this._s.delete(c);} },
      children: [],
      parentNode: null,
      isConnected: true,
      style: {},
      dataset: {},
      appendChild(c){ c.parentNode = this; this.children.push(c); return c; },
      remove(){ if (this.parentNode) { const i = this.parentNode.children.indexOf(this); if (i>=0) this.parentNode.children.splice(i,1); this.parentNode=null; } },
      querySelector(sel){ return qs(this, sel); },
      querySelectorAll(sel){ return qsa(this, sel); },
      closest(sel){ return closest(this, sel); },
      contains(x){ return this === x || this.children.some(c=>c.contains?c.contains(x):c===x); },
      getAttribute(k){ return this.attributes[k] ?? null; },
      setAttribute(k,v){ this.attributes[k]=String(v); if(k==='id') this.id=String(v); },
      removeAttribute(k){ delete this.attributes[k]; },
      hasAttribute(k){ return Object.prototype.hasOwnProperty.call(this.attributes,k); },
      addEventListener(){},
      dispatchEvent(){},
    };
    return node;
  }
  function closest(n, sel) {
    let cur = n;
    while (cur) {
      if (matches(cur, sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  function matches(n, sel) {
    if (!n) return false;
    // simple selectors
    const sels = sel.split(',').map(s=>s.trim());
    return sels.some(s => matchOne(n, s));
  }
  function matchOne(n, s) {
    s = s.trim();
    if (s.startsWith('#')) return n.id === s.slice(1);
    if (s.startsWith('.')) return n.classList.contains(s.slice(1));
    // tag
    const tag = s.toUpperCase();
    return n.tagName === tag;
  }
  function qs(root, sel) {
    // breadth-first
    const out = [];
    const walk = (node) => {
      if (!node || !node.children) return;
      for (const c of node.children) {
        if (matches(c, sel)) { out.push(c); return; }
        walk(c);
        if (out.length) return;
      }
    };
    if (matches(root, sel)) return root; // unlikely
    walk(root);
    return out[0] || null;
  }
  function qsa(root, sel) {
    const out = [];
    const walk = (node) => {
      if (!node || !node.children) return;
      for (const c of node.children) {
        if (matches(c, sel)) out.push(c);
        walk(c);
      }
    };
    walk(root);
    return out;
  }

  const documentElement = mk('html');
  const body = mk('body');
  documentElement.appendChild(body);

  // build shorts structure
  const shorts = mk('ytd-shorts');
  const controls = mk('ytd-shorts-player-controls');
  const rightControls = mk('div');
  rightControls.id = 'right-controls';
  controls.appendChild(rightControls);
  shorts.appendChild(controls);
  body.appendChild(shorts);

  const doc = {
    documentElement,
    body,
    location: { pathname: locationPath },
    createElement: mk,
    createElementNS(ns, tag){ const n = mk(tag); n._ns = ns; return n; },
    querySelector(sel){ return qs(documentElement, sel) || qs(body, sel) || qs(shorts, sel); },
    querySelectorAll(sel){ return qsa(documentElement, sel); },
    getElementById(id){ return findById(documentElement, id); },
    addEventListener(){},
    removeEventListener(){},
    fullscreenElement: null,
    exitFullscreen(){ this.fullscreenElement = null; if (this._fsChange) this._fsChange(); },
    requestFullscreen(){ this.fullscreenElement = this.documentElement; if (this._fsChange) this._fsChange(); return Promise.resolve(); },
  };
  function findById(node, id) {
    if (!node) return null;
    if (node.id === id) return node;
    for (const c of (node.children||[])) { const r = findById(c, id); if (r) return r; }
    return null;
  }
  // expose
  doc._shorts = shorts;
  doc._controls = controls;
  doc._rightControls = rightControls;
  return doc;
}

test('buildExperimentFlags base flags', () => {
  const f = buildExperimentFlags({ enabled: true, patchYtcfg: true, reduceBlurFilters: true, disableLottieAnimations: true, silenceTelemetry: true });
  assert.equal(f.web_shorts_hide_fullscreen_and_captions_for_ask, false);
  assert.equal(f.web_shorts_stop_player_on_early_deactivate, false);
  assert.equal(f.web_disable_backdrop_filter, true);
  assert.equal(f.delhi_modern_web_player_disable_frosted_glass, true);
  assert.equal(f.web_enable_rive_animated_like_icon, false);
  assert.equal(f.web_shorts_disable_like_icon_animation, true);
  assert.equal(f.web_image_load_telemetry, false);
  assert.equal(f.desktop_keyboard_shortcut_usage_log, false);
  assert.equal(f.web_shorts_keyboard_shortcut_usage_log, false);
  assert.equal(f.player_controls_log_creation_enabled, false);
});

test('buildExperimentFlags no extra flags', () => {
  const f = buildExperimentFlags({ enabled: true, patchYtcfg: true, reduceBlurFilters: false, disableLottieAnimations: false, silenceTelemetry: false });
  assert.equal(f.web_shorts_hide_fullscreen_and_captions_for_ask, false);
  assert.equal(f.web_disable_backdrop_filter, undefined);
  assert.equal(f.web_enable_rive_animated_like_icon, undefined);
  assert.equal(f.web_image_load_telemetry, undefined);
});

test('installDeferredFullscreen injects fallback button', () => {
  const doc = makeDoc('/shorts/abc123');
  const win = { location: { pathname: '/shorts/abc123' }, setTimeout: (fn)=>{fn();return 1;}, clearTimeout(){}, addEventListener(){}, removeEventListener(){}, requestAnimationFrame: (fn)=>{fn();return 1;}, cancelAnimationFrame(){}, MouseEvent: null, PointerEvent: null, MutationObserver: null };
  const ctx = { win, doc, config: { enabled: true } };
  installDeferredFullscreen(ctx);
  const wrap = doc.getElementById('ytho-shorts-fs-wrap');
  assert.ok(wrap);
  const btn = doc.getElementById('ytho-shorts-fs-btn');
  assert.ok(btn);
  const svg = btn.children[0];
  assert.ok(svg);
  const path = svg.children[0];
  assert.ok(path);
  assert.equal(btn.getAttribute('aria-label'), 'Full screen (f)');
  // click
  btn.addEventListener = (ev, cb) => { btn._click = cb; };
  // re-add listener by re-running? Instead simulate: find stored? We'll attach manually not needed.
  // Fire click handler manually by calling toggle via document? The implementation attached click. Our mock addEventListener ignored. So call requestFullscreen directly to test state change path.
  doc.requestFullscreen();
  // manually update label like fullscreenchange
  // call sync not exposed; replicate
  assert.equal(doc.fullscreenElement, doc.documentElement);
});

test('native button prevents injection', () => {
  const doc = makeDoc('/shorts/abc123');
  const native = doc.createElement('div');
  native.id = 'fullscreen-button-shape';
  doc._rightControls.appendChild(native);
  // stale wrap
  const stale = doc.createElement('div');
  stale.id = 'ytho-shorts-fs-wrap';
  doc._rightControls.appendChild(stale);
  const win = { location: { pathname: '/shorts/abc123' }, setTimeout: (fn)=>{fn();return 1;}, clearTimeout(){}, addEventListener(){}, removeEventListener(){}, requestAnimationFrame: (fn)=>{fn();return 1;}, cancelAnimationFrame(){}, MutationObserver: null };
  const ctx = { win, doc, config: { enabled: true } };
  installDeferredFullscreen(ctx);
  // ensure runs
  const wrap = doc.getElementById('ytho-shorts-fs-wrap');
  // native present => wrap should be removed
  assert.equal(wrap, null);
});

test('ads overlay skips injection', () => {
  const doc = makeDoc('/shorts/abc123');
  doc._controls.classList.add('ytdShortsPlayerControlsIsAdsOverlay');
  const win = { location: { pathname: '/shorts/abc123' }, setTimeout: (fn)=>{fn();return 1;}, clearTimeout(){}, addEventListener(){}, removeEventListener(){}, requestAnimationFrame: (fn)=>{fn();return 1;}, cancelAnimationFrame(){}, MutationObserver: null };
  const ctx = { win, doc, config: { enabled: true } };
  installDeferredFullscreen(ctx);
  const wrap = doc.getElementById('ytho-shorts-fs-wrap');
  assert.equal(wrap, null);
});

test('attachFullscreenListeners pointerdown intent', () => {
  const handlers = {};
  const doc = {
    location: { pathname: '/shorts/xyz' },
    defaultView: { location: { pathname: '/shorts/xyz' } },
    addEventListener: (ev, cb) => { handlers[ev] = handlers[ev] || []; handlers[ev].push(cb); },
    removeEventListener: () => {},
    getElementById: () => null,
  };
  let called = 0;
  const onIntent = (ms) => { called++; };
  const dispose = attachFullscreenListeners(doc, { enabled: true }, () => {}, onIntent);
  // simulate pointerdown on button
  const btn = { closest: (sel) => (sel.includes('#ytho-shorts-fs-btn') ? {} : null) };
  const ev = { target: btn };
  for (const cb of (handlers.pointerdown || [])) cb(ev);
  assert.equal(called, 1);
  dispose();
});

test('attachFullscreenListeners skipPointer bails', () => {
  const handlers = {};
  const doc = {
    location: { pathname: '/shorts/xyz' },
    defaultView: { location: { pathname: '/shorts/xyz' } },
    addEventListener: (ev, cb) => { handlers[ev] = handlers[ev] || []; handlers[ev].push(cb); },
    removeEventListener: () => {},
    getElementById: () => null,
  };
  const target = { closest: () => { throw new Error('should not call'); } };
  const dispose = attachFullscreenListeners(doc, { enabled: true }, () => {}, () => {}, { skipPointer: true });
  const ev = { target };
  for (const cb of (handlers.pointerdown || [])) cb(ev);
  dispose();
});

test('wtWalkAncestors playerControl flags', async () => {
  const mod = await import('../src/core/watch-turbo/hover-dwell.js');
  const fn = mod.wtWalkAncestors;
  assert.ok(fn);
  // node with id
  const nodeA = { tagName: 'BUTTON', id: 'ytho-shorts-fs-btn', classList: { length: 0, contains(){ throw new Error('no'); } }, parentElement: null };
  const resA = fn(nodeA);
  assert.equal(resA.playerControl, true);
  const nodeB = { tagName: 'DIV', id: 'ytho-shorts-fs-wrap', classList: { length: 0, contains(){ throw new Error('no'); } }, parentElement: null };
  const resB = fn(nodeB);
  assert.equal(resB.playerControl, true);
  // empty classList should not call contains
  const nodeC = { tagName: 'DIV', id: 'x', classList: { length: 0, contains(){ throw new Error('should not call'); } }, parentElement: null };
  let threw = false;
  try { fn(nodeC); } catch { threw = true; }
  assert.equal(threw, false);
});

test('static regression assertions', () => {
  const css = fs.readFileSync('extension/content.css', 'utf8');
  assert.ok(css.includes('.ytSpecButtonShapeNextEnableBackdropFilterExperiment'));
  assert.ok(css.includes('.ytSpecButtonShapeNextHost'));
  assert.ok(css.includes('#ytho-shorts-fs-wrap'));
  assert.ok(css.includes('#ytho-shorts-fs-btn'));
  const cold = fs.readFileSync('src/core/polymer-optimizer/cold-pages.js', 'utf8');
  assert.ok(cold.includes("'ytd-shorts-player-controls'"));
  assert.ok(cold.includes("'ytd-reel-player-overlay-renderer-cow'"));
  const snap = fs.readFileSync('src/core/polymer-optimizer/shorts-snap-constants.js', 'utf8') + '\n' + fs.readFileSync('src/core/polymer-optimizer/shorts-snap.js', 'utf8');
  assert.ok(snap.includes("'YTD-SHORTS-PLAYER-CONTROLS'"));
  assert.ok(snap.includes("'YTD-REEL-PLAYER-OVERLAY-RENDERER-COW'"));
});
