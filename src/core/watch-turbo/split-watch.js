import { trimWatchNextPayload } from '../payload-trimmer.js';
import { SAFE_YTI_HEADERS, forEachHeader, isFn, isStr, makeAbortError } from '../dom-helpers.js';
import { MAX_GET_WATCH_CACHE_BYTES } from './constants.js';
import { extractGooglevideoOrigins } from './extractors.js';
import { makeGetWatchRecord, storeBoundedGetWatch } from './body-utils.js';
import { extractGooglevideoOriginsFromBytes } from './stream-scanner.js';

const SPLIT_PLAYER_PREFIX = '[{"responseContext":{},"playerResponse":';
const SPLIT_PLAYER_SUFFIX =
  ',"responseType":"STREAMING_WATCH_RESPONSE_TYPE_PLAYER_RESPONSE","subStreamResponseCompleted":true}';
const SPLIT_NEXT_PREFIX = ',{"responseContext":{},"watchNextResponse":';
const SPLIT_NEXT_SUFFIX =
  ',"responseType":"STREAMING_WATCH_RESPONSE_TYPE_WATCH_NEXT_RESPONSE","subStreamResponseCompleted":true}]';

function isFirefoxEnv(win) {
  return /Firefox\//i.test(String(win?.navigator?.userAgent || ''));
}

export function canUseSplitWatch(win, rt) {
  if (!rt) return false;
  const RS = win?.ReadableStream || globalThis.ReadableStream;
  if (typeof RS !== 'function' || !isFn(win?.Response)) return false;
  return Boolean(rt.enc?.());
}

export function shouldUseSplitWatch(win, rt) {
  if (!rt || (!rt.bufferedGw && !isFirefoxEnv(win))) return false;
  return canUseSplitWatch(win, rt);
}

function splitWatchIsJsonObjectText(txt) {
  if (!isStr(txt) || txt.length < 2) return false;
  return txt.trimStart().charCodeAt(0) === 123; // '{'
}

function splitWatchIsJsonObjectBytes(bytes) {
  if (!bytes || bytes.byteLength < 2) return false;
  const lim = bytes.byteLength < 64 ? bytes.byteLength : 64;
  for (let i = 0; i < lim; i++) {
    const b = bytes[i];
    if (b === 32 || b === 9 || b === 10 || b === 13) continue;
    return b === 123; // '{'
  }
  return false;
}

