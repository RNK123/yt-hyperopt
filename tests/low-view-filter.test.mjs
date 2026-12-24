import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG, sanitizeConfig } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import {
  extractRecommendationViewCount,
  isHomeFeedBrowseData,
  isLowViewRecommendation,
  parseViewCountText,
} from '../src/core/payload-trimmer/low-view-filter.js';
import { stripAdsFromFeedData, trimInitialDataObject, trimWatchNextObject } from '../src/core/payload-trimmer/feed-ads.js';
import { trimBrowseOrSearchPayload, trimWatchNextPayload } from '../src/core/payload-trimmer/raw-json.js';
import { installNetPipeline } from '../src/core/net-pipeline.js';

function makeLockupCard(videoId, viewText, accLabel, { isLive = false, contentType = 'LOCKUP_CONTENT_TYPE_VIDEO' } = {}) {
  return {
    lockupViewModel: {
      contentId: videoId,
      contentType,
      contentImage: {
        thumbnailViewModel: {
          overlays: isLive
            ? [{ thumbnailOverlayBadgeViewModel: { thumbnailBadges: [{ thumbnailBadgeViewModel: { badgeStyle: 'THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE' } }] } }]
            : [],
        },
      },
      metadata: {
        lockupMetadataViewModel: {
          metadata: {
            contentMetadataViewModel: {
              metadataRows: [
                { metadataParts: [{ text: { content: 'Some Channel' } }] },
                {
                  metadataParts: [
                    {
                      text: { content: viewText },
                      accessibilityLabel: accLabel,
                      leadingIcon: isLive ? undefined : { name: 'PLAY_ARROW_OUTLINED' },
                    },
                    { text: { content: 'il y a 2\u00a0j' }, accessibilityLabel: 'il y a 2 jours' },
                  ],
                },
              ],
            },
          },
        },
      },
    },
  };
}

function makeRichLockup(videoId, viewText, accLabel, opts) {
  return { richItemRenderer: { content: makeLockupCard(videoId, viewText, accLabel, opts) } };
}

function makeLegacyVideo(videoId, viewCountText, { live = false, upcoming = false } = {}) {
  return {
    videoRenderer: {
      videoId,
      viewCountText,
      badges: live ? [{ metadataBadgeRenderer: { style: 'BADGE_STYLE_TYPE_LIVE_NOW' } }] : [],
      ...(upcoming ? { upcomingEventData: { startTime: '1800000000' } } : {}),
    },
  };
}

test('parseViewCountText handles FR/EN/international formats, zero views, and rejects live/time strings', () => {
  // Zero views
  assert.equal(parseViewCountText('Aucune vue'), 0);
  assert.equal(parseViewCountText('No views'), 0);
  assert.equal(parseViewCountText('0 vue'), 0);
  assert.equal(parseViewCountText('0 views'), 0);
  assert.equal(parseViewCountText('0', true), 0);

  // Small integers & thousands separators
  assert.equal(parseViewCountText('14 vues'), 14);
  assert.equal(parseViewCountText('299', true), 299);
  assert.equal(parseViewCountText('1\u202f234\u00a0vues'), 1234);
  assert.equal(parseViewCountText('4,398 views'), 4398);
  assert.equal(parseViewCountText('1.234 Aufrufe'), 1234);

  // Multipliers (FR, EN, DE, ES, CJK)
  assert.equal(parseViewCountText('1,6\u00a0k', true), 1600);
  assert.equal(parseViewCountText('17 mille\u00a0vues'), 17000);
  assert.equal(parseViewCountText('52K views'), 52000);
  assert.equal(parseViewCountText('2.7M', true), 2700000);
  assert.equal(parseViewCountText('1,2\u00a0Md', true), 1200000000);
  assert.equal(parseViewCountText('1.5万 回視聴', true), 15000);

  // Live streams, dates, and untrusted bare numbers must return null
  assert.equal(parseViewCountText('45 spectateurs'), null);
  assert.equal(parseViewCountText('180\u00a0utilisateurs regardent la vidéo'), null);
  assert.equal(parseViewCountText('12 watching'), null);
  assert.equal(parseViewCountText('il y a 2\u00a0j', true), null);
  assert.equal(parseViewCountText('10h ago', true), null);
  assert.equal(parseViewCountText('299', false), null);
});

