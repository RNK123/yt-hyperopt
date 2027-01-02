import { trimWatchNextPayload } from '../payload-trimmer.js';
import { isFn, isStr, makeAbortError } from '../dom-helpers.js';
import { MAX_GET_WATCH_CACHE_BYTES, wtMakeFastCachedResponse, wtScheduleIdlePreparse } from './constants.js';
import {
  concatUint8Chunks,
  findMatchingWatchKey,
  makeGetWatchRecord,
  storeBoundedGetWatch,
  wtBindAbortSignal,
  wtClaimPrefetchedNext,
  wtCreateAbortController,
  wtSafeAbort,
  wtTrimPayloadAndCount,
  wtWaitFlightWithTimeoutAndAbort,
} from './body-utils.js';
import { extractOriginsFromPlayerObj } from './stream-scanner.js';
import {
  readSplitPlayerResponse, extractCleanSplitHeaders, splitWatchPreparePlayer, splitWatchBuildStreamResponse,
  splitWatchFetchNext, splitWatchFallbackGetWatch, getSplitFramingBytes, canUseSplitWatch, shouldUseSplitWatch,
} from './split-watch-framing.js';

const SPLIT_CLAIM_PLAYER_TIMEOUT_MS = 4500;
const SPLIT_PREFETCH_TOTAL_TIMEOUT_MS = 5000;