let cachedPlayerPrefixBytes = null;
let cachedPlayerSuffixBytes = null;
let cachedNextPrefixBytes = null;
let cachedNextSuffixBytes = null;
function getSplitPlayerFramingBytes(encoder) {
  if (!cachedPlayerPrefixBytes) cachedPlayerPrefixBytes = encoder.encode(SPLIT_PLAYER_PREFIX);
  if (!cachedPlayerSuffixBytes) cachedPlayerSuffixBytes = encoder.encode(SPLIT_PLAYER_SUFFIX);
  return { prefix: cachedPlayerPrefixBytes, suffix: cachedPlayerSuffixBytes };
}
function getSplitNextFramingBytes(encoder) {
  if (!cachedNextPrefixBytes) cachedNextPrefixBytes = encoder.encode(SPLIT_NEXT_PREFIX);
  if (!cachedNextSuffixBytes) cachedNextSuffixBytes = encoder.encode(SPLIT_NEXT_SUFFIX);
  return { prefix: cachedNextPrefixBytes, suffix: cachedNextSuffixBytes };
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

function splitWatchSafeAbort(ac, reason) {
  try {
    reason !== undefined ? ac?.abort?.(reason) : ac?.abort?.();
  } catch {}
}

function splitWatchBindAbort(reqSignal, onAbort) {
  if (!isFn(reqSignal?.addEventListener)) return () => {};
  let active = true;
  const handler = () => {
    if (!active) return;
    active = false;
    onAbort();
  };
  reqSignal.addEventListener('abort', handler, { once: true });
  return () => {
    if (active && isFn(reqSignal.removeEventListener)) reqSignal.removeEventListener('abort', handler);
    active = false;
  };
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

function splitWatchFrameChunk(encoder, payload, getFramingBytes, prefixStr, suffixStr) {
  const bodyBytes = payload instanceof Uint8Array ? payload : payload?.bodyBytes || null;
  if (bodyBytes) {
    const { prefix, suffix } = getFramingBytes(encoder);
    const out = new Uint8Array(prefix.byteLength + bodyBytes.byteLength + suffix.byteLength);
    out.set(prefix, 0);
    out.set(bodyBytes, prefix.byteLength);
    out.set(suffix, prefix.byteLength + bodyBytes.byteLength);
    return out;
  }
  const text = isStr(payload) ? payload : payload?.bodyText || '';
  return encoder.encode(`${prefixStr}${text}${suffixStr}`);
}

function splitWatchBuildChunk1(encoder, playerRes) {
  return splitWatchFrameChunk(encoder, playerRes, getSplitPlayerFramingBytes, SPLIT_PLAYER_PREFIX, SPLIT_PLAYER_SUFFIX);
}

function splitWatchBuildChunk2(encoder, nextRes) {
  return splitWatchFrameChunk(encoder, nextRes, getSplitNextFramingBytes, SPLIT_NEXT_PREFIX, SPLIT_NEXT_SUFFIX);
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
  let yieldMarkTimer = null;
  let deferNextTimer = null;
  const sched = ctx.natives?.setTimeout || setTimeout;
  const clearSched = ctx.natives?.clearTimeout || clearTimeout;
  const clearYieldTimers = () => {
    if (yieldMarkTimer !== null && typeof clearSched === 'function') {
      clearSched(yieldMarkTimer);
      yieldMarkTimer = null;
    }
    if (deferNextTimer !== null && typeof clearSched === 'function') {
      clearSched(deferNextTimer);
      deferNextTimer = null;
    }
  };

  const stream = new RS({
    start(ctrl) {
      let macrotaskYielded = false;
      try {
        if (playerRes instanceof Uint8Array) {
          const { prefix, suffix } = getSplitPlayerFramingBytes(encoder);
          ctrl.enqueue(prefix);
          ctrl.enqueue(playerRes);
          ctrl.enqueue(suffix);
        } else {
          ctrl.enqueue(splitWatchBuildChunk1(encoder, playerRes));
        }
        playerRes = null;
      } catch (err) {
        detachAbort();
        ctrl.error(err);
        return;
      }

      if (typeof sched === 'function') {
        yieldMarkTimer = sched(() => {
          yieldMarkTimer = null;
          macrotaskYielded = true;
        }, 0);
      } else {
        macrotaskYielded = true;
      }

      detachAbort = splitWatchBindAbort(reqSignal, () => {
        cancelled = true;
        clearYieldTimers();
        splitWatchSafeAbort(abortController);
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
            const { prefix, suffix } = getSplitNextFramingBytes(encoder);
            ctrl.enqueue(prefix);
            ctrl.enqueue(nextRes.bodyBytes);
            ctrl.enqueue(suffix);
          } else {
            ctrl.enqueue(splitWatchBuildChunk2(encoder, nextRes.bodyText));
          }
          ctrl.close();
        } catch {
          // Ignore already-closed/errored stream
        }
      };

      resolveNext()
        .then((nextRes) => {
          if (yieldMarkTimer !== null && typeof clearSched === 'function') {
            clearSched(yieldMarkTimer);
            yieldMarkTimer = null;
          }
          if (cancelled || reqSignal?.aborted) {
            detachAbort();
            return;
          }
          const hasNextBytes = Boolean(nextRes && splitWatchIsJsonObjectBytes(nextRes.bodyBytes));
          const hasNextText = Boolean(nextRes && splitWatchIsJsonObjectText(nextRes.bodyText));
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
          if (!macrotaskYielded && typeof sched === 'function') {
            deferNextTimer = sched(() => {
              deferNextTimer = null;
              enqueueNextAndClose(nextRes, hasNextBytes);
            }, 0);
          } else {
            enqueueNextAndClose(nextRes, hasNextBytes);
          }
        })
        .catch((err) => {
          detachAbort();
          clearYieldTimers();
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
      clearYieldTimers();
      splitWatchSafeAbort(abortController);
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
        if (!splitWatchIsJsonObjectBytes(bodyBytes)) return null;
        if (!isClaimedFn() && (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen)) {
          return null;
        }
        return { bodyText: null, bodyBytes };
      }
      const rawNextText = await res.text();
      if (!splitWatchIsJsonObjectText(rawNextText)) return null;
      if (!isClaimedFn() && (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen)) {
        return null;
      }
      let bodyText = rawNextText;
      if (needStringTrim) {
        const trimRes = trimWatchNextPayload(rawNextText, config);
        bodyText = trimRes.text;
        if (trimRes.trimmedItems > 0) {
          stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + trimRes.trimmedItems;
        }
      }
      return { bodyText, bodyBytes: null };
    })
    .catch(() => null);
}

export function startSplitWatchPrefetch(ctx, rt, com, target, key, rawPayloads, opts) {
  const { config, stats } = ctx;
  const { urgent, priority, lowPriority, startGen, abortController, entry, releaseSlot } = opts;
  const { context, playerRequest, watchNextRequest } = rawPayloads;

  const headers = rt.authHdr();
  const playerUrl = rt.apiUrl('player', rt.cap.playerUrl);
  const nextUrl = rt.apiUrl('next', rt.cap.apiUrl);
  const nextBodyStr = JSON.stringify({ context, ...watchNextRequest });
  const nextPriority = lowPriority ? 'low' : urgent ? 'auto' : 'low';
  const signal = abortController?.signal || null;
  const { playerOpts, shieldPatched } = splitWatchPreparePlayer(
    ctx,
    context,
    playerRequest,
    true,
    headers,
    priority || (lowPriority ? 'low' : 'high'),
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

  const playerPromise = rt
    .nf(playerUrl, playerOpts)
    .then(async (res) => {
      if (!res || res.status !== 200) {
        if (res && (res.status === 401 || res.status === 403)) rt.onAuthRejected?.(res.status);
        splitState.failed = true;
        splitWatchSafeAbort(abortController);
        return null;
      }
      if (isFn(res.arrayBuffer)) {
        const buf = await res.arrayBuffer();
        const playerBytes = new Uint8Array(buf);
        if (!splitWatchIsJsonObjectBytes(playerBytes)) {
          splitState.failed = true;
          return null;
        }
        if (!entry.claimed && (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen)) {
          splitState.cancelled = true;
          splitWatchSafeAbort(abortController);
          return null;
        }
        const gvOrigins = extractGooglevideoOriginsFromBytes(playerBytes, 2);
        splitState.gvOrigins = gvOrigins;
        com.emitGv(gvOrigins);
        splitState.playerRes = playerBytes;
        return playerBytes;
      }
      const rawPlayerText = await res.text();
      if (!splitWatchIsJsonObjectText(rawPlayerText)) {
        splitState.failed = true;
        return null;
      }
      if (!entry.claimed && (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen)) {
        splitState.cancelled = true;
        splitWatchSafeAbort(abortController);
        return null;
      }
      const gvOrigins = extractGooglevideoOrigins(rawPlayerText, 2);
      splitState.gvOrigins = gvOrigins;
      com.emitGv(gvOrigins);
      splitState.playerRes = rawPlayerText;
      return rawPlayerText;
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
      nextBodyStr,
      prio,
      signal,
      startGen,
      () => entry.claimed
    );

  const nextPromise = opts.preloadedNextPromise || rt.claimSpecNext?.(target) || fetchNext(nextPriority);

  splitState.playerPromise = playerPromise;
  splitState.nextPromise = nextPromise;
  splitState.retryNextFn = () => fetchNext('auto', true);

  const combinedPromise = Promise.all([playerPromise, nextPromise])
    .then(([pText, nRes]) => {
      if (
        pText &&
        nRes &&
        !entry.claimed &&
        !splitState.cancelled &&
        config.enabled &&
        config.warpWatchPrefetch &&
        rt.wGen === startGen
      ) {
        const encoder = rt.enc();
        if (encoder) {
          const { prefix: pPrefix, suffix: pSuffix } = getSplitPlayerFramingBytes(encoder);
          const { prefix: nPrefix, suffix: nSuffix } = getSplitNextFramingBytes(encoder);
          const pBytes =
            pText instanceof Uint8Array
              ? pText
              : encoder.encode(isStr(pText) ? pText : pText?.bodyText || '');
          const nBytes =
            nRes.bodyBytes instanceof Uint8Array
              ? nRes.bodyBytes
              : encoder.encode(nRes.bodyText || '');
          const c1Len = pPrefix.byteLength + pBytes.byteLength + pSuffix.byteLength;
          const totalLen = c1Len + nPrefix.byteLength + nBytes.byteLength + nSuffix.byteLength;
          if (totalLen <= MAX_GET_WATCH_CACHE_BYTES) {
            const bytes = new Uint8Array(totalLen);
            let off = 0;
            bytes.set(pPrefix, off);
            off += pPrefix.byteLength;
            bytes.set(pBytes, off);
            off += pBytes.byteLength;
            bytes.set(pSuffix, off);
            off += pSuffix.byteLength;
            bytes.set(nPrefix, off);
            off += nPrefix.byteLength;
            bytes.set(nBytes, off);
            off += nBytes.byteLength;
            bytes.set(nSuffix, off);
            const rec = makeGetWatchRecord(
              bytes,
              'OK',
              'application/json; charset=UTF-8',
              splitState.gvOrigins,
              shieldPatched
            );
            rec.chunk1Bytes = bytes.subarray(0, c1Len);
            rec.chunk2Bytes = bytes.subarray(c1Len);
            splitState.playerRes = null;
            splitState.rec = rec;
            splitState.done = true;
            storeBoundedGetWatch(rt.gwC, key, rec);
            stats.getWatchPrefetched += 1;
            return rec;
          }
        }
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
    splitWatchSafeAbort(entry.abortController);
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
    stats.getWatchHits += 1;
    stats.getWatchSplitFastPaths = (stats.getWatchSplitFastPaths || 0) + 1;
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
      splitWatchSafeAbort(st.abortController);
      return baseFetch.apply(thisArg, args);
    }
    return serveSplit(pRes);
  });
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

  const videoId = parsed.playerRequest.videoId;
  const headers = extractCleanSplitHeaders(input, init, rt);
  const nextBodyStr = JSON.stringify({ context: parsed.context, ...parsed.watchNextRequest });
  const playerUrl = rt.apiUrl('player', rt.cap.playerUrl);
  const nextUrl = rt.apiUrl('next', rt.cap.apiUrl);

  const AC = win.AbortController || globalThis.AbortController;
  const abortController = isFn(AC) ? new AC() : null;
  const signal = abortController?.signal || null;
  const detachReqAbort = abortController
    ? splitWatchBindAbort(reqSignal, () => {
        if (isSpeculative) rt.ytSpecGw?.delete(videoId);
        splitWatchSafeAbort(abortController, reqSignal.reason);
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
    splitWatchFetchNext(ctx, rt, config, stats, nextUrl, headers, nextBodyStr, prio, signal, startGen, () => true);

  const fallbackMiss = () => {
    detachReqAbort();
    splitWatchSafeAbort(abortController);
    if (isSpeculative) rt.ytSpecGw?.delete(videoId);
    else stats.getWatchMisses = (stats.getWatchMisses || 0) + 1;
    return baseFetch.apply(thisArg, args);
  };

  const playerPromise = rt.nf(playerUrl, playerOpts);
  const nextPromise = preloadedNextPromise || fetchNext(nextPriority);

  return playerPromise
    .then(async (pRes) => {
      if (!pRes || pRes.status !== 200 || reqSignal?.aborted) return fallbackMiss();
      let playerRes;
      let gvOrigins;
      if (isFn(pRes.arrayBuffer)) {
        const playerBytes = new Uint8Array(await pRes.arrayBuffer());
        if (!splitWatchIsJsonObjectBytes(playerBytes) || reqSignal?.aborted) return fallbackMiss();
        playerRes = playerBytes;
        gvOrigins = extractGooglevideoOriginsFromBytes(playerBytes, 2);
      } else {
        const playerText = await pRes.text();
        if (!splitWatchIsJsonObjectText(playerText) || reqSignal?.aborted) return fallbackMiss();
        playerRes = playerText;
        gvOrigins = extractGooglevideoOrigins(playerText, 2);
      }
      detachReqAbort();
      if (!isSpeculative) {
        stats.getWatchSplitFastPaths = (stats.getWatchSplitFastPaths || 0) + 1;
        boost.boost(2500);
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
