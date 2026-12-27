import { trimWatchNextPayload } from '../payload-trimmer.js';
import { callFetch, extractCurrentVideoId, getApiEndpoint, isFn, isObj, isStr, makeAbortError, makeBytesResponse, makeJsonResponse, setBounded } from '../dom-helpers.js';
import { wt2ReadJsonStr, wtMakeFastCachedResponse } from './constants.js';
import {
  canInspectOpaqueBody,
  cancelStreamState,
  emitRecordOrigins,
  findMatchingKey,
  findMatchingWatchKey,
  getNextCacheKey,
  getRequestSignal,
  hasAnyKeyForVideoId,
  hasEmptyBody,
  hasUninspectableInitBody,
  isHistoryMutationEndpoint,
  isJsonResponse,
  isLightInteractionMutationEndpoint,
  makeTextRecord,
  parseInitJsonBody,
  readRequestBodyJson,
  tapResponseClone,
  wakeStreamPull,
  wtBindAbortSignal,
  wtBuildWatchRequestPayloads,
  wtClaimPrefetchedNext,
  wtTrimPayloadAndCount,
} from './body-utils.js';
import {
  canUseSplitWatch,
  claimSplitWatch,
  shouldUseSplitWatch,
  synthesizeColdSplitWatch,
} from './split-watch.js';
import { createBrowseSearchHandlers } from './browse-search-handler.js';

