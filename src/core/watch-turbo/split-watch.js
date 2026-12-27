import { trimWatchNextPayload } from '../payload-trimmer.js';
import { SAFE_YTI_HEADERS, forEachHeader, isFn, isStr, makeAbortError } from '../dom-helpers.js';
import { MAX_GET_WATCH_CACHE_BYTES, wtMakeFastCachedResponse, wtScheduleIdlePreparse } from './constants.js';
import { extractGooglevideoOrigins } from './extractors.js';
import {
  concatUint8Chunks,
  findMatchingWatchKey,
  makeGetWatchRecord,
  storeBoundedGetWatch,
  wtBindAbortSignal,
  wtClaimPrefetchedNext,
  wtCreateAbortController,
  wtIsJsonObjectBytes,
  wtIsJsonObjectText,
  wtSafeAbort,
  wtTrimPayloadAndCount,
} from './body-utils.js';
import { bytesIncludesAscii, extractGooglevideoOriginsFromBytes, extractOriginsFromPlayerObj } from './stream-scanner.js';

const SPLIT_BYTES_UNPLAYABLE = [34, 85, 78, 80, 76, 65, 89, 65, 66, 76, 69, 34]; // "UNPLAYABLE"
const SPLIT_BYTES_LOGIN_REQUIRED = [34, 76, 79, 71, 73, 78, 95, 82, 69, 81, 85, 73, 82, 69, 68, 34]; // "LOGIN_REQUIRED"
const SPLIT_BYTES_STATUS_OK = [34, 115, 116, 97, 116, 117, 115, 34, 58, 34, 79, 75, 34]; // "status":"OK"
const SPLIT_BYTES_STATUS_OK_SP = [34, 115, 116, 97, 116, 117, 115, 34, 58, 32, 34, 79, 75, 34]; // "status": "OK"
const SPLIT_BYTES_STATUS_ERROR = [34, 115, 116, 97, 116, 117, 115, 34, 58, 34, 69, 82, 82, 79, 82, 34]; // "status":"ERROR"
const SPLIT_BYTES_STATUS_ERROR_SP = [34, 115, 116, 97, 116, 117, 115, 34, 58, 32, 34, 69, 82, 82, 79, 82, 34]; // "status": "ERROR"
const SPLIT_BYTES_BKA_ENF = [34, 98, 107, 97, 69, 110, 102, 111, 114, 99, 101, 109, 101, 110, 116, 77, 101, 115, 115, 97, 103, 101, 86, 105, 101, 119, 77, 111, 100, 101, 108, 34]; // "bkaEnforcementMessageViewModel"
const SPLIT_BYTES_ENF_VM = [34, 101, 110, 102, 111, 114, 99, 101, 109, 101, 110, 116, 77, 101, 115, 115, 97, 103, 101, 86, 105, 101, 119, 77, 111, 100, 101, 108, 34]; // "enforcementMessageViewModel"

const SPLIT_PLAYER_PREFIX = '[{"responseContext":{},"playerResponse":';
const SPLIT_PLAYER_SUFFIX =
  ',"responseType":"STREAMING_WATCH_RESPONSE_TYPE_PLAYER_RESPONSE","subStreamResponseCompleted":true}';
const SPLIT_NEXT_PREFIX = ',{"responseContext":{},"watchNextResponse":';
const SPLIT_NEXT_SUFFIX =
  ',"responseType":"STREAMING_WATCH_RESPONSE_TYPE_WATCH_NEXT_RESPONSE","subStreamResponseCompleted":true}]';

const firefoxEnvCache = new WeakMap();
function isFirefoxEnv(win) {
  if (!win || typeof win !== 'object') return false;
  let cached = firefoxEnvCache.get(win);
  if (cached === undefined) {
    cached = /Firefox\//i.test(String(win.navigator?.userAgent || ''));
    firefoxEnvCache.set(win, cached);
  }
  return cached;
}

export function canUseSplitWatch(win, rt) {
  if (!rt || !isFn(win?.ReadableStream) || !isFn(win?.Response)) return false;
  return Boolean(rt.enc?.());
}

