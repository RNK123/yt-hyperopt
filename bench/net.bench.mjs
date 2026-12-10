import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

import {
  trimBrowseOrSearchPayload,
  trimWatchNextPayload,
  trimAccountMenuObject,
  trimGuideObject,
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

const DEFAULT_CONFIG = {
  enabled: true,
  trimWatchPayload: true,
  silenceTelemetry: true,
  disableAmbientMode: false,
  cleanMenus: true,
  maxInitialSidebarItems: 12,
};

function makePadding(seed, len) {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-';
  let s = '';
  for (let i = 0; i < len; i++) {
    s += chars[(seed * 31 + i * 17) % chars.length];
  }
  return s;
}

function makeBrowsePayloadJson(variant, withAds) {
  const rows = [];
  for (let r = 0; r < 60; r++) {
    const items = [];
    for (let c = 0; c < 4; c++) {
      const idx = r * 4 + c;
      if (withAds && idx % 23 === 5) {
        items.push({
          richItemRenderer: {
            content: {
              adSlotRenderer: {
                adSlotMetadata: { slotId: `slot_${variant}_${idx}` },
                fulfillmentContent: { fulfilledLayout: { inFeedAdLayoutRenderer: { payload: makePadding(variant + idx, 1600) } } },
              },
            },
          },
        });
      } else {
        items.push({
          richItemRenderer: {
            content: {
              videoRenderer: {
                videoId: `vid${variant}_${String(idx).padStart(4, '0')}`,
                title: { runs: [{ text: `Realistic YouTube Video Title #${idx} variant ${variant}` }] },
                thumbnail: {
                  thumbnails: [
                    { url: `https://i.ytimg.com/vi/vid${variant}_${idx}/hqdefault.jpg`, width: 480, height: 360 },
                    { url: `https://i.ytimg.com/vi/vid${variant}_${idx}/maxresdefault.jpg`, width: 1280, height: 720 },
                  ],
                },
                descriptionSnippet: { runs: [{ text: makePadding(variant + idx, 3200) }] },
                trackingParams: makePadding(variant + idx + 7, 240),
              },
            },
          },
        });
      }
    }
    rows.push({ richGridRow: { contents: items } });
    if (withAds && r === 15) {
      rows.push({
        richSectionRenderer: {
          content: {
            brandVideoShelfRenderer: {
              title: { simpleText: 'Sponsored Shelf' },
              payload: makePadding(variant + r, 2400),
            },
          },
        },
      });
    }
  }

  const obj = {
    responseContext: {
      serviceTrackingParams: [
        { service: 'GFEEDBACK', params: [{ key: 'logged_in', value: '1' }] },
        { service: 'CSI', params: [{ key: 'c', value: 'WEB' }] },
      ],
    },
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              selected: true,
              content: {
                richGridRenderer: {
                  ...(withAds ? { masthead: { displayAdRenderer: { id: `mh_${variant}` } } } : {}),
                  contents: rows,
                },
              },
            },
          },
        ],
      },
    },
    ...(withAds
      ? {
          engagementPanels: [
            { engagementPanelSectionListRenderer: { panelIdentifier: 'engagement-panel-ads-1' } },
            { engagementPanelSectionListRenderer: { panelIdentifier: 'engagement-panel-comments' } },
          ],
        }
      : {}),
  };
  return JSON.stringify(obj);
}

