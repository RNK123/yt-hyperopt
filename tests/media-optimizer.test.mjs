import test from 'node:test';
import assert from 'node:assert/strict';
import { installMediaOptimizer } from '../src/core/media-optimizer.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

function makeTrimHarness({ seeking = false, trackDocListeners = false } = {}) {
  const docListeners = new Map();
  let removed = 0;
  const video = {
    tagName: 'VIDEO',
    paused: false,
    ended: false,
    seeking,
    readyState: 4,
    duration: 600,
    currentTime: 250,
    getBoundingClientRect: () => ({ width: 640, height: 360 }),
  };
  class MockMediaSource {
    constructor() { this.readyState = 'open'; }
    addSourceBuffer() {
      return {
        updating: false,
        buffered: { length: 1, start: () => 0, end: () => 300 },
        remove: () => { removed += 1; },
      };
    }
  }
  const win = { MediaSource: MockMediaSource, WeakRef, setInterval: () => 1 };
  const doc = {
    querySelectorAll: (sel) => (sel === 'video' ? [video] : []),
    querySelector: () => null,
  };
  if (trackDocListeners) {
    doc.addEventListener = (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    };
  }
  const handle = installMediaOptimizer({
    win,
    doc,
    config: { ...DEFAULT_CONFIG, keepPastBufferSeconds: 60 },
    stats: createStats(),
    natives: { setInterval: win.setInterval },
  });
  const ms = new win.MediaSource();
  ms.addSourceBuffer('video/mp4');
  return { video, handle, docListeners, getRemoved: () => removed };
}

test('media-optimizer preserves AV1/VP9 in auto mode and trims old MSE buffer', () => {
  const removed = [];
  const mockSb = {
    updating: false,
    buffered: { length: 1, start: () => 0, end: () => 200 },
    remove: (s, e) => removed.push([s, e]),
  };

  class MockMediaSource {
    static isTypeSupported() { return true; }
    addSourceBuffer() { return mockSb; }
  }
  class MockHTMLMediaElement {
    canPlayType() { return 'probably'; }
  }

  const win = {
    MediaSource: MockMediaSource,
    HTMLMediaElement: MockHTMLMediaElement,
    WeakRef,
  };
  const doc = {
    querySelector: () => ({ paused: false, readyState: 4, currentTime: 180, duration: 300 }),
  };
  const stats = createStats();
  const natives = { setInterval: () => 1 };

  const handle = installMediaOptimizer({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats,
    natives,
  });

  // Auto mode on RX 9060 XT keeps AV1
  assert.equal(win.MediaSource.isTypeSupported('video/mp4; codecs="av01.0.08M.08"'), true);

  const ms = new win.MediaSource();
  ms.addSourceBuffer('video/mp4');
  handle.trimNow();

  assert.deepEqual(removed, [[0, 150]]);
  assert.equal(stats.mseTrimsPerformed, 1);
  assert.equal(stats.mseSecondsFreed, 150);
});

test('media-optimizer prewarms googlevideo origin on scrub/seek with 20s throttle without mutating video.preload', () => {
  const docListeners = new Map();
  const preconnected = [];
  const video = { tagName: 'VIDEO', preload: 'metadata' };
  const win = {
    setInterval: () => 1,
    performance: {
      getEntriesByType: () => [
        { name: 'https://rr1---sn-abc.googlevideo.com/videoplayback?id=1' },
      ],
    },
  };
  const doc = {
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    querySelectorAll: () => [],
  };
  const natives = { setInterval: win.setInterval };
  installMediaOptimizer({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives,
    onPreconnectOrigin: (origin) => preconnected.push(origin),
  });

  for (const fn of docListeners.get('pointerdown') || []) {
    fn({ target: { closest: (sel) => sel.includes('.ytp-progress-bar') } });
  }
  assert.deepEqual(preconnected, ['https://rr1---sn-abc.googlevideo.com']);

  // Second call within 20s is throttled and leaves video.preload untouched (avoids Firefox MSE startup reset)
  for (const fn of docListeners.get('seeking') || []) {
    fn({ target: video });
  }
  assert.deepEqual(preconnected, ['https://rr1---sn-abc.googlevideo.com']);
  assert.equal(video.preload, 'metadata');
});

test('media-optimizer skips trimPastBuffers while video.seeking is true', () => {
  const h = makeTrimHarness({ seeking: true });

  h.handle.trimNow();
  assert.equal(h.getRemoved(), 0);

  h.video.seeking = false;
  h.handle.trimNow();
  assert.equal(h.getRemoved(), 1);
});

test('media-optimizer pauses trimPastBuffers during fullscreenchange transition window', () => {
  const h = makeTrimHarness({ seeking: false, trackDocListeners: true });

  for (const fn of h.docListeners.get('fullscreenchange') || []) fn();
  h.handle.trimNow();
  assert.equal(h.getRemoved(), 0);
});
