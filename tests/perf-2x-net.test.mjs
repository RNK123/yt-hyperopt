import test from 'node:test';
import assert from 'node:assert/strict';

import {
  trimBrowseOrSearchPayload,
  trimWatchNextPayload,
  trimAccountMenuObject,
  extractCommentsTokenFromWatchNext,
} from '../src/core/payload-trimmer.js';
import { classifyTelemetryUrl } from '../src/core/telemetry-silencer.js';
import {
  cleanPlayerResponseObject,
  patchPlaybackPayload,
} from '../src/core/player-shield/payload.js';
import {
  bytesIncludesAscii,
  extractGooglevideoOriginsFromBytes,
} from '../src/core/watch-turbo/stream-scanner.js';
import {
  extractWatchTarget,
  extractBrowseTarget,
  extractShortsId,
} from '../src/core/watch-turbo/extractors.js';

const CFG = {
  enabled: true,
  trimWatchPayload: true,
  silenceTelemetry: true,
  disableAmbientMode: false,
  cleanMenus: true,
  maxInitialSidebarItems: 12,
};

test('SWAR extractGooglevideoOriginsFromBytes matches exact origins across alignments & case', () => {
  const samples = [
    '{"a":"https://rr1---sn-abc123.googlevideo.com/videoplayback?id=1","b":"https://RR2---SN-XYZ.GOOGLEVIDEO.COM/videoplayback?id=2"}',
    'x{"u":"https:\\/\\/rr3---sn-escaped.googlevideo.com\\/videoplayback"}',
    'xx{"u":"https://rr4---sn-align2.googlevideo.com/videoplayback"}',
    'xxx{"u":"https://rr5---sn-align3.googlevideo.com/videoplayback"}',
  ];
  const enc = new TextEncoder();
  assert.deepEqual(extractGooglevideoOriginsFromBytes(enc.encode(samples[0]), 2), [
    'https://rr1---sn-abc123.googlevideo.com',
    'https://rr2---sn-xyz.googlevideo.com',
  ]);
  assert.deepEqual(extractGooglevideoOriginsFromBytes(enc.encode(samples[1]), 2), [
    'https://rr3---sn-escaped.googlevideo.com',
  ]);
  assert.deepEqual(extractGooglevideoOriginsFromBytes(enc.encode(samples[2]), 2), [
    'https://rr4---sn-align2.googlevideo.com',
  ]);
  assert.deepEqual(extractGooglevideoOriginsFromBytes(enc.encode(samples[3]), 2), [
    'https://rr5---sn-align3.googlevideo.com',
  ]);
  assert.equal(bytesIncludesAscii(enc.encode(samples[0]), enc.encode('googlevideo.com')), true);
});

test('classifyTelemetryUrl preserves YouTube APIs and silences telemetry identically', () => {
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/youtubei/v1/log_event?alt=json'), 'json200');
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/youtubei/v1/log_interaction?alt=json'), 'json200');
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/youtubei/v1/pcs/activeview?x=1'), 'json200');
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/youtubei/v1/error_204?x=1'), 'json200');
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/youtubei/v1/live_chat/get_live_chat'), null);
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/youtubei/v1/player?prettyPrint=false'), null);
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/youtubei/v1/next?prettyPrint=false'), null);
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/api/stats/qoe?docid=abc'), 'empty204');
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/api/stats/watchtime?docid=abc'), null);
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/pagead/interaction/?ai=1'), 'empty204');
  assert.equal(classifyTelemetryUrl('https://rr1---sn-abc.googlevideo.com/videoplayback?id=1'), null);
  assert.equal(classifyTelemetryUrl('https://play.google.com/log?format=json'), 'json200');
  assert.equal(classifyTelemetryUrl('/generate_204?conn=3'), 'empty204');
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/youtubei/v1/log_event/../player'), null);
});

test('extractWatchTarget, extractShortsId, extractBrowseTarget handle fast-path and fallback identically', () => {
  assert.deepEqual(extractWatchTarget('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123&index=2&t=42s'), {
    videoId: 'dQw4w9WgXcQ',
    playlistId: 'PL123',
    playlistIndex: 2,
    startTimeSecs: 42,
  });
  assert.equal(extractWatchTarget('https://www.youtube.com/watch?v=dQw4w9WgXcQ&lc=Ugz123'), null);
  assert.equal(extractShortsId('https://www.youtube.com/shorts/abcdefghijk'), 'abcdefghijk');
  assert.equal(extractShortsId('https://www.youtube.com/shorts/abcdefghijk/extra'), 'abcdefghijk');
  assert.equal(extractShortsId('https://www.youtube.com/shorts/short'), null);
  assert.deepEqual(extractBrowseTarget('https://www.youtube.com/feed/subscriptions'), { browseId: 'FEsubscriptions' });
  assert.deepEqual(extractBrowseTarget('https://www.youtube.com/playlist?list=PLxyz'), { browseId: 'VLPLxyz' });
});

