import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { getPrimaryPlayer, findPlayingVideo } from '../src/core/dom-helpers/deferred-utils.js';
import { installTimerScheduler } from '../src/core/timer-scheduler.js';
import { installSpaHeapGuard } from '../src/core/spa-heap-guard.js';

const ROOT = path.resolve(import.meta.dirname, '..');

function makeNativeSpy() {
  const calls = { setTimeout: [], clearTimeout: [], setInterval: [], clearInterval: [] };
  let next = 1;
  return {
    calls,
    natives: {
      setTimeout: (fn, ms) => { calls.setTimeout.push({ id: next, ms, fn }); return next++; },
      clearTimeout: (id) => { calls.clearTimeout.push(id); },
      setInterval: (fn, ms) => { calls.setInterval.push({ id: next, ms, fn }); return next++; },
      clearInterval: (id) => { calls.clearInterval.push(id); },
    },
  };
}

test('getPrimaryPlayer caches { doc, href, el } and invalidates on disconnect/Shorts', () => {
  const el = { id: 'movie_player', isConnected: true };
  let byId = 0;
  let qs = 0;
  const doc = {
    location: { href: 'https://www.youtube.com/watch?v=abc' },
    getElementById: (id) => { byId++; return id === 'movie_player' ? el : null; },
    querySelector: () => { qs++; return null; },
    querySelectorAll: () => [],
  };
  const href = doc.location.href;

  assert.equal(getPrimaryPlayer(doc, href), el);
  assert.equal(byId, 1);
  assert.equal(getPrimaryPlayer(doc, href), el);
  assert.equal(byId, 1, 'cache hit avoids getElementById/querySelector');

  el.isConnected = false;
  assert.equal(getPrimaryPlayer(doc, href), el);
  assert.equal(byId, 2, 'disconnected element invalidates cache');

  el.isConnected = true;
  assert.equal(getPrimaryPlayer(doc, href), el);
  assert.equal(byId, 2, 'reconnected cached element stays cached');

  const shortsEl = { id: 'shorts-player', isConnected: true };
  doc.querySelector = (s) => { qs++; return s === '#shorts-player' ? shortsEl : null; };
  assert.equal(getPrimaryPlayer(doc, 'https://www.youtube.com/shorts/xyz'), shortsEl);
  assert.ok(qs >= 1, 'shorts href re-runs selector lookup');
});

