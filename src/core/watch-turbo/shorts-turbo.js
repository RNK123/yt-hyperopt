import { NATIVE_JSON_PARSE, NATIVE_JSON_STRINGIFY, addBoundedSet, clearTimer, extractCurrentVideoId, getYtcfgValue, isFn, isObj, isStr, makeJsonResponse, setBounded } from '../dom-helpers.js';
import { wt2ReadJsonBool, wt2ReadJsonStr, wtMakeFastCachedResponse, wtScheduleIdlePreparse } from './constants.js';
import { extractGooglevideoOrigins } from './extractors.js';
import { bytesIncludesAscii, extractGooglevideoOriginsFromBytes } from './stream-scanner.js';
import {
  buildYtiContext,
  canInspectOpaqueBody,
  emitRecordOrigins,
  getFreshCache,
  getRequestSignal,
  hasEmptyBody,
  makeTextRecord,
  parseInitJsonBody,
  readRequestBodyJson,
  tapResponseClone,
  wtCreateAbortController,
  wtMakeBytesRecord,
  wtSafeAbort,
} from './body-utils.js';
import { claimSplitWatchPlayer } from './split-watch.js';

const SHORTS_CACHE_MAX_ENTRIES = 6;
const SHORTS_CACHE_TTL_MS = 90_000;
const SHORTS_MAX_TRACKED_IDS = 128;
const SHORTS_SEQ_QUEUE_CAP = 12;
const SHORTS_SEQ_PREFETCH_COUNT = 2;
const SHORTS_BYTES_STREAMING_DATA = [34, 115, 116, 114, 101, 97, 109, 105, 110, 103, 68, 97, 116, 97, 34]; // "streamingData"
const SHORTS_BYTES_UNPLAYABLE = [34, 85, 78, 80, 76, 65, 89, 65, 66, 76, 69, 34]; // "UNPLAYABLE"
const SHORTS_BYTES_LOGIN_REQUIRED = [34, 76, 79, 71, 73, 78, 95, 82, 69, 81, 85, 73, 82, 69, 68, 34]; // "LOGIN_REQUIRED"

