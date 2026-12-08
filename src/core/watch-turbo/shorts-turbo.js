import { extractCurrentVideoId, getYtcfgValue, makeJsonResponse, setBounded } from '../dom-helpers.js';
import { extractGooglevideoOrigins } from './extractors.js';
import {
  canInspectOpaqueBody,
  getFreshCache,
  getRequestSignal,
  hasEmptyBody,
  makeTextRecord,
  parseInitJsonBody,
  readRequestBodyJson,
} from './body-utils.js';

const SHORTS_CACHE_MAX_ENTRIES = 12;
const SHORTS_CACHE_TTL_MS = 90_000;
const SHORTS_MAX_TRACKED_IDS = 128;
const SHORTS_SEQ_QUEUE_CAP = 12;
const SHORTS_SEQ_PREFETCH_COUNT = 2;

export function createShortsTurbo(ctx, rt, com, boost) {
  const { win, doc, config, stats, natives } = ctx;

  let seqQueue = [];
  let seqTimer = null;

  function markShortId(videoId) {
    if (!videoId || typeof videoId !== 'string') return;
    if (rt.shIds.has(videoId)) return;
    if (rt.shIds.size >= SHORTS_MAX_TRACKED_IDS) {
      rt.shIds.clear();
    }
    rt.shIds.add(videoId);
  }

  function recordSeen(set, videoId) {
    if (!videoId) return;
    if (set.size >= SHORTS_MAX_TRACKED_IDS) set.clear();
    set.add(videoId);
  }

  function buildShortsContext(baseCtx, videoId) {
    if (!baseCtx || typeof baseCtx !== 'object') return baseCtx;
    const client = baseCtx.client;
    if (!client || typeof client !== 'object') return baseCtx;
    const targetGraft = videoId ? `/shorts/${videoId}` : '/shorts/';
    const rawGraft = client.mainAppWebInfo?.graftUrl;
    const badGraft = typeof rawGraft !== 'string' || !rawGraft.includes(targetGraft);
    const badScreen = client.clientScreen === 'CHANNEL';
    const hasStaleClick = Boolean(baseCtx.clickTracking);
    if (!badGraft && !badScreen && !hasStaleClick) return baseCtx;
    const nextClient = badGraft || badScreen ? { ...client } : client;
    if (badScreen) nextClient.clientScreen = 'BROWSE';
    if (badGraft) {
      nextClient.mainAppWebInfo = {
        ...(client.mainAppWebInfo || {}),
        graftUrl: targetGraft,
      };
    }
    const nextCtx = { ...baseCtx, client: nextClient };
    if (hasStaleClick) delete nextCtx.clickTracking;
    return nextCtx;
  }

  function prefetchShorts(targetOrVideoId, paramsArg = null, opts = {}) {
    if (!config.enabled || !config.warpWatchPrefetch || !targetOrVideoId) return false;
    const isObj = typeof targetOrVideoId === 'object';
    const videoId = isObj ? targetOrVideoId.videoId : targetOrVideoId;
    if (!videoId || typeof videoId !== 'string') return false;
    if (videoId === extractCurrentVideoId(win.location?.href)) return false;

    const rawParams = isObj ? targetOrVideoId.params : paramsArg;
    const rawPlayerParams = isObj ? targetOrVideoId.playerParams : opts?.playerParams;
    const cleanParams = typeof rawParams === 'string' && rawParams ? rawParams : null;
    const cleanPlayerParams = typeof rawPlayerParams === 'string' && rawPlayerParams ? rawPlayerParams : null;
    const urgent = Boolean(opts?.urgent);
    const lowPriority = Boolean(opts?.lowPriority);

    markShortId(videoId);

    if (urgent) {
      rt.abortHover(null, { includeUrgent: true });
    } else if (lowPriority) {
      for (const ex of rt.gwF.values()) {
        if (!ex.lowPriority) return false;
      }
      if (rt.actPf >= 2) return false;
    } else if (rt.actPf >= 2) {
      rt.abortHover(null, { includeUrgent: false, lowPriorityOnly: true });
    }

    if (!rt.canStart(lowPriority ? 2 : 3, urgent)) return false;

    const baseCtx = rt.ctx();
    if (!baseCtx) return false;
    const context = buildShortsContext(baseCtx, videoId);
    const headers = rt.authHdr();
    const startGen = rt.wGen;

    const disablePlayerResponse =
      typeof rt.cap.shortsDisablePr === 'boolean' ? rt.cap.shortsDisablePr : !rt.isMob();
    const effectivePlayerParams = cleanPlayerParams || rt.cap.shortsDefaultPlayerParams || null;

    let launched = false;

    // Channel 1: reel/reel_item_watch
    const cachedMeta = getFreshCache(rt.shC, videoId);
    const metaCacheHit = Boolean(
      cachedMeta &&
        (!cachedMeta.disablePlayerResponse || disablePlayerResponse) &&
        (cachedMeta.params || null) === cleanParams &&
        (cachedMeta.playerParams || null) === effectivePlayerParams
    );
    const flightMeta = rt.shF.get(videoId);
    const metaFlightHit = Boolean(
      flightMeta &&
        (!flightMeta.disablePlayerResponse || disablePlayerResponse) &&
        (flightMeta.params || null) === cleanParams &&
        (flightMeta.playerParams || null) === effectivePlayerParams
    );

    if (!(lowPriority && rt.shSeenMeta.has(videoId)) && !metaCacheHit && !metaFlightHit) {
      const reelUrl = rt.cap.reelItemWatchUrl || rt.apiUrl('reel/reel_item_watch');
      if (reelUrl) {
        const playerRequest = effectivePlayerParams
          ? { videoId, params: effectivePlayerParams }
          : { videoId };
        const payload = {
          context,
          playerRequest,
          disablePlayerResponse,
        };
        if (cleanParams) payload.params = cleanParams;

        rt.actPf += 1;
        launched = true;
        const entry = {
          promise: null,
          disablePlayerResponse,
          params: cleanParams,
          playerParams: effectivePlayerParams,
        };
        const p = rt.nf
          .call(win, reelUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            credentials: 'include',
            priority: lowPriority ? 'low' : 'high',
          })
          .then((res) => {
            if (!res || res.status !== 200) {
              if (res && (res.status === 429 || res.status === 403)) {
                rt.onPrefetchBackoff?.(res.status);
              }
              return null;
            }
            return res.text().then((bodyText) => {
              if (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen) {
                return null;
              }
              const origins = extractGooglevideoOrigins(bodyText, 2);
              if (origins.length > 0) com.emitGv(origins);
              const rec = makeTextRecord(res, bodyText, SHORTS_CACHE_TTL_MS, {
                googlevideoOrigin: origins[0] || null,
                googlevideoOrigins: origins,
                disablePlayerResponse,
                params: cleanParams,
                playerParams: effectivePlayerParams,
              });
              setBounded(rt.shC, videoId, rec, SHORTS_CACHE_MAX_ENTRIES);
              stats.getWatchPrefetched += 1;
              return rec;
            });
          })
          .catch(() => null)
          .finally(() => {
            rt.actPf = Math.max(0, rt.actPf - 1);
            if (rt.shF.get(videoId) === entry) {
              rt.shF.delete(videoId);
            }
            rt.onSlotFreed?.();
          });
        entry.promise = p;
        rt.shF.set(videoId, entry);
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

        rt.actPf += 1;
        launched = true;
        const prEntry = {
          promise: null,
          playerParams: effectivePlayerParams,
        };
        const pp = rt.nf
          .call(win, playerUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(playerBody),
            credentials: 'include',
            priority: lowPriority ? 'low' : 'high',
          })
          .then((res) => {
            if (!res || res.status !== 200) {
              if (res && (res.status === 429 || res.status === 403)) {
                rt.onPrefetchBackoff?.(res.status);
              }
              return null;
            }
            return res.text().then((bodyText) => {
              if (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen) {
                return null;
              }
              if (
                !bodyText ||
                !bodyText.includes('"streamingData"') ||
                bodyText.includes('"UNPLAYABLE"') ||
                bodyText.includes('"LOGIN_REQUIRED"')
              ) {
                return null;
              }
              const origins = extractGooglevideoOrigins(bodyText, 2);
              if (origins.length > 0) com.emitGv(origins);
              const rec = makeTextRecord(res, bodyText, SHORTS_CACHE_TTL_MS, {
                googlevideoOrigins: origins,
                playerParams: effectivePlayerParams,
              });
              setBounded(rt.shPC, videoId, rec, SHORTS_CACHE_MAX_ENTRIES);
              return rec;
            });
          })
          .catch(() => null)
          .finally(() => {
            rt.actPf = Math.max(0, rt.actPf - 1);
            if (rt.shPF.get(videoId) === prEntry) {
              rt.shPF.delete(videoId);
            }
            rt.onSlotFreed?.();
          });
        prEntry.promise = pp;
        rt.shPF.set(videoId, prEntry);
      }
    }

    return launched;
  }

  function extractShortsRequestMeta(parsed) {
    if (!parsed || typeof parsed !== 'object') {
      return { videoId: null, requirePlayerResponse: false, params: null, playerParams: null };
    }
    rt.capCtx(parsed);
    const vid = parsed.playerRequest?.videoId || parsed.input?.videoId;
    const videoId = typeof vid === 'string' && vid ? vid : null;
    const params = typeof parsed.params === 'string' && parsed.params ? parsed.params : null;
    const playerParams =
      (typeof parsed.playerRequest?.params === 'string' && parsed.playerRequest.params) ||
      (typeof parsed.input?.params === 'string' && parsed.input.params) ||
      null;
    return {
      videoId,
      // Proto3 bool defaults to false when omitted: only explicit true requests metadata-only
      requirePlayerResponse: parsed.disablePlayerResponse !== true,
      params,
      playerParams,
    };
  }

  function serveShortsRecord(videoId, rec) {
    rt.shC.delete(videoId);
    rt.navS = null;
    stats.getWatchHits += 1;
    boost.boost(2500);
    if (Array.isArray(rec.googlevideoOrigins) && rec.googlevideoOrigins.length > 0) {
      com.emitGv(rec.googlevideoOrigins);
    } else if (rec.googlevideoOrigin) {
      ctx.onPreconnectOrigin?.(rec.googlevideoOrigin);
    }
    return makeJsonResponse(win, rec);
  }

  function tapShortsResponseIfNeeded(promise, videoId, reqSignal, shouldTap) {
    if (!shouldTap || !ctx.onPreconnectOrigin || reqSignal?.aborted || !promise || typeof promise.then !== 'function') {
      return promise;
    }
    return promise.then((res) => {
      if (res && res.status === 200 && !reqSignal?.aborted) {
        com.tapClone(res, videoId);
      }
      return res;
    });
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
    const paramsMismatch = (entry) =>
      checkParams &&
      ((entry.params || null) !== normReqParams || (entry.playerParams || null) !== normPlayerParams);

    const cached = getFreshCache(rt.shC, videoId);
    if (cached) {
      if (requirePlayerResponse && cached.disablePlayerResponse) {
        return tapShortsResponseIfNeeded(baseFetch.apply(thisArg, args), videoId, reqSignal, true);
      }
      if (paramsMismatch(cached)) {
        return tapShortsResponseIfNeeded(baseFetch.apply(thisArg, args), videoId, reqSignal, requirePlayerResponse);
      }
      return Promise.resolve(serveShortsRecord(videoId, cached));
    }

    const flightEntry = rt.shF.get(videoId);
    if (flightEntry) {
      if (requirePlayerResponse && flightEntry.disablePlayerResponse) {
        return tapShortsResponseIfNeeded(baseFetch.apply(thisArg, args), videoId, reqSignal, true);
      }
      if (paramsMismatch(flightEntry)) {
        return tapShortsResponseIfNeeded(baseFetch.apply(thisArg, args), videoId, reqSignal, requirePlayerResponse);
      }
      rt.shF.delete(videoId);
      return flightEntry.promise.then((rec) => {
        if (reqSignal?.aborted) return baseFetch.apply(thisArg, args);
        if (rec && !(requirePlayerResponse && rec.disablePlayerResponse) && !paramsMismatch(rec)) {
          return serveShortsRecord(videoId, rec);
        }
        return tapShortsResponseIfNeeded(baseFetch.apply(thisArg, args), videoId, reqSignal, requirePlayerResponse);
      });
    }

    return tapShortsResponseIfNeeded(baseFetch.apply(thisArg, args), videoId, reqSignal, requirePlayerResponse);
  }

  function handleReelFetch(input, init, urlStr, baseFetch, thisArg, args) {
    rt.cap.reelItemWatchUrl = urlStr;
    if (init && typeof init.body === 'string') {
      const meta = extractShortsRequestMeta(parseInitJsonBody(init));
      if (meta.videoId) {
        rt.cap.shortsDisablePr = !meta.requirePlayerResponse;
        markShortId(meta.videoId);
        recordSeen(rt.shSeenMeta, meta.videoId);
        return lookupShortsCacheOrInFlight(
          meta.videoId,
          baseFetch,
          thisArg,
          args,
          meta.requirePlayerResponse,
          meta.params,
          meta.playerParams,
          true
        );
      }
      return baseFetch.apply(thisArg, args);
    }
    if (hasEmptyBody(input, init)) {
      return baseFetch.apply(thisArg, args);
    }
    if ((rt.shC.size > 0 || rt.shF.size > 0) && canInspectOpaqueBody(input, init)) {
      const fallbackNav = rt.navS;
      return readRequestBodyJson(win, rt.dec, input, init).then((parsed) => {
        if (parsed) {
          const meta = extractShortsRequestMeta(parsed);
          if (meta.videoId) {
            rt.cap.shortsDisablePr = !meta.requirePlayerResponse;
            markShortId(meta.videoId);
            recordSeen(rt.shSeenMeta, meta.videoId);
          }
          return lookupShortsCacheOrInFlight(
            meta.videoId,
            baseFetch,
            thisArg,
            args,
            meta.requirePlayerResponse,
            meta.params,
            meta.playerParams,
            true
          );
        }
        if (fallbackNav && rt.navS === fallbackNav) {
          rt.navS = null;
          if (Date.now() - fallbackNav.ts < 2000 && fallbackNav.videoId) {
            markShortId(fallbackNav.videoId);
            return lookupShortsCacheOrInFlight(
              fallbackNav.videoId,
              baseFetch,
              thisArg,
              args,
              false,
              null,
              null,
              false
            );
          }
        }
        return baseFetch.apply(thisArg, args);
      });
    }
    if (rt.cap.shortsDisablePr === null && canInspectOpaqueBody(input, init)) {
      readRequestBodyJson(win, rt.dec, input, init)
        .then((parsed) => {
          if (!parsed) return;
          const meta = extractShortsRequestMeta(parsed);
          if (meta.videoId) {
            rt.cap.shortsDisablePr = !meta.requirePlayerResponse;
            markShortId(meta.videoId);
            recordSeen(rt.shSeenMeta, meta.videoId);
          }
        })
        .catch(() => {});
    }
    if (rt.navS) {
      const nav = rt.navS;
      rt.navS = null;
      if (Date.now() - nav.ts < 2000 && nav.videoId) {
        markShortId(nav.videoId);
        return lookupShortsCacheOrInFlight(nav.videoId, baseFetch, thisArg, args, false, null, null, false);
      }
    }
    return baseFetch.apply(thisArg, args);
  }

  function processParsedPlayer(parsed) {
    if (!parsed || typeof parsed !== 'object') return { videoId: null, playerParams: null, isShort: false };
    rt.capCtx(parsed);
    if (parsed.serviceIntegrityDimensions) {
      rt.capPoToken?.(parsed.serviceIntegrityDimensions);
    }
    const videoId = typeof parsed.videoId === 'string' && parsed.videoId ? parsed.videoId : null;
    const playerParams = typeof parsed.params === 'string' && parsed.params ? parsed.params : null;
    const graft = parsed.context?.client?.mainAppWebInfo?.graftUrl;
    const isShort = Boolean(
      (videoId && rt.shIds.has(videoId)) ||
        (typeof graft === 'string' && graft.includes('/shorts/')) ||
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
    const cached = getFreshCache(rt.shPC, videoId);
    if (cached && (cached.playerParams || null) === normParams) {
      rt.shPC.delete(videoId);
      stats.getWatchHits += 1;
      boost.boost(2500);
      if (Array.isArray(cached.googlevideoOrigins) && cached.googlevideoOrigins.length > 0) {
        com.emitGv(cached.googlevideoOrigins);
      }
      return Promise.resolve(makeJsonResponse(win, cached));
    }

    const flight = rt.shPF.get(videoId);
    if (flight && (flight.playerParams || null) === normParams) {
      rt.shPF.delete(videoId);
      return flight.promise.then((rec) => {
        if (reqSignal?.aborted) return baseFetch.apply(thisArg, args);
        if (rec && (rec.playerParams || null) === normParams) {
          rt.shPC.delete(videoId);
          stats.getWatchHits += 1;
          boost.boost(2500);
          if (Array.isArray(rec.googlevideoOrigins) && rec.googlevideoOrigins.length > 0) {
            com.emitGv(rec.googlevideoOrigins);
          }
          return makeJsonResponse(win, rec);
        }
        return tapShortsResponseIfNeeded(baseFetch.apply(thisArg, args), videoId, reqSignal, isShort);
      });
    }

    return tapShortsResponseIfNeeded(baseFetch.apply(thisArg, args), videoId, reqSignal, isShort);
  }

  function handlePlayerFetch(input, init, urlStr, baseFetch, thisArg, args) {
    rt.cap.playerUrl = urlStr;
    const reqSignal = getRequestSignal(input, init);
    const onShortsRoute = Boolean(win.location?.pathname?.startsWith('/shorts/'));

    if (init && typeof init.body === 'string') {
      if (rt.shPC.size === 0 && rt.shPF.size === 0 && !init.body.includes('poToken') && !onShortsRoute) {
        return baseFetch.apply(thisArg, args);
      }
      const parsed = parseInitJsonBody(init);
      const info = processParsedPlayer(parsed);
      if (info.videoId && (rt.shPC.size > 0 || rt.shPF.size > 0 || info.isShort)) {
        return lookupShortsPlayerCache(
          info.videoId,
          info.playerParams,
          reqSignal,
          baseFetch,
          thisArg,
          args,
          info.isShort
        );
      }
      return baseFetch.apply(thisArg, args);
    }

    if ((rt.shPC.size > 0 || rt.shPF.size > 0) && canInspectOpaqueBody(input, init)) {
      return readRequestBodyJson(win, rt.dec, input, init).then((parsed) => {
        const info = processParsedPlayer(parsed);
        if (info.videoId) {
          return lookupShortsPlayerCache(
            info.videoId,
            info.playerParams,
            reqSignal,
            baseFetch,
            thisArg,
            args,
            info.isShort
          );
        }
        return baseFetch.apply(thisArg, args);
      });
    }

    if (
      (!rt.getPoToken?.() || (onShortsRoute && !rt.cap.shortsDefaultPlayerParams)) &&
      canInspectOpaqueBody(input, init)
    ) {
      readRequestBodyJson(win, rt.dec, input, init)
        .then((parsed) => {
          if (parsed) processParsedPlayer(parsed);
        })
        .catch(() => {});
    }

    return tapShortsResponseIfNeeded(baseFetch.apply(thisArg, args), null, reqSignal, onShortsRoute);
  }

  function clearSeqTimer() {
    if (seqTimer !== null) {
      natives.clearTimeout?.call(win, seqTimer);
      seqTimer = null;
    }
  }

  function prefetchUpcomingSequence() {
    seqTimer = null;
    if (!config.enabled || !config.warpWatchPrefetch || doc?.hidden === true) return;
    if (win.navigator?.connection?.saveData === true) return;
    const p = win.location?.pathname || '';
    if (!p.startsWith('/shorts/')) return;
    const curVid = extractCurrentVideoId(win.location?.href);
    let started = 0;
    for (let i = 0; i < seqQueue.length && started < SHORTS_SEQ_PREFETCH_COUNT; i++) {
      const item = seqQueue[i];
      if (!item || !item.videoId || item.videoId === curVid) continue;
      if (getFreshCache(rt.shC, item.videoId) || rt.shF.has(item.videoId)) continue;
      if (prefetchShorts(item, null, { urgent: false, lowPriority: true })) {
        started += 1;
      }
    }
  }

  function scheduleSequencePrefetch(delayMs) {
    clearSeqTimer();
    if (seqQueue.length === 0 || typeof natives.setTimeout !== 'function') return;
    seqTimer = natives.setTimeout.call(win, prefetchUpcomingSequence, delayMs);
  }

  function handleSequenceFetch(input, init, urlStr, baseFetch, thisArg, args) {
    const promise = baseFetch.apply(thisArg, args);
    if (
      !config.enabled ||
      !config.warpWatchPrefetch ||
      doc?.hidden === true ||
      win.navigator?.connection?.saveData === true ||
      !promise ||
      typeof promise.then !== 'function'
    ) {
      return promise;
    }
    const startGen = rt.wGen;
    return promise.then((res) => {
      if (res && res.status === 200 && typeof res.clone === 'function') {
        try {
          res
            .clone()
            .text()
            .then((text) => {
              if (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen) return;
              if (!text || !text.includes('"reelWatchEndpoint"')) return;
              let data;
              try {
                data = JSON.parse(text);
              } catch {
                return;
              }
              const entries = Array.isArray(data?.entries) ? data.entries : null;
              if (!entries || entries.length === 0) return;
              const seen = new Set(seqQueue.map((x) => x.videoId));
              for (let i = 0; i < entries.length; i++) {
                const ep = entries[i]?.command?.reelWatchEndpoint;
                if (!ep || typeof ep.videoId !== 'string' || !ep.videoId) continue;
                markShortId(ep.videoId);
                if (!seen.has(ep.videoId) && seqQueue.length < SHORTS_SEQ_QUEUE_CAP) {
                  seen.add(ep.videoId);
                  seqQueue.push({
                    videoId: ep.videoId,
                    params: typeof ep.params === 'string' && ep.params ? ep.params : null,
                    playerParams: typeof ep.playerParams === 'string' && ep.playerParams ? ep.playerParams : null,
                  });
                }
              }
              scheduleSequencePrefetch(600);
            })
            .catch(() => {});
        } catch {
          // Ignore clone failure
        }
      }
      return res;
    });
  }

  return {
    markId: markShortId,
    prefetch: prefetchShorts,
    handleReel: handleReelFetch,
    handlePlayer: handlePlayerFetch,
    handleSequence: handleSequenceFetch,
    onShortsPlaying() {
      scheduleSequencePrefetch(200);
    },
    onShortsNavFinish(curVid) {
      if (curVid) {
        markShortId(curVid);
        seqQueue = seqQueue.filter((item) => item.videoId !== curVid);
      }
      if (seqQueue.length > 0) {
        scheduleSequencePrefetch(600);
      }
    },
    resetSequence() {
      clearSeqTimer();
      seqQueue.length = 0;
    },
  };
}
