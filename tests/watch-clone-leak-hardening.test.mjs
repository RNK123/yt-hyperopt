import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStreamScanner } from '../src/core/watch-turbo/stream-scanner.js';
import { tapResponseClone } from '../src/core/watch-turbo/body-utils.js';

const enc = new TextEncoder();

function makeWin() {
  return {
    location: { href: 'https://www.youtube.com/watch?v=abc', search: '' },
    setTimeout,
    clearTimeout,
  };
}

test('clone-hardening: tapGetWatchClone never-resolving read triggers cancel after idle timeout', async () => {
  const preconnects = [];
  const win = makeWin();
  const scannerApi = createStreamScanner(
    { win, config: { ...DEFAULT_CONFIG }, onPreconnectOrigin: (o) => preconnects.push(o) },
    { wGen: 1, getPend: () => null }
  );
  let cancelled = false;
  const mockRes = {
    clone() {
      return {
        body: {
          getReader() {
            return {
              read() { return new Promise(() => {}); },
              cancel() { cancelled = true; return Promise.resolve(); },
            };
          },
        },
      };
    },
  };
  scannerApi.tapClone(mockRes);
  const start = Date.now();
  // wait until cancel
  while (!cancelled && Date.now() - start < 4000) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const elapsed = Date.now() - start;
  assert.equal(cancelled, true, 'reader.cancel() must be called');
  assert.ok(elapsed <= 3500, `cancel should happen within ~2.5-3.5s (was ${elapsed}ms)`);
  assert.ok(elapsed >= 2000, `should wait idle timeout ~2.5s (was ${elapsed}ms)`);
});

test('clone-hardening: reqSignal abort during blocked read cancels immediately', async () => {
  const preconnects = [];
  const win = makeWin();
  const scannerApi = createStreamScanner(
    { win, config: { ...DEFAULT_CONFIG }, onPreconnectOrigin: (o) => preconnects.push(o) },
    { wGen: 1, getPend: () => null }
  );
  let cancelled = false;
  let readStarted = false;
  const ac = new AbortController();
  const mockRes = {
    clone() {
      return {
        body: {
          getReader() {
            return {
              read() { readStarted = true; return new Promise(() => {}); },
              cancel() { cancelled = true; return Promise.resolve(); },
            };
          },
        },
      };
    },
  };
  scannerApi.tapClone(mockRes, ac.signal);
  // wait for read to start
  while (!readStarted) await new Promise((r) => setTimeout(r, 5));
  ac.abort();
  // immediate
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(cancelled, true, 'abort must cancel reader immediately');
});

test('clone-hardening: normal success still extracts origins', async () => {
  const preconnects = [];
  const win = makeWin();
  const scannerApi = createStreamScanner(
    { win, config: { ...DEFAULT_CONFIG }, onPreconnectOrigin: (o) => preconnects.push(o) },
    { wGen: 1, getPend: () => null }
  );
  const payload = enc.encode('{"url":"https://rr7---sn-notd.googlevideo.com/videoplayback"}');
  const mockRes = {
    clone() {
      let readDone = false;
      return {
        body: {
          getReader() {
            return {
              async read() {
                if (readDone) return { value: undefined, done: true };
                readDone = true;
                return { value: payload, done: false };
              },
              cancel() { return Promise.resolve(); },
            };
          },
        },
      };
    },
  };
  scannerApi.tapClone(mockRes);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(preconnects, ['https://rr7---sn-notd.googlevideo.com']);
});

test('clone-hardening: tapResponseClone does not leave clone open on abort', async () => {
  const preconnects = [];
  const win = makeWin();
  const scannerApi = createStreamScanner(
    { win, config: { ...DEFAULT_CONFIG }, onPreconnectOrigin: (o) => preconnects.push(o) },
    { wGen: 1, getPend: () => null }
  );
  const ac = new AbortController();
  ac.abort();
  let cancelled = false;
  const mockRes = {
    status: 200,
    clone() {
      return {
        body: {
          getReader() {
            return {
              read() { return new Promise(() => {}); },
              cancel() { cancelled = true; return Promise.resolve(); },
            };
          },
        },
      };
    },
  };
  const promise = Promise.resolve(mockRes);
  const out = tapResponseClone({ onPreconnectOrigin: (o) => preconnects.push(o) }, scannerApi, promise, ac.signal, true);
  const res = await out;
  assert.equal(res, mockRes);
  // aborted before tap, so no clone/read should happen; cancel not required but no hang
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(preconnects.length, 0);
});

test('clone-hardening: tapResponseClone normal path cancels clone after scan', async () => {
  const preconnects = [];
  const win = makeWin();
  const scannerApi = createStreamScanner(
    { win, config: { ...DEFAULT_CONFIG }, onPreconnectOrigin: (o) => preconnects.push(o) },
    { wGen: 1, getPend: () => null }
  );
  let cancelled = false;
  const payload = enc.encode('{"url":"https://rr9---sn-x.googlevideo.com/v"}');
  const mockRes = {
    status: 200,
    clone() {
      let readDone = false;
      return {
        body: {
          getReader() {
            return {
              async read() {
                if (readDone) return { value: undefined, done: true };
                readDone = true;
                return { value: payload, done: false };
              },
              cancel() { cancelled = true; return Promise.resolve(); },
            };
          },
        },
      };
    },
  };
  const promise = Promise.resolve(mockRes);
  const out = tapResponseClone({ onPreconnectOrigin: (o) => preconnects.push(o) }, scannerApi, promise, null, true);
  const res = await out;
  assert.equal(res, mockRes);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(preconnects, ['https://rr9---sn-x.googlevideo.com']);
  // after scan completes, cancel should have been called in finally
  assert.equal(cancelled, true);
});
test('clone-hardening: read resolving done after abort does not finish scanner or emit residual origins', async () => {
  const preconnects = [];
  const win = makeWin();
  const scannerApi = createStreamScanner(
    { win, config: { ...DEFAULT_CONFIG }, onPreconnectOrigin: (o) => preconnects.push(o) },
    { wGen: 1, getPend: () => null }
  );
  let cancelled = false;
  let readStarted = false;
  let resolveRead = null;
  const ac = new AbortController();
  const mockRes = {
    clone() {
      return {
        body: {
          getReader() {
            return {
              read() {
                readStarted = true;
                return new Promise((resolve) => { resolveRead = resolve; });
              },
              cancel() { cancelled = true; return Promise.resolve(); },
            };
          },
        },
      };
    },
  };
  scannerApi.tapClone(mockRes, ac.signal);
  while (!readStarted) await new Promise((r) => setTimeout(r, 5));
  ac.abort();
  // Simulate the underlying read settling as done after abort.
  resolveRead({ value: undefined, done: true });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(cancelled, true, 'abort must cancel reader');
  assert.deepEqual(preconnects, [], 'no residual origin emission after aborted done-read');
});