export function startSplitWatchPrefetch(ctx, rt, com, target, key, rawPayloads, opts) {
  const { config, stats } = ctx;
  const { priority, lowPriority, startGen, abortController, entry, releaseSlot } = opts;
  const { context, playerRequest, watchNextRequest } = rawPayloads;

  const headers = rt.authHdr();
  const playerUrl = rt.apiUrl('player', rt.cap.playerUrl);
  const nextUrl = rt.apiUrl('next', rt.cap.apiUrl);
  let nextBodyStr = null;
  const getNextBodyStr = () => nextBodyStr || (nextBodyStr = JSON.stringify({ context, ...watchNextRequest }));
  const nextPriority = opts.nextPriority || 'auto';
  const signal = abortController?.signal || null;
  const nextMeta = { timedOut: false, authRejected: 0, authRefreshPromise: null };
  const { playerOpts, shieldPatched } = splitWatchPreparePlayer(
    ctx,
    context,
    playerRequest,
    true,
    headers,
    priority || 'high',
    signal
  );
  entry.shieldPatched = shieldPatched;

  const splitState = {
    videoId: target.videoId,
    nextMeta,
    playerRes: null,
    gvOrigins: [],
    shieldPatched,
    done: false,
    failed: false,
    cancelled: false,
    rec: null,
    playerPromise: null,
    nextPromise: null,
    retryNextFn: null,
    abortController,
  };
  entry.splitState = splitState;
  entry.countedPrefetch = false;
  entry.markPrefetched = () => {
    if (!entry.countedPrefetch) {
      entry.countedPrefetch = true;
      stats.getWatchPrefetched += 1;
    }
  };

  const cancelResBody = (res) => {
    try {
      const p = res?.body?.cancel?.();
      if (p && isFn(p.catch)) p.catch(() => {});
    } catch {}
  };
  const raceWithAbort = (promise) => {
    if (!signal) return promise;
    return new Promise((resolve) => {
      let settled = false;
      let detach = () => {};
      const finish = (val) => {
        if (settled) return;
        settled = true;
        try { detach(); } catch {}
        resolve(val);
      };
      detach = wtBindAbortSignal(signal, () => finish(null));
      Promise.resolve(promise).then(finish, () => finish(null));
    });
  };
  const rawPlayerPromise = rt
    .nf(playerUrl, playerOpts)
    .then(async (res) => {
      if (!res || res.status !== 200) {
        if (res && (res.status === 401 || res.status === 403)) rt.onAuthRejected?.(res.status);
        splitState.failed = true;
        wtSafeAbort(abortController);
        return null;
      }
      const detachBodyAbort = wtBindAbortSignal(signal, () => cancelResBody(res));
      let parsedPlayer;
      try {
        if (signal?.aborted) {
          cancelResBody(res);
          splitState.cancelled = true;
          return null;
        }
        parsedPlayer = await readSplitPlayerResponse(
          res,
          () => !entry.claimed && (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen),
          true
        );
      } catch {
        splitState.failed = true;
        return null;
      } finally {
        try { detachBodyAbort(); } catch {}
      }
      if (parsedPlayer.invalid) {
        splitState.failed = true;
        return null;
      }
      if (parsedPlayer.cancelled) {
        splitState.cancelled = true;
        wtSafeAbort(abortController);
        return null;
      }
      splitState.gvOrigins = parsedPlayer.gvOrigins;
      com.emitGv(parsedPlayer.gvOrigins);
      splitState.playerRes = parsedPlayer.playerRes;
      return parsedPlayer.playerRes;
    })
    .catch(() => {
      splitState.failed = true;
      return null;
    });
  const playerPromise = raceWithAbort(rawPlayerPromise);

  const fetchNext = (prio, freshHeaders = false) =>
    splitWatchFetchNext(
      ctx,
      rt,
      config,
      stats,
      nextUrl,
      freshHeaders ? rt.authHdr() : headers,
      getNextBodyStr(),
      prio,
      signal,
      startGen,
      () => entry.claimed,
      freshHeaders ? null : nextMeta
    );

  const nextPromise = raceWithAbort(
    opts.preloadedNextPromise ||
      wtClaimPrefetchedNext(rt, stats, target, { countHit: !lowPriority }) ||
      fetchNext(nextPriority)
  );

  splitState.playerPromise = playerPromise;
  splitState.nextPromise = nextPromise;
  splitState.retryNextFn = async () => {
    if (nextMeta.authRefreshPromise) {
      try { await nextMeta.authRefreshPromise; } catch {}
    } else if (rt.isLoggedIn?.() && !rt.cap?.hasAuth && isFn(rt.refreshAuth)) {
      try { await rt.refreshAuth({ force: true }); } catch {}
    }
    if (splitState.cancelled || signal?.aborted) return null;
    return fetchNext('auto', true);
  };

  const prefetchSetTimer = ctx.win?.setTimeout || setTimeout;
  const prefetchClearTimer = ctx.win?.clearTimeout || clearTimeout;
  let prefetchTimer = null;
  if (abortController) {
    prefetchTimer = isFn(prefetchSetTimer)
      ? prefetchSetTimer(() => {
          prefetchTimer = null;
          if (entry.claimed || splitState.cancelled) return;
          splitState.failed = true;
          wtSafeAbort(abortController);
        }, SPLIT_PREFETCH_TOTAL_TIMEOUT_MS)
      : null;
  }
  const combinedPromise = Promise.all([playerPromise, nextPromise])
    .then(([pText, nRes]) => {
      if (splitState.cancelled || entry.claimedFull || (entry.claimedPlayer && entry.claimedNext)) {
        return null;
      }
      const isHalfClaimed = Boolean(entry.claimed && (entry.claimedPlayer || entry.claimedNext));
      if (!config.enabled || !config.warpWatchPrefetch || (!isHalfClaimed && rt.wGen !== startGen)) {
        return null;
      }
      const encoder = rt.enc();
      if (!encoder) return null;
      if (!isHalfClaimed) {
        if (!pText || !nRes) return null;
        const { prefix: pPrefix, suffix: pSuffix } = getSplitFramingBytes(encoder, false);
        const { prefix: nPrefix, suffix: nSuffix } = getSplitFramingBytes(encoder, true);
        const framingLen =
          pPrefix.byteLength + pSuffix.byteLength + nPrefix.byteLength + nSuffix.byteLength;
        const pIsBytes = pText instanceof Uint8Array;
        const pStr = pIsBytes ? null : isStr(pText) ? pText : pText?.bodyText || '';
        const nIsBytes = nRes.bodyBytes instanceof Uint8Array;
        const nStr = nIsBytes ? null : nRes.bodyText || '';
        const pMinLen = pIsBytes ? pText.byteLength : pStr.length;
        const nMinLen = nIsBytes ? nRes.bodyBytes.byteLength : nStr.length;
        if (framingLen + pMinLen + nMinLen > MAX_GET_WATCH_CACHE_BYTES) {
          return null;
        }
        const pBytes = pIsBytes ? pText : encoder.encode(pStr);
        const c1Len = pPrefix.byteLength + pBytes.byteLength + pSuffix.byteLength;
        if (c1Len + nPrefix.byteLength + nMinLen + nSuffix.byteLength > MAX_GET_WATCH_CACHE_BYTES) {
          return null;
        }
        const nBytes = nIsBytes ? nRes.bodyBytes : encoder.encode(nStr);
        const totalLen = c1Len + nPrefix.byteLength + nBytes.byteLength + nSuffix.byteLength;
        if (totalLen <= MAX_GET_WATCH_CACHE_BYTES) {
          const skipStreamPreparse = Boolean(rt.isStream?.());
          const pParsedObj = skipStreamPreparse
            ? null
            : wtScheduleIdlePreparse(
                ctx,
                rt,
                pText instanceof Uint8Array ? pText : isStr(pText) ? pText : pText?.bodyText || pBytes,
                (obj) => {
                  if (splitState.gvOrigins.length === 0) {
                    const objOrigins = extractOriginsFromPlayerObj(obj, 2);
                    if (objOrigins.length > 0) {
                      splitState.gvOrigins = objOrigins;
                      com.emitGv(objOrigins);
                    }
                  }
                }
              );
          const nParsedObj = skipStreamPreparse
            ? (nRes.parsedObj || null)
            : (nRes.parsedObj || wtScheduleIdlePreparse(ctx, rt, nRes.bodyBytes || nRes.bodyText || nBytes));
          const rec = makeGetWatchRecord(
            null,
            'OK',
            'application/json; charset=UTF-8',
            splitState.gvOrigins,
            shieldPatched
          );
          rec.byteLength = totalLen;
          rec.claimedPlayer = false;
          rec.claimedNext = false;
          rec.splitChunks = { pPrefix, pBytes, pSuffix, nPrefix, nBytes, nSuffix, pParsedObj, nParsedObj };
          let materialized = null;
          const materialize = () => {
            if (!materialized) {
              const curP = rec.splitChunks?.pBytes || new Uint8Array(0);
              const curN = rec.splitChunks?.nBytes || new Uint8Array(0);
              const curC1Len = pPrefix.byteLength + curP.byteLength + pSuffix.byteLength;
              const curTotalLen = curC1Len + nPrefix.byteLength + curN.byteLength + nSuffix.byteLength;
              const bytes = concatUint8Chunks([pPrefix, curP, pSuffix, nPrefix, curN, nSuffix], curTotalLen);
              materialized = {
                bytes,
                chunk1Bytes: bytes.subarray(0, curC1Len),
                chunk2Bytes: bytes.subarray(curC1Len),
              };
            }
            return materialized;
          };
          Object.defineProperties(rec, {
            bytes: { get: () => materialize().bytes, configurable: true, enumerable: true },
            chunk1Bytes: { get: () => materialize().chunk1Bytes, configurable: true, enumerable: true },
            chunk2Bytes: { get: () => materialize().chunk2Bytes, configurable: true, enumerable: true },
          });
          splitState.playerRes = null;
          splitState.rec = rec;
          splitState.done = true;
          storeBoundedGetWatch(rt.gwC, key, rec);
          entry.markPrefetched();
          return rec;
        }
        return null;
      }

      // One half was already claimed standalone while in-flight: preserve the remaining unclaimed half in gwC
      // so the companion standalone /player or /next request arriving milliseconds later still hits 0ms cache.
      const pBytes =
        !entry.claimedPlayer && pText
          ? pText instanceof Uint8Array
            ? pText
            : encoder.encode(isStr(pText) ? pText : pText?.bodyText || '')
          : null;
      const nBytes =
        !entry.claimedNext && nRes
          ? nRes.bodyBytes instanceof Uint8Array
            ? nRes.bodyBytes
            : encoder.encode(nRes.bodyText || '')
          : null;
      if (!pBytes && !nBytes) return null;
      const totalLen = (pBytes ? pBytes.byteLength : 0) + (nBytes ? nBytes.byteLength : 0);
      if (totalLen <= MAX_GET_WATCH_CACHE_BYTES) {
        const rec = makeGetWatchRecord(
          null,
          'OK',
          'application/json; charset=UTF-8',
          splitState.gvOrigins,
          shieldPatched
        );
        rec.byteLength = totalLen;
        rec.claimedPlayer = Boolean(entry.claimedPlayer);
        rec.claimedNext = Boolean(entry.claimedNext);
        const pParsedObj = pBytes ? wtScheduleIdlePreparse(ctx, rt, pText instanceof Uint8Array ? pText : isStr(pText) ? pText : pText?.bodyText || pBytes) : null;
        const nParsedObj = nBytes ? (nRes.parsedObj || wtScheduleIdlePreparse(ctx, rt, nRes.bodyBytes || nRes.bodyText || nBytes)) : null;
        rec.splitChunks = { pPrefix: null, pBytes, pSuffix: null, nPrefix: null, nBytes, nSuffix: null, pParsedObj, nParsedObj };
        splitState.playerRes = null;
        splitState.gvOrigins = null;
        splitState.rec = rec;
        splitState.done = true;
        storeBoundedGetWatch(rt.gwC, key, rec);
        entry.markPrefetched();
        return rec;
      }
      return null;
    })
    .catch(() => null)
    .finally(() => {
      if (prefetchTimer !== null && isFn(prefetchClearTimer)) {
        try { prefetchClearTimer(prefetchTimer); } catch {}
        prefetchTimer = null;
      }
      splitState.playerRes = null;
      splitState.gvOrigins = null;
      releaseSlot();
    });

  entry.promise = combinedPromise;
  return combinedPromise;
}

