import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installNetPipeline } from '../src/core/net-pipeline.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { patchSerializedPlayerFlags } from '../src/core/ytcfg-patcher.js';
import { bootHyperOpt } from '../src/core/bootstrap.js';
import { bootHyperOptDeferred } from '../src/core/bootstrap-deferred.js';

test('net-pipeline early exit', async () => {
  const calls = { telemetry: 0, native: 0 };
  const mockWin = { location: { origin: 'https://www.youtube.com' }, fetch: () => { calls.native++; return Promise.resolve(); } };
  const ctx = { win: mockWin, natives: { fetch: mockWin.fetch }, config: { enabled: true } };
  const telemetry = { handleFetch: () => { calls.telemetry++; return false; } };
  installNetPipeline(ctx, { telemetry });

  const urls = [
    'https://rr3---sn-abc.googlevideo.com/videoplayback?id=1',
    '/s/player/abc/base.js',
    'https://www.youtube.com/s/desktop/app.js'
  ];
  for (const url of urls) await mockWin.fetch(url);
  assert.equal(calls.native, 3);
  assert.equal(calls.telemetry, 0);

  await mockWin.fetch('https://www.youtube.com/api/stats/qoe?docid=1');
  assert.equal(calls.telemetry, 1);
});

test('page-load-accelerator /guide streaming trim without res.text()', async () => {
  const ctx = {
    win: { location: { pathname: '/' } },
    doc: { readyState: 'loading' },
    config: { enabled: true, cleanMenus: true, cdnPreconnect: false },
    stats: { preconnectsInjected: 0, payloadItemsTrimmed: 0 },
    hasJsonParseHook: false,
  };
  const pla = installPageLoadAccelerator(ctx);
  const guidePayload = {
    items: [
      { guideSectionRenderer: { items: [{ guideEntryRenderer: { formattedTitle: { simpleText: 'Home' }, icon: { iconType: 'WHAT_TO_WATCH' } } }] } },
      { guideSectionRenderer: { formattedTitle: { simpleText: 'Explore' }, items: [{ guideEntryRenderer: { formattedTitle: { simpleText: 'Trending' }, icon: { iconType: 'WHAT_TO_WATCH_TRENDING' } } }, { guideEntryRenderer: { formattedTitle: { simpleText: 'Music' }, icon: { iconType: 'MUSIC' } } }] } },
    ],
  };
  const mockRes = {
    status: 200,
    headers: new Map([['Content-Type', 'application/json']]),
    text: () => { throw new Error('must not buffer res.text() on /guide'); },
    json: () => Promise.resolve(guidePayload),
  };
  const nativeFetch = () => Promise.resolve(mockRes);
  const res = await pla.handleFetch('https://www.youtube.com/youtubei/v1/guide', { method: 'POST' }, 'https://www.youtube.com/youtubei/v1/guide', nativeFetch);
  const trimmed = await res.json();
  assert.equal(trimmed.items.length, 1);
});

test('ytcfg-patcher patchSerializedPlayerFlags', () => {
  const { text, changed } = patchSerializedPlayerFlags('a=1&b=2&c=3&d=4', new Map([['a', '9'], ['c', '8'], ['e', '7']]));
  assert.equal(text, 'a=9&b=2&c=8&d=4&e=7');
  assert.equal(changed, 3);
});

function makeBootWin(pathname = '/watch', scheduled = []) {
  const doc = {
    readyState: 'loading',
    documentElement: { setAttribute() {}, removeAttribute() {}, style: {} },
    head: { appendChild() {}, children: [] },
    addEventListener() {},
    removeEventListener() {},
    createElement: () => ({ rel: '', href: '', style: {} }),
  };
  const win = {
    location: { pathname, origin: 'https://www.youtube.com', href: `https://www.youtube.com${pathname}` },
    document: doc,
    setTimeout: (fn, ms = 0) => { const id = scheduled.length + 1; scheduled.push({ id, fn, ms }); return id; },
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    addEventListener() {},
    removeEventListener() {},
    MutationObserver: class { observe() {} disconnect() {} },
    CustomEvent: class { constructor(t, init) { this.type = t; this.detail = init?.detail; } },
    dispatchEvent() {},
  };
  win.top = win;
  win.self = win;
  win.window = win;
  return win;
}

test('early diag timestamp fidelity', () => {
  const win = makeBootWin('/');
  bootHyperOpt(win, { skipDeferred: true });
  const boot = win[Symbol.for('ytho.boot.v1')];
  boot.ctx.recordDiagEvent('player-shield', 'recovery', 'retry=1', 1700000001234);
  assert.deepEqual(boot.drainEarlyDiagEvents(), ['player-shield', 'recovery', 'retry=1', 1700000001234]);
});

test('bootstrap-deferred non-eager cold /watch keeps domRecovery sync and slices non-critical installs', () => {
  const scheduled = [];
  const win = makeBootWin('/watch', scheduled);
  bootHyperOpt(win, { skipDeferred: true });
  const boot = win[Symbol.for('ytho.boot.v1')];
  let attachDomRecoveryCalls = 0;
  let attachIframeGuardCalls = 0;
  boot.playerShield = {
    attachDomRecovery: () => { attachDomRecoveryCalls++; },
    attachIframeGuard: () => { attachIframeGuardCalls++; },
    hasPendingWaiting: () => false,
    hasPendingError: () => false,
  };
  bootHyperOptDeferred(win, { eager: false });
  assert.ok(attachDomRecoveryCalls >= 1, 'attachDomRecovery must run synchronously on cold /watch');
  assert.equal(attachIframeGuardCalls, 0, 'attachIframeGuard must yield off initial document_idle turn');
  const zeroTimers = scheduled.filter((t) => t.ms === 0);
  assert.ok(zeroTimers.length >= 1, 'sliced cold boot step must be scheduled via setTimeout(0)');
  zeroTimers[0].fn();
  assert.equal(attachIframeGuardCalls, 1, 'attachIframeGuard runs on first yielded slice');
});
