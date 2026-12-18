import { NATIVE_JSON_PARSE, NATIVE_JSON_STRINGIFY, addBoundedSet, extractCurrentVideoId, getYtcfgValue, isFn, isObj, isStr, setBounded } from '../dom-helpers.js';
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
  hasUninspectableInitBody,
  makeTextRecord,
  parseInitJsonBody,
  readRequestBodyJson,
  tapResponseClone,
  wtCreateAbortController,
  wtIsJsonObjectBytes,
  wtIsJsonObjectText,
  wtMakeBytesRecord,
  wtSafeAbort,
} from './body-utils.js';
import { claimSplitWatchPlayer } from './split-watch.js';

const SHORTS_CACHE_MAX_ENTRIES = 4;
const SHORTS_CACHE_TTL_MS = 30_000;
const SHORTS_SEQ_CACHE_TTL_MS = 15_000;
const SHORTS_SEQ_LOOKAHEAD_MAX = 2;
const SHORTS_MAX_TRACKED_IDS = 64;
const SHORTS_BYTES_STREAMING_DATA = [34, 115, 116, 114, 101, 97, 109, 105, 110, 103, 68, 97, 116, 97, 34]; // "streamingData"
const SHORTS_BYTES_UNPLAYABLE = [34, 85, 78, 80, 76, 65, 89, 65, 66, 76, 69, 34]; // "UNPLAYABLE"
const SHORTS_BYTES_LOGIN_REQUIRED = [34, 76, 79, 71, 73, 78, 95, 82, 69, 81, 85, 73, 82, 69, 68, 34]; // "LOGIN_REQUIRED"