export function claimSplitWatch(
  ctx,
  rt,
  com,
  entry,
  inFlightKey,
  reqSignal,
  baseFetch,
  thisArg,
  args,
  targetVideoId,
  serveRec
) {
  const { win, config, stats } = ctx;
  const st = entry.splitState;
  if (!st) return baseFetch.apply(thisArg, args);
  if (reqSignal?.aborted) {
    st.cancelled = true;
    wtSafeAbort(st.abortController || entry.abortController, reqSignal.reason);
    const reason = reqSignal.reason;
    const err = reason instanceof Error && reason.name === 'AbortError' ? reason : makeAbortError(win);
    return Promise.reject(err);
  }
  const vid = targetVideoId || st.videoId || null;
  if (st.done && st.rec) {
    rt.gwC.delete(inFlightKey);
    stats.getWatchHits += 1;
    stats.getWatchCacheHits = (stats.getWatchCacheHits || 0) + 1;
    return Promise.resolve(serveRec(st.rec, vid));
  }
  if (st.failed || st.cancelled) return baseFetch.apply(thisArg, args);

  let fallbackPromise = null;
  const fallbackOnce = (err) => {
    if (fallbackPromise) return fallbackPromise;
    st.cancelled = true;
    wtSafeAbort(st.abortController || entry.abortController, err || reqSignal?.reason);
    if (reqSignal?.aborted || err?.name === 'AbortError') {
      const abortError = err instanceof Error && err.name === 'AbortError' ? err : makeAbortError(win);
      fallbackPromise = Promise.reject(abortError);
      return fallbackPromise;
    }
    fallbackPromise = Promise.resolve().then(() => baseFetch.apply(thisArg, args));
    return fallbackPromise;
  };

  const serveSplit = (pRes) => {
    entry.markPrefetched?.();
    stats.getWatchHits += 1;
    stats.getWatchSplitFastPaths = (stats.getWatchSplitFastPaths || 0) + 1;
    stats.getWatchSplitInFlightHits = (stats.getWatchSplitInFlightHits || 0) + 1;
    return splitWatchBuildStreamResponse(win, ctx, rt, com, vid, pRes, st.nextPromise, st.retryNextFn, {
      reqSignal,
      abortController: st.abortController,
      shieldPatched: st.shieldPatched,
      gvOrigins: st.gvOrigins,
      nextMeta: st.nextMeta,
      fallbackGetWatchFn: (fbSignal) => splitWatchFallbackGetWatch(ctx, config, stats, baseFetch, thisArg, args, reqSignal, fbSignal),
    });
  };

  if (st.playerRes) {
    const pRes = st.playerRes;
    st.playerRes = null;
    try {
      return Promise.resolve(serveSplit(pRes));
    } catch (err) {
      return Promise.resolve(fallbackOnce(err));
    }
  }

  return wtWaitFlightWithTimeoutAndAbort(st.playerPromise, reqSignal, st.abortController, SPLIT_CLAIM_PLAYER_TIMEOUT_MS)
    .then((pRes) => {
      if (reqSignal?.aborted) return fallbackOnce(makeAbortError(win));
      if (!pRes || st.failed || st.cancelled) {
        return fallbackOnce();
      }
      try {
        return serveSplit(pRes);
      } catch (err) {
        return fallbackOnce(err);
      }
    })
    .catch((err) => fallbackOnce(err));
}

