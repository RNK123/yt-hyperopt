import test from 'node:test';
import assert from 'node:assert/strict';
import { installSpaHeapGuard } from '../src/core/spa-heap-guard.js';
import { installPlayerShield } from '../src/core/player-shield.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import {
  getNextCacheKey,
  wtClaimPrefetchedNext,
  wtNextLookupKeys,
  wtZeroBasedPlaylistIndex,
} from '../src/core/watch-turbo/body-utils.js';

function makeTimerNatives() {
  const timers = [];
  return {
    timers,
    natives: {
      setTimeout: (fn, ms) => {
        timers.push({ fn, ms });
        return timers.length;
      },
      clearTimeout: () => {},
    },
  };
}

test('spa-heap-guard: JS heap threshold is honored before the first idle DOM sample', () => {
  const { natives } = makeTimerNatives();
  const win = {
    location: { href: 'https://www.youtube.com/', origin: 'https://www.youtube.com', pathname: '/', search: '' },
    addEventListener: () => {},
    performance: { memory: { usedJSHeapSize: 5000 * 1048576 } },
  };
  const doc = { addEventListener: () => {}, querySelector: () => null, getElementsByTagName: () => ({ length: 10 }) };
  const config = { ...DEFAULT_CONFIG, enabled: true, smartSpaHeapReset: true, spaNavResetThreshold: 0, jsHeapResetMB: 1200 };
  const guard = installSpaHeapGuard({ win, doc, config, stats: createStats(), natives }, null);
  // No DOM sample has run yet (no requestIdleCallback): heap over threshold must still arm the reset.
  assert.equal(guard.isResetArmed(), true);
});

test('watch-turbo: /next cache keys normalize 1-based ?index=N to the 0-based playlistIndex YouTube sends', () => {
  assert.equal(wtZeroBasedPlaylistIndex({ playlistIndex: 3 }), 2);
  assert.equal(wtZeroBasedPlaylistIndex({ playlistIndex: 3, indexIsZeroBased: true }), 3);
  assert.equal(wtZeroBasedPlaylistIndex({ playlistIndex: 0 }), 0);
  assert.equal(wtZeroBasedPlaylistIndex({ playlistIndex: null }), null);
  assert.equal(wtZeroBasedPlaylistIndex({}), null);

  const anchorTarget = { videoId: 'vid', playlistId: 'PL1', playlistIndex: 3 }; // from href ?index=3
  const requestTarget = { videoId: 'vid', playlistId: 'PL1', playlistIndex: 2, indexIsZeroBased: true }; // /next body
  assert.deepEqual(wtNextLookupKeys(anchorTarget), wtNextLookupKeys(requestTarget));
  assert.equal(wtNextLookupKeys(anchorTarget)[0], getNextCacheKey('vid', 'PL1', 2));
  assert.deepEqual(wtNextLookupKeys({ videoId: 'vid' }), [getNextCacheKey('vid', null, null)]);
});

test('watch-turbo: get_watch split path claims a cached hover /next prefetch exactly once', async () => {
  const stats = createStats();
  const rec = { bodyText: '{"contents":{}}', expiresAt: Date.now() + 60_000 };
  const key = getNextCacheKey('vid', 'PL1', 2);
  const rt = { nextC: new Map([[key, rec]]), nextF: new Map() };
  const target = { videoId: 'vid', playlistId: 'PL1', playlistIndex: 2, indexIsZeroBased: true };

  assert.equal(await wtClaimPrefetchedNext(rt, stats, target), rec);
  assert.equal(rt.nextC.size, 0);
  assert.equal(stats.watchNextHits, 1);
  assert.equal(wtClaimPrefetchedNext(rt, stats, target), null);

  // Expired entries are never served.
  rt.nextC.set(key, { bodyText: '{}', expiresAt: Date.now() - 1 });
  assert.equal(wtClaimPrefetchedNext(rt, stats, target), null);
});

test('watch-turbo: get_watch split path claims an in-flight /next prefetch and ignores failed ones', async () => {
  const stats = createStats();
  const rec = { bodyText: '{"contents":{}}', expiresAt: Date.now() + 60_000 };
  const target = { videoId: 'vid', playlistId: null, playlistIndex: null };
  const key = getNextCacheKey('vid', null, null);

  const rt = { nextC: new Map(), nextF: new Map([[key, Promise.resolve(rec)]]) };
  assert.equal(await wtClaimPrefetchedNext(rt, stats, target), rec);
  assert.equal(rt.nextF.size, 0);
  assert.equal(stats.watchNextHits, 1);

  rt.nextF.set(key, Promise.resolve(null));
  assert.equal(await wtClaimPrefetchedNext(rt, stats, target), null);
  assert.equal(stats.watchNextHits, 1);
});

test('player-shield: late injection (readyState=complete) still cleans ytInitialPlayerResponse', () => {
  const { natives } = makeTimerNatives();
  class MockDocument {}
  const doc = new MockDocument();
  doc.readyState = 'complete';
  doc.hidden = false;
  doc.getElementById = () => null;
  doc.querySelector = () => null;
  doc.querySelectorAll = () => [];
  doc.addEventListener = () => {};
  const initial = { playabilityStatus: { status: 'OK' }, videoDetails: { videoId: 'vidA123' }, adPlacements: [{}], playerAds: [{}] };
  const win = {
    document: doc,
    Document: MockDocument,
    JSON: { stringify: JSON.stringify.bind(JSON), parse: JSON.parse.bind(JSON) },
    location: { href: 'https://www.youtube.com/watch?v=vidA123', origin: 'https://www.youtube.com', pathname: '/watch' },
    MutationObserver: class { observe() {} disconnect() {} },
    addEventListener: () => {},
    ytInitialPlayerResponse: initial,
  };
  const config = { ...DEFAULT_CONFIG, proactiveAdShield: true, enabled: true };
  installPlayerShield({ win, doc, config, stats: createStats(), natives: { ...natives, fetch: null }, useUnifiedFetch: true });
  assert.equal(initial.adPlacements, undefined);
  assert.equal(initial.playerAds, undefined);
});
