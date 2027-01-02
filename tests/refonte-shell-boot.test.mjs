import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { plaAppendPreloadLink } from '../src/core/page-load-accelerator/cold-preload.js';
import { installYtcfgPatcher } from '../src/core/ytcfg-patcher.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const CONTENT_CSS = fs.readFileSync(path.join(ROOT, 'extension/content.css'), 'utf8');
const LIVE_CHAT_CSS = fs.readFileSync(path.join(ROOT, 'extension/live-chat.css'), 'utf8');

test('CSS: zero :has(), zero duplicate live-chat content-visibility, transform guide, intrinsic-block-size', () => {
  assert.equal(/:has\s*\(/.test(CONTENT_CSS), false, 'content.css must contain zero :has() selectors');
  assert.equal(/:has\s*\(/.test(LIVE_CHAT_CSS), false, 'live-chat.css must contain zero :has() selectors');
  assert.equal(/\[class\*=/.test(CONTENT_CSS), false, 'content.css must not use substring [class*=] selectors');
  assert.equal(CONTENT_CSS.includes('contain-intrinsic-block-size: auto 40px;'), false, 'duplicate live-chat content-visibility block removed from content.css');
  assert.match(LIVE_CHAT_CSS, /yt-live-chat-item-list-renderer\s*\{\s*contain:\s*layout style;/);
  assert.match(CONTENT_CSS, /data-ytho-scrolled[\s\S]*?contain-intrinsic-block-size:\s*auto\s+400px/);
  assert.match(LIVE_CHAT_CSS, /content-visibility:\s*hidden\s*!important;[\s\S]*?contain-intrinsic-block-size:\s*auto\s+400px/);
  assert.equal(CONTENT_CSS.includes('clip-path:'), false, '#guide-content must use transform instead of clip-path');
  assert.match(CONTENT_CSS, /html\[data-ytho-enabled="1"\]\[data-ytho-watch-skeleton="1"\] #watch-page-skeleton/);
  assert.match(CONTENT_CSS, /html\[data-ytho-enabled="1"\]\[data-ytho-watch-skeleton="2"\] #player\.skeleton:not\(\[hidden\]\) #player-api:empty/);
});

test('page-load-accelerator: drives data-ytho-watch-skeleton for cold /watch', () => {
  const attrs = new Map();
  let moCb = null;
  let playerEl = null;
  let skelEl = { id: 'watch-page-skeleton' };
  const doc = {
    readyState: 'loading',
    documentElement: {
      setAttribute: (k, v) => attrs.set(k, v),
      removeAttribute: (k) => attrs.delete(k),
      getAttribute: (k) => attrs.get(k) ?? null,
    },
    head: { appendChild() {} },
    body: {},
    createElement: () => ({ rel: '', href: '', setAttribute() {}, addEventListener() {} }),
    getElementById: (id) => (id === 'watch-page-skeleton' ? skelEl : id === 'player' ? playerEl : null),
    addEventListener() {},
  };
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/watch?v=abc', pathname: '/watch' },
    addEventListener() {},
    MutationObserver: class {
      constructor(cb) { moCb = cb; }
      observe() {}
      disconnect() {}
    },
  };

  installPageLoadAccelerator({ win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives: { setTimeout: () => 1, clearTimeout() {} } });
  assert.equal(attrs.get('data-ytho-watch-skeleton'), '1');

  playerEl = {
    classList: { contains: (c) => c === 'skeleton' },
    hasAttribute: () => false,
    querySelector: () => null,
  };
  moCb();
  assert.equal(attrs.get('data-ytho-watch-skeleton'), '2');

  playerEl.querySelector = (s) => (s === '#player-placeholder' ? {} : null);
  moCb();
  assert.equal(attrs.has('data-ytho-watch-skeleton'), false);

  playerEl = null;
  skelEl = null;
  moCb();
  assert.equal(attrs.has('data-ytho-watch-skeleton'), false);
});

test('ytcfg-patcher: defers EXPERIMENT_FLAGS walk on cold non-media boot until DOMContentLoaded', () => {
  const docListeners = new Map();
  const flags = {};
  const win = {
    location: { pathname: '/' },
    ytcfg: { data_: { EXPERIMENT_FLAGS: flags }, d() { return this.data_; } },
    addEventListener() {},
    removeEventListener() {},
  };
  const doc = {
    readyState: 'loading',
    addEventListener: (t, fn) => {
      const list = docListeners.get(t) || [];
      list.push(fn);
      docListeners.set(t, list);
    },
    removeEventListener() {},
  };
  const stats = createStats();
  installYtcfgPatcher({ win, doc, config: { ...DEFAULT_CONFIG }, stats });
  assert.equal(Object.keys(flags).length, 0, 'must not walk EXPERIMENT_FLAGS on cold Home boot');
  for (const fn of docListeners.get('DOMContentLoaded') || []) fn();
  assert.ok(Object.keys(flags).length > 0, 'must apply EXPERIMENT_FLAGS after DOMContentLoaded');
});

test('cold-preload: shares window nav cleanup listeners across multiple preload links', () => {
  const added = [];
  const win = {
    setTimeout: () => 1,
    clearTimeout() {},
    addEventListener: (ev, fn) => added.push({ ev, fn }),
    removeEventListener() {},
  };
  const head = { appendChild() {}, removeChild() {} };
  const doc = {
    defaultView: win,
    createElement: () => ({ rel: '', as: '', href: '', addEventListener() {}, removeEventListener() {}, remove() {} }),
  };
  for (let i = 0; i < 5; i++) {
    plaAppendPreloadLink(doc, head, 'image', `https://i.ytimg.com/vi/abc${i}/hqdefault.jpg`, false);
  }
  assert.equal(added.length, 3, 'should attach only 3 shared window listeners regardless of preload count');
});

test('page-load-accelerator: watchSkeletonObs switches from documentElement to body and clears on yt-navigate-finish', () => {
  const attrs = new Map();
  const winListeners = new Map();
  let moCb = null;
  const observedTargets = [];
  let disconnectCount = 0;
  let playerEl = null;
  let skelEl = { id: 'watch-page-skeleton' };
  const bodyEl = { id: 'body' };
  const docEl = {
    id: 'html',
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: (k) => attrs.delete(k),
    getAttribute: (k) => attrs.get(k) ?? null,
  };
  const doc = {
    readyState: 'loading',
    documentElement: docEl,
    head: { appendChild() {} },
    body: null,
    createElement: () => ({ rel: '', href: '', setAttribute() {}, addEventListener() {} }),
    getElementById: (id) => (id === 'watch-page-skeleton' ? skelEl : id === 'player' ? playerEl : null),
    addEventListener() {},
  };
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/watch?v=abc', pathname: '/watch' },
    addEventListener: (ev, fn) => {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    },
    removeEventListener() {},
    MutationObserver: class {
      constructor(cb) { moCb = cb; }
      observe(target) { observedTargets.push(target); }
      disconnect() { disconnectCount += 1; }
    },
  };

  installPageLoadAccelerator({ win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives: { setTimeout: () => 1, clearTimeout() {} } });
  assert.equal(observedTargets[0], docEl, 'must initially observe documentElement when body is null');

  doc.body = bodyEl;
  playerEl = {
    classList: { contains: (c) => c === 'skeleton' },
    hasAttribute: () => false,
    querySelector: () => null,
  };
  moCb();
  assert.equal(observedTargets[1], bodyEl, 'must switch observer to doc.body once body appears');
  assert.equal(attrs.get('data-ytho-watch-skeleton'), '2');

  const beforeNavDisconnects = disconnectCount;
  for (const fn of winListeners.get('yt-navigate-finish') || []) fn();
  assert.equal(attrs.has('data-ytho-watch-skeleton'), false, 'must clear data-ytho-watch-skeleton on yt-navigate-finish');
  assert.ok(disconnectCount > beforeNavDisconnects, 'must disconnect watchSkeletonObs on yt-navigate-finish');
});