export function claimSplitWatchPlayer(
  ctx,
  rt,
  com,
  boost,
  target,
  reqSignal,
  baseFetch,
  thisArg,
  args,
  hintStartTimeSecs = null
) {
  const { win, config, stats } = ctx;
  if (!config.warpWatchPrefetch || !target || !target.videoId || reqSignal?.aborted || com.isLcFor?.(target.videoId)) {
    return null;
  }
  const servePayload = (payload, gvOrigins, shieldPatched, statusText = 'OK', contentType = 'application/json; charset=UTF-8', parsedObj = null) => {
    if (Array.isArray(gvOrigins) && gvOrigins.length > 0) {
      com.emitGv(gvOrigins);
    }
    if (shieldPatched && target.videoId) {
      ctx.onShieldPrefetchClaimed?.(target.videoId);
    }
    stats.getWatchHits += 1;
    boost?.boost?.(2500);
    const rec =
      payload instanceof Uint8Array
        ? { bytes: payload, parsedObj, statusText, contentType }
        : {
            bodyText: isStr(payload) ? payload : payload?.bodyText || '',
            parsedObj: parsedObj || payload?.parsedObj || null,
            statusText,
            contentType,
          };
    const res = wtMakeFastCachedResponse(win, rec);
    com.tapClone?.(res);
    return res;
  };

  const now = Date.now();
  const hitKey =
    rt.gwC?.size > 0
      ? findMatchingWatchKey(
          rt.gwC,
          target,
          hintStartTimeSecs,
          true,
          now,
          (rec) => !rec.claimedPlayer && Boolean(rec.splitChunks?.pBytes)
        )
      : null;
  if (hitKey) {
    const rec = rt.gwC.get(hitKey);
    const { pBytes, pParsedObj = null } = rec.splitChunks;
    rec.claimedPlayer = true;
    if (rec.claimedNext) rt.gwC.delete(hitKey);
    else {
      rec.splitChunks.pBytes = null;
      rec.splitChunks.pParsedObj = null;
    }
    stats.getWatchCacheHits = (stats.getWatchCacheHits || 0) + 1;
    return Promise.resolve(
      servePayload(
        pBytes,
        rec.googlevideoOrigins,
        rec.shieldPatched,
        rec.statusText || 'OK',
        rec.contentType || 'application/json; charset=UTF-8',
        pParsedObj
      )
    );
  }

  const inFlightKey =
    rt.gwF?.size > 0
      ? findMatchingWatchKey(
          rt.gwF,
          target,
          hintStartTimeSecs,
          false,
          now,
          (entry) =>
            !entry.claimedPlayer &&
            Boolean(entry.splitState) &&
            entry.startGen === rt.wGen &&
            !entry.splitState.failed &&
            !entry.splitState.cancelled
        )
      : null;
  if (inFlightKey) {
    const entry = rt.gwF.get(inFlightKey);
    const st = entry.splitState;
    entry.claimed = true;
    entry.claimedPlayer = true;
    if (entry.claimedNext) {
      entry.releaseSlot?.();
      rt.gwF.delete(inFlightKey);
    }
    let fallbackPromise = null;
    const fallbackOnce = (err) => {
      if (fallbackPromise) return fallbackPromise;
      st.cancelled = true;
      wtSafeAbort(st.abortController || entry.abortController, err || reqSignal?.reason);
      if (reqSignal?.aborted || err?.name === 'AbortError') {
        const abortError = err instanceof Error && err.name === 'AbortError' ? err : makeAbortError(win);
        fallbackPromise = Promise.reject(abortError);
        return fallbackPromise;
      }
      fallbackPromise = Promise.resolve().then(() => baseFetch.apply(thisArg, args));
      return fallbackPromise;
    };
    if (st.done && st.rec?.splitChunks?.pBytes) {
      const { pBytes, pParsedObj = null } = st.rec.splitChunks;
      st.rec.claimedPlayer = true;
      if (st.rec.claimedNext) rt.gwC.delete(inFlightKey);
      else {
        st.rec.splitChunks.pBytes = null;
        st.rec.splitChunks.pParsedObj = null;
      }
      stats.getWatchCacheHits = (stats.getWatchCacheHits || 0) + 1;
      try {
        return Promise.resolve(
          servePayload(
            pBytes,
            st.rec.googlevideoOrigins,
            st.rec.shieldPatched,
            st.rec.statusText || 'OK',
            st.rec.contentType || 'application/json; charset=UTF-8',
            pParsedObj
          )
        );
      } catch {
        return fallbackOnce();
      }
    }
    if (st.playerRes) {
      const pRes = st.playerRes;
      st.playerRes = null;
      entry.markPrefetched?.();
      try {
        return Promise.resolve(servePayload(pRes, st.gvOrigins, st.shieldPatched));
      } catch {
        return fallbackOnce();
      }
    }
    return wtWaitFlightWithTimeoutAndAbort(st.playerPromise, reqSignal, st.abortController, SPLIT_CLAIM_PLAYER_TIMEOUT_MS)
      .then((pRes) => {
        if (reqSignal?.aborted) return fallbackOnce(makeAbortError(win));
        if (!pRes || st.failed || st.cancelled) {
          return fallbackOnce();
        }
        st.playerRes = null;
        entry.markPrefetched?.();
        try {
          return servePayload(pRes, st.gvOrigins, st.shieldPatched);
        } catch (err) {
          return fallbackOnce(err);
        }
      })
      .catch((err) => fallbackOnce(err));
  }

  return null;
}

