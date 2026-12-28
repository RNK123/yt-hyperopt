import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG, sanitizeConfig } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import {
  extractRecommendationViewCount,
  extractShortsPlayerMeta,
  isHomeFeedBrowseData,
  isLowViewRecommendation,
  parseViewCountText,
} from '../src/core/payload-trimmer/low-view-filter.js';
import { stripAdsFromFeedData, trimInitialDataObject, trimWatchNextObject } from '../src/core/payload-trimmer/feed-ads.js';
import { trimBrowseOrSearchPayload, trimWatchNextPayload } from '../src/core/payload-trimmer/raw-json.js';
import { installNetPipeline } from '../src/core/net-pipeline.js';
import { installDeferredShortsLowView } from '../src/core/polymer-optimizer/shorts-low-view.js';
import { CORE_BOOT_FILES, CORE_DEFERRED_FILES } from '../scripts/build.mjs';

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

test('extractShortsPlayerMeta parses /player videoDetails, reel_item_watch engagementPanels, viewCountEntityKey, and subscription state', () => {
  // 1. /player videoDetails
  assert.deepEqual(
    extractShortsPlayerMeta({ videoDetails: { videoId: 'LowShort001', viewCount: '2', isLiveContent: false } }),
    { videoId: 'LowShort001', views: 2, isLive: false, isSubscribed: null }
  );
  assert.deepEqual(
    extractShortsPlayerMeta({ videoDetails: { videoId: 'ZeroShort01', viewCount: '0' } }),
    { videoId: 'ZeroShort01', views: 0, isLive: false, isSubscribed: null }
  );
  assert.deepEqual(
    extractShortsPlayerMeta({ videoDetails: { videoId: 'LiveShort01', viewCount: '12', isLive: true } }),
    { videoId: 'LiveShort01', views: null, isLive: true, isSubscribed: null }
  );
  // 1b. /player microformat fallback (desktop Shorts omit videoDetails.viewCount) + reject short dummy IDs like "ux"
  assert.deepEqual(
    extractShortsPlayerMeta({
      videoDetails: { videoId: 'Zn9_Zo2eHBE', isLiveContent: false },
      microformat: { playerMicroformatRenderer: { viewCount: '197' } },
    }),
    { videoId: 'Zn9_Zo2eHBE', views: 197, isLive: false, isSubscribed: null }
  );
  assert.deepEqual(
    extractShortsPlayerMeta({
      videoDetails: { videoId: 'LiveMicro01' },
      microformat: { playerMicroformatRenderer: { viewCount: '15', liveBroadcastDetails: { isLiveNow: true } } },
    }),
    { videoId: 'LiveMicro01', views: null, isLive: true, isSubscribed: null }
  );
  assert.deepEqual(
    extractShortsPlayerMeta({ videoDetails: { videoId: 'ux', viewCount: '49' } }),
    { videoId: null, views: 49, isLive: false, isSubscribed: null }
  );
  // 1c. URL-encoded likeStatusEntity key fallback for videoId when viewCountFactoidRenderer is absent
  assert.deepEqual(
    extractShortsPlayerMeta({
      engagementPanels: [
        {
          engagementPanelSectionListRenderer: {
            content: {
              structuredDescriptionContentRenderer: {
                items: [{ videoDescriptionHeaderRenderer: { views: { simpleText: '197\u00a0vues' } } }],
              },
            },
          },
        },
      ],
      frameworkUpdates: {
        entityBatchUpdate: {
          mutations: [{ payload: { likeStatusEntity: { key: 'EgtabjlfWm8yZUhCRSA-KAE%3D' } } }],
        },
      },
    }),
    { videoId: 'Zn9_Zo2eHBE', views: 197, isLive: false, isSubscribed: null }
  );

  // 2. reel_item_watch engagementPanels + base64 viewCountEntityKey + subscriptionStateEntity
  const riw = {
    overlay: { reelPlayerOverlayRenderer: {} },
    engagementPanels: [
      {
        engagementPanelSectionListRenderer: {
          targetId: 'engagement-panel-structured-description',
          content: {
            structuredDescriptionContentRenderer: {
              items: [
                {
                  videoDescriptionHeaderRenderer: {
                    views: { simpleText: '2\u00a0vues' },
                    factoid: [
                      {
                        viewCountFactoidRenderer: {
                          viewCountEntityKey: 'EgtVZFM0Y29Xd2wzNCDCASgB',
                          factoid: { factoidRenderer: { value: { simpleText: '2' }, accessibilityText: '2\u00a0vues' } },
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    ],
    frameworkUpdates: {
      entityBatchUpdate: {
        mutations: [{ payload: { subscriptionStateEntity: { subscribed: true } } }],
      },
    },
  };
  assert.deepEqual(extractShortsPlayerMeta(riw), {
    videoId: 'UdS4coWwl34',
    views: 2,
    isLive: false,
    isSubscribed: true,
  });

  // 3. Legacy reelItemRenderer in extractRecommendationViewCount
  assert.equal(
    extractRecommendationViewCount({ reelItemRenderer: { videoId: 'r1', viewCountText: { simpleText: '2 vues' } } }),
    2
  );
});

test('net-pipeline captures Shorts view counts from /player and /reel_item_watch only when hideLowViewRecs is enabled', async () => {
  const captured = [];
  const config = { ...DEFAULT_CONFIG, enabled: true, trimWatchPayload: false, hideLowViewRecs: true, minRecViews: 1000 };
  const fakeWin = {
    location: { href: 'https://www.youtube.com/shorts/ShortVid001', pathname: '/shorts/ShortVid001' },
    fetch: async (url) => ({
      status: 200,
      async json() {
        if (String(url).includes('/player')) {
          return { videoDetails: { videoId: 'ShortVid001', viewCount: '2' } };
        }
        return {
          overlay: { reelPlayerOverlayRenderer: {} },
          engagementPanels: [
            {
              engagementPanelSectionListRenderer: {
                content: {
                  structuredDescriptionContentRenderer: {
                    items: [{ videoDescriptionHeaderRenderer: { views: { simpleText: '45\u00a0vues' } } }],
                  },
                },
              },
            },
          ],
        };
      },
    }),
  };
  const ctx = {
    win: fakeWin,
    config,
    stats: createStats(),
    natives: { fetch: fakeWin.fetch },
    onShortsMetaParsed(data, fallbackVid) {
      const m = extractShortsPlayerMeta(data);
      captured.push({ videoId: m?.videoId || fallbackVid, views: m?.views });
    },
  };
  installNetPipeline(ctx, {});

  const pRes = await fakeWin.fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', { method: 'POST', body: '{}' });
  await pRes.json();
  const rRes = await fakeWin.fetch('https://www.youtube.com/youtubei/v1/reel/reel_item_watch?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({ playerRequest: { videoId: 'ShortVid002' }, disablePlayerResponse: true }),
  });
  await rRes.json();

  assert.deepEqual(captured, [
    { videoId: 'ShortVid001', views: 2 },
    { videoId: 'ShortVid002', views: 45 },
  ]);
});

test('shorts-low-view auto-skips low-view Shorts, respects direction, subscriptions, source exemptions, dedup, and cap', () => {
  assert.equal(CORE_BOOT_FILES.includes('src/core/polymer-optimizer/shorts-low-view.js'), false);
  assert.equal(CORE_DEFERRED_FILES.includes('src/core/polymer-optimizer/shorts-low-view.js'), true);

  const listeners = new Map();
  const docListeners = new Map();
  const jumps = [];
  let subscribedDom = false;
  let shortsEl = {
    index: 0,
    cowCarousel: true,
    getShortAtIndex: (idx) => idx >= 0 && idx < 20,
    carouselScrollToIndex(idx, behavior) {
      jumps.push({ idx, behavior });
      shortsEl.index = idx;
    },
  };
  const timers = [];
  const win = {
    location: { pathname: '/shorts/LowShort001', href: 'https://www.youtube.com/shorts/LowShort001' },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    setTimeout(fn) {
      timers.push(fn);
      return timers.length;
    },
    clearTimeout() {},
  };
  const emit = (type, ev = {}) => {
    for (const fn of listeners.get(type) || []) fn(ev);
  };
  const doc = {
    querySelector(sel) {
      if (sel === 'ytd-shorts') return shortsEl;
      if (sel.includes('ytd-reel-video-renderer[is-active]')) {
        return {
          querySelector: (subSel) => (subscribedDom && subSel.includes('[subscribed]') ? {} : null),
        };
      }
      return null;
    },
    getElementById() {
      return null;
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };
  const config = { ...DEFAULT_CONFIG, enabled: true, hideLowViewRecs: true, minRecViews: 1000 };
  const stats = createStats();
  const shortsMetaCache = new Map();
  const ctx = {
    win,
    doc,
    config,
    stats,
    natives: { setTimeout: win.setTimeout, clearTimeout: win.clearTimeout },
    shortsMetaCache,
  };

  installDeferredShortsLowView(ctx);

  // 1. Metadata arrives for active 2-view Short -> auto-skips to index 1
  shortsMetaCache.set('LowShort001', { videoId: 'LowShort001', views: 2, isLive: false, isSubscribed: false });
  ctx.onShortsMetaUpdated('LowShort001');
  assert.deepEqual(jumps, [{ idx: 1, behavior: 'instant' }]);
  assert.equal(stats.payloadItemsTrimmed, 1);

  // 2. Duplicate callback for same videoId within dedup window must NOT double-skip
  ctx.onShortsMetaUpdated('LowShort001');
  assert.equal(jumps.length, 1);

  // 3. Good Short (50k views) stays put
  win.location.pathname = '/shorts/GoodShort02';
  shortsMetaCache.set('GoodShort02', { videoId: 'GoodShort02', views: 50000, isLive: false, isSubscribed: false });
  emit('yt-navigate-finish');
  assert.equal(jumps.length, 1);

  // 4. Subscribed channel's 2-view Short is NEVER skipped
  shortsEl.index = 2;
  win.location.pathname = '/shorts/SubShort003';
  shortsMetaCache.set('SubShort003', { videoId: 'SubShort003', views: 2, isLive: false, isSubscribed: true });
  emit('yt-navigate-finish');
  assert.equal(jumps.length, 1);

  // 5. Scrolling UP onto a low-view Short skips backward (-1) instead of trapping user
  shortsEl.index = 3;
  emit('wheel', { deltaY: -100 });
  win.location.pathname = '/shorts/LowBack0004';
  shortsMetaCache.set('LowBack0004', { videoId: 'LowBack0004', views: 5, isLive: false, isSubscribed: false });
  emit('yt-navigate-finish');
  assert.deepEqual(jumps[jumps.length - 1], { idx: 2, behavior: 'instant' });

  // 6. Entering Shorts from a channel page exempts the entire channel Shorts session
  win.location.pathname = '/@creator/shorts';
  emit('yt-navigate-finish');
  emit('yt-navigate-start', { detail: { url: '/shorts/ChanShort01' } });
  win.location.pathname = '/shorts/ChanShort01';
  shortsEl.index = 0;
  shortsMetaCache.set('ChanShort01', { videoId: 'ChanShort01', views: 1, isLive: false, isSubscribed: false });
  emit('yt-navigate-finish');
  assert.equal(jumps.length, 2);

  // 6b. Clicking global sidebar /shorts (no videoId) from a channel page must NOT exempt the session
  win.location.pathname = '/@creator';
  emit('yt-navigate-finish');
  emit('yt-navigate-start', { detail: { url: '/shorts' } });
  win.location.pathname = '/shorts/GlobalLow01';
  shortsEl.index = 0;
  shortsMetaCache.set('GlobalLow01', { videoId: 'GlobalLow01', views: 197, isLive: false, isSubscribed: false });
  emit('yt-navigate-finish');
  assert.deepEqual(jumps[jumps.length - 1], { idx: 1, behavior: 'instant' });

  // 7. Entering Shorts from Subscriptions exempts only the clicked Short; next Short IS filtered
  win.location.pathname = '/feed/subscriptions';
  emit('yt-navigate-finish');
  emit('yt-navigate-start', { detail: { url: '/shorts/SubClick001' } });
  win.location.pathname = '/shorts/SubClick001';
  shortsEl.index = 0;
  shortsMetaCache.set('SubClick001', { videoId: 'SubClick001', views: 3, isLive: false, isSubscribed: false });
  emit('yt-navigate-finish');
  assert.equal(jumps.length, 3);

  shortsEl.index = 1;
  emit('wheel', { deltaY: 100 });
  win.location.pathname = '/shorts/NextRecLow1';
  shortsMetaCache.set('NextRecLow1', { videoId: 'NextRecLow1', views: 4, isLive: false, isSubscribed: false });
  emit('yt-navigate-finish');
  assert.deepEqual(jumps[jumps.length - 1], { idx: 2, behavior: 'instant' });

  // 8. Circuit breaker caps consecutive auto-skips at 8
  emit('wheel', { deltaY: 100 });
  const beforeCap = jumps.length;
  for (let i = 0; i < 12; i++) {
    const vid = `CapLow000${String(i).padStart(2, '0')}`;
    shortsEl.index = i;
    win.location.pathname = `/shorts/${vid}`;
    shortsMetaCache.set(vid, { videoId: vid, views: 1, isLive: false, isSubscribed: false });
    emit('yt-navigate-finish');
  }
  assert.equal(jumps.length - beforeCap, 8);
});

test('shorts-low-view handles sidebar pre-seeded Shorts nav from channel, unserializedPrefetchData fallback, and keyed subscription mutations', () => {
  // 1. Multi-mutation frameworkUpdates must match subscribeStateEntityStoreKey instead of unrelated subscribed channel
  const keyedRiw = {
    overlay: {
      reelPlayerOverlayRenderer: {
        playerOverlay: {
          reelPlayerOverlayViewModel: {
            metapanel: {
              reelMetapanelViewModel: {
                metadataItems: [
                  {
                    reelChannelBarViewModel: {
                      subscribeStateEntityStoreKey: 'EhhVQ2M1YnJzSjEyX2NhZ3VqWENMbkFlblEgMygB',
                    },
                  },
                ],
              },
            },
          },
        },
      },
    },
    engagementPanels: [
      {
        engagementPanelSectionListRenderer: {
          content: {
            structuredDescriptionContentRenderer: {
              items: [
                {
                  videoDescriptionHeaderRenderer: {
                    views: { simpleText: '59\u00a0vues' },
                    factoid: [
                      {
                        viewCountFactoidRenderer: {
                          viewCountEntityKey: 'EgtPZWtyOXFMdG9NRSDCASgB',
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    ],
    frameworkUpdates: {
      entityBatchUpdate: {
        mutations: [
          { entityKey: 'EhhVQ1VOUkVMQVRFRF9DSEFOTkVMIDMoAQ%3D%3D', payload: { subscriptionStateEntity: { subscribed: true } } },
          { entityKey: 'EhhVQ2M1YnJzSjEyX2NhZ3VqWENMbkFlblEgMygB', payload: { subscriptionStateEntity: { subscribed: false } } },
        ],
      },
    },
  };
  assert.deepEqual(extractShortsPlayerMeta(keyedRiw), {
    videoId: 'Oekr9qLtoME',
    views: 59,
    isLive: false,
    isSubscribed: false,
  });

  // 2. Clicking sidebar Shorts entry (href=null, detail.url='/shorts/<preseeded>') from channel page must NOT exempt session,
  //    AND clicking sidebar Shorts while already in an exempt channel session must clear exemptSession,
  //    AND unserializedPrefetchData inside shortsEl.__data.shortsProcessedSequence provides fallback view count,
  //    AND subscribed="false" DOM attribute must not falsely exempt the Short.
  const winListeners = new Map();
  const docListeners = new Map();
  const jumps = [];
  let throttleStops = 0;
  const shortsEl = {
    index: 0,
    cowCarousel: true,
    scrollToVideoThrottle: { stop() { throttleStops += 1; } },
    getShortAtIndex: (idx) => idx >= 0 && idx < 20,
    carouselScrollToIndex(idx, behavior) {
      jumps.push({ idx, behavior });
      shortsEl.index = idx;
    },
    __data: {
      shortsProcessedSequence: [
        {
          command: {
            reelWatchEndpoint: {
              videoId: 'PrefLow0001',
              unserializedPrefetchData: {
                playerResponse: {
                  videoDetails: { videoId: 'PrefLow0001' },
                  microformat: { playerMicroformatRenderer: { viewCount: '59' } },
                },
              },
            },
          },
        },
      ],
    },
  };
  const win = {
    location: { pathname: '/@WatchfulMoon-e9u/shorts', href: 'https://www.youtube.com/@WatchfulMoon-e9u/shorts' },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    setTimeout() { return 1; },
    clearTimeout() {},
  };
  const emitWin = (type, ev = {}) => {
    for (const fn of winListeners.get(type) || []) fn(ev);
  };
  const emitDoc = (type, ev = {}) => {
    for (const fn of docListeners.get(type) || []) fn(ev);
  };
  const doc = {
    querySelector(sel) {
      if (sel === 'ytd-shorts') return shortsEl;
      if (sel.includes('ytd-reel-video-renderer[is-active]')) {
        return {
          querySelectorAll: () => [{ getAttribute: (k) => (k === 'subscribed' ? 'false' : null), subscribed: false }],
        };
      }
      return null;
    },
    getElementById() { return null; },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };
  const config = { ...DEFAULT_CONFIG, enabled: true, hideLowViewRecs: true, minRecViews: 1000 };
  const stats = createStats();
  const shortsMetaCache = new Map();
  const ctx = {
    win,
    doc,
    config,
    stats,
    natives: { setTimeout: win.setTimeout, clearTimeout: win.clearTimeout },
    shortsMetaCache,
    onShortsMetaParsed(obj, fb) {
      const m = extractShortsPlayerMeta(obj);
      const vid = m?.videoId || fb;
      if (vid && m) shortsMetaCache.set(vid, { ...m, videoId: vid });
    },
  };

  installDeferredShortsLowView(ctx);

  // Sidebar Shorts guide entry click (href=null, title="Shorts") from channel page with pre-seeded videoId in yt-navigate-start
  const fakeGuideEntry = {
    querySelector: (s) => (s === 'a' ? { getAttribute: (k) => (k === 'title' ? 'Shorts' : null) } : null),
    textContent: 'Shorts',
  };
  const fakeClickTarget = {
    closest: (sel) => (sel.includes('ytd-guide-entry-renderer') ? fakeGuideEntry : null),
  };
  emitDoc('pointerdown', { target: fakeClickTarget });
  emitWin('yt-navigate-start', {
    detail: {
      url: '/shorts/PrefLow0001',
      endpoint: { reelWatchEndpoint: { videoId: 'PrefLow0001' } },
    },
  });
  win.location.pathname = '/shorts/PrefLow0001';
  shortsEl.index = 0;
  emitWin('yt-navigate-finish');

  assert.equal(jumps.length, 1);
  assert.equal(jumps[0].idx, 1);
  assert.equal(jumps[0].behavior, 'instant');
  assert.equal(throttleStops, 0);

  // Enter channel Shorts (exempt): an early yt-page-data-updated before URL switches must NOT wipe exemptSession!
  win.location.pathname = '/@WatchfulMoon-e9u/shorts';
  emitWin('yt-navigate-finish');
  emitWin('yt-navigate-start', { detail: { url: '/shorts/ChanExempt1' } });
  emitWin('yt-page-data-updated'); // fires while pathname is still /@WatchfulMoon-e9u/shorts
  win.location.pathname = '/shorts/ChanExempt1';
  shortsEl.index = 0;
  shortsMetaCache.set('ChanExempt1', { videoId: 'ChanExempt1', views: 5, isLive: false, isSubscribed: false });
  ctx.onShortsMetaUpdated('ChanExempt1');
  emitWin('yt-navigate-finish');
  assert.equal(jumps.length, 1);

  emitDoc('click', { target: fakeClickTarget });
  emitWin('yt-navigate-start', { detail: { url: '/shorts/GlobalLow02' } });
  win.location.pathname = '/shorts/GlobalLow02';
  shortsEl.index = 0;
  shortsMetaCache.set('GlobalLow02', { videoId: 'GlobalLow02', views: 12, isLive: false, isSubscribed: false });
  emitWin('yt-navigate-finish');
  assert.equal(jumps.length, 2);
  assert.equal(jumps[1].idx, 1);
  assert.equal(throttleStops, 0);
});

test('bootstrap onFeedParsed ingests reel_watch_sequence unserializedPrefetchData into shortsMetaCache via JSON.parse', async () => {
  const { bootHyperOpt } = await import('../src/core/bootstrap.js');
  const fakeStorage = {
    getItem() {
      return JSON.stringify({ configVersion: 17, cdnPreconnect: false, hideLowViewRecs: true, minRecViews: 1000 });
    },
    setItem() {},
  };
  const fakeWin = {
    location: { href: 'https://www.youtube.com/shorts/InitShort01', pathname: '/shorts/InitShort01', origin: 'https://www.youtube.com' },
    document: {
      readyState: 'complete',
      documentElement: { setAttribute() {}, removeAttribute() {}, style: {} },
      head: { appendChild() {} },
      createElement: () => ({ setAttribute() {} }),
      addEventListener() {},
      removeEventListener() {},
    },
    localStorage: fakeStorage,
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    fetch: async () => ({ status: 200, async json() { return {}; } }),
  };
  fakeWin.top = fakeWin;
  bootHyperOpt(fakeWin, { skipDeferred: true });
  const boot = fakeWin[Symbol.for('ytho.boot.v1')];
  assert.ok(boot?.ctx?.shortsMetaCache);

  const seqPayload = JSON.stringify({
    responseContext: {},
    entries: [
      {
        command: {
          reelWatchEndpoint: {
            videoId: 'SeqPref0001',
            unserializedPrefetchData: {
              playerResponse: {
                videoDetails: { videoId: 'SeqPref0001' },
                microformat: { playerMicroformatRenderer: { viewCount: '59' } },
              },
              reelItemWatchResponse: {
                overlay: { reelPlayerOverlayRenderer: {} },
                engagementPanels: [
                  {
                    engagementPanelSectionListRenderer: {
                      content: {
                        structuredDescriptionContentRenderer: {
                          items: [{ videoDescriptionHeaderRenderer: { views: { simpleText: '59\u00a0vues' } } }],
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      },
    ],
  });

  fakeWin.JSON.parse(seqPayload);
  const cached = boot.ctx.shortsMetaCache.get('SeqPref0001');
  assert.ok(cached);
  assert.equal(cached.views, 59);
  assert.equal(cached.isLive, false);
});