test('extractRecommendationViewCount skips live streams, upcoming premieres, and playlists/mixes', () => {
  assert.equal(extractRecommendationViewCount(makeRichLockup('v1', '42', '42 vues')), 42);
  assert.equal(extractRecommendationViewCount(makeRichLockup('v2', '9,6\u00a0k', '9,6 mille\u00a0vues')), 9600);
  assert.equal(extractRecommendationViewCount(makeRichLockup('vLive', '30 spectateurs', '30 spectateurs', { isLive: true })), null);
  assert.equal(extractRecommendationViewCount(makeRichLockup('vMix', '12', '12 vues', { contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST' })), null);
  assert.equal(extractRecommendationViewCount(makeLegacyVideo('v3', { simpleText: 'Aucune vue' })), 0);
  assert.equal(extractRecommendationViewCount(makeLegacyVideo('v4', { runs: [{ text: '18' }, { text: ' spectateurs' }] }, { live: true })), null);
  assert.equal(extractRecommendationViewCount(makeLegacyVideo('v5', { simpleText: '0 vue' }, { upcoming: true })), null);
});

test('Home feed filtering removes low-view recommendations when enabled, while preserving Search, Subscriptions, and Channels', () => {
  const makeHome = () => ({
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              endpoint: { browseEndpoint: { browseId: 'FEwhat_to_watch' } },
              content: {
                richGridRenderer: {
                  contents: [
                    makeRichLockup('lowZero', 'Aucune vue', 'Aucune vue'),
                    makeRichLockup('low42', '42', '42 vues'),
                    makeRichLockup('ok800', '800', '800 vues'),
                    makeRichLockup('ok17k', '17\u00a0k', '17 mille\u00a0vues'),
                    makeRichLockup('live18', '18 spectateurs', '18 spectateurs', { isLive: true }),
                    { continuationItemRenderer: { token: 'next' } },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  });

  // Disabled by default -> keeps all videos
  const homeDefault = makeHome();
  stripAdsFromFeedData(homeDefault, { ...DEFAULT_CONFIG });
  assert.equal(homeDefault.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents.length, 6);

  // Enabled with minRecViews=500 -> drops 0 and 42, keeps 800, 17k, live, and continuation
  const homeFiltered = makeHome();
  const cfgOn = { ...DEFAULT_CONFIG, hideLowViewRecs: true, minRecViews: 500 };
  const res = stripAdsFromFeedData(homeFiltered, cfgOn);
  assert.equal(res.uiTrimmed, 2);
  const kept = homeFiltered.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents;
  assert.deepEqual(
    kept.map((x) => x.richItemRenderer?.content?.lockupViewModel?.contentId || 'cont'),
    ['ok800', 'ok17k', 'live18', 'cont']
  );

  // Subscriptions tab (FEsubscriptions) must NEVER be filtered
  const subs = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              endpoint: { browseEndpoint: { browseId: 'FEsubscriptions' } },
              content: {
                richGridRenderer: {
                  contents: [makeRichLockup('subZero', 'Aucune vue', 'Aucune vue')],
                },
              },
            },
          },
        ],
      },
    },
  };
  assert.equal(isHomeFeedBrowseData(subs, { isHomePath: false }), false);
  stripAdsFromFeedData(subs, cfgOn, { isHomePath: false });
  assert.equal(subs.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents.length, 1);

  // Channel page must NEVER be filtered
  const channel = {
    header: { pageHeaderRenderer: {} },
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              endpoint: { browseEndpoint: { browseId: 'UCabc123' } },
              content: {
                richGridRenderer: {
                  contents: [makeRichLockup('chLow', '5', '5 vues')],
                },
              },
            },
          },
        ],
      },
    },
  };
  stripAdsFromFeedData(channel, cfgOn, { isHomePath: false });
  assert.equal(channel.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents.length, 1);

  // Search results must NEVER be filtered
  const search = {
    contents: {
      twoColumnSearchResultsRenderer: {
        primaryContents: {
          sectionListRenderer: {
            contents: [{ itemSectionRenderer: { contents: [makeLegacyVideo('srchLow', { simpleText: '3 vues' })] } }],
          },
        },
      },
    },
  };
  stripAdsFromFeedData(search, cfgOn, { isHomePath: false });
  assert.equal(search.contents.twoColumnSearchResultsRenderer.primaryContents.sectionListRenderer.contents[0].itemSectionRenderer.contents.length, 1);
});