export function shouldUseSplitWatch(win, rt) {
  if (!rt || (!rt.bufferedGw && !isFirefoxEnv(win))) return false;
  return canUseSplitWatch(win, rt);
}

const SPLIT_FRAMING_STRS = [
  [SPLIT_PLAYER_PREFIX, SPLIT_PLAYER_SUFFIX],
  [SPLIT_NEXT_PREFIX, SPLIT_NEXT_SUFFIX],
];
const cachedSplitFraming = [null, null];
function getSplitFramingBytes(encoder, isNext) {
  const idx = isNext ? 1 : 0;
  return (
    cachedSplitFraming[idx] ||
    (cachedSplitFraming[idx] = {
      prefix: encoder.encode(SPLIT_FRAMING_STRS[idx][0]),
      suffix: encoder.encode(SPLIT_FRAMING_STRS[idx][1]),
    })
  );
}

async function readSplitPlayerResponse(res, shouldCancel = null, rejectUnplayable = false) {
  if (isFn(res.arrayBuffer)) {
    const playerBytes = new Uint8Array(await res.arrayBuffer());
    if (!wtIsJsonObjectBytes(playerBytes)) return { invalid: true };
    if (
      rejectUnplayable &&
      (bytesIncludesAscii(playerBytes, SPLIT_BYTES_UNPLAYABLE) ||
        bytesIncludesAscii(playerBytes, SPLIT_BYTES_LOGIN_REQUIRED) ||
        ((bytesIncludesAscii(playerBytes, SPLIT_BYTES_STATUS_ERROR) ||
          bytesIncludesAscii(playerBytes, SPLIT_BYTES_STATUS_ERROR_SP) ||
          bytesIncludesAscii(playerBytes, SPLIT_BYTES_BKA_ENF) ||
          bytesIncludesAscii(playerBytes, SPLIT_BYTES_ENF_VM)) &&
          !bytesIncludesAscii(playerBytes, SPLIT_BYTES_STATUS_OK) &&
          !bytesIncludesAscii(playerBytes, SPLIT_BYTES_STATUS_OK_SP)))
    ) {
      return { invalid: true };
    }
    if (shouldCancel?.()) return { cancelled: true };
    return { playerRes: playerBytes, gvOrigins: extractGooglevideoOriginsFromBytes(playerBytes, 2) };
  }
  const playerText = await res.text();
  if (!wtIsJsonObjectText(playerText)) return { invalid: true };
  if (
    rejectUnplayable &&
    (playerText.includes('"UNPLAYABLE"') ||
      playerText.includes('"LOGIN_REQUIRED"') ||
      ((playerText.includes('"status":"ERROR"') ||
        playerText.includes('"status": "ERROR"') ||
        playerText.includes('"bkaEnforcementMessageViewModel"') ||
        playerText.includes('"enforcementMessageViewModel"')) &&
        !playerText.includes('"status":"OK"') &&
        !playerText.includes('"status": "OK"')))
  ) {
    return { invalid: true };
  }
  if (shouldCancel?.()) return { cancelled: true };
  return { playerRes: playerText, gvOrigins: extractGooglevideoOrigins(playerText, 2) };
}

function extractCleanSplitHeaders(input, init, rt) {
  const out = {};
  const accept = (k, v) => {
    if (v == null) return;
    const lower = String(k).toLowerCase();
    if (!SAFE_YTI_HEADERS.has(lower)) return;
    const val = String(v).trim();
    if (val) out[lower] = val;
  };
  const src = init?.headers || (!isStr(input) && input?.headers) || null;
  if (src && !isFn(src.next)) forEachHeader(src, accept);
  const fallback = rt.authHdr();
  for (const [k, v] of Object.entries(fallback)) {
    if (!out[k] && v != null) out[k] = v;
  }
  out['content-type'] = 'application/json';
  return out;
}