export function synthesizeColdSplitWatch(
  ctx,
  rt,
  com,
  boost,
  parsed,
  input,
  init,
  reqSignal,
  baseFetch,
  thisArg,
  args,
  isSpeculative = false,
  preloadedNextPromise = null
) {
  const { win, config, stats } = ctx;
  const isLazyClaim = typeof preloadedNextPromise === 'function';
  const splitAllowed = preloadedNextPromise ? canUseSplitWatch(win, rt) : shouldUseSplitWatch(win, rt);
  if (
    !splitAllowed ||
    !parsed ||
    !parsed.context ||
    !parsed.playerRequest?.videoId ||
    !parsed.watchNextRequest?.videoId ||
    com.isLcFor(parsed.playerRequest.videoId)
  ) {
    if (!isSpeculative) stats.getWatchMisses = (stats.getWatchMisses || 0) + 1;
    return baseFetch.apply(thisArg, args);
  }
  if (reqSignal?.aborted) {
    return Promise.reject(makeAbortError(win));
  }
  const claimedNextPromise = isLazyClaim ? preloadedNextPromise() : preloadedNextPromise;
  if (!claimedNextPromise && !shouldUseSplitWatch(win, rt)) {
    if (!isSpeculative) stats.getWatchMisses = (stats.getWatchMisses || 0) + 1;
    return baseFetch.apply(thisArg, args);
  }

  const videoId = parsed.playerRequest.videoId;
  const headers = extractCleanSplitHeaders(input, init, rt);
  let nextBodyStr = null;
  const getNextBodyStr = () => nextBodyStr || (nextBodyStr = JSON.stringify({ context: parsed.context, ...parsed.watchNextRequest }));
  const playerUrl = rt.apiUrl('player', rt.cap.playerUrl);
  const nextUrl = rt.apiUrl('next', rt.cap.apiUrl);

  const abortController = wtCreateAbortController(win);
  const signal = abortController?.signal || null;
  const nextMeta = { timedOut: false, authRejected: 0, authRefreshPromise: null };
  const detachReqAbort = abortController
    ? wtBindAbortSignal(reqSignal, () => {
        if (isSpeculative) rt.ytSpecGw?.delete(videoId);
        wtSafeAbort(abortController, reqSignal?.reason);
      })
    : () => {};

  const reqPriority = isSpeculative ? 'auto' : 'high';
  const { playerOpts, shieldPatched } = splitWatchPreparePlayer(
    ctx,
    parsed.context,
    parsed.playerRequest,
    isSpeculative,
    headers,
    reqPriority,
    signal
  );

  const startGen = rt.wGen;
  const nextPriority = isSpeculative ? 'low' : 'auto';
  const fetchNext = (prio = nextPriority, freshHeaders = false) =>
    splitWatchFetchNext(
      ctx,
      rt,
      config,
      stats,
      nextUrl,
      freshHeaders ? rt.authHdr() : headers,
      getNextBodyStr(),
      prio,
      signal,
      startGen,
      () => true,
      freshHeaders ? null : nextMeta
    );

  let fallbackPromise = null;
  const abortErr = (reason) => {
    return reason instanceof Error && reason.name === 'AbortError' ? reason : makeAbortError(win);
  };
  const isAbort = (err) => Boolean(reqSignal?.aborted || err?.name === 'AbortError');
  const cancelResBody = (res) => {
    try {
      const p = res?.body?.cancel?.();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {}
  };
  const fallbackMiss = (err) => {
    if (fallbackPromise) return fallbackPromise;
    detachReqAbort();
    wtSafeAbort(abortController, err || reqSignal?.reason);
    if (isSpeculative) rt.ytSpecGw?.delete(videoId);
    if (isAbort(err)) {
      fallbackPromise = Promise.reject(abortErr(err || reqSignal?.reason));
      return fallbackPromise;
    }
    if (!isSpeculative) stats.getWatchMisses = (stats.getWatchMisses || 0) + 1;
    fallbackPromise = Promise.resolve().then(() => baseFetch.apply(thisArg, args));
    return fallbackPromise;
  };

  const playerPromise = rt.nf(playerUrl, playerOpts);
  const nextPromise = claimedNextPromise || fetchNext(nextPriority);
  const SPLIT_COLD_TOTAL_BUDGET_MS = 4500;
  const deadline = Date.now() + SPLIT_COLD_TOTAL_BUDGET_MS;
  const remainingMs = () => Math.max(1, deadline - Date.now());

  return wtWaitFlightWithTimeoutAndAbort(playerPromise, reqSignal, abortController, SPLIT_COLD_TOTAL_BUDGET_MS)
    .then(async (pRes) => {
      if (reqSignal?.aborted || signal?.aborted) {
        cancelResBody(pRes);
        return fallbackMiss(abortErr(reqSignal?.reason || signal?.reason));
      }
      if (!pRes || pRes.status !== 200) {
        cancelResBody(pRes);
        if (pRes && (pRes.status === 401 || pRes.status === 403)) rt.onAuthRejected?.(pRes.status);
        return fallbackMiss();
      }
      let parsedPlayer;
      try {
        parsedPlayer = await wtWaitFlightWithTimeoutAndAbort(
          readSplitPlayerResponse(pRes, () => Boolean(reqSignal?.aborted || signal?.aborted), true),
          reqSignal,
          abortController,
          remainingMs()
        );
      } catch (err) {
        cancelResBody(pRes);
        return fallbackMiss(err);
      }
      if (parsedPlayer?.cancelled || reqSignal?.aborted || signal?.aborted) {
        return fallbackMiss(abortErr(reqSignal?.reason || signal?.reason));
      }
      if (parsedPlayer?.invalid) return fallbackMiss();
      const { playerRes, gvOrigins } = parsedPlayer;
      detachReqAbort();
      if (!isSpeculative) {
        stats.getWatchSplitFastPaths = (stats.getWatchSplitFastPaths || 0) + 1;
        stats.getWatchColdSplits = (stats.getWatchColdSplits || 0) + 1;
        boost.boost(1200);
      }
      return splitWatchBuildStreamResponse(
        win,
        ctx,
        rt,
        com,
        videoId,
        playerRes,
        nextPromise,
        async () => {
          if (nextMeta.authRefreshPromise) {
            try { await nextMeta.authRefreshPromise; } catch {}
          } else if (rt.isLoggedIn?.() && !rt.cap?.hasAuth && isFn(rt.refreshAuth)) {
            try { await rt.refreshAuth({ force: true }); } catch {}
          }
          if (reqSignal?.aborted || signal?.aborted) return null;
          return fetchNext('auto', true);
        },
        { reqSignal, abortController, shieldPatched, gvOrigins, isSpeculative, nextMeta, fallbackGetWatchFn: isSpeculative ? null : (fbSignal) => splitWatchFallbackGetWatch(ctx, config, stats, baseFetch, thisArg, args, reqSignal, fbSignal) }
      );
    })
    .catch((err) => fallbackMiss(err));
}
