import { callFetch, extractCurrentVideoId, getApiEndpoint, isFn, isObj, isStr, makeAbortError, makeBytesResponse, setBounded } from '../dom-helpers.js';
import {
  canInspectOpaqueBody,
  cancelStreamState,
  emitRecordOrigins,
  findMatchingWatchKey,
  getRequestSignal,
  hasAnyKeyForVideoId,
  hasEmptyBody,
  hasUninspectableInitBody,
  isHistoryMutationEndpoint,
  isLightInteractionMutationEndpoint,
  parseInitJsonBody,
  readRequestBodyJson,
  tapResponseClone,
  wakeStreamPull,
  wtBindAbortSignal,
  wtSafeAbort,
  wtWaitFlightWithTimeoutAndAbort,
  wtBuildWatchRequestPayloads,
  wtClaimPrefetchedNext,
} from './body-utils.js';
import {
  claimSplitWatch,
  synthesizeColdSplitWatch,
} from './split-watch.js';
import { shouldUseSplitWatch } from './split-watch-framing.js';
import { createBrowseSearchHandlers } from './browse-search-handler.js';
import { createWatchNextHandler } from './watch-next-handler.js';


export function createWatchTurboFetchHandlers(ctx, rt, scannerApi, hist, boost, shorts) {
  const { win, config, stats } = ctx;
  const { handleBrowse, handleSearch } = createBrowseSearchHandlers(ctx, rt, hist);
  const { handleWatchNextFetch } = createWatchNextHandler(ctx, rt, scannerApi, hist, boost);

  function extractTargetFromGetWatchBody(parsed) {
    if (!isObj(parsed)) return null;
    rt.capCtx(parsed);
    rt.capPoToken?.(parsed.playerRequest?.serviceIntegrityDimensions);
    const parsedSts = parsed.playerRequest?.playbackContext?.contentPlaybackContext?.signatureTimestamp;
    if (parsedSts !== undefined && parsedSts !== null) rt.capSts?.(parsedSts);
    const vid = parsed.playerRequest?.videoId || parsed.watchNextRequest?.videoId;
    if (!isStr(vid) || !vid) return null;
    return {
      videoId: vid,
      playlistId: parsed.playerRequest?.playlistId || parsed.watchNextRequest?.playlistId || null,
      playlistIndex:
        typeof parsed.watchNextRequest?.playlistIndex === 'number'
          ? parsed.watchNextRequest.playlistIndex
          : null,
      startTimeSecs: parsed.playerRequest?.startTimeSecs || null,
      indexIsZeroBased: true, // watchNextRequest.playlistIndex is 0-based
    };
  }

  function resolveGetWatchTarget(input, init) {
    if (init && isStr(init.body)) {
      const target = extractTargetFromGetWatchBody(parseInitJsonBody(init));
      return target && !scannerApi.isLcFor(target.videoId) ? target : null;
    }
    if (hasEmptyBody(input, init) || hasUninspectableInitBody(init)) return null;
    if (rt.navW) {
      const nav = rt.navW;
      rt.navW = null;
      if (Date.now() - nav.ts < 2000 && !scannerApi.isLcFor(nav.target?.videoId)) {
        return nav.target;
      }
    }
    return null;
  }

  const enqueueNextChunk =
    typeof win.queueMicrotask === 'function'
      ? (fn) => win.queueMicrotask(fn)
      : typeof globalThis.queueMicrotask === 'function'
        ? (fn) => globalThis.queueMicrotask(fn)
        : (fn) => Promise.resolve().then(fn);

  function serveGetWatchRecord(rec, targetVideoId = null) {
    if (rec.shieldPatched && targetVideoId) {
      ctx.onShieldPrefetchClaimed?.(targetVideoId);
    }
    emitRecordOrigins(scannerApi, rec);
    const sc = rec.splitChunks;
    if (
      sc &&
      sc.pPrefix &&
      sc.pBytes &&
      sc.pSuffix &&
      sc.nPrefix &&
      sc.nBytes &&
      sc.nSuffix &&
      isFn(win.ReadableStream) &&
      isFn(win.Response)
    ) {
      const { pPrefix, pBytes, pSuffix, nPrefix, nBytes, nSuffix } = sc;
      const stream = new win.ReadableStream({
        start(controller) {
          controller.enqueue(pPrefix);
          controller.enqueue(pBytes);
          controller.enqueue(pSuffix);
          enqueueNextChunk(() => {
            try {
              controller.enqueue(nPrefix);
              controller.enqueue(nBytes);
              controller.enqueue(nSuffix);
              controller.close();
            } catch (err) {
              try { controller.error(err); } catch {}
            }
          });
        },
      });
      return new win.Response(stream, {
        status: 200,
        statusText: rec.statusText || 'OK',
        headers: { 'Content-Type': rec.contentType || 'application/json; charset=UTF-8' },
      });
    }
    if (rec.chunk1Bytes && rec.chunk2Bytes && isFn(win.ReadableStream) && isFn(win.Response)) {
      const stream = new win.ReadableStream({
        start(controller) {
          controller.enqueue(rec.chunk1Bytes);
          enqueueNextChunk(() => {
            try {
              controller.enqueue(rec.chunk2Bytes);
              controller.close();
            } catch (err) {
              try { controller.error(err); } catch {}
            }
          });
        },
      });
      return new win.Response(stream, {
        status: 200,
        statusText: rec.statusText || 'OK',
        headers: { 'Content-Type': rec.contentType || 'application/json; charset=UTF-8' },
      });
    }
    return makeBytesResponse(win, rec);
  }

  function claimStreamState(st, inFlightKey, reqSignal, baseFetch, thisArg, args, targetVideoId = null) {
    if (reqSignal?.aborted) {
      if (!st.done) cancelStreamState(st);
      return baseFetch.apply(thisArg, args);
    }
    const vid = targetVideoId || st.videoId || null;
    if (st.done) {
      if (st.rec) {
        rt.gwC.delete(inFlightKey);
        stats.getWatchHits += 1;
        return Promise.resolve(serveGetWatchRecord(st.rec, vid));
      }
      return baseFetch.apply(thisArg, args);
    }
    if (st.failed || st.cancelled || st.oversized) {
      return baseFetch.apply(thisArg, args);
    }
    const RS = win.ReadableStream || globalThis.ReadableStream;
    if (typeof RS !== 'function' || !isFn(win.Response)) {
      cancelStreamState(st);
      return baseFetch.apply(thisArg, args);
    }
    if (st.shieldPatched && vid) {
      ctx.onShieldPrefetchClaimed?.(vid);
    }
    let detachAbort = () => {};
    let response;
    try {
      const stream = new RS({
        start(ctrl) {
          for (let i = 0; i < st.chunks.length; i++) {
            ctrl.enqueue(st.chunks[i]);
          }
          st.chunks.length = 0;
          if (st.done) {
            ctrl.close();
          } else if (st.failed) {
            ctrl.error(st.error || new Error('Prefetch stream failed'));
          } else {
            st.controller = ctrl;
            detachAbort = wtBindAbortSignal(reqSignal, () => {
              const activeCtrl = st.controller;
              cancelStreamState(st);
              if (activeCtrl) {
                const reason = reqSignal.reason !== undefined ? reqSignal.reason : makeAbortError(win);
                try {
                  activeCtrl.error(reason);
                } catch {
                  // Ignore already-closed/errored stream
                }
              }
            });
            st.onDone = detachAbort;
          }
        },
        pull() {
          wakeStreamPull(st);
        },
        cancel() {
          detachAbort();
          cancelStreamState(st);
        },
      });
      response = new win.Response(stream, {
        status: 200,
        statusText: st.statusText,
        headers: { 'Content-Type': st.contentType },
      });
    } catch {
      detachAbort();
      cancelStreamState(st);
      return baseFetch.apply(thisArg, args);
    }
    stats.getWatchHits += 1;
    return Promise.resolve(response);
  }

  function lookupGetWatchCacheOrInFlight(target, reqSignal, baseFetch, thisArg, args, opts = null) {
    if (!target || !target.videoId || scannerApi.isLcFor(target.videoId)) {
      return baseFetch.apply(thisArg, args);
    }
    if (reqSignal?.aborted) {
      return Promise.reject(makeAbortError(win));
    }

    const hintT = opts?.hintStartTimeSecs || null;
    const isSpeculative = Boolean(opts?.isSpeculative);
    if (isSpeculative && target.videoId && rt.ytSpecGw) {
      setBounded(rt.ytSpecGw, target.videoId, Date.now() + 30_000, 12);
      if (reqSignal && isFn(reqSignal.addEventListener)) {
        const specVid = target.videoId;
        reqSignal.addEventListener('abort', () => {
          rt.ytSpecGw?.delete(specVid);
        }, { once: true });
      }
    }

    const hitKey = findMatchingWatchKey(
      rt.gwC,
      target,
      hintT,
      true,
      Date.now(),
      (rec) => !rec.claimedPlayer && !rec.claimedNext
    );
    if (hitKey) {
      const cached = rt.gwC.get(hitKey);
      if (isSpeculative) {
        if (!cached._specReused) {
          cached._specReused = true;
          stats.getWatchHits += 1;
        }
        return Promise.resolve(makeBytesResponse(win, cached));
      }
      rt.gwC.delete(hitKey);
      rt.navW = null;
      stats.getWatchHits += 1;
      stats.getWatchCacheHits = (stats.getWatchCacheHits || 0) + 1;
      boost.boost(2500);
      return Promise.resolve(serveGetWatchRecord(cached, target.videoId));
    }

    const inFlightKey = findMatchingWatchKey(
      rt.gwF,
      target,
      hintT,
      false,
      Date.now(),
      (entry) => !entry.claimedPlayer && !entry.claimedNext
    );
    if (inFlightKey) {
      const entry = rt.gwF.get(inFlightKey);
      if (entry.startGen !== rt.wGen) {
        rt.gwF.delete(inFlightKey);
        return baseFetch.apply(thisArg, args);
      }
      if (isSpeculative) {
        return baseFetch.apply(thisArg, args);
      }
      entry.claimed = true;
      entry.claimedFull = true;
      entry.claimedPlayer = true;
      entry.claimedNext = true;
      entry.releaseSlot?.();
      rt.gwF.delete(inFlightKey);
      rt.navW = null;
      boost.boost(2500);
      const claimBody = () => {
        if (!entry.bodyPromise) return null;
        return wtWaitFlightWithTimeoutAndAbort(entry.bodyPromise, reqSignal, entry.abortController, 6000)
          .then((rec) => {
            if (reqSignal?.aborted) {
              if (entry.streamState && !entry.streamState.done) cancelStreamState(entry.streamState);
              return Promise.reject(makeAbortError(win));
            }
            if (rec) {
              rt.gwC.delete(inFlightKey);
              stats.getWatchHits += 1;
              return serveGetWatchRecord(rec, target.videoId);
            }
            return baseFetch.apply(thisArg, args);
          }, (err) => {
            if (reqSignal?.aborted) {
              return Promise.reject(err && err.name === 'AbortError' ? err : makeAbortError(win));
            }
            if (entry.streamState && !entry.streamState.done) cancelStreamState(entry.streamState);
            try { wtSafeAbort(entry.abortController); } catch {}
            if (!entry._fallbackUsed) {
              entry._fallbackUsed = true;
              return baseFetch.apply(thisArg, args);
            }
            return Promise.reject(err);
          });
      };
      const claimActiveEntry = () => {
        if (entry._fallbackUsed) return baseFetch.apply(thisArg, args);
        if (entry.splitState) {
          return claimSplitWatch(
            ctx, rt, scannerApi, entry, inFlightKey, reqSignal, baseFetch, thisArg, args, target.videoId, serveGetWatchRecord
          );
        }
        if (entry.streamState) {
          return claimStreamState(
            entry.streamState, inFlightKey, reqSignal, baseFetch, thisArg, args, target.videoId
          );
        }
        return entry.bodyPromise ? claimBody() : null;
      };
      const immediateClaim = claimActiveEntry();
      if (immediateClaim) return immediateClaim;
      return wtWaitFlightWithTimeoutAndAbort(entry.promise, reqSignal, entry.abortController, 6000)
        .then((res) => {
          if (reqSignal?.aborted) {
            res?.body?.cancel?.()?.catch?.(() => {});
            if (entry.streamState && !entry.streamState.done) {
              cancelStreamState(entry.streamState);
            }
            return Promise.reject(makeAbortError(win));
          }
          if (res && res.status === 200) {
            if (entry.shieldPatched && target.videoId) {
              ctx.onShieldPrefetchClaimed?.(target.videoId);
            }
            stats.getWatchHits += 1;
            scannerApi.tapClone(res, reqSignal);
            return res;
          }
          res?.body?.cancel?.()?.catch?.(() => {});
          return claimActiveEntry() || baseFetch.apply(thisArg, args);
        }, (err) => {
          if (reqSignal?.aborted) {
            return Promise.reject(err && err.name === 'AbortError' ? err : makeAbortError(win));
          }
          if (entry.streamState && !entry.streamState.done) cancelStreamState(entry.streamState);
          try { wtSafeAbort(entry.abortController); } catch {}
          if (!entry._fallbackUsed) {
            entry._fallbackUsed = true;
            return baseFetch.apply(thisArg, args);
          }
          return Promise.reject(err);
        });
    }

    const isSpaWatchNav = Boolean(rt.navW?.target?.videoId === target.videoId);
    const splitAllowed = shouldUseSplitWatch(win, rt);
    const claimNext =
      !isSpeculative && opts?.parsedBody && splitAllowed
        ? () => wtClaimPrefetchedNext(rt, stats, target)
        : null;
    if (opts?.parsedBody && splitAllowed) {
      if (!isSpeculative && isSpaWatchNav) {
        rt.navW = null;
      }
      return synthesizeColdSplitWatch(
        ctx,
        rt,
        scannerApi,
        boost,
        opts.parsedBody,
        args[0],
        args[1],
        reqSignal,
        baseFetch,
        thisArg,
        args,
        isSpeculative,
        claimNext
      );
    }

    stats.getWatchMisses = (stats.getWatchMisses || 0) + 1;
    return tapResponseClone(ctx, scannerApi, baseFetch.apply(thisArg, args), reqSignal, true);
  }

  function handleGetWatchFetch(input, init, urlStr, baseFetch, thisArg, args) {
    rt.cap.getWatchUrl = urlStr;
    hist.invFeed();
    const reqSignal = getRequestSignal(input, init);
    const now = Date.now();
    const freshNav = rt.navW && now - rt.navW.ts < 2000 ? rt.navW : null;
    const hintStartTimeSecs = freshNav?.hintStartTimeSecs || freshNav?.target?.startTimeSecs || null;
    const isRealNav = Boolean(
      freshNav?.confirmed ||
      (rt.navPending && rt.lastNavStartAt && now - rt.lastNavStartAt < 2500) ||
      now < rt.popUntil
    );
    const isSpecReq = (vid) =>
      Boolean(
        !isRealNav &&
        !freshNav &&
        init === undefined &&
        !isStr(input) &&
        vid &&
        extractCurrentVideoId(win.location?.href) !== vid
      );
    if (init && isStr(init.body)) {
      const parsed = parseInitJsonBody(init);
      const target = extractTargetFromGetWatchBody(parsed);
      if (target && target.videoId && !scannerApi.isLcFor(target.videoId)) {
        return lookupGetWatchCacheOrInFlight(target, reqSignal, baseFetch, thisArg, args, {
          hintStartTimeSecs,
          parsedBody: parsed,
        });
      }
      return baseFetch.apply(thisArg, args);
    }
    if (hasEmptyBody(input, init)) return baseFetch.apply(thisArg, args);
    const useSplit = shouldUseSplitWatch(win, rt);
    const hasWatchCacheOrFlight = rt.gwC.size > 0 || rt.gwF.size > 0;
    if ((hasWatchCacheOrFlight || useSplit) && canInspectOpaqueBody(input, init)) {
      if (freshNav && freshNav.confirmed && freshNav.target?.videoId && !scannerApi.isLcFor(freshNav.target.videoId)) {
        if (
          findMatchingWatchKey(rt.gwC, freshNav.target, hintStartTimeSecs, true, now, (rec) => !rec.claimedPlayer && !rec.claimedNext) ||
          findMatchingWatchKey(rt.gwF, freshNav.target, hintStartTimeSecs, false, now, (entry) => !entry.claimedPlayer && !entry.claimedNext)
        ) {
          if (rt.needsPoTokenCapture?.()) {
            readRequestBodyJson(win, rt.dec, input, init)
              .then((parsed) => {
                if (parsed) {
                  extractTargetFromGetWatchBody(parsed);
                  if (parsed.playerRequest && !parsed.playerRequest.serviceIntegrityDimensions?.poToken) {
                    rt.notePoTokenProbeMiss?.();
                  }
                }
              })
              .catch(() => {});
          }
          rt.navW = null;
          return lookupGetWatchCacheOrInFlight(freshNav.target, reqSignal, baseFetch, thisArg, args, {
            hintStartTimeSecs,
          });
        }
        if (
          !useSplit &&
          !hasAnyKeyForVideoId(rt.gwC, freshNav.target.videoId) &&
          !hasAnyKeyForVideoId(rt.gwF, freshNav.target.videoId)
        ) {
          rt.navW = null;
          return tapResponseClone(ctx, scannerApi, baseFetch.apply(thisArg, args), reqSignal, true);
        }
        // Fast-path confirmed freshNav split-watch without waiting for opaque Request clone+gunzip+parse
        const baseCtx = rt.ctx();
        const freshPoToken = rt.getPoToken?.() || null;
        if (
          baseCtx &&
          useSplit &&
          !freshNav.target.playlistId &&
          ((!rt.expectsPoToken?.() && !rt.needsPoTokenCapture?.()) || Boolean(freshPoToken)) &&
          !hasAnyKeyForVideoId(rt.gwC, freshNav.target.videoId) &&
          !hasAnyKeyForVideoId(rt.gwF, freshNav.target.videoId)
        ) {
          if (rt.needsPoTokenCapture?.()) {
            readRequestBodyJson(win, rt.dec, input, init)
              .then((parsed) => {
                if (parsed) {
                  extractTargetFromGetWatchBody(parsed);
                  if (parsed.playerRequest && !parsed.playerRequest.serviceIntegrityDimensions?.poToken) {
                    rt.notePoTokenProbeMiss?.();
                  }
                }
              })
              .catch(() => {});
          }
          const fastTarget = freshNav.target;
          rt.navW = null;
          return lookupGetWatchCacheOrInFlight(fastTarget, reqSignal, baseFetch, thisArg, args, {
            hintStartTimeSecs,
            parsedBody: wtBuildWatchRequestPayloads(win, config, rt, baseCtx, fastTarget, hintStartTimeSecs, freshPoToken),
          });
        }
      }
      const fallbackNav = rt.navW;
      return readRequestBodyJson(win, rt.dec, input, init).then((parsed) => {
        if (parsed) {
          const target = extractTargetFromGetWatchBody(parsed);
          if (parsed.playerRequest && !parsed.playerRequest.serviceIntegrityDimensions?.poToken) {
            rt.notePoTokenProbeMiss?.();
          }
          if (target && target.videoId && !scannerApi.isLcFor(target.videoId)) {
            return lookupGetWatchCacheOrInFlight(target, reqSignal, baseFetch, thisArg, args, {
              hintStartTimeSecs,
              isSpeculative: isSpecReq(target.videoId),
              parsedBody: parsed,
            });
          }
          return tapResponseClone(ctx, scannerApi, baseFetch.apply(thisArg, args), reqSignal, true);
        }
        if (fallbackNav && rt.navW === fallbackNav) {
          rt.navW = null;
          if (Date.now() - fallbackNav.ts < 2000 && fallbackNav.target?.videoId && !scannerApi.isLcFor(fallbackNav.target.videoId)) {
            return lookupGetWatchCacheOrInFlight(fallbackNav.target, reqSignal, baseFetch, thisArg, args);
          }
        }
        return tapResponseClone(ctx, scannerApi, baseFetch.apply(thisArg, args), reqSignal, true);
      }).catch(() => tapResponseClone(ctx, scannerApi, baseFetch.apply(thisArg, args), reqSignal, true));
    }
    if (rt.needsPoTokenCapture?.() && canInspectOpaqueBody(input, init)) {
      readRequestBodyJson(win, rt.dec, input, init)
        .then((parsed) => {
          if (parsed) {
            extractTargetFromGetWatchBody(parsed);
            if (parsed.playerRequest && !parsed.playerRequest.serviceIntegrityDimensions?.poToken) {
              rt.notePoTokenProbeMiss?.();
            }
          }
        })
        .catch(() => {});
    }
    let target = resolveGetWatchTarget(input, init);
    if (!target && hasWatchCacheOrFlight) {
      const locVid = extractCurrentVideoId(win.location?.href);
      if (locVid && !scannerApi.isLcFor(locVid)) {
        const locTarget = { videoId: locVid, playlistId: null, playlistIndex: null, startTimeSecs: null };
        if (
          findMatchingWatchKey(rt.gwC, locTarget, hintStartTimeSecs, true) ||
          findMatchingWatchKey(rt.gwF, locTarget, hintStartTimeSecs, false)
        ) {
          target = locTarget;
        }
      }
    }
    return target && target.videoId
      ? lookupGetWatchCacheOrInFlight(target, reqSignal, baseFetch, thisArg, args, { hintStartTimeSecs })
      : tapResponseClone(ctx, scannerApi, baseFetch.apply(thisArg, args), reqSignal, true);
  }

  function wt2FastApiEndpoint(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return null;
    const ytIdx = urlStr.indexOf('/youtubei/v1/');
    if (ytIdx === -1) return null;
    if (ytIdx === 0 || (ytIdx === 23 && urlStr.startsWith('https://www.youtube.com'))) {
      const start = ytIdx + 13;
      const qIdx = urlStr.indexOf('?', start);
      const hIdx = urlStr.indexOf('#', start);
      let end = urlStr.length;
      if (qIdx !== -1 && qIdx < end) end = qIdx;
      if (hIdx !== -1 && hIdx < end) end = hIdx;
      if (end > start && !urlStr.includes('/.', start)) {
        while (end > start && urlStr.charCodeAt(end - 1) === 47) end--;
        return urlStr.slice(start, end);
      }
    }
    return getApiEndpoint(urlStr);
  }

  function handleFetch(input, init, urlStr, baseFetch, thisArg, args, precomputedEndpoint = null) {
    const ep = precomputedEndpoint !== null ? precomputedEndpoint : wt2FastApiEndpoint(urlStr);
    if (!ep) {
      return callFetch(baseFetch, thisArg, input, init, args);
    }
    const isStrInput = isStr(input);

    if (!ctx.useUnifiedFetch) {
      rt.capFetch(input, init);
    }

    if (!config.enabled) {
      return callFetch(baseFetch, thisArg, input, init, args);
    }

    const rawMethod = (init && init.method) || (!isStrInput && input && input.method) || 'GET';
    if (rawMethod !== 'POST' && rawMethod.toUpperCase() !== 'POST') {
      return callFetch(baseFetch, thisArg, input, init, args);
    }

    if (getRequestSignal(input, init)?.aborted) {
      return callFetch(baseFetch, thisArg, input, init, args);
    }

    const callArgs = args || (init === undefined ? [input] : [input, init]);
    const c0 = ep.charCodeAt(0);
    if (c0 === 112 && ep === 'player') {
      return shorts.handlePlayer(input, init, urlStr, baseFetch, thisArg, callArgs);
    }
    if (c0 === 103 && ep === 'get_watch') {
      return handleGetWatchFetch(input, init, urlStr, baseFetch, thisArg, callArgs);
    }
    if (c0 === 114 && ep === 'reel/reel_item_watch') {
      return config.warpWatchPrefetch
        ? shorts.handleReel(input, init, urlStr, baseFetch, thisArg, callArgs)
        : callFetch(baseFetch, thisArg, input, init, args);
    }
    if (c0 === 114 && ep === 'reel/reel_watch_sequence') {
      return config.warpWatchPrefetch || config.instantWatchPaint || config.warpHydrationBoost
        ? shorts.handleSequence(input, init, baseFetch, thisArg, callArgs)
        : callFetch(baseFetch, thisArg, input, init, args);
    }
    if (c0 === 98 && ep === 'browse') {
      return config.warpBrowsePrefetch || config.trimWatchPayload
        ? handleBrowse(input, init, urlStr, baseFetch, thisArg, callArgs)
        : callFetch(baseFetch, thisArg, input, init, args);
    }
    if (c0 === 115 && ep === 'search') {
      return config.warpBrowsePrefetch || config.trimWatchPayload
        ? handleSearch(input, init, urlStr, baseFetch, thisArg, callArgs)
        : callFetch(baseFetch, thisArg, input, init, args);
    }
    if (c0 === 110 && ep === 'next') {
      return handleWatchNextFetch(input, init, urlStr, baseFetch, thisArg, callArgs);
    }

    if (isHistoryMutationEndpoint(ep)) {
      rt.bGen += 1;
      rt.homeRec = null;
      rt.hiC.clear();
      rt.brC.clear();
      rt.brF.clear();
      rt.srC.clear();
      rt.srF.clear();
    } else if (isLightInteractionMutationEndpoint(ep)) {
      hist.invLikedOnly?.();
    }

    return callFetch(baseFetch, thisArg, input, init, args);
  }

  return handleFetch;
}