function splitWatchPreparePlayer(ctx, context, playerRequest, speculative, headers, priority, signal) {
  const rawPlayerBody = { context, ...playerRequest };
  const patchedPlayerBody = ctx.patchPlaybackPayload
    ? ctx.patchPlaybackPayload(rawPlayerBody, { speculative })
    : rawPlayerBody;
  const playerOpts = {
    method: 'POST',
    credentials: 'include',
    priority,
    headers,
    body: JSON.stringify(patchedPlayerBody),
  };
  if (signal) playerOpts.signal = signal;
  return { playerOpts, shieldPatched: patchedPlayerBody !== rawPlayerBody };
}

function splitWatchFrameChunk(encoder, payload, isNext) {
  const bodyBytes = payload instanceof Uint8Array ? payload : payload?.bodyBytes || null;
  if (bodyBytes) {
    const { prefix, suffix } = getSplitFramingBytes(encoder, isNext);
    return concatUint8Chunks([prefix, bodyBytes, suffix], prefix.byteLength + bodyBytes.byteLength + suffix.byteLength);
  }
  const [prefixStr, suffixStr] = SPLIT_FRAMING_STRS[isNext ? 1 : 0];
  const text = isStr(payload) ? payload : payload?.bodyText || '';
  return encoder.encode(`${prefixStr}${text}${suffixStr}`);
}

function splitWatchBuildStreamResponse(
  win,
  ctx,
  rt,
  com,
  videoId,
  playerRes,
  nextPromise,
  retryNextFn,
  opts
) {
  const RS = win.ReadableStream || globalThis.ReadableStream;
  const encoder = rt.enc();
  if (opts.shieldPatched && videoId && !opts.isSpeculative) {
    ctx.onShieldPrefetchClaimed?.(videoId);
  }
  if (Array.isArray(opts.gvOrigins) && opts.gvOrigins.length > 0) {
    com.emitGv(opts.gvOrigins);
  }
  const reqSignal = opts.reqSignal || null;
  const abortController = opts.abortController || null;

  let cancelled = false;
  let detachAbort = () => {};
  const enqueueNextMicrotask =
    typeof win.queueMicrotask === 'function'
      ? (fn) => win.queueMicrotask(fn)
      : typeof globalThis.queueMicrotask === 'function'
        ? (fn) => globalThis.queueMicrotask(fn)
        : (fn) => Promise.resolve().then(fn);

  const stream = new RS({
    start(ctrl) {
      try {
        if (playerRes instanceof Uint8Array) {
          const { prefix, suffix } = getSplitFramingBytes(encoder, false);
          ctrl.enqueue(prefix);
          ctrl.enqueue(playerRes);
          ctrl.enqueue(suffix);
        } else {
          ctrl.enqueue(splitWatchFrameChunk(encoder, playerRes, false));
        }
        playerRes = null;
      } catch (err) {
        detachAbort();
        ctrl.error(err);
        return;
      }

      detachAbort = wtBindAbortSignal(reqSignal, () => {
        cancelled = true;
        wtSafeAbort(abortController);
        try {
          ctrl.error(reqSignal.reason !== undefined ? reqSignal.reason : makeAbortError(win));
        } catch {}
      });

      const resolveNext = () =>
        Promise.resolve(nextPromise).then((res) => {
          if (res || cancelled || reqSignal?.aborted || !isFn(retryNextFn)) {
            return res;
          }
          return retryNextFn();
        });

      const enqueueNextAndClose = (nextRes, hasNextBytes) => {
        if (cancelled || reqSignal?.aborted) {
          detachAbort();
          return;
        }
        detachAbort();
        try {
          if (hasNextBytes) {
            const { prefix, suffix } = getSplitFramingBytes(encoder, true);
            ctrl.enqueue(prefix);
            ctrl.enqueue(nextRes.bodyBytes);
            ctrl.enqueue(suffix);
          } else {
            ctrl.enqueue(splitWatchFrameChunk(encoder, nextRes.bodyText, true));
          }
          ctrl.close();
        } catch {
          // Ignore already-closed/errored stream
        }
      };

      resolveNext()
        .then((nextRes) => {
          if (cancelled || reqSignal?.aborted) {
            detachAbort();
            return;
          }
          const hasNextBytes = Boolean(nextRes && wtIsJsonObjectBytes(nextRes.bodyBytes));
          const hasNextText = Boolean(nextRes && wtIsJsonObjectText(nextRes.bodyText));
          if (!hasNextBytes && !hasNextText) {
            detachAbort();
            if (opts.isSpeculative && videoId) rt.ytSpecGw?.delete(videoId);
            try {
              ctrl.error(new Error('Split watch next failed'));
            } catch {
              // Ignore already-errored stream
            }
            return;
          }
          enqueueNextMicrotask(() => {
            enqueueNextAndClose(nextRes, hasNextBytes);
          });
        })
        .catch((err) => {
          detachAbort();
          if (opts.isSpeculative && videoId) rt.ytSpecGw?.delete(videoId);
          if (cancelled || reqSignal?.aborted) return;
          try {
            ctrl.error(err || new Error('Split watch next failed'));
          } catch {
            // Ignore already-errored stream
          }
        });
    },
    cancel() {
      cancelled = true;
      detachAbort();
      wtSafeAbort(abortController);
    },
  });

  return new win.Response(stream, {
    status: 200,
    statusText: 'OK',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
  });
}