export function createShortsTurbo(ctx, rt, com, boost) {
  const { win, doc, config, stats, natives } = ctx;

  let seqQueue = [];
  let seqTimer = null;
  let seqNavToken = 0;
  let pendingSeqDelivery = null;
  let seqDeliverTimer = null;
  let poTokenProbeMisses = 0;

  function markShortId(videoId) {
    if (isStr(videoId) && videoId) addBoundedSet(rt.shIds, videoId, SHORTS_MAX_TRACKED_IDS);
  }

  function recordSeen(set, videoId) {
    if (videoId) addBoundedSet(set, videoId, SHORTS_MAX_TRACKED_IDS);
  }

  function buildShortsContext(baseCtx, videoId) {
    const client = baseCtx?.client;
    const targetGraft = videoId ? `/shorts/${videoId}` : '/shorts/';
    const rawGraft = client?.mainAppWebInfo?.graftUrl;
    return buildYtiContext(
      baseCtx,
      client?.clientScreen === 'CHANNEL',
      'BROWSE',
      !isStr(rawGraft) || !rawGraft.includes(targetGraft),
      targetGraft
    );
  }

  function prefetchShorts(targetOrVideoId, paramsArg = null, opts = {}) {
    if (!config.enabled || !config.warpWatchPrefetch || !targetOrVideoId) return false;
    const isTargetObj = isObj(targetOrVideoId);
    const videoId = isTargetObj ? targetOrVideoId.videoId : targetOrVideoId;
    if (!videoId || !isStr(videoId)) return false;
    if (videoId === extractCurrentVideoId(win.location?.href)) return false;

    const rawParams = isTargetObj ? targetOrVideoId.params : paramsArg;
    const rawPlayerParams = isTargetObj ? targetOrVideoId.playerParams : opts?.playerParams;
    const cleanParams = isStr(rawParams) && rawParams ? rawParams : null;
    const cleanPlayerParams = isStr(rawPlayerParams) && rawPlayerParams ? rawPlayerParams : null;
    const urgent = Boolean(opts?.urgent);
    const lowPriority = Boolean(opts?.lowPriority);

    markShortId(videoId);

    if (urgent) {
      rt.abortHover(null, { includeUrgent: true });
    } else if (lowPriority) {
      for (const ex of rt.gwF.values()) {
        if (!ex.lowPriority) return false;
      }
      if (rt.actPf >= 4) return false;
    } else if (rt.actPf >= 2) {
      rt.abortHover(null, { includeUrgent: false, lowPriorityOnly: true });
    }

    if (!rt.canStart(lowPriority ? 4 : 3, urgent)) return false;

    const baseCtx = rt.ctx();
    if (!baseCtx) return false;
    const context = buildShortsContext(baseCtx, videoId);
    const headers = rt.authHdr();
    const startGen = rt.wGen;

    const disablePlayerResponse =
      typeof rt.cap.shortsDisablePr === 'boolean' ? rt.cap.shortsDisablePr : !rt.isMob();
    const effectivePlayerParams = cleanPlayerParams || rt.cap.shortsDefaultPlayerParams || null;

    let launched = false;
    const buildShortsRecord = (res, bytes, bodyText, extraMeta, preparse = true) => {
      const origins = bytes
        ? extractGooglevideoOriginsFromBytes(bytes, 2)
        : extractGooglevideoOrigins(bodyText, 2);
      if (origins.length > 0) com.emitGv(origins);
      const parsedObj = preparse ? wtScheduleIdlePreparse(ctx, rt, bytes || bodyText) : null;
      const meta = { googlevideoOrigins: origins, parsedObj, ...extraMeta };
      return bytes
        ? wtMakeBytesRecord(res, bytes, SHORTS_CACHE_TTL_MS, meta)
        : makeTextRecord(res, bodyText, SHORTS_CACHE_TTL_MS, meta);
    };
    const launchChannel = (url, bodyObj, cacheMap, flightMap, flightEntry, handleBody) => {
      const abortController = wtCreateAbortController(win);
      flightEntry.abortController = abortController;
      flightEntry.claimed = false;
      rt.actPf += 1;
      launched = true;
      const fetchOpts = {
        method: 'POST',
        headers,
        body: NATIVE_JSON_STRINGIFY(bodyObj),
        credentials: 'include',
        priority: lowPriority ? 'low' : 'high',
      };
      if (abortController) fetchOpts.signal = abortController.signal;
      flightEntry.promise = rt.nf
        .call(win, url, fetchOpts)
        .then((res) => {
          if (!res || res.status !== 200) {
            if (res && (res.status === 401 || res.status === 403)) rt.onAuthRejected?.(res.status);
            return null;
          }
          const isBin = isFn(res.arrayBuffer);
          return (isBin ? res.arrayBuffer() : res.text()).then((raw) => {
            if (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen) return null;
            const rec = handleBody(res, isBin ? (raw ? new Uint8Array(raw) : null) : null, isBin ? null : raw, !flightEntry.claimed);
            if (rec) setBounded(cacheMap, videoId, rec, SHORTS_CACHE_MAX_ENTRIES);
            return rec;
          });
        })
        .catch(() => null)
        .finally(() => {
          rt.actPf = Math.max(0, rt.actPf - 1);
          if (flightMap.get(videoId) === flightEntry) flightMap.delete(videoId);
          if (seqQueue.length > 0 && seqTimer === null && win.location?.pathname?.startsWith('/shorts/')) {
            scheduleSequencePrefetch(80);
          }
        });
      flightMap.set(videoId, flightEntry);
    };

    // Channel 1: reel/reel_item_watch
    const matchesReelMeta = (entry) =>
      Boolean(
        entry &&
          (!entry.disablePlayerResponse || disablePlayerResponse) &&
          (entry.params || null) === cleanParams &&
          (disablePlayerResponse || (entry.playerParams || null) === effectivePlayerParams)
      );

    if (
      !(lowPriority && rt.shSeenMeta.has(videoId)) &&
      !matchesReelMeta(getFreshCache(rt.shC, videoId)) &&
      !matchesReelMeta(rt.shF.get(videoId))
    ) {
      const reelUrl = rt.cap.reelItemWatchUrl || rt.apiUrl('reel/reel_item_watch');
      if (reelUrl) {
        const payload = {
          context,
          playerRequest: effectivePlayerParams ? { videoId, params: effectivePlayerParams } : { videoId },
          disablePlayerResponse,
        };
        if (cleanParams) payload.params = cleanParams;
        launchChannel(
          reelUrl,
          payload,
          rt.shC,
          rt.shF,
          { promise: null, disablePlayerResponse, params: cleanParams, playerParams: effectivePlayerParams },
          (res, bytes, bodyText, preparse) => {
            stats.getWatchPrefetched += 1;
            return buildShortsRecord(res, bytes, bodyText, {
              disablePlayerResponse,
              params: cleanParams,
              playerParams: effectivePlayerParams,
            }, preparse);
          }
        );
      }
    }

    // Channel 2: /youtubei/v1/player in parallel when Desktop disablePlayerResponse === true
    if (disablePlayerResponse === true) {
      const cachedPr = getFreshCache(rt.shPC, videoId);
      const prCacheHit = Boolean(cachedPr && (cachedPr.playerParams || null) === effectivePlayerParams);
      const flightPr = rt.shPF.get(videoId);
      const prFlightHit = Boolean(flightPr && (flightPr.playerParams || null) === effectivePlayerParams);

      if (!(lowPriority && rt.shSeenPlayer.has(videoId)) && !prCacheHit && !prFlightHit) {
        const playerUrl = rt.apiUrl('player', rt.cap.playerUrl);
        const sts = getYtcfgValue(win, 'STS');
        const origin = win.location?.origin || 'https://www.youtube.com';
        const contentPlaybackContext = {
          html5Preference: 'HTML5_PREF_WANTS',
          referer: `${origin}/shorts/${videoId}`,
        };
        if (sts !== undefined && sts !== null) contentPlaybackContext.signatureTimestamp = sts;
        const playerBody = {
          context,
          videoId,
          playbackContext: {
            contentPlaybackContext,
            devicePlaybackCapabilities: { supportsVp9Encoding: true, supportXhr: true },
          },
          racyCheckOk: false,
          contentCheckOk: false,
        };
        if (effectivePlayerParams) playerBody.params = effectivePlayerParams;
        const poToken = rt.getPoToken?.();
        if (poToken) playerBody.serviceIntegrityDimensions = poToken;

        launchChannel(
          playerUrl,
          playerBody,
          rt.shPC,
          rt.shPF,
          { promise: null, playerParams: effectivePlayerParams },
          (res, bytes, bodyText, preparse) => {
            if (bytes) {
              if (
                bytes.byteLength === 0 ||
                !bytesIncludesAscii(bytes, SHORTS_BYTES_STREAMING_DATA) ||
                bytesIncludesAscii(bytes, SHORTS_BYTES_UNPLAYABLE) ||
                bytesIncludesAscii(bytes, SHORTS_BYTES_LOGIN_REQUIRED)
              ) {
                return null;
              }
            } else if (
              !bodyText ||
              !bodyText.includes('"streamingData"') ||
              bodyText.includes('"UNPLAYABLE"') ||
              bodyText.includes('"LOGIN_REQUIRED"')
            ) {
              return null;
            }
            return buildShortsRecord(res, bytes, bodyText, { playerParams: effectivePlayerParams }, preparse);
          }
        );
      }
    }

    return launched;
  }

  function extractShortsRequestMeta(parsed) {
    if (!isObj(parsed)) {
      return { videoId: null, requirePlayerResponse: false, params: null, playerParams: null };
    }
    rt.capCtx(parsed);
    const vid = parsed.playerRequest?.videoId || parsed.input?.videoId || parsed.videoId;
    const videoId = isStr(vid) && vid ? vid : null;
    const params = isStr(parsed.params) && parsed.params ? parsed.params : null;
    const playerParams =
      (isStr(parsed.playerRequest?.params) && parsed.playerRequest.params) ||
      (isStr(parsed.input?.params) && parsed.input.params) ||
      null;
    return {
      videoId,
      // Proto3 bool defaults to false when omitted: only explicit true requests metadata-only
      requirePlayerResponse: parsed.disablePlayerResponse !== true,
      params,
      playerParams,
    };
  }

  function serveCachedShorts(cacheMap, videoId, rec, clearNavS = false) {
    cacheMap.delete(videoId);
    if (clearNavS) rt.navS = null;
    stats.getWatchHits += 1;
    boost.boost(2500);
    emitRecordOrigins(com, rec);
    return wtMakeFastCachedResponse(win, rec);
  }

  function shortsParamsMismatch(entry, checkParams, normReqParams, requirePlayerResponse, normPlayerParams) {
    return (
      checkParams &&
      ((entry.params || null) !== normReqParams ||
        (requirePlayerResponse && (entry.playerParams || null) !== normPlayerParams))
    );
  }

  function lookupShortsCacheOrInFlight(
    videoId,
    baseFetch,
    thisArg,
    args,
    requirePlayerResponse = false,
    reqParams = null,
    reqPlayerParams = null,
    checkParams = true
  ) {
    const reqSignal = getRequestSignal(args[0], args[1]);
    if (!videoId || reqSignal?.aborted) {
      return baseFetch.apply(thisArg, args);
    }
    const normReqParams = reqParams || null;
    const normPlayerParams = reqPlayerParams || null;

    const cached = rt.shC.size > 0 ? getFreshCache(rt.shC, videoId) : null;
    if (cached) {
      if (requirePlayerResponse && cached.disablePlayerResponse) {
        return tapResponseClone(ctx, com, baseFetch.apply(thisArg, args), reqSignal, true);
      }
      if (shortsParamsMismatch(cached, checkParams, normReqParams, requirePlayerResponse, normPlayerParams)) {
        return tapResponseClone(ctx, com, baseFetch.apply(thisArg, args), reqSignal, requirePlayerResponse);
      }
      return Promise.resolve(serveCachedShorts(rt.shC, videoId, cached, true));
    }

    const flightEntry = rt.shF.size > 0 ? rt.shF.get(videoId) : null;
    if (flightEntry) {
      if (requirePlayerResponse && flightEntry.disablePlayerResponse) {
        return tapResponseClone(ctx, com, baseFetch.apply(thisArg, args), reqSignal, true);
      }
      if (shortsParamsMismatch(flightEntry, checkParams, normReqParams, requirePlayerResponse, normPlayerParams)) {
        return tapResponseClone(ctx, com, baseFetch.apply(thisArg, args), reqSignal, requirePlayerResponse);
      }
      flightEntry.claimed = true;
      rt.shF.delete(videoId);
      return flightEntry.promise.then((rec) => {
        if (reqSignal?.aborted) return baseFetch.apply(thisArg, args);
        if (
          rec &&
          !(requirePlayerResponse && rec.disablePlayerResponse) &&
          !shortsParamsMismatch(rec, checkParams, normReqParams, requirePlayerResponse, normPlayerParams)
        ) {
          return serveCachedShorts(rt.shC, videoId, rec, true);
        }
        return tapResponseClone(ctx, com, baseFetch.apply(thisArg, args), reqSignal, requirePlayerResponse);
      });
    }

    return tapResponseClone(ctx, com, baseFetch.apply(thisArg, args), reqSignal, requirePlayerResponse);
  }

  function recordReelMeta(videoId, requirePlayerResponse) {
    if (!videoId) return;
    rt.cap.shortsDisablePr = !requirePlayerResponse;
    markShortId(videoId);
    recordSeen(rt.shSeenMeta, videoId);
  }

  function tryNavSFallback(nav, baseFetch, thisArg, args) {
    if (Date.now() - nav.ts >= 2000 || !nav.videoId) return null;
    markShortId(nav.videoId);
    return lookupShortsCacheOrInFlight(nav.videoId, baseFetch, thisArg, args, false, null, null, false);
  }

  function handleReelFetch(input, init, urlStr, baseFetch, thisArg, args) {
    rt.cap.reelItemWatchUrl = urlStr;
    if (init && isStr(init.body)) {
      const body = init.body;
      if (rt.cap.context && !body.includes('"params"')) {
        const videoId = wt2ReadJsonStr(body, '"videoId"');
        const disablePr = wt2ReadJsonBool(body, '"disablePlayerResponse"');
        if (videoId && disablePr !== undefined) {
          const requirePlayerResponse = disablePr !== true;
          recordReelMeta(videoId, requirePlayerResponse);
          if (rt.shC.size === 0 && rt.shF.size === 0 && !requirePlayerResponse) {
            return baseFetch.call(thisArg, input, init);
          }
          return lookupShortsCacheOrInFlight(
            videoId, baseFetch, thisArg, args, requirePlayerResponse, null, null, true
          );
        }
      }
      const meta = extractShortsRequestMeta(parseInitJsonBody(init));
      if (meta.videoId) {
        recordReelMeta(meta.videoId, meta.requirePlayerResponse);
        return lookupShortsCacheOrInFlight(
          meta.videoId, baseFetch, thisArg, args, meta.requirePlayerResponse, meta.params, meta.playerParams, true
        );
      }
      return baseFetch.apply(thisArg, args);
    }
    if (hasEmptyBody(input, init)) return baseFetch.apply(thisArg, args);
    if ((rt.shC.size > 0 || rt.shF.size > 0) && canInspectOpaqueBody(input, init)) {
      const fallbackNav = rt.navS;
      return readRequestBodyJson(win, rt.dec, input, init).then((parsed) => {
        if (parsed) {
          const meta = extractShortsRequestMeta(parsed);
          recordReelMeta(meta.videoId, meta.requirePlayerResponse);
          return lookupShortsCacheOrInFlight(
            meta.videoId, baseFetch, thisArg, args, meta.requirePlayerResponse, meta.params, meta.playerParams, true
          );
        }
        if (fallbackNav && rt.navS === fallbackNav) {
          rt.navS = null;
          const hit = tryNavSFallback(fallbackNav, baseFetch, thisArg, args);
          if (hit) return hit;
        }
        return baseFetch.apply(thisArg, args);
      });
    }
    if (rt.cap.shortsDisablePr === null && canInspectOpaqueBody(input, init)) {
      readRequestBodyJson(win, rt.dec, input, init)
        .then((parsed) => {
          if (parsed) {
            const meta = extractShortsRequestMeta(parsed);
            recordReelMeta(meta.videoId, meta.requirePlayerResponse);
          }
        })
        .catch(() => {});
    }
    if (rt.navS) {
      const nav = rt.navS;
      rt.navS = null;
      const hit = tryNavSFallback(nav, baseFetch, thisArg, args);
      if (hit) return hit;
    }
    return baseFetch.apply(thisArg, args);
  }

  function processParsedPlayer(parsed) {
    if (!isObj(parsed)) return { videoId: null, playerParams: null, isShort: false };
    rt.capCtx(parsed);
    if (parsed.serviceIntegrityDimensions) {
      rt.capPoToken?.(parsed.serviceIntegrityDimensions);
    }
    const videoId = isStr(parsed.videoId) && parsed.videoId ? parsed.videoId : null;
    const playerParams = isStr(parsed.params) && parsed.params ? parsed.params : null;
    const graft = parsed.context?.client?.mainAppWebInfo?.graftUrl;
    const isShort = Boolean(
      (videoId && rt.shIds.has(videoId)) ||
        (isStr(graft) && graft.includes('/shorts/')) ||
        win.location?.pathname?.startsWith('/shorts/')
    );
    if (isShort && videoId) {
      markShortId(videoId);
      recordSeen(rt.shSeenPlayer, videoId);
      if (!rt.cap.shortsDefaultPlayerParams && playerParams && playerParams.length <= 16) {
        rt.cap.shortsDefaultPlayerParams = playerParams;
      }
    }
    return { videoId, playerParams, isShort };
  }

  function lookupShortsPlayerCache(videoId, playerParams, reqSignal, baseFetch, thisArg, args, isShort) {
    if (!videoId || reqSignal?.aborted) {
      return baseFetch.apply(thisArg, args);
    }
    const normParams = playerParams || null;
    const cached = rt.shPC.size > 0 ? getFreshCache(rt.shPC, videoId) : null;
    if (cached && (cached.playerParams || null) === normParams) {
      return Promise.resolve(serveCachedShorts(rt.shPC, videoId, cached, false));
    }

    const flight = rt.shPF.size > 0 ? rt.shPF.get(videoId) : null;
    if (flight && (flight.playerParams || null) === normParams) {
      flight.claimed = true;
      rt.shPF.delete(videoId);
      return flight.promise.then((rec) => {
        if (reqSignal?.aborted) return baseFetch.apply(thisArg, args);
        if (rec && (rec.playerParams || null) === normParams) {
          return serveCachedShorts(rt.shPC, videoId, rec, false);
        }
        return tapResponseClone(ctx, com, baseFetch.apply(thisArg, args), reqSignal, isShort);
      });
    }

    return tapResponseClone(ctx, com, baseFetch.apply(thisArg, args), reqSignal, isShort);
  }

  function handlePlayerFetch(input, init, urlStr, baseFetch, thisArg, args) {
    rt.cap.playerUrl = urlStr;
    const reqSignal = getRequestSignal(input, init);
    const onShortsRoute = Boolean(win.location?.pathname?.startsWith('/shorts/'));
    const hasWatchPlayerCache = Boolean(config.warpWatchPrefetch && (rt.gwC?.size > 0 || rt.gwF?.size > 0));
    const navNow = rt.navW ? Date.now() : 0;
    const hintStartTimeSecs =
      rt.navW && navNow - rt.navW.ts < 2000
        ? rt.navW.hintStartTimeSecs || rt.navW.target?.startTimeSecs || null
        : null;

    const tryWatchPlayerHit = (target) =>
      claimSplitWatchPlayer(ctx, rt, com, boost, target, reqSignal, baseFetch, thisArg, args, hintStartTimeSecs);

    const resolvePlayerHit = (info, parsed = null) => {
      if (!info.videoId) return baseFetch.apply(thisArg, args);
      if (!info.isShort && hasWatchPlayerCache) {
        const watchHit = tryWatchPlayerHit({
          videoId: info.videoId,
          playlistId: isStr(parsed?.playlistId) ? parsed.playlistId : null,
          playlistIndex: typeof parsed?.playlistIndex === 'number' ? parsed.playlistIndex : null,
          startTimeSecs: parsed?.startTimeSecs || null,
        });
        if (watchHit) return watchHit;
      }
      if (rt.shPC.size > 0 || rt.shPF.size > 0 || info.isShort) {
        return lookupShortsPlayerCache(info.videoId, info.playerParams, reqSignal, baseFetch, thisArg, args, info.isShort);
      }
      return baseFetch.apply(thisArg, args);
    };

    if (init && isStr(init.body)) {
      const body = init.body;
      if (rt.shPC.size === 0 && rt.shPF.size === 0 && !hasWatchPlayerCache && !body.includes('poToken') && !onShortsRoute) {
        return baseFetch.apply(thisArg, args);
      }
      if (
        rt.cap.context &&
        !body.includes('poToken') &&
        !body.includes('serviceIntegrityDimensions') &&
        !body.includes('"playlistId"')
      ) {
        const videoId = wt2ReadJsonStr(body, '"videoId"');
        const playerParams = wt2ReadJsonStr(body, '"params"');
        if (videoId && playerParams !== undefined) {
          const isShort = Boolean(onShortsRoute || rt.shIds.has(videoId) || body.includes('/shorts/'));
          if (isShort) {
            markShortId(videoId);
            recordSeen(rt.shSeenPlayer, videoId);
            if (!rt.cap.shortsDefaultPlayerParams && playerParams && playerParams.length <= 16) {
              rt.cap.shortsDefaultPlayerParams = playerParams;
            }
          }
          return resolvePlayerHit({ videoId, playerParams, isShort });
        }
      }
      const parsed = parseInitJsonBody(init);
      return resolvePlayerHit(processParsedPlayer(parsed), parsed);
    }

    const freshNav =
      !onShortsRoute &&
      hasWatchPlayerCache &&
      rt.navW?.confirmed &&
      !rt.navW.claimedPlayer &&
      navNow - rt.navW.ts < 2000 &&
      rt.navW.target?.videoId
        ? rt.navW
        : null;
    if (freshNav) {
      const watchHit = tryWatchPlayerHit(freshNav.target);
      if (watchHit) {
        freshNav.claimedPlayer = true;
        if (freshNav.claimedNext) rt.navW = null;
        if (rt.needsPoTokenCapture?.() && canInspectOpaqueBody(input, init)) {
          readRequestBodyJson(win, rt.dec, input, init)
            .then((parsed) => {
              if (parsed) processParsedPlayer(parsed);
              if (!parsed?.serviceIntegrityDimensions?.poToken) rt.notePoTokenProbeMiss?.();
            })
            .catch(() => rt.notePoTokenProbeMiss?.());
        }
        return watchHit;
      }
    }

    if ((rt.shPC.size > 0 || rt.shPF.size > 0 || hasWatchPlayerCache) && canInspectOpaqueBody(input, init)) {
      return readRequestBodyJson(win, rt.dec, input, init).then((parsed) =>
        resolvePlayerHit(processParsedPlayer(parsed), parsed)
      );
    }

    const needPoTokenProbe = !rt.getPoToken?.() && (onShortsRoute || poTokenProbeMisses < 2);
    if (
      (needPoTokenProbe || (onShortsRoute && !rt.cap.shortsDefaultPlayerParams)) &&
      canInspectOpaqueBody(input, init)
    ) {
      readRequestBodyJson(win, rt.dec, input, init)
        .then((parsed) => {
          if (parsed) processParsedPlayer(parsed);
          if (!rt.getPoToken?.() && !onShortsRoute) poTokenProbeMisses += 1;
        })
        .catch(() => {
          if (!onShortsRoute) poTokenProbeMisses += 1;
        });
    }

    return tapResponseClone(ctx, com, baseFetch.apply(thisArg, args), reqSignal, onShortsRoute);
  }

  function clearSeqTimer() {
    seqTimer = clearTimer(natives, seqTimer, win);
  }

  function clearSeqDeliverTimer() {
    seqDeliverTimer = clearTimer(natives, seqDeliverTimer, win);
  }

  function getSeededShortsVideoId() {
    if (win.location?.pathname?.startsWith('/shorts/')) {
      return extractCurrentVideoId(win.location.href) || null;
    }
    if (rt.navS?.videoId && Date.now() - rt.navS.ts < 2500) {
      return rt.navS.videoId;
    }
    return null;
  }

  function isDecoupleEligibleBody(parsed) {
    return Boolean(
      isObj(parsed) &&
        isStr(parsed.sequenceParams) &&
        parsed.sequenceParams &&
        !parsed.continuation &&
        parsed.inputType !== 'REEL_WATCH_INPUT_TYPE_SEEDLESS_SEQUENCE'
    );
  }

  function flushPendingSequenceDelivery() {
    if (!pendingSeqDelivery) return false;
    const onShorts = Boolean(win.location?.pathname?.startsWith('/shorts/'));
    // Home/Watch -> Shorts: the decoupled response can land before pushState updates the URL.
    const enteringShorts = !onShorts && Boolean(rt.navS?.videoId && Date.now() - rt.navS.ts < 2500);
    if (pendingSeqDelivery.token !== seqNavToken || !config.enabled || (!onShorts && !enteringShorts)) {
      pendingSeqDelivery = null;
      clearSeqDeliverTimer();
      return false;
    }
    if (!onShorts) return false;
    const sh = doc?.querySelector?.('ytd-shorts');
    if (sh && sh.firstShortsData) {
      const data = pendingSeqDelivery.data;
      pendingSeqDelivery = null;
      clearSeqDeliverTimer();
      sh.reelWatchSequenceResponse = data;
      sh.cachedReelWatchSequenceResponse = data;
      return true;
    }
    return false;
  }

  function ingestSequenceEntries(data) {
    if (
      !config.enabled ||
      !config.warpWatchPrefetch ||
      doc?.hidden === true ||
      win.navigator?.connection?.saveData === true
    ) {
      return;
    }
    const entries = Array.isArray(data?.entries) ? data.entries : null;
    if (!entries || entries.length === 0) return;
    const seen = new Set();
    for (let i = 0; i < seqQueue.length; i++) seen.add(seqQueue[i].videoId);
    for (let i = 0; i < entries.length; i++) {
      const ep = entries[i]?.command?.reelWatchEndpoint || entries[i]?.reelWatchEndpoint;
      if (!ep || !isStr(ep.videoId) || !ep.videoId) continue;
      markShortId(ep.videoId);
      if (!seen.has(ep.videoId) && seqQueue.length < SHORTS_SEQ_QUEUE_CAP) {
        seen.add(ep.videoId);
        seqQueue.push({
          videoId: ep.videoId,
          params: isStr(ep.params) && ep.params ? ep.params : null,
          playerParams: isStr(ep.playerParams) && ep.playerParams ? ep.playerParams : null,
        });
      }
    }
    scheduleSequencePrefetch(120);
  }

  function passthroughSequence(baseFetch, thisArg, args) {
    const promise = baseFetch.apply(thisArg, args);
    if (
      !config.enabled ||
      !config.warpWatchPrefetch ||
      doc?.hidden === true ||
      win.navigator?.connection?.saveData === true ||
      !promise ||
      !isFn(promise.then)
    ) {
      return promise;
    }
    const startGen = rt.wGen;
    return promise.then((res) => {
      if (res && res.status === 200 && isFn(res.clone)) {
        try {
          res
            .clone()
            .text()
            .then((text) => {
              if (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen) return;
              if (!text || !text.includes('"reelWatchEndpoint"')) return;
              let data;
              try {
                data = NATIVE_JSON_PARSE(text);
              } catch {
                return;
              }
              ingestSequenceEntries(data);
            })
            .catch(() => {});
        } catch {
          // Ignore clone failure
        }
      }
      return res;
    });
  }

  // ytd-shorts may need well over 150ms to get firstShortsData: retry (bounded, ~3s) instead of once,
  // otherwise the decoupled sequence is never delivered and swiping to the next Short breaks.
  function scheduleSeqDeliveryRetry(attempt) {
    if (flushPendingSequenceDelivery() || !pendingSeqDelivery || attempt >= 25 || !isFn(natives.setTimeout)) return;
    clearSeqDeliverTimer();
    const delayMs = attempt === 0 ? 30 : attempt === 1 ? 60 : 120;
    seqDeliverTimer = natives.setTimeout.call(win, () => {
      seqDeliverTimer = null;
      scheduleSeqDeliveryRetry(attempt + 1);
    }, delayMs);
  }

  function launchDecoupledSequence(baseFetch, thisArg, args) {
    const startGen = rt.wGen;
    const startToken = ++seqNavToken;
    pendingSeqDelivery = null;
    clearSeqDeliverTimer();
    const realPromise = baseFetch.apply(thisArg, args);
    if (realPromise && isFn(realPromise.then)) {
      realPromise
        .then((res) => {
          if (!res || res.status !== 200 || !isFn(res.text)) return;
          return res.text().then((text) => {
            if (!config.enabled || rt.wGen !== startGen || startToken !== seqNavToken || !text) return;
            let data;
            try {
              data = NATIVE_JSON_PARSE(text);
            } catch {
              return;
            }
            if (
              !isObj(data) ||
              (!Array.isArray(data.entries) && !data.continuationEndpoint && !Array.isArray(data.prevEntries))
            ) {
              return;
            }
            pendingSeqDelivery = { token: startToken, data };
            scheduleSeqDeliveryRetry(0);
            ingestSequenceEntries(data);
          });
        })
        .catch(() => {});
    }
    return makeJsonResponse(win, { bodyText: '{}', status: 200, statusText: 'OK', contentType: 'application/json' });
  }

  function prefetchUpcomingSequence() {
    seqTimer = null;
    if (!config.enabled || !config.warpWatchPrefetch || doc?.hidden === true) return;
    if (win.navigator?.connection?.saveData === true) return;
    const p = win.location?.pathname || '';
    if (!p.startsWith('/shorts/')) return;
    const curVid = extractCurrentVideoId(win.location?.href);
    let ready = 0;
    for (let i = 0; i < seqQueue.length && ready < SHORTS_SEQ_PREFETCH_COUNT; i++) {
      const item = seqQueue[i];
      if (!item || !item.videoId || item.videoId === curVid) continue;
      if (getFreshCache(rt.shC, item.videoId) || rt.shF.has(item.videoId)) {
        ready += 1;
        continue;
      }
      if (prefetchShorts(item, null, { urgent: false, lowPriority: true })) {
        ready += 1;
      } else {
        break;
      }
    }
  }

  function scheduleSequencePrefetch(delayMs) {
    clearSeqTimer();
    if (seqQueue.length === 0 || !isFn(natives.setTimeout)) return;
    seqTimer = natives.setTimeout.call(win, prefetchUpcomingSequence, delayMs);
  }

  function handleSequenceFetch(input, init, baseFetch, thisArg, args) {
    const canDecouple = Boolean(
      config.enabled &&
        (config.instantWatchPaint || config.warpHydrationBoost) &&
        isFn(win.Response) &&
        getSeededShortsVideoId()
    );
    if (canDecouple) {
      if (init && isStr(init.body)) {
        const body = init.body;
        const seqParams = wt2ReadJsonStr(body, '"sequenceParams"');
        if (seqParams !== undefined) {
          if (
            seqParams &&
            !body.includes('"continuation"') &&
            !body.includes('REEL_WATCH_INPUT_TYPE_SEEDLESS_SEQUENCE')
          ) {
            return Promise.resolve(launchDecoupledSequence(baseFetch, thisArg, args));
          }
          return passthroughSequence(baseFetch, thisArg, args);
        }
        const parsed = parseInitJsonBody(init);
        if (isDecoupleEligibleBody(parsed)) {
          return Promise.resolve(launchDecoupledSequence(baseFetch, thisArg, args));
        }
        return passthroughSequence(baseFetch, thisArg, args);
      }
      if (canInspectOpaqueBody(input, init)) {
        const reqSignal = getRequestSignal(input, init);
        return readRequestBodyJson(win, rt.dec, input, init).then((parsed) => {
          if (reqSignal?.aborted) return baseFetch.apply(thisArg, args);
          if (isDecoupleEligibleBody(parsed) && getSeededShortsVideoId()) {
            return launchDecoupledSequence(baseFetch, thisArg, args);
          }
          return passthroughSequence(baseFetch, thisArg, args);
        });
      }
    }
    return passthroughSequence(baseFetch, thisArg, args);
  }

  function abortInFlight() {
    for (const map of [rt.shF, rt.shPF]) {
      for (const [k, entry] of map.entries()) {
        if (!entry || entry.claimed) continue;
        wtSafeAbort(entry.abortController);
        map.delete(k);
      }
    }
  }

  return {
    markId: markShortId,
    prefetch: prefetchShorts,
    handleReel: handleReelFetch,
    handlePlayer: handlePlayerFetch,
    handleSequence: handleSequenceFetch,
    abortInFlight,
    onShortsNavStart(isShortsDest) {
      if (!isShortsDest) {
        abortInFlight();
        seqNavToken += 1;
        pendingSeqDelivery = null;
        clearSeqDeliverTimer();
        // Leaving Shorts: the previous feed's queue must not be prefetched on the next Shorts visit.
        clearSeqTimer();
        seqQueue.length = 0;
      }
    },
    onShortsPlaying() {
      scheduleSequencePrefetch(50);
    },
    onShortsNavFinish(curVid) {
      flushPendingSequenceDelivery();
      if (curVid) {
        markShortId(curVid);
        if (seqQueue.length > 0) {
          seqQueue = seqQueue.filter((item) => item.videoId !== curVid);
        }
      }
      if (seqQueue.length > 0) {
        scheduleSequencePrefetch(120);
      }
    },
    resetSequence() {
      clearSeqTimer();
      clearSeqDeliverTimer();
      seqNavToken += 1;
      pendingSeqDelivery = null;
      seqQueue.length = 0;
    },
  };
}
