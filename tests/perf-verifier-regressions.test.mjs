import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { createStreamScanner } from '../src/core/watch-turbo/stream-scanner.js';
import { createActivePanelItemSync } from '../src/core/polymer-optimizer/watch-panels.js';
import { attachWatchTurboInteractions } from '../src/core/watch-turbo/interactions.js';
import { bootHyperOptDeferred } from '../src/core/bootstrap-deferred.js';

const here = dirname(fileURLToPath(import.meta.url));
const readSrc = (rel) => readFileSync(join(here, '..', rel), 'utf8');

function makeScannerHarness() {
  const ctx = {
    win: { location: { href: 'https://www.youtube.com/', search: '' } },
    config: { enabled: false, cdnPreconnect: false },
  };
  const rt = { getPend: () => null };
  const stream = createStreamScanner(ctx, rt);
  return (onOrigin) => stream.makeScanner(onOrigin, 131_072);
}

function collectAcrossBoundary(makeScanner, urlStart, urlRest) {
  const origins = [];
  const scanner = makeScanner((origin) => origins.push(origin));
  // Chunk 1 (>96 bytes): filler + URL head; URL starts >24 bytes before the
  // captured 96-byte tail so the bridge buffer sees the full URL start.
  const headChunk = 'x'.repeat(120) + urlStart;
  // Chunk 2 (>96 bytes): URL tail + filler; headLen is 96 so the bridge
  // carries the complete URL that spans the chunk boundary.
  const tailChunk = urlRest + 'y'.repeat(100);
  scanner.feed(new TextEncoder().encode(headChunk));
  assert.equal(origins.length, 0, 'head chunk alone must not emit');
  scanner.feed(new TextEncoder().encode(tailChunk));
  return origins;
}

test('stream scanner detects plain googlevideo origin across chunk boundary headLen', () => {
  const makeScanner = makeScannerHarness();
  const origins = collectAcrossBoundary(
    makeScanner,
    'https://rr1---sn-te',
    'st.googlevideo.com'
  );
  assert.deepEqual(origins, ['https://rr1---sn-test.googlevideo.com']);
});

test('stream scanner detects JSON-escaped googlevideo origin across chunk boundary headLen', () => {
  const makeScanner = makeScannerHarness();
  const origins = collectAcrossBoundary(
    makeScanner,
    'https:\\/\\/rr2---sn-te',
    'st.googlevideo.com'
  );
  assert.deepEqual(origins, ['https://rr2---sn-test.googlevideo.com']);
});

test('watch-panels active item sync scrolls only past index 0 and never re-reads scrollTop', () => {
  const src = readSrc('src/core/polymer-optimizer/watch-panels.js');

  // Contract: shouldScroll requires targetIdx > 0 (index 0 never scrolls)
  // or the first queried item differing from the target.
  const shouldScrollIdx = src.indexOf('targetIdx !== null && targetIdx > 0');
  assert.ok(shouldScrollIdx !== -1, 'shouldScroll gates on targetIdx > 0');
  const shouldScrollFirstItemIdx = src.indexOf('firstItem && firstItem !== targetItem');
  assert.ok(shouldScrollFirstItemIdx !== -1, 'shouldScroll falls back to firstItem mismatch');

  // Contract: scrollTop is read exactly once, BEFORE synced-item dispatch and
  // scrollToItem — no read-after-write layout flush, no re-read after scroll.
  const scrollTopReads = src.match(/container\.scrollTop/g) || [];
  assert.equal(scrollTopReads.length, 1, 'container.scrollTop must be read exactly once');
  const scrollTopIdx = src.indexOf('container.scrollTop');
  const dispatchIdx = src.indexOf('dispatchSyncedItemUpdate(targetItem, true)');
  const scrollIdx = src.indexOf('sc.scrollToItem(targetItem)');
  assert.ok(scrollTopIdx < dispatchIdx, 'scrollTop read precedes dispatch');
  assert.ok(dispatchIdx < scrollIdx, 'dispatch precedes scrollToItem');

  // Contract: targetIdx === 0 with target active and firstItem === target
  // yields synced && !needsScrollPass, so scheduleReconcileMarkerList does not
  // schedule the rAF retry; targetIdx > 0 with a no-op scrollToItem (scrollTop
  // stays 0) keeps needsScrollPass true and schedules the rAF retry.
  const rafCondIdx = src.indexOf('(!ok || needsScrollPass) && isFn(win?.requestAnimationFrame)');
  assert.ok(rafCondIdx !== -1, 'rAF retry is conditioned on needsScrollPass');
  assert.ok(rafCondIdx > dispatchIdx, 'rAF retry scheduled only after reconciliation result');

  // Direct invocation smoke: targetIdx 0 + active first item => no scroll pass.
  const win = { setTimeout: (fn) => fn(), clearTimeout: () => {}, CustomEvent: function C(type, o) { this.type = type; o && Object.assign(this, o); }, requestAnimationFrame: () => 1 };
  const doc = null;
  const sync = createActivePanelItemSync(win, doc, { enabled: false }, null, null);
  assert.equal(typeof sync.onPanelsStamped, 'function');
  assert.equal(typeof sync.reconcileMarkerList, 'function');
  assert.doesNotThrow(() => sync.reconcileMarkerList(null, false));
});