function splitWatchFetchNext(ctx, rt, config, stats, nextUrl, headers, nextBodyStr, priority, signal, startGen, isClaimedFn) {
  const opts = {
    method: 'POST',
    credentials: 'include',
    priority,
    headers,
    body: nextBodyStr,
  };
  if (signal) opts.signal = signal;
  return rt
    .nf(nextUrl, opts)
    .then(async (res) => {
      if (!res || res.status !== 200) {
        if (res && (res.status === 401 || res.status === 403)) {
          rt.onAuthRejected?.(res.status);
        }
        return null;
      }
      if (!isClaimedFn() && (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen)) {
        return null;
      }
      const needStringTrim = Boolean(config.trimWatchPayload && !ctx.hasJsonParseHook);
      if (!needStringTrim && isFn(res.arrayBuffer)) {
        const buf = await res.arrayBuffer();
        const bodyBytes = new Uint8Array(buf);
        if (!wtIsJsonObjectBytes(bodyBytes)) return null;
        if (!isClaimedFn() && (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen)) {
          return null;
        }
        return { bodyText: null, bodyBytes };
      }
      const rawNextText = await res.text();
      if (!wtIsJsonObjectText(rawNextText)) return null;
      if (!isClaimedFn() && (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen)) {
        return null;
      }
      const bodyText = needStringTrim
        ? wtTrimPayloadAndCount(trimWatchNextPayload, rawNextText, config, stats).text
        : rawNextText;
      return { bodyText, bodyBytes: null };
    })
    .catch(() => null);
}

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

  const playerPromise = rt
    .nf(playerUrl, playerOpts)
    .then(async (res) => {
      if (!res || res.status !== 200) {
        if (res && (res.status === 401 || res.status === 403)) rt.onAuthRejected?.(res.status);
        splitState.failed = true;
        wtSafeAbort(abortController);
        return null;
      }
      const parsedPlayer = await readSplitPlayerResponse(
        res,
        () => !entry.claimed && (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen),
        true
      );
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
      () => entry.claimed
    );

  const nextPromise =
    opts.preloadedNextPromise ||
    rt.claimSpecNext?.(target, signal, { countHit: !lowPriority }) ||
    wtClaimPrefetchedNext(rt, stats, target, { countHit: !lowPriority }) ||
    fetchNext(nextPriority);

  splitState.playerPromise = playerPromise;
  splitState.nextPromise = nextPromise;
  splitState.retryNextFn = () => fetchNext('auto', true);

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
        splitState.rec = rec;
        splitState.done = true;
        storeBoundedGetWatch(rt.gwC, key, rec);
        entry.markPrefetched();
        return rec;
      }
      return null;
    })
    .catch(() => null)
    .finally(releaseSlot);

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
  const { win, stats } = ctx;
  const st = entry.splitState;
  if (!st || reqSignal?.aborted) {
    if (st) st.cancelled = true;
    wtSafeAbort(entry.abortController);
    return baseFetch.apply(thisArg, args);
  }
  const vid = targetVideoId || st.videoId || null;
  if (st.done && st.rec) {
    rt.gwC.delete(inFlightKey);
    stats.getWatchHits += 1;
    stats.getWatchCacheHits = (stats.getWatchCacheHits || 0) + 1;
    return Promise.resolve(serveRec(st.rec, vid));
  }
  if (st.failed || st.cancelled) return baseFetch.apply(thisArg, args);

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
    });
  };
  if (st.playerRes) {
    const pRes = st.playerRes;
    st.playerRes = null;
    return Promise.resolve(serveSplit(pRes));
  }
  return st.playerPromise.then((pRes) => {
    if (!pRes || reqSignal?.aborted || st.failed || st.cancelled) {
      st.cancelled = true;
      wtSafeAbort(st.abortController);
      return baseFetch.apply(thisArg, args);
    }
    return serveSplit(pRes);
  });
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
    if (st.done && st.rec?.splitChunks?.pBytes) {
      const { pBytes, pParsedObj = null } = st.rec.splitChunks;
      st.rec.claimedPlayer = true;
      if (st.rec.claimedNext) rt.gwC.delete(inFlightKey);
      else {
        st.rec.splitChunks.pBytes = null;
        st.rec.splitChunks.pParsedObj = null;
      }
      stats.getWatchCacheHits = (stats.getWatchCacheHits || 0) + 1;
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
    }
    if (st.playerRes) {
      const pRes = st.playerRes;
      st.playerRes = null;
      entry.markPrefetched?.();
      return Promise.resolve(servePayload(pRes, st.gvOrigins, st.shieldPatched));
    }
    return st.playerPromise.then((pRes) => {
      if (!pRes || reqSignal?.aborted || st.failed || st.cancelled) {
        return baseFetch.apply(thisArg, args);
      }
      st.playerRes = null;
      entry.markPrefetched?.();
      return servePayload(pRes, st.gvOrigins, st.shieldPatched);
    });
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
    reqSignal?.aborted ||
    com.isLcFor(parsed.playerRequest.videoId)
  ) {
    if (!isSpeculative) stats.getWatchMisses = (stats.getWatchMisses || 0) + 1;
    return baseFetch.apply(thisArg, args);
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
  const detachReqAbort = abortController
    ? wtBindAbortSignal(reqSignal, () => {
        if (isSpeculative) rt.ytSpecGw?.delete(videoId);
        wtSafeAbort(abortController, reqSignal.reason);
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
  const fetchNext = (prio = nextPriority) =>
    splitWatchFetchNext(ctx, rt, config, stats, nextUrl, headers, getNextBodyStr(), prio, signal, startGen, () => true);

  const fallbackMiss = () => {
    detachReqAbort();
    wtSafeAbort(abortController);
    if (isSpeculative) rt.ytSpecGw?.delete(videoId);
    else stats.getWatchMisses = (stats.getWatchMisses || 0) + 1;
    return baseFetch.apply(thisArg, args);
  };

  const playerPromise = rt.nf(playerUrl, playerOpts);
  const nextPromise = claimedNextPromise || fetchNext(nextPriority);

  return playerPromise
    .then(async (pRes) => {
      if (!pRes || pRes.status !== 200 || reqSignal?.aborted) return fallbackMiss();
      const parsedPlayer = await readSplitPlayerResponse(pRes, () => Boolean(reqSignal?.aborted));
      if (parsedPlayer.invalid || parsedPlayer.cancelled) return fallbackMiss();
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
        () => fetchNext('auto'),
        { reqSignal, abortController, shieldPatched, gvOrigins, isSpeculative }
      );
    })
    .catch(fallbackMiss);
}