test('cleanPlayerResponseObject and patchPlaybackPayload produce exact expected output', () => {
  const pr = {
    responseContext: { serviceTrackingParams: [{ service: 'CSI' }] },
    playabilityStatus: { status: 'OK' },
    videoDetails: { videoId: 'vid12345678' },
    adPlacements: [{ a: 1 }],
    adSlots: [{ b: 2 }],
    playerAds: [{ c: 3 }],
    adBreakHeartbeatParams: 'hb',
    adThrottlingParameters: {},
    playbackTracking: {
      videostatsPlaybackUrl: { baseUrl: '/api/stats/playback' },
      qoeUrl: { baseUrl: '/api/stats/qoe' },
      atrUrl: { baseUrl: '/api/stats/atr' },
    },
    playerConfig: { audioConfig: { muteOnStart: true } },
    messages: [{ youThereRenderer: {} }, { otherRenderer: {} }],
  };
  const r = cleanPlayerResponseObject(pr, 'param_first', true);
  assert.equal(r.cleaned, true);
  assert.equal(r.videoId, 'vid12345678');
  assert.equal('adPlacements' in pr, false);
  assert.equal('qoeUrl' in pr.playbackTracking, false);
  assert.equal('videostatsPlaybackUrl' in pr.playbackTracking, true);
  assert.equal(pr.messages.length, 1);

  const req = {
    videoId: 'vid12345678',
    context: {
      client: {
        clientName: 'WEB',
        clientScreen: 'WATCH',
        userAgent: 'Mozilla/5.0; channel',
        configInfo: { appInstallData: 'secret', other: 1 },
      },
    },
    playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
  };
  const patched = patchPlaybackPayload(req, 'param_first', { now: 1700000000000 });
  assert.equal(patched.modified, true);
  assert.equal(patched.payload.params, 'eAFgAQ');
  assert.equal(patched.payload.context.client.userAgent, 'Mozilla/5.0');
  assert.equal('appInstallData' in patched.payload.context.client.configInfo, false);
});

test('trimAccountMenuObject strips _CAIRO and non-_CAIRO hidden icons identically', () => {
  const menu = {
    actions: [
      {
        openPopupAction: {
          popup: {
            multiPageMenuRenderer: {
              style: 'MULTI_PAGE_MENU_STYLE_TYPE_ACCOUNT',
              sections: [
                {
                  multiPageMenuSectionRenderer: {
                    items: [
                      { compactLinkRenderer: { icon: { iconType: 'YOUTUBE_STUDIO_CAIRO' } } },
                      { compactLinkRenderer: { icon: { iconType: 'HELP' } } },
                      { compactLinkRenderer: { icon: { iconType: 'SETTINGS' } } },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    ],
  };
  const res = trimAccountMenuObject(menu, CFG);
  assert.equal(res.trimmedItems, 2);
  assert.equal(menu.actions[0].openPopupAction.popup.multiPageMenuRenderer.sections[0].multiPageMenuSectionRenderer.items.length, 1);
});

test('trimBrowseOrSearchPayload and trimWatchNextPayload preserve expected trimming', () => {
  const browseJson = JSON.stringify({
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                richGridRenderer: {
                  contents: [
                    { richItemRenderer: { content: { adSlotRenderer: { id: 1 } } } },
                    { richItemRenderer: { content: { videoRenderer: { videoId: 'keep1' } } } },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  });
  const bRes = trimBrowseOrSearchPayload(browseJson, CFG);
  assert.equal(bRes.trimmedItems, 1);
  assert.equal(bRes.text.includes('adSlotRenderer'), false);
  assert.equal(bRes.text.includes('keep1'), true);

  const wnObj = {
    playerAds: [{ a: 1 }],
    contents: {
      twoColumnWatchNextResults: {
        results: {
          results: {
            contents: [
              {
                itemSectionRenderer: {
                  targetId: 'comments-section',
                  contents: [
                    { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: 'Eg0SC3ZpZGVv_123456789' } } } },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  };
  assert.equal(extractCommentsTokenFromWatchNext(wnObj), 'Eg0SC3ZpZGVv_123456789');
  const wnRes = trimWatchNextPayload(JSON.stringify(wnObj), CFG);
  assert.equal(wnRes.trimmedItems, 1);
  assert.equal(wnRes.text.includes('playerAds'), false);
});
