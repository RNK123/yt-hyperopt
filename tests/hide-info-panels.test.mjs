import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { DEFAULT_CONFIG, sanitizeConfig } from '../src/core/config.js';
import {
  stripAdsFromFeedData,
  trimWatchNextObject,
} from '../src/core/payload-trimmer/feed-ads.js';
import {
  trimBrowseOrSearchPayload,
  trimWatchNextPayload,
} from '../src/core/payload-trimmer/raw-json.js';

const ROOT = path.resolve(import.meta.dirname, '..');

function searchPayloadWithInfo() {
  return {
    contents: {
      twoColumnSearchResultsRenderer: {
        primaryContents: {
          sectionListRenderer: {
            contents: [
              {
                itemSectionRenderer: {
                  contents: [
                    { infoPanelRenderer: { title: 'x' } },
                    { clarificationRenderer: {} },
                    { knowledgePanelRenderer: {} },
                    { videoRenderer: { videoId: 'v1' } },
                    { channelRenderer: { channelId: 'c1' } },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  };
}

test('hideInfoPanels: default config true', () => {
  assert.equal(DEFAULT_CONFIG.hideInfoPanels, true);
  assert.equal(sanitizeConfig({}).hideInfoPanels, true);
  assert.ok(Object.prototype.hasOwnProperty.call(DEFAULT_CONFIG, 'hideInfoPanels'));
});

test('hideInfoPanels: stripAdsFromFeedData search removes info panels', () => {
  const payload = searchPayloadWithInfo();
  const res = stripAdsFromFeedData(payload, { ...DEFAULT_CONFIG });
  assert.ok(res.uiTrimmed >= 3);
  const inner =
    payload.contents.twoColumnSearchResultsRenderer.primaryContents.sectionListRenderer.contents[0]
      .itemSectionRenderer.contents;
  assert.equal(inner.length, 2);
  assert.ok(inner.some((i) => i.videoRenderer?.videoId === 'v1'));
  assert.ok(inner.some((i) => i.channelRenderer?.channelId === 'c1'));
  assert.ok(!inner.some((i) => i.infoPanelRenderer || i.clarificationRenderer || i.knowledgePanelRenderer));
});

test('hideInfoPanels: richItemRenderer info panel removed, video kept', () => {
  const payload = {
    contents: {
      twoColumnSearchResultsRenderer: {
        primaryContents: {
          sectionListRenderer: {
            contents: [
              { richItemRenderer: { content: { infoPanelRenderer: {} } } },
              { richItemRenderer: { content: { videoRenderer: { videoId: 'v2' } } } },
            ],
          },
        },
      },
    },
  };
  stripAdsFromFeedData(payload, { ...DEFAULT_CONFIG });
  const arr =
    payload.contents.twoColumnSearchResultsRenderer.primaryContents.sectionListRenderer.contents;
  assert.equal(arr.length, 1);
  assert.equal(arr[0].richItemRenderer.content.videoRenderer.videoId, 'v2');
});

test('hideInfoPanels: itemSectionRenderer.contents [infoPanel, video] -> info removed', () => {
  const payload = {
    contents: {
      twoColumnSearchResultsRenderer: {
        primaryContents: {
          sectionListRenderer: {
            contents: [
              {
                itemSectionRenderer: {
                  contents: [{ infoPanelRenderer: {} }, { videoRenderer: { videoId: 'vx' } }],
                },
              },
            ],
          },
        },
      },
    },
  };
  stripAdsFromFeedData(payload, { ...DEFAULT_CONFIG });
  const inner =
    payload.contents.twoColumnSearchResultsRenderer.primaryContents.sectionListRenderer.contents[0]
      .itemSectionRenderer.contents;
  assert.equal(inner.length, 1);
  assert.equal(inner[0].videoRenderer.videoId, 'vx');
});

test('hideInfoPanels: config variants', () => {
  function mk() {
    return {
      contents: {
        twoColumnSearchResultsRenderer: {
          primaryContents: {
            sectionListRenderer: {
              contents: [
                {
                  itemSectionRenderer: {
                    contents: [{ infoPanelRenderer: { title: 'x' } }, { videoRenderer: { videoId: 'v1' } }],
                  },
                },
              ],
            },
          },
        },
      },
    };
  }

  // trimWatchPayload false, hideInfoPanels true -> still removed
  let p = mk();
  stripAdsFromFeedData(p, { trimWatchPayload: false, hideInfoPanels: true, enabled: true });
  let inner =
    p.contents.twoColumnSearchResultsRenderer.primaryContents.sectionListRenderer.contents[0].itemSectionRenderer
      .contents;
  assert.equal(inner.length, 1);
  assert.equal(inner[0].videoRenderer.videoId, 'v1');

  // trimWatchPayload true, hideInfoPanels false -> conserved
  p = mk();
  stripAdsFromFeedData(p, { trimWatchPayload: true, hideInfoPanels: false });
  inner =
    p.contents.twoColumnSearchResultsRenderer.primaryContents.sectionListRenderer.contents[0].itemSectionRenderer
      .contents;
  assert.equal(inner.length, 2);

  // no hideInfoPanels key -> removed (default active)
  p = mk();
  stripAdsFromFeedData(p, { trimWatchPayload: true });
  inner =
    p.contents.twoColumnSearchResultsRenderer.primaryContents.sectionListRenderer.contents[0].itemSectionRenderer
      .contents;
  assert.equal(inner.length, 1);
});

test('hideInfoPanels: trimWatchNextObject', () => {
  function makePayload() {
    return {
      contents: {
        twoColumnWatchNextResults: {
          results: {
            results: {
              contents: [{ infoPanelRenderer: {} }, { videoRenderer: { videoId: 'w1' } }],
            },
          },
          secondaryResults: {
            secondaryResults: {
              results: [
                {
                  itemSectionRenderer: {
                    contents: [{ infoPanelRenderer: {} }, { compactVideoRenderer: { videoId: 's1' } }],
                  },
                },
              ],
            },
          },
        },
      },
      playerOverlays: {
        playerOverlayRenderer: {
          infoPanel: { foo: 1 },
          productsInVideoOverlayRenderer: { bar: 1 },
        },
      },
      engagementPanels: [
        { engagementPanelSectionListRenderer: { panelIdentifier: 'engagement-panel-info-panel' } },
        { engagementPanelSectionListRenderer: { panelIdentifier: 'engagement-panel-comments-section' } },
      ],
    };
  }

  // default config
  const p1 = makePayload();
  const r1 = trimWatchNextObject(p1, { ...DEFAULT_CONFIG });
  assert.ok(r1.trimmedItems > 0);
  const overlay1 = p1.playerOverlays.playerOverlayRenderer;
  assert.equal(overlay1.infoPanel, undefined);
  assert.equal(overlay1.productsInVideoOverlayRenderer, undefined);
  const primary1 =
    p1.contents.twoColumnWatchNextResults.results.results.contents;
  assert.equal(primary1.length, 1);
  assert.equal(primary1[0].videoRenderer.videoId, 'w1');
  assert.equal(p1.engagementPanels.length, 1);
  assert.equal(p1.engagementPanels[0].engagementPanelSectionListRenderer.panelIdentifier, 'engagement-panel-comments-section');
  const secInner1 =
    p1.contents.twoColumnWatchNextResults.secondaryResults.secondaryResults.results[0].itemSectionRenderer
      .contents;
  assert.equal(secInner1.length, 1);
  assert.equal(secInner1[0].compactVideoRenderer.videoId, 's1');

  // trimWatchPayload false, hideInfoPanels true -> info removed, ads untouched
  const p2 = makePayload();
  const r2 = trimWatchNextObject(p2, { trimWatchPayload: false, hideInfoPanels: true, enabled: true });
  assert.ok(r2.trimmedItems > 0);
  const overlay2 = p2.playerOverlays.playerOverlayRenderer;
  assert.equal(overlay2.infoPanel, undefined);
  assert.ok(overlay2.productsInVideoOverlayRenderer !== undefined);
  const primary2 =
    p2.contents.twoColumnWatchNextResults.results.results.contents;
  assert.equal(primary2.length, 1);
  assert.equal(primary2[0].videoRenderer.videoId, 'w1');
  assert.equal(p2.engagementPanels.length, 1);
  assert.equal(p2.engagementPanels[0].engagementPanelSectionListRenderer.panelIdentifier, 'engagement-panel-comments-section');
  const secInner2 =
    p2.contents.twoColumnWatchNextResults.secondaryResults.secondaryResults.results[0].itemSectionRenderer
      .contents;
  assert.equal(secInner2.length, 1);
  assert.equal(secInner2[0].compactVideoRenderer.videoId, 's1');
});

test('hideInfoPanels: raw paths', () => {
  const payloadSearch = searchPayloadWithInfo();
  const rawSearch = JSON.stringify(payloadSearch);
  const r1 = trimBrowseOrSearchPayload(rawSearch, {
    ...DEFAULT_CONFIG,
    trimWatchPayload: false,
    hideInfoPanels: true,
  });
  assert.ok(r1.trimmedItems > 0);
  assert.equal(typeof r1.text, 'string');
  assert.ok(!r1.text.includes('infoPanelRenderer'));
  assert.ok(r1.text.includes('v1'));

  const wnPayload = {
    contents: {
      twoColumnWatchNextResults: {
        results: {
          results: {
            contents: [{ infoPanelRenderer: {} }, { videoRenderer: { videoId: 'w1' } }],
          },
        },
        secondaryResults: {
          secondaryResults: {
            results: [
              {
                itemSectionRenderer: {
                  contents: [{ infoPanelRenderer: {} }, { compactVideoRenderer: { videoId: 's1' } }],
                },
              },
            ],
          },
        },
      },
    },
    playerOverlays: {
      playerOverlayRenderer: {
        infoPanel: { foo: 1 },
        productsInVideoOverlayRenderer: { bar: 1 },
      },
    },
    engagementPanels: [
      { engagementPanelSectionListRenderer: { panelIdentifier: 'engagement-panel-info-panel' } },
      { engagementPanelSectionListRenderer: { panelIdentifier: 'engagement-panel-comments-section' } },
    ],
  };
  const rawWn = JSON.stringify(wnPayload);
  const r2 = trimWatchNextPayload(rawWn, {
    ...DEFAULT_CONFIG,
    trimWatchPayload: false,
    hideInfoPanels: true,
  });
  assert.ok(r2.trimmedItems > 0);
  assert.equal(typeof r2.text, 'string');
  assert.ok(!r2.text.includes('"infoPanel"'));

  // no modification when disabled
  const infoOnly = {
    contents: {
      twoColumnSearchResultsRenderer: {
        primaryContents: {
          sectionListRenderer: {
            contents: [
              {
                itemSectionRenderer: {
                  contents: [{ infoPanelRenderer: { title: 'x' } }],
                },
              },
            ],
          },
        },
      },
    },
  };
  const rawInfoOnly = JSON.stringify(infoOnly);
  const r3 = trimBrowseOrSearchPayload(rawInfoOnly, {
    ...DEFAULT_CONFIG,
    trimWatchPayload: false,
    hideInfoPanels: false,
  });
  assert.equal(r3.trimmedItems, 0);
  assert.equal(r3.text, rawInfoOnly);
});

test('hideInfoPanels: config/css/popup', () => {
  const css = fs.readFileSync(path.join(ROOT, 'extension/content.css'), 'utf8');
  assert.ok(css.includes('html[data-ytho-hide-info-panels="1"]'));
  assert.ok(css.includes('ytd-info-panel-container-renderer'));
  assert.ok(css.includes('display: none'));

  const events = fs.readFileSync(path.join(ROOT, 'src/core/dom-helpers/events.js'), 'utf8');
  assert.ok(events.includes("['data-ytho-hide-info-panels', 'hideInfoPanels']"));

  const schema = fs.readFileSync(path.join(ROOT, 'src/popup/schema.js'), 'utf8');
  assert.ok(schema.includes('hideInfoPanels: true'));
  assert.ok(schema.includes("['hideInfoPanels', 'Masquer les encarts d’information'"));

  assert.ok(Object.prototype.hasOwnProperty.call(DEFAULT_CONFIG, 'hideInfoPanels'));
});

test('hideInfoPanels: continuation actions strip info panel even with trimWatchPayload false', () => {
  const payload = {
    onResponseReceivedActions: [
      {
        appendContinuationItemsAction: {
          continuationItems: [
            { infoPanelRenderer: { title: 'x' } },
            { videoRenderer: { videoId: 'v1' } },
          ],
        },
      },
    ],
  };
  const res = stripAdsFromFeedData(payload, { trimWatchPayload: false, hideInfoPanels: true, enabled: true });
  assert.ok(res.uiTrimmed >= 1);
  const items = payload.onResponseReceivedActions[0].appendContinuationItemsAction.continuationItems;
  assert.equal(items.length, 1);
  assert.equal(items[0].videoRenderer.videoId, 'v1');
  assert.ok(!items.some((i) => i.infoPanelRenderer));
});

test('hideInfoPanels: non-regression keep normal renderers', () => {
  const payload = {
    contents: {
      twoColumnSearchResultsRenderer: {
        primaryContents: {
          sectionListRenderer: {
            contents: [
              {
                itemSectionRenderer: {
                  contents: [
                    { videoRenderer: { videoId: 'v' } },
                    { channelRenderer: { channelId: 'c' } },
                    { playlistRenderer: { playlistId: 'p' } },
                    { continuationItemRenderer: { token: 't' } },
                  ],
                },
              },
            ],
          },
        },
      },
    },
    engagementPanels: [
      { engagementPanelSectionListRenderer: { panelIdentifier: 'engagement-panel-comments-section' } },
    ],
  };
  stripAdsFromFeedData(payload, { ...DEFAULT_CONFIG, hideInfoPanels: true });
  const inner =
    payload.contents.twoColumnSearchResultsRenderer.primaryContents.sectionListRenderer.contents[0]
      .itemSectionRenderer.contents;
  assert.equal(inner.length, 4);
  assert.equal(payload.engagementPanels.length, 1);
});
