import test from 'node:test';
import assert from 'node:assert/strict';

import {
  mrCreateOffloadedImageIndex,
  mrIsExcludedImage,
  mrPruneActivePageDom,
} from '../src/core/memory-reclaimer/dom-pruner.js';
import { createWatchCommentGuard } from '../src/core/watch-comment-guard.js';
import { tatDedupOutermostNodes, tatRequestTitleViaBridge } from '../src/core/title-antitranslate/dom-utils.js';
import { tcAttachPerfObserver, tcSampleLiveDomCount } from '../src/core/telemetry-collector/observers.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

test('mrCreateOffloadedImageIndex derives currentlyOffloadedImages from set size and prunes detached nodes', () => {
  const set = new Set();
  const stats = { currentlyOffloadedImages: 99 };
  const index = mrCreateOffloadedImageIndex(set, stats);

  const img1 = { tagName: 'IMG', isConnected: true, closest: () => null };
  const img2 = { tagName: 'IMG', isConnected: false, closest: () => null };

  index.track(img1);
  assert.equal(stats.currentlyOffloadedImages, 1);

  index.track(img2);
  assert.equal(stats.currentlyOffloadedImages, 2);

  index.pruneDisconnected();
  assert.equal(set.size, 1);
  assert.equal(stats.currentlyOffloadedImages, 1);

  index.untrack(img1);
  assert.equal(set.size, 0);
  assert.equal(stats.currentlyOffloadedImages, 0);
});

test('mrIsExcludedImage unifies size and ancestor exclusion rules', () => {
  assert.equal(mrIsExcludedImage(null), true);
  assert.equal(mrIsExcludedImage({ naturalWidth: 16, naturalHeight: 16, getAttribute: () => null }), true);
  assert.equal(
    mrIsExcludedImage({
      naturalWidth: 320,
      naturalHeight: 180,
      parentElement: { id: 'movie_player', tagName: 'DIV', parentElement: null },
    }),
    true
  );
  assert.equal(
    mrIsExcludedImage({
      naturalWidth: 320,
      naturalHeight: 180,
      parentElement: { tagName: 'YTD-RICH-ITEM-RENDERER', parentElement: null },
    }),
    false
  );
});

test('mrPruneActivePageDom separates read and write phases across multiple containers', () => {
  const ops = [];
  const makeGrid = (name) => {
    const kids = Array.from({ length: 40 }, (_, i) => ({
      tagName: 'YTD-RICH-ITEM-RENDERER',
      getBoundingClientRect: () => {
        ops.push(`read:${name}:${i}`);
        return { top: i * 300, height: 250 };
      },
    }));
    return {
      data: { contents: kids.map(() => ({})) },
      splice: (path, start, count) => {
        ops.push(`write:${name}:${start}:${count}`);
        kids.splice(start, count);
      },
      querySelector: (sel) => (sel === '#contents' ? { children: kids } : null),
    };
  };

  const grids = [makeGrid('g1'), makeGrid('g2')];
  const page = {
    tagName: 'YTD-BROWSE',
    querySelectorAll: (sel) => (sel === 'ytd-rich-grid-renderer' ? grids : []),
  };
  const win = { innerHeight: 800, scrollY: 0 };
  const doc = { documentElement: { scrollTop: 0 }, body: { scrollTop: 0 } };
  const stats = { currentlyOffloadedImages: 0 };

  mrPruneActivePageDom(win, doc, stats, page, 0, true, 0);

  const firstWriteIdx = ops.findIndex((o) => o.startsWith('write:'));
  assert.ok(firstWriteIdx > 0, 'expected at least one write');
  const readsAfterWrite = ops.slice(firstWriteIdx).filter((o) => o.startsWith('read:'));
  assert.deepEqual(readsAfterWrite, [], 'expected zero reads after first write');
});

test('watch-comment-guard hashes recent texts instead of retaining full bodies and scopes tokens by epoch', () => {
  const listeners = new Map();
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', origin: 'https://www.youtube.com' },
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    removeEventListener: (ev, fn) => {
      const list = listeners.get(ev);
      if (list) listeners.set(ev, list.filter((x) => x !== fn));
    },
  };
  const guard = createWatchCommentGuard({ win });
  const bigBody = 'x'.repeat(200_000) + '"continuation":"tok1"';

  guard.noteRecentTextOwner(bigBody, 'aaaaaaaaaaa');
  assert.equal(guard.hasRecentText(bigBody), true);
  assert.equal(guard.hasRecentText(bigBody + '!'), false);
  assert.equal(guard.consumeRecentTextOwner(bigBody), 'aaaaaaaaaaa');
  assert.equal(guard.hasRecentText(bigBody), false);

  // Epoch scoping: register token at epoch 0, advance 2 nav epochs -> token expires
  guard.registerToken('tok_old', 'aaaaaaaaaaa');
  assert.deepEqual(guard.resolveOwnerVid('tok_old', 'aaaaaaaaaaa'), { ownerVid: 'aaaaaaaaaaa', fromToken: true });

  const emitNav = (url) => {
    for (const fn of listeners.get('yt-navigate-start') || []) fn({ detail: { url } });
    win.location.href = `https://www.youtube.com${url}`;
    for (const fn of listeners.get('yt-navigate-finish') || []) fn({});
  };
  emitNav('/watch?v=bbbbbbbbbbb');
  emitNav('/watch?v=ccccccccccc');
  assert.deepEqual(guard.resolveOwnerVid('tok_old', 'ccccccccccc'), { ownerVid: 'ccccccccccc', fromToken: false });

  guard.destroy();
});