test('Watch sidebar filtering drops low-view items before maxInitialSidebarItems budget and works on continuations + raw JSON', () => {
  const cfgOn = { ...DEFAULT_CONFIG, hideLowViewRecs: true, minRecViews: 1000, maxInitialSidebarItems: 6 };
  const makeWatch = () => ({
    contents: {
      twoColumnWatchNextResults: {
        secondaryResults: {
          secondaryResults: {
            results: [
              makeLockupCard('low1', '0', 'Aucune vue'),
              makeLockupCard('low2', '250', '250 vues'),
              makeLockupCard('ok1', '1,2\u00a0k', '1,2 mille\u00a0vues'),
              makeLockupCard('ok2', '50\u00a0k', '50 mille\u00a0vues'),
              makeLockupCard('live1', '15 spectateurs', '15 spectateurs', { isLive: true }),
              { continuationItemRenderer: { token: 'more' } },
            ],
          },
        },
      },
    },
  });

  const wn = makeWatch();
  const res = trimWatchNextObject(wn, cfgOn);
  assert.equal(res.uiTrimmed, 2);
  assert.deepEqual(
    wn.contents.twoColumnWatchNextResults.secondaryResults.secondaryResults.results.map(
      (x) => x.lockupViewModel?.contentId || 'cont'
    ),
    ['ok1', 'ok2', 'live1', 'cont']
  );

  // Raw JSON path (trimWatchNextPayload) must also filter when hideLowViewRecs is enabled
  const rawOut = trimWatchNextPayload(JSON.stringify(makeWatch()), cfgOn);
  const parsedOut = JSON.parse(rawOut.text);
  assert.deepEqual(
    parsedOut.contents.twoColumnWatchNextResults.secondaryResults.secondaryResults.results.map(
      (x) => x.lockupViewModel?.contentId || 'cont'
    ),
    ['ok1', 'ok2', 'live1', 'cont']
  );

  // Raw browse Home JSON without ads still filters low-view cards
  const homeRaw = trimBrowseOrSearchPayload(
    JSON.stringify({
      contents: {
        twoColumnBrowseResultsRenderer: {
          tabs: [
            {
              tabRenderer: {
                endpoint: { browseEndpoint: { browseId: 'FEwhat_to_watch' } },
                content: {
                  richGridRenderer: {
                    contents: [
                      makeRichLockup('rawLow', '12', '12 vues'),
                      makeRichLockup('rawOk', '12\u00a0k', '12 mille\u00a0vues'),
                    ],
                  },
                },
              },
            },
          ],
        },
      },
    }),
    cfgOn
  );
  const homeParsed = JSON.parse(homeRaw.text);
  assert.deepEqual(
    homeParsed.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents.map(
      (x) => x.richItemRenderer.content.lockupViewModel.contentId
    ),
    ['rawOk']
  );
});

test('net-pipeline wraps /youtubei/v1/next res.json() for Watch sidebar and continuation filtering, and sanitizeConfig bounds minRecViews', async () => {
  assert.equal(sanitizeConfig({ hideLowViewRecs: true, minRecViews: 10 }).minRecViews, 50);
  assert.equal(sanitizeConfig({ hideLowViewRecs: true, minRecViews: 999999 }).minRecViews, 100000);
  assert.equal(isLowViewRecommendation(makeLockupCard('v0', '0', 'Aucune vue'), { hideLowViewRecs: false, minRecViews: 500 }), false);

  const config = { ...DEFAULT_CONFIG, enabled: true, trimWatchPayload: false, hideLowViewRecs: true, minRecViews: 500 };
  const stats = createStats();
  const contPayload = {
    onResponseReceivedEndpoints: [
      {
        appendContinuationItemsAction: {
          targetId: 'watch-next-feed',
          continuationItems: [
            makeLockupCard('contLow', '88', '88 vues'),
            makeLockupCard('contOk', '4,5\u00a0k', '4,5 mille\u00a0vues'),
          ],
        },
      },
    ],
  };
  const fakeWin = {
    location: { href: 'https://www.youtube.com/watch?v=abc12345678', pathname: '/watch' },
    fetch: async () => ({
      status: 200,
      async json() {
        return structuredClone(contPayload);
      },
    }),
  };
  const ctx = {
    win: fakeWin,
    config,
    stats,
    natives: { fetch: fakeWin.fetch },
    onWatchNextParsed(wn) {
      trimWatchNextObject(wn, config);
    },
    onFeedParsed(feed) {
      stripAdsFromFeedData(feed, config, { isHomePath: false, isWatchPath: true });
    },
  };
  installNetPipeline(ctx, {});

  const res = await fakeWin.fetch('https://www.youtube.com/youtubei/v1/next?prettyPrint=false', { method: 'POST', body: '{}' });
  const data = await res.json();
  const items = data.onResponseReceivedEndpoints[0].appendContinuationItemsAction.continuationItems;
  assert.deepEqual(items.map((x) => x.lockupViewModel.contentId), ['contOk']);

  // trimInitialDataObject also runs when trimWatchPayload is false but hideLowViewRecs is true
  const coldHome = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              endpoint: { browseEndpoint: { browseId: 'FEwhat_to_watch' } },
              content: {
                richGridRenderer: {
                  contents: [
                    makeRichLockup('coldLow', '10', '10 vues'),
                    makeRichLockup('coldOk', '5\u00a0k', '5 mille\u00a0vues'),
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };
  trimInitialDataObject(coldHome, config, { isHomePath: true });
  assert.deepEqual(
    coldHome.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents.map(
      (x) => x.richItemRenderer.content.lockupViewModel.contentId
    ),
    ['coldOk']
  );
});