function makeWatchNextPayloadJson(variant) {
  const related = [];
  for (let i = 0; i < 24; i++) {
    if (i === 2 || i === 9) {
      related.push({
        compactPromotedVideoRenderer: {
          videoId: `ad_${variant}_${i}`,
          trackingParams: makePadding(variant + i, 200),
        },
      });
    } else {
      related.push({
        compactVideoRenderer: {
          videoId: `rel_${variant}_${i}`,
          title: { simpleText: `Related video ${i} (${variant})` },
          longBylineText: { runs: [{ text: `Channel ${i}` }] },
          lengthText: { simpleText: '12:34' },
          viewCountText: { simpleText: '123K views' },
          trackingParams: makePadding(variant + i + 3, 240),
          metaBlob: makePadding(variant + i + 11, 1400),
        },
      });
    }
  }
  related.push({
    continuationItemRenderer: {
      continuationEndpoint: { continuationCommand: { token: `rel_cont_${variant}_${makePadding(variant, 32)}` } },
    },
  });

  const obj = {
    responseContext: {
      serviceTrackingParams: [{ service: 'CSI', params: [{ key: 'v', value: String(variant) }] }],
    },
    playerAds: [{ adId: `pa_${variant}` }],
    engagementPanels: [
      { engagementPanelSectionListRenderer: { panelIdentifier: 'shopping_panel_1' } },
      { engagementPanelSectionListRenderer: { panelIdentifier: 'engagement-panel-structured-description' } },
    ],
    contents: {
      twoColumnWatchNextResults: {
        results: {
          results: {
            contents: [
              { videoPrimaryInfoRenderer: { title: { runs: [{ text: `Watch video ${variant}` }] }, extra: makePadding(variant, 4000) } },
              { merchandiseShelfRenderer: { title: 'Merch', items: [1, 2, 3] } },
              {
                itemSectionRenderer: {
                  targetId: 'comments-section',
                  contents: [
                    {
                      continuationItemRenderer: {
                        continuationEndpoint: {
                          continuationCommand: { token: `Eg0SC3ZpZGVv_${variant}_${makePadding(variant, 24)}` },
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
        secondaryResults: {
          secondaryResults: {
            results: related,
          },
        },
      },
    },
  };
  return JSON.stringify(obj);
}

function makePlayerResponseObj(variant) {
  const formats = [];
  for (let i = 0; i < 20; i++) {
    formats.push({
      itag: 240 + i,
      url: `https://rr${(variant + i) % 8 + 1}---sn-abc${variant}def.googlevideo.com/videoplayback?expire=1700000000&id=${variant}_${i}&sig=${makePadding(variant + i, 120)}`,
      mimeType: 'video/mp4; codecs="avc1.640028"',
      bitrate: 1500000 + i * 100000,
      initRange: { start: '0', end: '740' },
      indexRange: { start: '741', end: '2400' },
      blob: makePadding(variant + i, 2400),
    });
  }
  return {
    responseContext: {
      serviceTrackingParams: [{ service: 'GFEEDBACK', params: [{ key: 'v', value: String(variant) }] }],
    },
    playabilityStatus: { status: 'OK', playableInEmbed: true },
    videoDetails: {
      videoId: `plyVid_${variant}`,
      title: `Player Video ${variant}`,
      lengthSeconds: '612',
      shortDescription: makePadding(variant, 2000),
    },
    adPlacements: [{ adPlacementRenderer: { config: makePadding(variant, 4000) } }],
    adSlots: [{ adSlotRenderer: { id: `as_${variant}` } }],
    playerAds: [{ playerLegacyDesktopWatchAdsRenderer: { id: `pla_${variant}` } }],
    adBreakHeartbeatParams: 'abc123',
    adThrottlingParameters: { throttled: true },
    playbackTracking: {
      videostatsPlaybackUrl: { baseUrl: 'https://www.youtube.com/api/stats/playback' },
      videostatsWatchtimeUrl: { baseUrl: 'https://www.youtube.com/api/stats/watchtime' },
      qoeUrl: { baseUrl: 'https://www.youtube.com/api/stats/qoe' },
      atrUrl: { baseUrl: 'https://www.youtube.com/api/stats/atr' },
      ptrackingUrl: { baseUrl: 'https://www.youtube.com/ptracking' },
      videostatsDelayplayUrl: { baseUrl: 'https://www.youtube.com/api/stats/delayplay' },
      youtubeRemarketingUrl: { baseUrl: 'https://www.youtube.com/pagead/viewthroughconversion' },
      googleRemarketingUrl: { baseUrl: 'https://www.google.com/pagead/viewthroughconversion' },
    },
    playerConfig: {
      audioConfig: { muteOnStart: true, loudnessDb: -14 },
      granularVariableSpeedConfig: { minimumPlaybackRate: 100, maximumPlaybackRate: 100 },
    },
    messages: [
      { youThereRenderer: { configData: { youThereData: {} } } },
      { mealbarPromoRenderer: { messageTitle: { runs: [{ text: 'keep' }] } } },
    ],
    streamingData: { adaptiveFormats: formats },
  };
}

function makePlaybackRequestPayload(variant) {
  return {
    videoId: `reqVid_${variant}`,
    context: {
      client: {
        clientName: 'WEB',
        clientVersion: '2.20260101.00.00',
        clientScreen: 'WATCH',
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36; channel',
        configInfo: { appInstallData: `install_${variant}`, coldConfigData: 'xyz' },
        mainAppWebInfo: { graftUrl: `/watch?v=reqVid_${variant}` },
      },
    },
    playbackContext: {
      contentPlaybackContext: {
        html5Preference: 'HTML5_PREF_WANTS',
        referer: `https://www.youtube.com/watch?v=reqVid_${variant}`,
      },
    },
  };
}

function makeTelemetryUrlBatch() {
  const urls = [];
  for (let i = 0; i < 200; i++) {
    const mod = i % 10;
    if (mod === 0) urls.push(`https://www.youtube.com/youtubei/v1/log_event?alt=json&k=${i}`);
    else if (mod === 1) urls.push(`https://www.youtube.com/api/stats/qoe?docid=abc${i}&fmt=248`);
    else if (mod === 2) urls.push(`https://www.youtube.com/youtubei/v1/player?prettyPrint=false&v=${i}`);
    else if (mod === 3) urls.push(`https://www.youtube.com/api/stats/watchtime?docid=abc${i}&st=10`);
    else if (mod === 4) urls.push(`https://www.youtube.com/pagead/interaction/?ai=xyz${i}`);
    else if (mod === 5) urls.push(`https://rr${(i % 5) + 1}---sn-xyz.googlevideo.com/videoplayback?id=${i}`);
    else if (mod === 6) urls.push(`https://play.google.com/log?format=json&hasfast=true&i=${i}`);
    else if (mod === 7) urls.push(`/generate_204?conn=3&i=${i}`);
    else if (mod === 8) urls.push(`https://www.youtube.com/youtubei/v1/next?prettyPrint=false&i=${i}`);
    else urls.push(`https://www.youtube.com/ptracking?html5=1&video_id=vid${i}`);
  }
  return urls;
}

function makeWatchUrlBatch() {
  const urls = [];
  for (let i = 0; i < 100; i++) {
    const mod = i % 5;
    if (mod === 0) urls.push(`https://www.youtube.com/watch?v=dQw4w9WgX${String(i).padStart(2, '0')}&list=PL12345&index=${i + 1}&t=42s`);
    else if (mod === 1) urls.push(`/watch?v=abcDEF123${String(i).padStart(2, '0')}&t=1m20s`);
    else if (mod === 2) urls.push(`https://www.youtube.com/shorts/shRtId123${String(i).padStart(2, '0')}`);
    else if (mod === 3) urls.push(`https://www.youtube.com/feed/subscriptions`);
    else urls.push(`https://www.youtube.com/playlist?list=PLabcdef${i}`);
  }
  return urls;
}

function makeStreamBytes(variant) {
  const prefix = makePadding(variant, 40_000);
  const mid = makePadding(variant + 1, 30_000);
  const suffix = makePadding(variant + 2, 50_000);
  const str = `[{"responseContext":{},"playerResponse":{"blob":"${prefix}","url":"https://rr${(variant % 6) + 1}---sn-abc${variant}x.googlevideo.com/videoplayback?id=1","mid":"${mid}","url2":"https://rr${((variant + 2) % 6) + 1}---sn-def${variant}y.googlevideo.com/videoplayback?id=2","tail":"${suffix}"}}]`;
  return new TextEncoder().encode(str);
}

function makeAccountMenuObj(variant) {
  const items = [];
  for (let i = 0; i < 16; i++) {
    items.push({
      compactLinkRenderer: {
        icon: { iconType: i % 4 === 0 ? 'YOUTUBE_STUDIO_CAIRO' : i % 4 === 1 ? 'HELP' : 'SETTINGS' },
        navigationEndpoint: {
          urlEndpoint: { url: i % 4 === 0 ? `https://studio.youtube.com/channel/UC${variant}` : `https://www.youtube.com/account?v=${variant}` },
        },
      },
    });
  }
  return {
    responseContext: { serviceTrackingParams: [{ service: 'CSI', params: [] }] },
    actions: [
      {
        openPopupAction: {
          popup: {
            multiPageMenuRenderer: {
              style: 'MULTI_PAGE_MENU_STYLE_TYPE_ACCOUNT',
              header: { activeAccountHeaderRenderer: { accountName: { simpleText: `User ${variant}` } } },
              sections: [{ multiPageMenuSectionRenderer: { items } }],
            },
          },
        },
      },
    ],
  };
}

function benchCase(name, fn, { warmup = 15, samples = 9, itersPerSample = 20, prepare = null } = {}) {
  for (let i = 0; i < warmup; i++) {
    const arg = prepare ? prepare(i) : i;
    fn(arg);
  }

  const times = [];
  let totalHeap = 0;
  let heapSamples = 0;

  for (let s = 0; s < samples; s++) {
    const args = prepare ? Array.from({ length: itersPerSample }, (_, i) => prepare(s * itersPerSample + i)) : null;
    if (typeof globalThis.gc === 'function') globalThis.gc();
    const h0 = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    for (let i = 0; i < itersPerSample; i++) {
      fn(args ? args[i] : s * itersPerSample + i);
    }
    const dt = performance.now() - t0;
    const h1 = process.memoryUsage().heapUsed;
    times.push(dt / itersPerSample);
    if (h1 >= h0) {
      totalHeap += (h1 - h0) / itersPerSample;
      heapSamples += 1;
    }
  }

  times.sort((a, b) => a - b);
  const msPerOp = times[Math.floor(times.length / 2)];
  const heapBytesPerOp = heapSamples > 0 ? Math.round(totalHeap / heapSamples) : 0;
  return { name, msPerOp, heapBytesPerOp };
}

export async function run() {
  // Pre-build pools of varied inputs so memoizing a single object cannot cheat
  const browseAdsPool = Array.from({ length: 4 }, (_, i) => makeBrowsePayloadJson(i, true));
  const browseCleanPool = Array.from({ length: 4 }, (_, i) => makeBrowsePayloadJson(i + 10, false));
  const watchNextPool = Array.from({ length: 4 }, (_, i) => makeWatchNextPayloadJson(i));
  const watchNextObjs = watchNextPool.map((s) => JSON.parse(s));
  const playerPayloadPool = Array.from({ length: 4 }, (_, i) => makePlaybackRequestPayload(i));
  const telemetryUrls = makeTelemetryUrlBatch();
  const watchUrls = makeWatchUrlBatch();
  const streamBytesPool = Array.from({ length: 4 }, (_, i) => makeStreamBytes(i));
  const asciiNeedle = new TextEncoder().encode('"playerResponse"');

  const results = [];

  results.push(
    benchCase(
      'trimBrowseOrSearchPayload (ads, ~1MB)',
      (i) => {
        const res = trimBrowseOrSearchPayload(browseAdsPool[i & 3], DEFAULT_CONFIG);
        if (res.trimmedItems <= 0) throw new Error('Expected trimmed items');
      },
      { warmup: 4, samples: 7, itersPerSample: 4 }
    )
  );

  results.push(
    benchCase(
      'trimBrowseOrSearchPayload (clean, ~1MB)',
      (i) => {
        const res = trimBrowseOrSearchPayload(browseCleanPool[i & 3], DEFAULT_CONFIG);
        if (res.trimmedItems !== 0) throw new Error('Expected 0 trimmed');
      },
      { warmup: 8, samples: 9, itersPerSample: 12 }
    )
  );

  results.push(
    benchCase(
      'trimWatchNextPayload (~60KB)',
      (i) => {
        const res = trimWatchNextPayload(watchNextPool[i & 3], DEFAULT_CONFIG);
        if (res.trimmedItems <= 0) throw new Error('Expected trimmed watchNext');
      },
      { warmup: 8, samples: 9, itersPerSample: 15 }
    )
  );

  results.push(
    benchCase(
      'extractCommentsTokenFromWatchNext',
      (i) => {
        const tok = extractCommentsTokenFromWatchNext(watchNextObjs[i & 3]);
        if (!tok) throw new Error('Expected comments token');
      },
      { warmup: 20, samples: 9, itersPerSample: 5000 }
    )
  );

  results.push(
    benchCase(
      'cleanPlayerResponseObject (~80KB)',
      (obj) => {
        const res = cleanPlayerResponseObject(obj, 'param_first', true);
        if (!res.cleaned) throw new Error('Expected cleaned playerResponse');
      },
      { warmup: 10, samples: 9, itersPerSample: 50, prepare: (i) => makePlayerResponseObj(i & 3) }
    )
  );

  results.push(
    benchCase(
      'patchPlaybackPayload (param_first)',
      (i) => {
        const res = patchPlaybackPayload(playerPayloadPool[i & 3], 'param_first', { now: 1700000000000 + i });
        if (!res.modified) throw new Error('Expected modified payload');
      },
      { warmup: 20, samples: 9, itersPerSample: 200 }
    )
  );

  results.push(
    benchCase(
      'classifyTelemetryUrl (200 mixed URLs)',
      () => {
        let hits = 0;
        for (let j = 0; j < telemetryUrls.length; j++) {
          if (classifyTelemetryUrl(telemetryUrls[j]) !== null) hits += 1;
        }
        if (hits !== 120) throw new Error(`Unexpected hits: ${hits}`);
      },
      { warmup: 15, samples: 9, itersPerSample: 50 }
    )
  );

  results.push(
    benchCase(
      'extractGooglevideoOriginsFromBytes (120KB)',
      (i) => {
        const origins = extractGooglevideoOriginsFromBytes(streamBytesPool[i & 3], 2);
        if (origins.length !== 2) throw new Error(`Expected 2 origins, got ${origins.length}`);
      },
      { warmup: 15, samples: 9, itersPerSample: 40 }
    )
  );

  results.push(
    benchCase(
      'bytesIncludesAscii (120KB)',
      (i) => {
        const ok = bytesIncludesAscii(streamBytesPool[i & 3], asciiNeedle);
        if (!ok) throw new Error('Expected needle found');
      },
      { warmup: 15, samples: 9, itersPerSample: 5000 }
    )
  );

  results.push(
    benchCase(
      'extractors batch (100 mixed URLs)',
      () => {
        let count = 0;
        for (let j = 0; j < watchUrls.length; j++) {
          const u = watchUrls[j];
          if (extractWatchTarget(u) || extractShortsId(u) || extractBrowseTarget(u)) count += 1;
        }
        if (count !== 100) throw new Error(`Expected 100, got ${count}`);
      },
      { warmup: 15, samples: 9, itersPerSample: 50 }
    )
  );

  results.push(
    benchCase(
      'trimAccountMenuObject',
      (obj) => {
        const res = trimAccountMenuObject(obj, DEFAULT_CONFIG);
        if (res.trimmedItems <= 0) throw new Error('Expected trimmed menu items');
      },
      { warmup: 15, samples: 9, itersPerSample: 100, prepare: (i) => makeAccountMenuObj(i & 3) }
    )
  );

  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const results = await run();
  console.log('\n=== net.bench.mjs ===');
  for (const r of results) {
    console.log(
      `${r.name.padEnd(46)} | ${r.msPerOp.toFixed(4).padStart(9)} ms/op | ${String(r.heapBytesPerOp).padStart(9)} B/op`
    );
  }
}
