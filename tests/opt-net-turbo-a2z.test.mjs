import test from 'node:test';
import assert from 'node:assert/strict';
import { wtSetBoundedRecord } from '../src/core/watch-turbo/constants.js';
import { wtWalkAncestors } from '../src/core/watch-turbo/hover-dwell.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { trimWatchNextPayload } from '../src/core/payload-trimmer.js';
import { extractDeferredHomeRichGridItems } from '../src/core/payload-trimmer/deferred-feed.js';
import { installShieldRequestHooks } from '../src/core/player-shield/request-hooks.js';

test('wtSetBoundedRecord evicts oldest', () => {
  const map = new Map();
  const cancel = () => { cancel.called = true; };
  const evicted = { parsedObj: { cancel } };
  const rec = { parsedObj: null };
  map.set('a', evicted);
  map.set('b', { parsedObj: null });
  wtSetBoundedRecord(map, 'c', rec, 2);
  assert.equal(map.has('a'), false);
  assert.equal(cancel.called, true);
  assert.equal(evicted.parsedObj, null);
  assert.equal(map.get('c'), rec);
});

test('wtWalkAncestors guards and early exits', () => {
  let getCalled = false;
  const logo = { tagName: 'YTD-TOPBAR-LOGO-RENDERER', parentElement: null };
  const target = { nodeType: 1, tagName: 'DIV', parentElement: logo };
  const walk = wtWalkAncestors(target);
  assert.equal(walk.logoHost, logo);

  const roleEl = {
    tagName: 'DIV',
    hasAttribute: () => false,
    getAttribute: () => { getCalled = true; return 'button'; },
    parentElement: { tagName: 'YTD-APP', parentElement: null },
  };
  wtWalkAncestors({ nodeType: 1, tagName: 'SPAN', parentElement: roleEl });
  assert.equal(getCalled, false);
});

test('trimWatchNextPayload splices ad panels', () => {
  const raw = JSON.stringify({
    contents: { twoColumnWatchNextResults: {} },
    engagementPanels: [
      { engagementPanelSectionListRenderer: { panelIdentifier: 'engagement-panel-comments-section' } },
      { engagementPanelSectionListRenderer: { panelIdentifier: 'shopping_panel_for_entry_point' } },
    ],
  });
  const out = trimWatchNextPayload(raw, DEFAULT_CONFIG);
  const parsed = JSON.parse(out.text);
  assert.equal(parsed.engagementPanels.length, 1);
  assert.equal(parsed.engagementPanels[0].engagementPanelSectionListRenderer.panelIdentifier, 'engagement-panel-comments-section');
});

test('extractDeferredHomeRichGridItems partitions', () => {
  const contents = Array.from({ length: 5 }, (_, i) => ({ id: i }));
  contents.push({ continuationItemRenderer: {} });
  const data = { contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { selected: true, content: { richGridRenderer: { contents } } } }] } } };
  const res = extractDeferredHomeRichGridItems(data, 2);
  assert.ok(res);
  assert.equal(res.deferred.length, 3);
  assert.equal(res.contents.filter(x => x.continuationItemRenderer).length, 1);

  const small = { contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { selected: true, content: { richGridRenderer: { contents: [{ id: 1 }, { id: 2 }] } } } }] } } };
  assert.equal(extractDeferredHomeRichGridItems(small, 2), null);
});

test('installShieldRequestHooks exports cleanly', () => {
  assert.equal(typeof installShieldRequestHooks, 'function');
  const ctx = { win: globalThis, natives: {}, config: { enabled: false } };
  const env = {};
  assert.doesNotThrow(() => installShieldRequestHooks(ctx, env));
});