export function createWatchTurboFetchHandlers(ctx, rt, scannerApi, hist, boost, shorts) {
  const { win, config, stats } = ctx;
  const { handleBrowse, handleSearch } = createBrowseSearchHandlers(ctx, rt, hist);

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
    if (rec.splitChunks && isFn(win.ReadableStream) && isFn(win.Response)) {
      const { pPrefix, pBytes, pSuffix, nPrefix, nBytes, nSuffix } = rec.splitChunks;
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
            } catch {}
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
            } catch {}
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
    if (!target || !target.videoId || reqSignal?.aborted || scannerApi.isLcFor(target.videoId)) {
      return baseFetch.apply(thisArg, args);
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
      const claimBody = () =>
        entry.bodyPromise.then((rec) => {
          if (reqSignal?.aborted) return baseFetch.apply(thisArg, args);
          if (rec) {
            rt.gwC.delete(inFlightKey);
            stats.getWatchHits += 1;
            return serveGetWatchRecord(rec, target.videoId);
          }
          return baseFetch.apply(thisArg, args);
        });
      const claimActiveEntry = () => {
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
      return entry.promise.then((res) => {
        if (reqSignal?.aborted) {
          res?.body?.cancel?.().catch(() => {});
          if (entry.streamState && !entry.streamState.done) {
            cancelStreamState(entry.streamState);
          }
          return baseFetch.apply(thisArg, args);
        }
        if (res && res.status === 200) {
          if (entry.shieldPatched && target.videoId) {
            ctx.onShieldPrefetchClaimed?.(target.videoId);
          }
          stats.getWatchHits += 1;
          scannerApi.tapClone(res);
          return res;
        }
        return claimActiveEntry() || baseFetch.apply(thisArg, args);
      });
    }

    const isSpaWatchNav = Boolean(rt.navW?.target?.videoId === target.videoId);
    const splitAllowed = shouldUseSplitWatch(win, rt);
    const claimNext =
      !isSpeculative && opts?.parsedBody && splitAllowed
        ? () => rt.claimSpecNext?.(target, reqSignal) || wtClaimPrefetchedNext(rt, stats, target)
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

  function serveWatchNextRecord(key, rec) {
    rt.nextC.delete(key);
    stats.watchNextHits += 1;
    boost.boost(2500);
    return wtMakeFastCachedResponse(win, rec);
  }

  function serveSplitNextPayload(nPayload, statusText = 'OK', contentType = 'application/json; charset=UTF-8', parsedObj = null) {
    stats.watchNextHits += 1;
    boost.boost(2500);
    if (nPayload instanceof Uint8Array) {
      return wtMakeFastCachedResponse(win, { bytes: nPayload, parsedObj, statusText, contentType });
    }
    if (nPayload?.bodyBytes) {
      return wtMakeFastCachedResponse(win, {
        bytes: nPayload.bodyBytes,
        parsedObj: parsedObj || nPayload.parsedObj || null,
        statusText: nPayload.statusText || statusText,
        contentType: nPayload.contentType || contentType,
      });
    }
    return wtMakeFastCachedResponse(win, {
      bodyText: isStr(nPayload) ? nPayload : nPayload?.bodyText || '',
      parsedObj: parsedObj || nPayload?.parsedObj || null,
      statusText: nPayload?.statusText || statusText,
      contentType: nPayload?.contentType || contentType,
    });
  }

  function lookupSplitWatchNext(target, reqSignal, baseFetch, thisArg, args, hintStartTimeSecs = null) {
    if (!target || !target.videoId || reqSignal?.aborted) return null;
    const now = Date.now();
    const gwHitKey =
      rt.gwC.size > 0
        ? findMatchingWatchKey(
            rt.gwC,
            target,
            hintStartTimeSecs,
            true,
            now,
            (rec) => !rec.claimedNext && Boolean(rec.splitChunks?.nBytes)
          )
        : null;
    if (gwHitKey) {
      const rec = rt.gwC.get(gwHitKey);
      const { nBytes, nParsedObj = null } = rec.splitChunks;
      rec.claimedNext = true;
      if (rec.claimedPlayer) rt.gwC.delete(gwHitKey);
      else { rec.splitChunks.nBytes = null; rec.splitChunks.nParsedObj = null; }
      return Promise.resolve(serveSplitNextPayload(nBytes, rec.statusText || 'OK', rec.contentType || 'application/json; charset=UTF-8', nParsedObj));
    }

    const gwFlightKey =
      rt.gwF.size > 0
        ? findMatchingWatchKey(
            rt.gwF,
            target,
            hintStartTimeSecs,
            false,
            now,
            (entry) =>
              !entry.claimedNext &&
              Boolean(entry.splitState?.nextPromise) &&
              entry.startGen === rt.wGen &&
              !entry.splitState.cancelled
          )
        : null;
    if (gwFlightKey) {
      const entry = rt.gwF.get(gwFlightKey);
      const st = entry.splitState;
      entry.claimed = true;
      entry.claimedNext = true;
      if (entry.claimedPlayer) {
        entry.releaseSlot?.();
        rt.gwF.delete(gwFlightKey);
      }
      if (st.done && st.rec?.splitChunks?.nBytes) {
        const { nBytes, nParsedObj = null } = st.rec.splitChunks;
        st.rec.claimedNext = true;
        if (st.rec.claimedPlayer) rt.gwC.delete(gwFlightKey);
        else { st.rec.splitChunks.nBytes = null; st.rec.splitChunks.nParsedObj = null; }
        return Promise.resolve(serveSplitNextPayload(nBytes, st.rec.statusText || 'OK', st.rec.contentType || 'application/json; charset=UTF-8', nParsedObj));
      }
      return Promise.resolve(st.nextPromise).then((nextRes) => {
        if (reqSignal?.aborted || !nextRes || (!nextRes.bodyBytes && !nextRes.bodyText)) {
          return baseFetch.apply(thisArg, args);
        }
        return serveSplitNextPayload(nextRes);
      });
    }
    return null;
  }

  function processParsedWatchNext(parsed, urlStr, baseFetch, thisArg, args) {
    if (isObj(parsed)) {
      rt.capCtx(parsed);
      rt.cap.apiUrl = urlStr;
    }

    const reqSignal = getRequestSignal(args[0], args[1]);
    if (parsed && isStr(parsed.videoId) && parsed.videoId && !parsed.continuation) {
      hist.invFeed();
      const markNavNextClaimed = () => {
        if (rt.navW?.target?.videoId === parsed.videoId) {
          rt.navW.claimedNext = true;
          if (rt.navW.claimedPlayer) rt.navW = null;
        }
      };
      const canUseCache = config.warpWatchPrefetch && !scannerApi.isLcFor(parsed.videoId);
      const exactKey = getNextCacheKey(parsed.videoId, parsed.playlistId, parsed.playlistIndex);
      const fallbackKey =
        parsed.playlistIndex != null
          ? getNextCacheKey(parsed.videoId, parsed.playlistId, null)
          : null;
      if (canUseCache) {
        const hitKey = findMatchingKey(rt.nextC, [exactKey, fallbackKey], true);
        if (hitKey) {
          markNavNextClaimed();
          return Promise.resolve(serveWatchNextRecord(hitKey, rt.nextC.get(hitKey)));
        }

        const inFlightKey = findMatchingKey(rt.nextF, [exactKey, fallbackKey], false);
        if (inFlightKey) {
          markNavNextClaimed();
          const inFlightPromise = rt.nextF.get(inFlightKey);
          rt.nextF.delete(inFlightKey);
          return inFlightPromise.then((rec) => {
            if (reqSignal?.aborted) return baseFetch.apply(thisArg, args);
            if (rec) {
              return serveWatchNextRecord(inFlightKey, rec);
            }
            return baseFetch.apply(thisArg, args);
          });
        }

        const nextTarget = {
          videoId: parsed.videoId,
          playlistId: parsed.playlistId || null,
          playlistIndex: parsed.playlistIndex ?? null,
          indexIsZeroBased: true,
        };
        const specNextPromise = rt.claimSpecNext?.(nextTarget, reqSignal);
        if (specNextPromise) {
          markNavNextClaimed();
          boost.boost(2500);
          return specNextPromise.then((rec) => {
            if (reqSignal?.aborted || !rec) return baseFetch.apply(thisArg, args);
            return wtMakeFastCachedResponse(win, {
              bytes: rec.bodyBytes || undefined,
              bodyText: rec.bodyBytes ? undefined : rec.bodyText || '',
              parsedObj: rec.parsedObj || null,
              statusText: rec.statusText || 'OK',
              contentType: rec.contentType || 'application/json; charset=UTF-8',
            });
          });
        }

        const hintT =
          rt.navW && Date.now() - rt.navW.ts < 2000
            ? rt.navW.hintStartTimeSecs || rt.navW.target?.startTimeSecs || null
            : null;
        const splitNextHit = lookupSplitWatchNext(nextTarget, reqSignal, baseFetch, thisArg, args, hintT);
        if (splitNextHit) {
          markNavNextClaimed();
          return splitNextHit;
        }
      }

      if (!ctx.hasJsonParseHook && config.trimWatchPayload) {
        return baseFetch.apply(thisArg, args).then((res) => {
          if (res && res.status === 200 && isFn(res.text) && isFn(win.Response) && isJsonResponse(res)) {
            return res.text().then((rawText) => {
              const { text: bodyText } = wtTrimPayloadAndCount(trimWatchNextPayload, rawText, config, stats);
              return makeJsonResponse(win, makeTextRecord(res, bodyText, 0));
            });
          }
          return res;
        });
      }
    }

    if (parsed && parsed.continuation) {
      const curVid = extractCurrentVideoId(win.location?.href);
      if (curVid) return guardWatchNextContinuation(baseFetch.apply(thisArg, args), curVid);
    }

    return baseFetch.apply(thisArg, args);
  }

  function guardWatchNextContinuation(fetchPromise, startVid) {
    if (!startVid || !fetchPromise || !isFn(fetchPromise.then)) return fetchPromise;
    const aborters = rt.watchNextContAborters;
    let aborted = false;
    const isStale = () => aborted || extractCurrentVideoId(win.location?.href) !== startVid;
    if (isStale()) return Promise.reject(makeAbortError());
    let settled = false;
    let entry = null;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        if (entry && aborters) aborters.delete(entry);
        entry = null;
      };
      entry = {
        startVid,
        abort: () => {
          aborted = true;
          if (settled) return;
          settled = true;
          cleanup();
          reject(makeAbortError());
        },
      };
      if (aborters) aborters.add(entry);
      fetchPromise.then(
        (res) => {
          if (settled) {
            try { res?.body?.cancel?.().catch?.(() => {}); } catch {}
            return;
          }
          cleanup();
          if (isStale()) {
            settled = true;
            try { res?.body?.cancel?.().catch?.(() => {}); } catch {}
            reject(makeAbortError());
            return;
          }
          settled = true;
          resolve(res);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        }
      );
    });
  }

  function handleWatchNextFetch(input, init, urlStr, baseFetch, thisArg, args) {
    rt.cap.apiUrl = urlStr;
    if (init && isStr(init.body)) {
      const body = init.body;
      if (rt.cap.context) {
        if (body.includes('"continuation"')) {
          const curVid = extractCurrentVideoId(win.location?.href);
          return curVid
            ? guardWatchNextContinuation(baseFetch.call(thisArg, input, init), curVid)
            : baseFetch.call(thisArg, input, init);
        } else if (!body.includes('"playlist')) {
          const videoId = wt2ReadJsonStr(body, '"videoId"');
          if (videoId) {
            if (rt.hiC.size > 0) hist.invFeed();
            if (config.warpWatchPrefetch && !scannerApi.isLcFor(videoId)) {
              if (rt.nextC.size > 0 || rt.nextF.size > 0 || rt.hasSpecNext?.() || rt.gwC.size > 0 || rt.gwF.size > 0) {
                return processParsedWatchNext({ videoId }, urlStr, baseFetch, thisArg, args);
              }
            }
            if (!ctx.hasJsonParseHook && config.trimWatchPayload) {
              return processParsedWatchNext({ videoId }, urlStr, baseFetch, thisArg, args);
            }
            return baseFetch.call(thisArg, input, init);
          }
        }
      }
      if (rt.cap.context && rt.nextC.size === 0 && rt.nextF.size === 0 && !rt.hasSpecNext?.() && rt.gwC.size === 0 && rt.gwF.size === 0 && (ctx.hasJsonParseHook || !config.trimWatchPayload)) {
        return baseFetch.call(thisArg, input, init);
      }
      return processParsedWatchNext(parseInitJsonBody(init), urlStr, baseFetch, thisArg, args);
    }

    // Always inspect opaque /youtubei/v1/next request bodies before claiming watch-next caches:
    // YouTube sends comments, replies, sort changes, and sidebar pagination as opaque POSTs to /next
    // with { continuation }, which must never be served a cached watch-next page payload.
    const hasAnyNextCache =
      rt.nextC.size > 0 ||
      rt.nextF.size > 0 ||
      Boolean(rt.hasSpecNext?.()) ||
      rt.gwC.size > 0 ||
      rt.gwF.size > 0;

    if (hasAnyNextCache && canInspectOpaqueBody(input, init)) {
      return readRequestBodyJson(win, rt.dec, input, init).then((parsed) =>
        processParsedWatchNext(parsed, urlStr, baseFetch, thisArg, args)
      );
    }

    const curVid = extractCurrentVideoId(win.location?.href);
    const navigatingAway = Boolean(
      rt.navPending ||
      (rt.navW && Date.now() - rt.navW.ts < 2000 && rt.navW.target?.videoId && rt.navW.target.videoId !== curVid) ||
      Date.now() < rt.popUntil
    );
    if (curVid && !navigatingAway) {
      return guardWatchNextContinuation(baseFetch.apply(thisArg, args), curVid);
    }

    return baseFetch.apply(thisArg, args);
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
    const hasWatchCacheOrFlight = rt.gwC.size > 0 || rt.gwF.size > 0 || Boolean(rt.hasSpecNext?.());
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
                  if (!parsed.playerRequest?.serviceIntegrityDimensions?.poToken) {
                    rt.notePoTokenProbeMiss?.();
                  }
                } else {
                  rt.notePoTokenProbeMiss?.();
                }
              })
              .catch(() => {
                rt.notePoTokenProbeMiss?.();
              });
          }
          rt.navW = null;
          return lookupGetWatchCacheOrInFlight(freshNav.target, reqSignal, baseFetch, thisArg, args, {
            hintStartTimeSecs,
          });
        }
        if (
          !useSplit &&
          !rt.hasSpecNext?.(freshNav.target) &&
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
          (useSplit || rt.hasSpecNext?.(freshNav.target)) &&
          (!rt.needsPoTokenCapture?.() || Boolean(freshPoToken)) &&
          !hasAnyKeyForVideoId(rt.gwC, freshNav.target.videoId) &&
          !hasAnyKeyForVideoId(rt.gwF, freshNav.target.videoId)
        ) {
          if (rt.needsPoTokenCapture?.()) {
            readRequestBodyJson(win, rt.dec, input, init)
              .then((parsed) => {
                if (parsed) {
                  extractTargetFromGetWatchBody(parsed);
                  if (!parsed.playerRequest?.serviceIntegrityDimensions?.poToken) {
                    rt.notePoTokenProbeMiss?.();
                  }
                } else {
                  rt.notePoTokenProbeMiss?.();
                }
              })
              .catch(() => {
                rt.notePoTokenProbeMiss?.();
              });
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
          if (!parsed.playerRequest?.serviceIntegrityDimensions?.poToken) {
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
      });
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
      return config.warpWatchPrefetch || config.trimWatchPayload
        ? handleWatchNextFetch(input, init, urlStr, baseFetch, thisArg, callArgs)
        : callFetch(baseFetch, thisArg, input, init, args);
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
