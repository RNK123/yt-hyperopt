import test from 'node:test';
import assert from 'node:assert/strict';

import {
  wtBindAbortSignal,
  wtWaitFlightWithAbort,
  wtClosestAnchor,
  wtExtractPreviewWatchTarget,
  wtCreateHoverDwell,
} from '../src/core/watch-turbo/body-utils.js';
import { installMediaOptimizer } from '../src/core/media-optimizer.js';
import { installNetPipeline } from '../src/core/net-pipeline.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

test('wtBindAbortSignal and wtWaitFlightWithAbort handle pre-aborted AbortSignal immediately', async () => {
  const preAborted = new AbortController();
  preAborted.abort('cancelled-early');

  let called = 0;
  let listenerAdded = false;
  const trackedSignal = {
    aborted: true,
    reason: 'cancelled-early',
    addEventListener() {
      listenerAdded = true;
    },
    removeEventListener() {},
  };

  const detach = wtBindAbortSignal(trackedSignal, () => {
    called += 1;
  });
  assert.equal(called, 1, 'onAbort must fire immediately for pre-aborted signal');
  assert.equal(listenerAdded, false, 'must not register abort listener on pre-aborted signal');
  assert.doesNotThrow(() => detach());

  const innerAc = new AbortController();
  const neverResolves = new Promise(() => {});
  const result = await wtWaitFlightWithAbort(neverResolves, preAborted.signal, innerAc);
  assert.deepEqual(result, { aborted: true });
  assert.equal(innerAc.signal.aborted, true, 'downstream abortController must be aborted immediately');
});

test('installMediaOptimizer survives SecurityError from win.localStorage getter at boot and after codec probe', async () => {
  const win = {
    navigator: {
      userAgent: 'Mozilla/5.0 TestBrowser',
      mediaCapabilities: {
        decodingInfo: async ({ video }) => {
          if (video.contentType.includes('av01')) {
            return { supported: true, smooth: false, powerEfficient: false };
          }
          return { supported: true, smooth: true, powerEfficient: true };
        },
      },
    },
    addEventListener() {},
    removeEventListener() {},
  };
  Object.defineProperty(win, 'localStorage', {
    get() {
      const err = new Error('Access is denied for this document.');
      err.name = 'SecurityError';
      throw err;
    },
  });
  Object.defineProperty(win, 'sessionStorage', {
    get() {
      const err = new Error('Access is denied for this document.');
      err.name = 'SecurityError';
      throw err;
    },
  });

  const doc = {
    readyState: 'complete',
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll: () => [],
  };

  let unhandled = null;
  const onUnhandled = (err) => { unhandled = err; };
  process.on('unhandledRejection', onUnhandled);
  try {
    assert.doesNotThrow(() => {
      installMediaOptimizer({
        win,
        doc,
        config: { ...DEFAULT_CONFIG, enabled: true, codecPolicy: 'auto' },
        stats: createStats(),
        natives: { setTimeout, clearTimeout, setInterval, clearInterval },
      });
    });
    // Wait for Promise.all([probeCodec(av1), probeCodec(vp9)]).then(...) to settle
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unhandled, null, 'async codec probe must not cause unhandledRejection when localStorage throws');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('installNetPipeline allows concurrent requests through async downstream fetch wrapper without recursion', async () => {
  const nativeCalls = [];
  const nativeFetch = async (input) => {
    const url = typeof input === 'string' ? input : input?.url || '';
    nativeCalls.push(url);
    return new Response(JSON.stringify({ ok: url }), { status: 200 });
  };
  const win = { fetch: nativeFetch };
  installNetPipeline({ win, natives: { fetch: nativeFetch } }, {});

  const origFetch = win.fetch;
  const wrapperSeen = [];
  const gates = [];
  win.fetch = async function asyncThirdPartyWrapper(input, init) {
    const url = typeof input === 'string' ? input : input?.url || '';
    wrapperSeen.push(url);
    await new Promise((resolve) => gates.push(resolve));
    return origFetch.call(this, input, init);
  };

  const p1 = win.fetch('https://www.youtube.com/concurrent-a');
  const p2 = win.fetch('https://www.youtube.com/concurrent-b');

  // Both concurrent requests must have entered the async wrapper while p1 is still awaiting
  assert.deepEqual(wrapperSeen, [
    'https://www.youtube.com/concurrent-a',
    'https://www.youtube.com/concurrent-b',
  ]);
  assert.equal(gates.length, 2);

  gates[0]();
  gates[1]();

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(wrapperSeen.length, 2, 'async wrapper must not recurse on either request');
  assert.deepEqual(nativeCalls, [
    'https://www.youtube.com/concurrent-a',
    'https://www.youtube.com/concurrent-b',
  ]);
});

test('body-utils.js re-exports hover-dwell helpers cleanly', () => {
  assert.equal(typeof wtClosestAnchor, 'function');
  assert.equal(typeof wtExtractPreviewWatchTarget, 'function');
  assert.equal(typeof wtCreateHoverDwell, 'function');
});