export function createShortsTurbo(ctx, rt, com, boost) {
  const { win, config, stats } = ctx;

  let poTokenProbeMisses = 0;
  let seqCache = null;
  let seqFlight = null;
  let seqGen = 0;
  let seedlessNavTs = 0;
  let lastServedShortVid = null;
  let lastServedShortTs = 0;

  function extractShortsPathVideoId(pathname) {
    if (!isStr(pathname) || !pathname.startsWith('/shorts/')) return null;
    const rest = pathname.slice(8);
    const slashIdx = rest.indexOf('/');
    const vid = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
    return vid && vid.length >= 6 && vid.length <= 20 ? vid : null;
  }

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
    if (!lowPriority) seedlessNavTs = 0;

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
        });
      flightMap.set(videoId, flightEntry);
    };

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

    if (disablePlayerResponse === true) {
      const poToken = rt.getPoToken?.() || null;
      const skipPlayerForMissingPo = !poToken && Boolean(rt.expectsPoToken?.() || rt.hasSeenPoToken?.());
      const cachedPr = getFreshCache(rt.shPC, videoId);
      const prCacheHit = Boolean(cachedPr && (cachedPr.playerParams || null) === effectivePlayerParams);
      const flightPr = rt.shPF.get(videoId);
      const prFlightHit = Boolean(flightPr && (flightPr.playerParams || null) === effectivePlayerParams);

      if (!skipPlayerForMissingPo && !(lowPriority && rt.shSeenPlayer.has(videoId)) && !prCacheHit && !prFlightHit) {
        const playerUrl = rt.apiUrl('player', rt.cap.playerUrl);
        const rawSts = getYtcfgValue(win, 'STS');
        const sts = rawSts !== undefined && rawSts !== null ? rawSts : rt.getSts?.();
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
            stats.getWatchPrefetched += 1;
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
      requirePlayerResponse: parsed.disablePlayerResponse !== true,
      params,
      playerParams,
    };
  }

  function serveCachedShorts(cacheMap, videoId, rec, clearNavS = false) {
    cacheMap.delete(videoId);
    if (clearNavS) {
      rt.navS = null;
      lastServedShortVid = videoId;
      lastServedShortTs = Date.now();
    }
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
    if (hasEmptyBody(input, init) || hasUninspectableInitBody(init)) return baseFetch.apply(thisArg, args);
    if ((rt.shC.size > 0 || rt.shF.size > 0) && canInspectOpaqueBody(input, init)) {
      const fallbackNav = rt.navS;
      const navVid = fallbackNav && Date.now() - fallbackNav.ts < 2000 ? fallbackNav.videoId : null;
      const targetVid = navVid || extractShortsPathVideoId(win.location?.pathname);
      const likelyHit =
        !targetVid ||
        rt.shC.has(targetVid) ||
        rt.shF.has(targetVid) ||
        (!navVid && rt.shSeenMeta.has(targetVid));
      if (likelyHit) {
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
    const parsedSts = parsed.playbackContext?.contentPlaybackContext?.signatureTimestamp;
    if (parsedSts !== undefined && parsedSts !== null) {
      rt.capSts?.(parsedSts);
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

    const navSVid =
      (rt.navS && Date.now() - rt.navS.ts < 2000 ? rt.navS.videoId : null) ||
      (lastServedShortVid && Date.now() - lastServedShortTs < 2000 ? lastServedShortVid : null);
    const hasShortsPlayerCache = rt.shPC.size > 0 || rt.shPF.size > 0;
    let shouldInspectOpaquePlayer = false;
    if (canInspectOpaqueBody(input, init)) {
      if (onShortsRoute || navSVid) {
        if (hasShortsPlayerCache) {
          const targetVid = navSVid || extractShortsPathVideoId(win.location?.pathname);
          shouldInspectOpaquePlayer =
            !targetVid ||
            rt.shPC.has(targetVid) ||
            rt.shPF.has(targetVid) ||
            (!navSVid && rt.shSeenPlayer.has(targetVid));
        }
      } else if (hasWatchPlayerCache) {
        shouldInspectOpaquePlayer = true;
      }
    }
    if (shouldInspectOpaquePlayer) {
      return readRequestBodyJson(win, rt.dec, input, init).then((parsed) =>
        resolvePlayerHit(processParsedPlayer(parsed), parsed)
      );
    }

    const needPoTokenProbe = config.warpWatchPrefetch && !rt.getPoToken?.() && (onShortsRoute || poTokenProbeMisses < 2);
    if (
      (needPoTokenProbe || (config.warpWatchPrefetch && onShortsRoute && !rt.cap.shortsDefaultPlayerParams)) &&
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

  function extractUpcomingShortsFromSeq(parsed, curVid, maxCount = SHORTS_SEQ_LOOKAHEAD_MAX) {
    const entries = parsed?.entries;
    if (!Array.isArray(entries) || entries.length === 0) return [];
    const out = [];
    const seen = new Set();
    for (let i = 0; i < entries.length && out.length < maxCount; i++) {
      const ep = entries[i]?.command?.reelWatchEndpoint || entries[i]?.reelWatchEndpoint;
      const vid = isStr(ep?.videoId) && ep.videoId ? ep.videoId : null;
      if (!vid || vid === curVid || seen.has(vid)) continue;
      seen.add(vid);
      out.push({
        videoId: vid,
        params: isStr(ep.params) && ep.params ? ep.params : null,
        playerParams: isStr(ep.playerParams) && ep.playerParams ? ep.playerParams : null,
      });
    }
    return out;
  }

  function prefetchUpcomingFromSequence(parsed, startGen, startSeqGen, allowNonShortsPath = false) {
    if (!parsed || !config.enabled || !config.warpWatchPrefetch) return;
    if (rt.wGen !== startGen || seqGen !== startSeqGen) return;
    const onShorts = Boolean(
      win.location?.pathname?.startsWith('/shorts') ||
      (rt.navS && Date.now() - rt.navS.ts < 3000)
    );
    if (!allowNonShortsPath && !onShorts) return;
    const curVid = extractCurrentVideoId(win.location?.href);
    const upcoming = extractUpcomingShortsFromSeq(parsed, curVid, SHORTS_SEQ_LOOKAHEAD_MAX);
    for (let i = 0; i < upcoming.length; i++) {
      if (rt.wGen !== startGen || seqGen !== startSeqGen) break;
      prefetchShorts(upcoming[i], null, { lowPriority: true });
    }
  }

  function isSeedlessSequenceRequest(input, init) {
    if (init && isStr(init.body)) {
      const b = init.body;
      if (b.includes('REEL_WATCH_INPUT_TYPE_SEEDLESS')) return true;
      return !b.includes('sequenceParams') && !b.includes('"videoId"');
    }
    if (rt.navS?.videoId || extractShortsPathVideoId(win.location?.pathname)) return false;
    return Boolean(seedlessNavTs && Date.now() - seedlessNavTs < 3000);
  }

  function prefetchShortsSequence(opts = {}) {
    if (!config.enabled || !config.warpWatchPrefetch) return false;
    const urgent = Boolean(opts?.urgent);
    const lowPriority = Boolean(opts?.lowPriority);
    if (!lowPriority) seedlessNavTs = 0;
    if (urgent) seedlessNavTs = Date.now();
    if (!opts?.force && win.location?.pathname?.startsWith('/shorts')) return false;
    const now = Date.now();
    if (seqCache && seqCache.gen === rt.wGen && now - seqCache.ts < SHORTS_SEQ_CACHE_TTL_MS) return false;
    if (seqFlight && seqFlight.gen === rt.wGen) return false;
    if (!rt.canStart(lowPriority ? 4 : 3, urgent)) return false;

    const baseCtx = rt.ctx();
    if (!baseCtx) return false;
    const seqUrl = rt.cap.reelSequenceUrl || rt.apiUrl('reel/reel_watch_sequence');
    if (!seqUrl) return false;

    const startGen = rt.wGen;
    const startSeqGen = seqGen;
    const abortController = wtCreateAbortController(win);
    const flightEntry = {
      promise: null,
      abortController,
      claimed: false,
      gen: startGen,
      lowPriority,
    };
    const fetchOpts = {
      method: 'POST',
      headers: rt.authHdr(),
      body: NATIVE_JSON_STRINGIFY({
        context: buildShortsContext(baseCtx, null),
        inputType: 'REEL_WATCH_INPUT_TYPE_SEEDLESS',
      }),
      credentials: 'include',
      priority: lowPriority ? 'low' : 'high',
    };
    if (abortController) fetchOpts.signal = abortController.signal;

    rt.actPf += 1;
    flightEntry.promise = rt.nf
      .call(win, seqUrl, fetchOpts)
      .then((res) => {
        if (!res || res.status !== 200) {
          if (res && (res.status === 401 || res.status === 403)) rt.onAuthRejected?.(res.status);
          return null;
        }
        const isBin = isFn(res.arrayBuffer);
        return (isBin ? res.arrayBuffer() : res.text()).then((raw) => {
          if (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen || seqGen !== startSeqGen) return null;
          const bytes = isBin ? (raw ? new Uint8Array(raw) : null) : null;
          const bodyText = isBin ? null : raw;
          if (bytes ? !wtIsJsonObjectBytes(bytes) : !wtIsJsonObjectText(bodyText)) return null;
          const rec = bytes
            ? wtMakeBytesRecord(res, bytes, SHORTS_SEQ_CACHE_TTL_MS, null)
            : makeTextRecord(res, bodyText, SHORTS_SEQ_CACHE_TTL_MS, null);
          if (!rec) return null;
          stats.getWatchPrefetched += 1;
          if (!flightEntry.claimed) {
            seqCache = { rec, gen: startGen, ts: Date.now() };
          }
          try {
            const dec = isFn(rt.dec) ? rt.dec() : rt.dec;
            const text = bodyText !== null ? bodyText : (bytes && dec ? dec.decode(bytes) : '');
            if (text) prefetchUpcomingFromSequence(NATIVE_JSON_PARSE(text), startGen, startSeqGen, true);
          } catch {}
          return rec;
        });
      })
      .catch(() => null)
      .finally(() => {
        rt.actPf = Math.max(0, rt.actPf - 1);
        if (seqFlight === flightEntry) seqFlight = null;
      });
    seqFlight = flightEntry;
    return true;
  }

  function handleSequenceFetch(input, init, baseFetch, thisArg, args) {
    const urlStr = isStr(input) ? input : (input?.url || '');
    if (urlStr) rt.cap.reelSequenceUrl = urlStr;
    const reqSignal = getRequestSignal(input, init);

    if (
      config.enabled &&
      config.warpWatchPrefetch &&
      !reqSignal?.aborted &&
      (seqCache || seqFlight) &&
      isSeedlessSequenceRequest(input, init)
    ) {
      if (seqCache && seqCache.gen === rt.wGen && Date.now() - seqCache.ts < SHORTS_SEQ_CACHE_TTL_MS) {
        const hit = seqCache;
        seqCache = null;
        seedlessNavTs = 0;
        stats.getWatchHits += 1;
        boost.boost(2500);
        return Promise.resolve(wtMakeFastCachedResponse(win, hit.rec));
      }
      if (seqFlight && seqFlight.gen === rt.wGen) {
        const flight = seqFlight;
        flight.claimed = true;
        seqFlight = null;
        seedlessNavTs = 0;
        return flight.promise.then((rec) => {
          if (reqSignal?.aborted) return baseFetch.apply(thisArg, args);
          if (rec) {
            stats.getWatchHits += 1;
            boost.boost(2500);
            return wtMakeFastCachedResponse(win, rec);
          }
          return baseFetch.apply(thisArg, args);
        });
      }
    }

    const resPromise = baseFetch.apply(thisArg, args);
    if (config.enabled && config.warpWatchPrefetch && resPromise && isFn(resPromise.then)) {
      const onShorts = Boolean(
        win.location?.pathname?.startsWith('/shorts') ||
        (rt.navS && Date.now() - rt.navS.ts < 3000)
      );
      if (onShorts) {
        const startGen = rt.wGen;
        const startSeqGen = seqGen;
        resPromise
          .then((res) => {
            if (!res || res.status !== 200 || !isFn(res.clone)) return;
            if (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen || seqGen !== startSeqGen) return;
            res
              .clone()
              .json()
              .then((parsed) => {
                prefetchUpcomingFromSequence(parsed, startGen, startSeqGen, false);
              })
              .catch(() => {});
          })
          .catch(() => {});
      }
    }
    return resPromise;
  }

  function abortInFlight() {
    if (seqFlight && !seqFlight.claimed) {
      wtSafeAbort(seqFlight.abortController);
      seqFlight = null;
    }
    for (const map of [rt.shF, rt.shPF]) {
      for (const [k, entry] of map.entries()) {
        if (!entry || entry.claimed) continue;
        wtSafeAbort(entry.abortController);
        map.delete(k);
      }
    }
  }

  rt.pfShortsSeq = prefetchShortsSequence;

  return {
    markId: markShortId,
    prefetch: prefetchShorts,
    prefetchSequence: prefetchShortsSequence,
    handleReel: handleReelFetch,
    handlePlayer: handlePlayerFetch,
    handleSequence: handleSequenceFetch,
    abortInFlight,
    onShortsNavStart(isShortsDest) {
      if (!isShortsDest) {
        seqGen += 1;
        seqCache = null;
        seedlessNavTs = 0;
        lastServedShortVid = null;
        lastServedShortTs = 0;
        abortInFlight();
      }
    },
    onShortsNavFinish(curVid) {
      if (curVid) markShortId(curVid);
    },
    resetSequence() {
      seqGen += 1;
      seqCache = null;
      seedlessNavTs = 0;
    },
  };
}
