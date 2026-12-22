import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { trimBrowseOrSearchPayload, trimInitialDataObject } from '../src/core/payload-trimmer.js';

const nudge = () => ({ richSectionRenderer: { content: { feedNudgeRenderer: {
  title: { runs: [{ text: 'Try searching to get started' }] },
  subtitle: { runs: [{ text: 'Start watching videos to help us build a feed.' }] },
} } } });
const ad = () => ({ richItemRenderer: { content: { adSlotRenderer: {} } } });
const video = () => ({ richItemRenderer: { content: { videoRenderer: { videoId: 'video' } } } });
const continuation = () => ({ continuationItemRenderer: {} });
const feed = (contents) => ({ contents: { twoColumnBrowseResultsRenderer: { tabs: [
  { tabRenderer: { selected: true, content: { richGridRenderer: { contents } } } },
] } } });
const items = (data) => data.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents;

for (const [name, transform] of [
  ['initial data', (data) => { trimInitialDataObject(data, DEFAULT_CONFIG); return data; }],
  ['compact response', (data) => JSON.parse(trimBrowseOrSearchPayload(JSON.stringify(data), DEFAULT_CONFIG).text)],
  ['formatted response', (data) => JSON.parse(trimBrowseOrSearchPayload(JSON.stringify(data, null, 2), DEFAULT_CONFIG).text)],
]) {
  test(`${name}: preserves the empty-feed message and continuation while removing ads`, () => {
    assert.deepEqual(items(transform(feed([nudge(), ad(), continuation()]))), [nudge(), continuation()]);
  });
  test(`${name}: still removes nudges alongside videos`, () => {
    assert.deepEqual(items(transform(feed([nudge(), video(), ad()]))), [video()]);
  });
}