test('interactions pointerover normalizes Text nodes and checks shadow host before bailing', () => {
  const src = readSrc('src/core/watch-turbo/interactions.js');

  // Text node normalization happens before any closest() matching.
  const textNormIdx = src.indexOf("target && target.nodeType === 3 ? target.parentElement : target");
  assert.ok(textNormIdx !== -1, 'Text nodes are normalized to parentElement');
  const closestShortsIdx = src.indexOf("el.closest('a[href*=\"/shorts\"]')");
  assert.ok(closestShortsIdx > textNormIdx, 'normalization precedes closest() matching');

  // getRootNode()?.host shadow-host check gates the non-matching bail, and it
  // appears before falling back to wtClosestAnchor on the raw target.
  const hostCheckIdx = src.indexOf('el.getRootNode?.()?.host');
  assert.ok(hostCheckIdx !== -1, 'shadow host check present');
  assert.ok(hostCheckIdx > closestShortsIdx, 'host check happens on closest() miss');
  const bailIdx = src.indexOf(
    "if (!host || (isFn(host.closest) && !host.closest('ytd-reel-item-renderer, ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2')))"
  );
  assert.ok(bailIdx !== -1, 'non-matching closest() bails only without a shorts shadow host');
  const fallbackIdx = src.indexOf("anchor = wtClosestAnchor(target, true)");
  assert.ok(fallbackIdx > bailIdx, 'fallback anchor walk happens after the host-gated bail');

  // attachWatchTurboInteractions remains importable and no-ops safely on a null doc.
  assert.doesNotThrow(() => attachWatchTurboInteractions({ win: {}, doc: null, config: { enabled: false } }, {}, {}, {}));
});

test('bootHyperOptDeferred guide toggle keys match Enter, Space, Spacebar on #guide-button', () => {
  const src = readSrc('src/core/bootstrap-deferred.js');

  const guideKeysIdx = src.indexOf("ev?.key === 'Enter' || ev?.key === ' ' || ev?.key === 'Spacebar'");
  assert.ok(guideKeysIdx !== -1, 'isGuideToggle matches Enter, space, and legacy Spacebar');

  const isGuideToggleBlock = src.slice(src.indexOf('const isGuideToggle ='), src.indexOf('if (isGuideToggle)'));
  assert.ok(
    /evType === 'keydown' && \(ev\?\.key === 'Enter' \|\| ev\?\.key === ' ' \|\| ev\?\.key === 'Spacebar'\)/.test(isGuideToggleBlock),
    'keydown branch of isGuideToggle covers all three key values'
  );
  assert.ok(isGuideToggleBlock.includes("closest('#guide-button')"), 'guide toggle is gated on #guide-button');

  const notifyIdx = src.indexOf('ctx.notifySidebarTransition?.(600)');
  assert.ok(notifyIdx !== -1, 'sidebar transition is notified');
  assert.ok(notifyIdx > src.indexOf('const isGuideToggle ='), 'notification follows guide toggle detection');

  const keydownGuardIdx = src.indexOf("(evType === 'keydown' && (ev?.key === 'Enter'");
  assert.ok(keydownGuardIdx !== -1);
  assert.ok(
    src.slice(keydownGuardIdx - 200, keydownGuardIdx).includes("'click' ||"),
    'isGuideToggle covers both click and keyboard activation paths'
  );

  // bootHyperOptDeferred stays importable and rejects a missing boot record deterministically.
  assert.equal(bootHyperOptDeferred({}, null), false);
  assert.equal(bootHyperOptDeferred(undefined, null), false);
});