test('findPlayingVideo caches active video and invalidates on pause/disconnect', () => {
  const video = { paused: false, ended: false, readyState: 4, videoWidth: 640, isConnected: true };
  let qsCount = 0;
  const container = { querySelector: () => { qsCount++; return video; } };
  const doc = {
    location: { href: 'https://www.youtube.com/watch?v=abc' },
    getElementById: (id) => (id === 'movie_player' ? container : null),
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  assert.equal(findPlayingVideo(doc), video);
  assert.equal(qsCount, 1);
  assert.equal(findPlayingVideo(doc), video);
  assert.equal(qsCount, 1, 'playing video is cached');

  video.paused = true;
  assert.equal(findPlayingVideo(doc), null);
  assert.ok(qsCount >= 2, 'paused video invalidates cache');

  video.paused = false;
  const prevQs = qsCount;
  assert.equal(findPlayingVideo(doc), video);
  assert.equal(qsCount, prevQs + 1);

  video.isConnected = false;
  findPlayingVideo(doc);
  assert.equal(qsCount, prevQs + 2, 'disconnected video invalidates cache');
});

test('installTimerScheduler returns dispose(), clears coldGraceTimer, unbinds visibilitychange, and skips empty ticker', () => {
  const { calls, natives } = makeNativeSpy();
  const docListeners = [];
  const win = {
    setTimeout: natives.setTimeout,
    clearTimeout: natives.clearTimeout,
    setInterval: natives.setInterval,
    clearInterval: natives.clearInterval,
    performance: { now: () => 0 },
  };
  const doc = {
    readyState: 'loading',
    hidden: true,
    addEventListener: (type, fn) => { docListeners.push({ type, fn }); },
    removeEventListener: (type, fn) => {
      const idx = docListeners.findIndex((l) => l.type === type && l.fn === fn);
      if (idx !== -1) docListeners.splice(idx, 1);
    },
  };
  const sched = installTimerScheduler({
    win,
    doc,
    config: { enabled: true, throttleBackgroundTimers: true, timerBucketMinMs: 250 },
    stats: { backgroundTimersThrottled: 0, bucketedIntervalsActive: 0 },
    natives,
  });

  assert.equal(typeof sched.updateConfig, 'function');
  assert.equal(typeof sched.dispose, 'function');
  assert.equal(calls.setTimeout.length, 1, 'coldGraceTimer scheduled when initially hidden');
  assert.equal(docListeners.filter((l) => l.type === 'visibilitychange').length, 1);

  sched.updateConfig();
  assert.equal(calls.setInterval.length, 0, 'no master ticker created when bucketedCount === 0');

  sched.dispose();
  assert.ok(calls.clearTimeout.includes(calls.setTimeout[0].id), 'dispose clears coldGraceTimer');
  assert.equal(docListeners.length, 0, 'dispose unbinds visibilitychange');
});

test('spa-heap-guard skips scheduleDomSample on click when spaNavCount < 2 and no heap warning', () => {
  let idleCalls = 0;
  let clickHandler = null;
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/', assign: () => {} },
    performance: { memory: { usedJSHeapSize: 50 * 1048576 } },
    addEventListener: () => {},
    requestIdleCallback: () => { idleCalls += 1; return 1; },
    cancelIdleCallback: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    addEventListener: (t, fn) => { if (t === 'click') clickHandler = fn; },
    getElementsByTagName: () => ({ length: 100 }),
  };
  installSpaHeapGuard({
    win,
    doc,
    config: { enabled: true, smartSpaHeapReset: true, jsHeapResetMB: 800, domNodeResetThreshold: 50000, spaNavResetThreshold: 12 },
    stats: { spaNavCount: 1, hardResetsTriggered: 0 },
    natives: {},
  });

  const anchor = { href: 'https://www.youtube.com/watch?v=1' };
  clickHandler({
    defaultPrevented: false,
    button: 0,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    target: { closest: () => anchor },
    preventDefault: () => {},
  });
  assert.equal(idleCalls, 0, 'click path skips scheduleDomSample when spaNavCount < 2 and no heap warning');
});

test('owned optimizations preserve invariants (bridge, background, live-chat, media, sponsorblock, popup)', () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

  const bridge = read('extension/bridge.js');
  assert.match(bridge, /latest \|\| \(fallback !== null \? sanitizeConfigSubset\(fallback\) : null\) \|\| \{\}/);

  const bg = read('extension/background.js');
  assert.match(bg, /let dirty = false;/);
  assert.match(bg, /if \(!dirty \|\| !ext\?\.storage\?\.session\?\.set\) return;/);

  const chat = read('extension/live-chat.js');
  assert.match(chat, /pruneRafId = requestAnimationFrame\(/);
  assert.match(chat, /if \(!m \|\| \(m\.target && m\.target !== chatItems\)\) continue;/);

  const media = read('src/core/media-optimizer.js');
  assert.match(media, /function getCachedPlayingVideo\(/);
  assert.match(media, /hasTrimmableBufferCandidate\(safeBackMargin, 10\)/);
  assert.match(media, /\(currentTime - lastTrimCurrentTime\) \+ lastMaxFreedSec < minFreedSec/);

  const sb = read('src/core/sponsorblock.js');
  assert.equal((sb.match(/attempt < 2 \? 250 : attempt < 5 \? 500 : 1000/g) || []).length, 2);
  assert.equal((sb.match(/attachedVideo && attachedVideo\.isConnected !== false \? attachedVideo/g) || []).length, 2);

  const popup = read('src/popup/lifecycle.js');
  assert.match(popup, /cachedStoredConfig = nextCfg;\s*if \(pendingConfigWrites > 0\) return;/);
  assert.match(popup, /consecutiveNullPolls >= 3/);
  assert.match(popup, /window\.removeEventListener\('pagehide', cleanupLifecycle\)/);
  assert.match(popup, /lastRenderedText\?\.clear\?\.\(\)/);
  assert.match(popup, /if \(reloadTimer !== null\)/);
});
