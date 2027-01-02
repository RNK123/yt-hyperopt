import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { wtExtractPreviewWatchTargetFromWalk } from '../src/core/watch-turbo/hover-dwell.js';
import { getWatchLookupKeys } from '../src/core/watch-turbo/body-utils.js';
import { extractWatchNextFromGetWatchText } from '../src/core/watch-turbo/split-watch-framing.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

test('hover-dwell: lastHover target is reused within 2000ms', () => {
  const target = { videoId: 'vidHover' };
  const walk = {
    preview: { data: {} },
    previewHost: { data: {} },
    usedFallback: false,
  };
  const lastHover = { target, ts: Date.now() - 1500 };
  assert.equal(wtExtractPreviewWatchTargetFromWalk(walk, lastHover), target);
});

test('hover-dwell: lastHover target is not reused after 2000ms', () => {
  const target = { videoId: 'vidHover' };
  const walk = {
    preview: { data: {} },
    previewHost: { data: {} },
    usedFallback: false,
  };
  const lastHover = { target, ts: Date.now() - 2500 };
  assert.equal(wtExtractPreviewWatchTargetFromWalk(walk, lastHover), null);
});

test('body-utils: getWatchLookupKeys canonicalizes 1-based playlist index', () => {
  const keys = getWatchLookupKeys({
    videoId: 'vidA',
    playlistId: 'PL1',
    playlistIndex: 3,
    startTimeSecs: null,
  });
  assert.equal(keys[0], 'gw:vidA:PL1:2:');
  assert.ok(keys.includes('gw:vidA:PL1:3:'));
  assert.ok(keys.includes('gw:vidA:PL1:4:'));
  assert.ok(keys.includes('gw:vidA:PL1::'));
});

test('body-utils: getWatchLookupKeys accepts already 0-based playlist index', () => {
  const keys = getWatchLookupKeys({
    videoId: 'vidA',
    playlistId: 'PL1',
    playlistIndex: 2,
    indexIsZeroBased: true,
    startTimeSecs: null,
  });
  assert.equal(keys[0], 'gw:vidA:PL1:2:');
});

test('body-utils: getWatchLookupKeys includes hint start time variants', () => {
  const keys = getWatchLookupKeys(
    {
      videoId: 'vidA',
      playlistId: 'PL1',
      playlistIndex: 3,
      startTimeSecs: null,
    },
    45
  );
  assert.ok(keys.includes('gw:vidA:PL1:2:45'));
  assert.ok(keys.includes('gw:vidA:PL1:3:45'));
});

test('split-watch-framing: extracts top-level object without JSON.parse/stringify', () => {
  const originalParse = JSON.parse;
  const originalStringify = JSON.stringify;
  try {
    JSON.parse = () => {
      throw new Error('JSON.parse blocked');
    };
    JSON.stringify = () => {
      throw new Error('JSON.stringify blocked');
    };
    const result = extractWatchNextFromGetWatchText(
      '{"foo":1,"watchNextResponse":{"a":1}}',
      {},
      {},
      {}
    );
    assert.deepEqual(result, { bodyText: '{"a":1}', bodyBytes: null });
  } finally {
    JSON.parse = originalParse;
    JSON.stringify = originalStringify;
  }
});

test('split-watch-framing: extracts top-level array without JSON.parse/stringify', () => {
  const originalParse = JSON.parse;
  const originalStringify = JSON.stringify;
  try {
    JSON.parse = () => {
      throw new Error('JSON.parse blocked');
    };
    JSON.stringify = () => {
      throw new Error('JSON.stringify blocked');
    };
    const result = extractWatchNextFromGetWatchText(
      '[{"watchNextResponse":{"a":1}}]',
      {},
      {},
      {}
    );
    assert.deepEqual(result, { bodyText: '{"a":1}', bodyBytes: null });
  } finally {
    JSON.parse = originalParse;
    JSON.stringify = originalStringify;
  }
});

test('split-watch-framing: ignores watchNextResponse-like text inside playerResponse', () => {
  const rawText =
    '{"playerResponse":{"x":"\\"watchNextResponse\\":{}"},"watchNextResponse":{"real":true}}';
  const result = extractWatchNextFromGetWatchText(rawText, {}, {}, {});
  assert.deepEqual(result, { bodyText: '{"real":true}', bodyBytes: null });
});

test('split-watch-framing: returns null when no top-level watchNextResponse key exists', () => {
  const result = extractWatchNextFromGetWatchText(
    '{"playerResponse":{"watchNextResponse":{}}}',
    {},
    {},
    {}
  );
  assert.equal(result, null);
});

test('split-watch-framing: handles escaped quotes and nested braces', () => {
  const result = extractWatchNextFromGetWatchText(
    '{"watchNextResponse":{"s":"a\\"b","n":{"x":1}}}',
    {},
    {},
    {}
  );
  assert.deepEqual(result, {
    bodyText: '{"s":"a\\"b","n":{"x":1}}',
    bodyBytes: null,
  });
});

test('media-optimizer: visible defaults and hidden/forward values remain expected', () => {
  const source = fs.readFileSync(
    path.join(root, 'src/core/media-optimizer.js'),
    'utf8'
  );
  assert.match(source, /Math\.max\(config\.keepPastBufferSeconds \|\| 25, 10\)/);
  assert.match(source, /allowPausedHidden && doc\.hidden \? 10 : 60/);
  assert.match(source, /allowPausedHidden && doc\.hidden \? 8 : 15/);
});

test('sponsorblock: MutationObserver scopes strictly to player container (no document.body fallback)', () => {
  const source = fs.readFileSync(path.join(root, 'src/core/sponsorblock.js'), 'utf8');
  assert.match(source, /getOrRefreshPlayer\(\)/);
  assert.match(source, /#movie_player, #player-container, ytd-player, ytd-shorts/);
});

test('title-antitranslate: watchNavPending defers scans and marks rescan flags', () => {
  const source = fs.readFileSync(
    path.join(root, 'src/core/title-antitranslate.js'),
    'utf8'
  );
  assert.match(
    source,
    /if \(watchNavPending\) \{\s*fullScanNeeded = true;\s*activeVideoScanNeeded = true;\s*pendingRoots\.clear\(\);\s*return;/
  );
  assert.match(
    source,
    /scanActiveVideo\(\);[\s\S]*?if \(watchNavPending\) \{\s*fullScanNeeded = true;\s*pendingRoots\.clear\(\);\s*return;/
  );
});
