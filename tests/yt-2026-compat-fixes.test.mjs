import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { createWatchCommentsHelpers } from '../src/core/polymer-optimizer/watch-comments.js';
import { registerColdFeedPatches } from '../src/core/polymer-optimizer/cold-feed.js';
import { installDeferredWatchUi } from '../src/core/polymer-optimizer/watch-ui.js';
import { poWrapMethod } from '../src/core/polymer-optimizer.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

class MockCustomEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.composed = Boolean(init.composed);
    this.detail = init.detail;
  }
}

test('watch-comments synthetic yt-action includes returnValue: [], optionalAction: false, and 3-element args', () => {
  const winListeners = new Map();
  const rafQueue = [];
  const dispatched = [];
  const win = {
    CustomEvent: MockCustomEvent,
    requestAnimationFrame: (fn) => {
      rafQueue.push(fn);
      return rafQueue.length;
    },
    cancelAnimationFrame: () => {},
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
  };
  const doc = {
    querySelector: () => null,
    addEventListener: () => {},
  };
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true },
    stats: createStats(),
    natives: {
      requestAnimationFrame: win.requestAnimationFrame,
      cancelAnimationFrame: win.cancelAnimationFrame,
      setTimeout,
      clearTimeout,
    },
  };

  createWatchCommentsHelpers(ctx, { wrapMethod: poWrapMethod });

  const target = {
    isConnected: true,
    closest: (sel) => (sel.includes('ytd-comments') ? {} : null),
    dispatchEvent(ev) {
      // Simulate live YouTube YTD-APP onYtAction_ -> wx.handleAction -> NaI
      assert.ok(Array.isArray(ev.detail.returnValue), 'returnValue must be an array');
      ev.detail.returnValue.push('handled');
      dispatched.push(ev);
      return true;
    },
  };

  const items = Array.from({ length: 10 }, (_, i) => ({ commentThreadRenderer: { id: i } }));
  const initialCmd = { targetId: 'comments-section', continuationItems: items };
  const handlers = winListeners.get('yt-action') || [];
  assert.ok(handlers.length > 0, 'yt-action listener should be registered');

  for (const fn of handlers) {
    fn({
      target,
      detail: {
        actionName: 'yt-reload-continuation-items-command',
        optionalAction: false,
        args: [{ reloadContinuationItemsCommand: initialCmd }, target, {}],
        returnValue: [],
      },
    });
  }

  // Drain rAF queue to pump remaining sliced comments
  let guard = 0;
  while (rafQueue.length > 0 && guard++ < 20) {
    const fn = rafQueue.shift();
    fn();
  }

  assert.ok(dispatched.length >= 1, 'should dispatch at least one synthetic yt-append-continuation-items-action');
  for (const ev of dispatched) {
    assert.equal(ev.type, 'yt-action');
    assert.equal(ev.detail.actionName, 'yt-append-continuation-items-action');
    assert.equal(ev.detail.optionalAction, false);
    assert.equal(ev.detail.args.length, 3);
    assert.equal(ev.detail.args[1], target);
    assert.deepEqual(ev.detail.args[2], {});
    assert.deepEqual(ev.detail.returnValue, ['handled']);
  }
});

test('cold-feed fallback synthetic yt-action includes returnValue: [], optionalAction: false, and 3-element args', () => {
  const rafQueue = [];
  const dispatched = [];
  const win = {
    CustomEvent: MockCustomEvent,
    location: { pathname: '/' },
    scrollY: 100,
    requestAnimationFrame: (fn) => {
      rafQueue.push(fn);
      return rafQueue.length;
    },
    cancelAnimationFrame: () => {},
    addEventListener: () => {},
  };
  const doc = {
    querySelector: () => null,
    addEventListener: () => {},
    documentElement: { setAttribute: () => {}, removeAttribute: () => {} },
  };
  const ctx = {
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, instantHomePaint: true },
    stats: createStats(),
    natives: {
      requestAnimationFrame: win.requestAnimationFrame,
      cancelAnimationFrame: win.cancelAnimationFrame,
      setTimeout,
      clearTimeout,
    },
  };

  let applyRichGrid = null;
  registerColdFeedPatches(
    ctx,
    (tag, fn) => {
      if (tag === 'ytd-rich-grid-renderer') applyRichGrid = fn;
    },
    poWrapMethod
  );
  assert.ok(typeof applyRichGrid === 'function', 'ytd-rich-grid-renderer patch should be registered');
  const proto = {
    dataChanged() {
      return this.data;
    },
    handleAppendContinuationItemsAction() {
      throw new Error('force fallback to yt-action dispatch');
    },
  };
  applyRichGrid(proto);

  const host = {
    isConnected: true,
    tagName: 'YTD-RICH-GRID-RENDERER',
    closest: () => null,
    dispatchEvent(ev) {
      assert.ok(Array.isArray(ev.detail.returnValue), 'returnValue must be an array');
      ev.detail.returnValue.push('handled');
      dispatched.push(ev);
      return true;
    },
  };
  const inst = Object.create(proto);
  inst.hostElement = host;

  const items = Array.from({ length: 16 }, (_, i) => ({ richItemRenderer: { id: i } }));
  inst.data = { targetId: 'home-feed', contents: items };
  inst.dataChanged();

  let guard = 0;
  while (rafQueue.length > 0 && guard++ < 20) {
    const fn = rafQueue.shift();
    fn();
  }

  assert.ok(dispatched.length >= 1, 'should dispatch fallback synthetic yt-action');
  for (const ev of dispatched) {
    assert.equal(ev.type, 'yt-action');
    assert.equal(ev.detail.actionName, 'yt-append-continuation-items-action');
    assert.equal(ev.detail.optionalAction, false);
    assert.equal(ev.detail.args.length, 3);
    assert.equal(ev.detail.args[1], host);
    assert.deepEqual(ev.detail.args[2], {});
    assert.deepEqual(ev.detail.returnValue, ['handled']);
  }
});

test('watch-ui replayPendingActivePanelItems ensures detail.returnValue is an array', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/core/polymer-optimizer/watch-panels.js'), 'utf8');
  assert.ok(
    src.includes('Array.isArray(entry.detail?.returnValue)'),
    'watch-panels.js must guard replayed yt-action detail.returnValue as an array'
  );
  assert.ok(typeof installDeferredWatchUi === 'function');
});

test('title-antitranslate selectors include 2026 camelCase lockup title and ytd-reel-video-renderer-cow', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/core/title-antitranslate.js'), 'utf8');
  assert.ok(
    src.includes("'a.ytLockupMetadataViewModelTitle[href]'"),
    'TAT_FEED_CARD_SELECTOR must include 2026 camelCase a.ytLockupMetadataViewModelTitle[href]'
  );
  assert.ok(
    src.includes(':is(ytd-reel-video-renderer, ytd-reel-video-renderer-cow)[is-active]'),
    'TAT_SHORTS_TITLE_SELECTOR must match ytd-reel-video-renderer-cow[is-active]'
  );
});

test('live-chat.js DEFAULT_MAX_MESSAGES matches config.js maxLiveChatMessages (80)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'extension/live-chat.js'), 'utf8');
  const m = src.match(/const\s+DEFAULT_MAX_MESSAGES\s*=\s*(\d+)\s*;/);
  assert.ok(m, 'DEFAULT_MAX_MESSAGES constant should be defined in extension/live-chat.js');
  assert.equal(Number(m[1]), DEFAULT_CONFIG.maxLiveChatMessages);
  assert.equal(Number(m[1]), 80);
});