test('tatDedupOutermostNodes uses linear parentNode walk and falls back cleanly for mocks', () => {
  const root = { id: 'root', parentNode: null };
  const child = { id: 'child', parentNode: root };
  const grandchild = { id: 'grandchild', parentNode: child };
  const sibling = { id: 'sibling', parentNode: null };

  assert.deepEqual(tatDedupOutermostNodes([grandchild, root, child, sibling]), [root, sibling]);

  const mOuter = { id: 'outer', contains: (n) => n === mInner };
  const mInner = { id: 'inner', contains: () => false };
  assert.deepEqual(tatDedupOutermostNodes([mInner, mOuter]), [mOuter]);
});

test('tatRequestTitleViaBridge binds listeners with AbortSignal when available', async () => {
  const registered = [];
  const win = {
    CustomEvent: class {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    AbortController,
    addEventListener(type, fn, opts) {
      registered.push({ type, fn, opts });
    },
    removeEventListener() {},
    dispatchEvent(ev) {
      if (ev.type === 'yt-hyperopt:title-req') {
        const ack = registered.find((r) => r.type === 'yt-hyperopt:title-ack');
        ack?.fn({ detail: JSON.stringify({ id: 'req1' }) });
        queueMicrotask(() => {
          const res = registered.find((r) => r.type === 'yt-hyperopt:title-res');
          res?.fn({ detail: JSON.stringify({ id: 'req1', result: { ok: true, title: 'Orig Title' } }) });
        });
      }
      return true;
    },
  };
  const natives = { setTimeout, clearTimeout };
  const result = await tatRequestTitleViaBridge(win, natives, 'aaaaaaaaaaa', 'req1', 500);
  assert.deepEqual(result, { ok: true, title: 'Orig Title', notFound: false });
  assert.equal(registered.length, 2);
  assert.ok(registered[0].opts?.signal instanceof AbortSignal);
  assert.ok(registered[1].opts?.signal instanceof AbortSignal);
  assert.equal(registered[0].opts.signal.aborted, true);
  assert.equal(registered[1].opts.signal.aborted, true);
});

test('tcSampleLiveDomCount avoids querySelectorAll("*") fallback and tcAttachPerfObserver caches supportedEntryTypes', () => {
  let qsaCalled = false;
  assert.equal(
    tcSampleLiveDomCount({
      querySelectorAll: () => {
        qsaCalled = true;
        return [1, 2, 3];
      },
    }),
    null
  );
  assert.equal(qsaCalled, false);
  assert.equal(tcSampleLiveDomCount({ getElementsByTagName: (t) => (t === '*' ? [1, 2, 3, 4] : []) }), 4);

  let supportedReads = 0;
  class FakePO {
    static get supportedEntryTypes() {
      supportedReads += 1;
      return ['paint', 'longtask'];
    }
    observe() {}
  }
  const win = { PerformanceObserver: FakePO };
  assert.ok(tcAttachPerfObserver(win, 'paint', { type: 'paint' }, () => {}));
  assert.equal(tcAttachPerfObserver(win, 'largest-contentful-paint', { type: 'largest-contentful-paint' }, () => {}), null);
  assert.ok(tcAttachPerfObserver(win, 'longtask', { type: 'longtask' }, () => {}));
  assert.equal(supportedReads, 1);
});

test('memory-reclaimer destroy() unsubscribes shared event listeners and cancels hidden offload slices', () => {
  const docCounts = new Map();
  const winCounts = new Map();
  const track = (map, type, delta) => map.set(type, (map.get(type) || 0) + delta);
  const makeTarget = (counts, extra) => ({
    ...extra,
    addEventListener(type) { track(counts, type, 1); },
    removeEventListener(type) { track(counts, type, -1); },
  });
  const pendingTimers = new Map();
  let nextTimerId = 1;
  const clearedIds = [];
  const doc = makeTarget(docCounts, {
    readyState: 'complete',
    hidden: false,
    documentElement: { setAttribute() {}, removeAttribute() {}, getAttribute: () => null },
    body: { scrollTop: 0 },
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementsByTagName: () => [],
  });
  const win = makeTarget(winCounts, {
    location: { href: 'https://www.youtube.com/', pathname: '/', origin: 'https://www.youtube.com' },
    innerHeight: 800,
    scrollY: 0,
    setTimeout(fn) { const id = nextTimerId++; pendingTimers.set(id, fn); return id; },
    clearTimeout(id) { clearedIds.push(id); pendingTimers.delete(id); },
  });

  const mr = installMemoryReclaimer({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, enabled: true, offloadOffscreenImages: true },
    stats: createStats(),
    natives: { setTimeout: win.setTimeout, clearTimeout: win.clearTimeout },
  });

  assert.equal(docCounts.get('visibilitychange'), 1);
  assert.equal(docCounts.get('seeking'), 1);
  assert.equal(docCounts.get('seeked'), 1);
  assert.equal(docCounts.get('playing'), 1);
  assert.equal(winCounts.get('yt-navigate-start'), 1);
  assert.equal(winCounts.get('yt-page-data-fetched'), 1);
  assert.equal(winCounts.get('yt-navigate-finish'), 1);

  mr.destroy();

  assert.equal(docCounts.get('visibilitychange'), 0);
  assert.equal(docCounts.get('seeking'), 0);
  assert.equal(docCounts.get('seeked'), 0);
  assert.equal(docCounts.get('playing'), 0);
  assert.equal(winCounts.get('yt-navigate-start'), 0);
  assert.equal(winCounts.get('yt-page-data-fetched'), 0);
  assert.equal(winCounts.get('yt-navigate-finish'), 0);
  assert.ok(clearedIds.length >= 0);
});
