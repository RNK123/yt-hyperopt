import { trimGetWatchPayload, trimWatchNextPayload } from '../payload-trimmer.js';
import { NATIVE_JSON_PARSE, extractCurrentVideoId, getYtcfgValue, isFn, isObj, isStr, setBounded } from '../dom-helpers.js';
import { MAX_GET_WATCH_CACHE_BYTES, MAX_GET_WATCH_SCAN_BYTES } from './constants.js';
import { extractGooglevideoOriginsFromBytes } from './stream-scanner.js';
import {
  canStreamResponse,
  cancelReader,
  concatUint8Chunks,
  emitRecordOrigins,
  findMatchingWatchKey,
  getFreshCache,
  getNextCacheKey,
  getWatchLookupKeys,
  isJsonResponse,
  makeGetWatchRecord,
  makeTextRecord,
  storeBoundedGetWatch,
  toUint8Array,
  wtBuildWatchRequestPayloads,
  wtCreateAbortController,
  wtExtractGwVideoId,
  wtIsJsonObjectBytes,
  wtIsJsonObjectText,
  wtMakeBytesRecord,
  wtTrimPayloadAndCount,
  wtZeroBasedPlaylistIndex,
} from './body-utils.js';
import { startSplitWatchPrefetch } from './split-watch.js';
import { canUseSplitWatch, shouldUseSplitWatch } from './split-watch-framing.js';
import { createBrowsePrefetcher } from './predictive-browse.js';
import { wtCancelBodySafe as cancelBodySafe, wtMakeTimeoutError as makeTimeoutError, wtReadWithIdleTimeout } from './wait-utils.js';

export function createWatchTurboPrefetcher(ctx, rt, scannerApi) {
  const { win, config, stats } = ctx;
  const browsePf = createBrowsePrefetcher(ctx, rt);
  const textFlightMeta = new Map();

  const origAbortHover = rt.abortHover;
  rt.abortHover = (keep = null, opts = {}) => {
    origAbortHover?.(keep, opts);
    if (textFlightMeta.size === 0) return;
    const { includeUrgent = true, keepPrefix = null, lowPriorityOnly = false } = opts;
    if (lowPriorityOnly) return;
    const isKeepStr = isStr(keep);
    const isKeepArr = !isKeepStr && Array.isArray(keep);
    const matchesVid = (k, vid) => Boolean(vid && (k === vid || k.startsWith(`${vid}:`) || k.startsWith(`next:${vid}:`)));
    const keepPrefixVid = wtExtractGwVideoId(keepPrefix);
    const keepStrVid = isKeepStr ? wtExtractGwVideoId(keep) : null;
    let keepArrVids = null;
    if (isKeepArr) {
      for (let i = 0; i < keep.length; i++) {
        const vid = wtExtractGwVideoId(keep[i]);
        if (vid) {
          if (!keepArrVids) keepArrVids = [vid];
          else if (!keepArrVids.includes(vid)) keepArrVids.push(vid);
        }
      }
    }
    const matchesKeepKey = (k) => {
      if (keepPrefix && isStr(k) && (k.startsWith(keepPrefix) || matchesVid(k, keepPrefixVid))) return true;
      if (keep === null) return false;
      if (isKeepStr) {
        return k === keep || matchesVid(k, keepStrVid);
      }
      if (isKeepArr) {
        for (let i = 0; i < keep.length; i++) {
          if (keep[i] === k) return true;
        }
        if (keepArrVids) {
          for (let i = 0; i < keepArrVids.length; i++) {
            if (matchesVid(k, keepArrVids[i])) return true;
          }
        }
      }
      return false;
    };
    for (const [k, meta] of textFlightMeta.entries()) {
      if (meta.flightMap.get(k) !== meta.promise) {
        textFlightMeta.delete(k);
        continue;
      }
      if (!includeUrgent && meta.urgent) continue;
      if (matchesKeepKey(k)) {
        continue;
      }
      try {
        meta.abortController?.abort();
      } catch {}
      meta.flightMap.delete(k);
      textFlightMeta.delete(k);
    }
  };

  function runWatchTextPrefetch({ apiUrl, payload, priority, cacheMap, flightMap, key, ttlMs, maxEntries, handleAuthReject = false, transformText = null, onStored = null, urgent = false }) {
    const startGen = rt.wGen;
    const abortController = wtCreateAbortController(win);
    let abortTimer = null;
    if (abortController) {
      const st = win.setTimeout || globalThis.setTimeout;
      if (isFn(st)) abortTimer = st(() => { try { abortController.abort(); } catch {} }, 6000);
    }
    rt.actPf += 1;
    const fetchOpts = {
      method: 'POST',
      credentials: 'include',
      headers: rt.authHdr(),
      body: JSON.stringify(payload),
    };
    if (priority) fetchOpts.priority = priority;
    if (abortController) fetchOpts.signal = abortController.signal;
    let rawPromise;
    try {
      rawPromise = rt.nf(apiUrl, fetchOpts);
    } catch {
      if (abortTimer !== null) {
        try { (win.clearTimeout || globalThis.clearTimeout)(abortTimer); } catch {}
      }
      rt.actPf = Math.max(0, rt.actPf - 1);
      return;
    }
    if (!rawPromise || !isFn(rawPromise.then)) {
      if (abortTimer !== null) {
        try { (win.clearTimeout || globalThis.clearTimeout)(abortTimer); } catch {}
      }
      rt.actPf = Math.max(0, rt.actPf - 1);
      return;
    }
    const p = rawPromise
      .then(async (res) => {
        if (abortController?.signal?.aborted) {
          cancelBodySafe(res);
          return null;
        }
        if (!res || res.status !== 200) {
          if (handleAuthReject && res && (res.status === 401 || res.status === 403)) {
            rt.onAuthRejected?.(res.status);
          }
          cancelBodySafe(res);
          return null;
        }
        let rec;
        if (ctx.hasJsonParseHook && isFn(res.arrayBuffer)) {
          const buf = await res.arrayBuffer();
          if (abortController?.signal?.aborted || !config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen) {
            return null;
          }
          const bodyBytes = new Uint8Array(buf);
          // Never cache an empty/non-object body: serving it would break YouTube's JSON parse.
          if (!wtIsJsonObjectBytes(bodyBytes)) return null;
          rec = wtMakeBytesRecord(res, bodyBytes, ttlMs, { bodyBytes });
        } else {
          const rawText = await res.text();
          if (abortController?.signal?.aborted || !rawText || !config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen) {
            return null;
          }
          const bodyText = transformText ? transformText(rawText) : rawText;
          // Never cache an empty/non-object body: serving it would break YouTube's JSON parse.
          if (!wtIsJsonObjectText(bodyText)) return null;
          rec = makeTextRecord(res, bodyText, ttlMs);
        }
        setBounded(cacheMap, key, rec, maxEntries);
        onStored?.();
        return rec;
      })
      .catch(() => null)
      .finally(() => {
        if (abortTimer !== null) {
          try { (win.clearTimeout || globalThis.clearTimeout)(abortTimer); } catch {}
          abortTimer = null;
        }
        rt.actPf = Math.max(0, rt.actPf - 1);
        if (flightMap.get(key) === p) flightMap.delete(key);
        if (textFlightMeta.get(key)?.promise === p) textFlightMeta.delete(key);
        if (rt.nextAbortControllers?.get?.(key) === abortController) rt.nextAbortControllers.delete(key);
      });
    flightMap.set(key, p);
    textFlightMeta.set(key, { flightMap, promise: p, abortController, urgent: Boolean(urgent) });
    if (!rt.nextAbortControllers) rt.nextAbortControllers = new Map();
    if (abortController) rt.nextAbortControllers.set(key, abortController);
  }

  function findGlobalWatchHit(target) {
    if (rt.gwC?.size > 0 && findMatchingWatchKey(rt.gwC, target, null, true)) return true;
    if (rt.gwF?.size > 0 && findMatchingWatchKey(rt.gwF, target, null, false)) return true;
    return false;
  }

  function prefetchWatchNext(target, { urgent = false } = {}) {
    if (!config.enabled || !config.warpWatchPrefetch || !target) return;
    if (!rt.canStart(2, urgent)) return;
    if (target.videoId === (rt.curVid ? rt.curVid() : extractCurrentVideoId(win.location?.href))) return;

    const playlistIndex = wtZeroBasedPlaylistIndex(target);
    const key = getNextCacheKey(target.videoId, target.playlistId, playlistIndex);
    if (getFreshCache(rt.nextC, key)) return;
    if (rt.nextF.has(key)) {
      if (urgent) {
        const meta = textFlightMeta.get(key);
        if (meta) meta.urgent = true;
      }
      return;
    }
    // Skip redundant /next prefetch if split-watch or /get_watch already caches or is fetching this target.
    if (findGlobalWatchHit(target)) {
      return;
    }

    const payload = {
      context: rt.ctx(),
      videoId: target.videoId,
      racyCheckOk: false,
      contentCheckOk: false,
    };
    if (target.playlistId) payload.playlistId = target.playlistId;
    if (playlistIndex !== null) payload.playlistIndex = playlistIndex;

    runWatchTextPrefetch({
      apiUrl: rt.apiUrl('next', rt.cap.apiUrl),
      payload,
      cacheMap: rt.nextC,
      flightMap: rt.nextF,
      key,
      ttlMs: 90_000,
      maxEntries: 4,
      urgent,
      transformText: (rawText) =>
        ctx.hasJsonParseHook ? rawText : wtTrimPayloadAndCount(trimWatchNextPayload, rawText, config, stats).text,
      onStored: () => { stats.watchNextPrefetched += 1; },
    });
  }

  const CAPTION_PREFS_KEY = 'yt-player-caption-language-preferences';
  const CAPTION_PREFS_TTL_MS = 60_000;
  let cachedCaptionReadAt = 0;
  let cachedCaptionRaw = null;
  let cachedCaptionExp = 0;
  let cachedCaptionLangs = null;
  let captionStorageListenerAttached = false;

  const invalidateCaptionCache = (ev) => {
    if (!ev || ev.key === null || ev.key === CAPTION_PREFS_KEY) {
      cachedCaptionReadAt = 0;
    }
  };

  function readViewerCaptionLangs() {
    const ytData = win.ytcfg?.data_;
    const flags = (ytData && typeof ytData === 'object' && ytData.EXPERIMENT_FLAGS !== undefined)
      ? ytData.EXPERIMENT_FLAGS
      : getYtcfgValue(win, 'EXPERIMENT_FLAGS');
    if (flags?.captions_prefs_killswitch) return null;
    if (!captionStorageListenerAttached && typeof win.addEventListener === 'function') {
      captionStorageListenerAttached = true;
      win.addEventListener('storage', invalidateCaptionCache, { passive: true });
    }
    const now = Date.now();
    let raw;
    if (cachedCaptionReadAt > 0 && now - cachedCaptionReadAt < CAPTION_PREFS_TTL_MS) {
      raw = cachedCaptionRaw;
    } else {
      try {
        raw = win.localStorage?.getItem?.(CAPTION_PREFS_KEY) ?? null;
      } catch {
        return null;
      }
      cachedCaptionReadAt = now;
    }
    if (!raw || !isStr(raw)) {
      cachedCaptionRaw = null;
      cachedCaptionExp = 0;
      cachedCaptionLangs = null;
      return null;
    }
    let langs;
    if (raw === cachedCaptionRaw) {
      if (cachedCaptionExp && cachedCaptionExp <= now) return null;
      langs = cachedCaptionLangs;
    } else {
      let parsed;
      try {
        parsed = NATIVE_JSON_PARSE(raw);
      } catch {
        return null;
      }
      let exp = 0;
      if (isObj(parsed) && !Array.isArray(parsed)) {
        if (parsed.expiration) {
          exp = Number(parsed.expiration) || 0;
          if (exp && exp <= now) return null;
        }
        if (isStr(parsed.data)) {
          try {
            parsed = NATIVE_JSON_PARSE(parsed.data);
          } catch {
            return null;
          }
        } else {
          parsed = parsed.data;
        }
      }
      if (!Array.isArray(parsed)) return null;
      langs = parsed.filter((x) => isStr(x) && x.length > 0);
      cachedCaptionRaw = raw;
      cachedCaptionExp = exp;
      cachedCaptionLangs = langs;
    }
    if (!langs || langs.length === 0) return null;
    if (flags?.web_enable_player_request_captions_last_language_only) {
      return [langs[langs.length - 1]];
    }
    return langs;
  }
  rt.captionLangs = readViewerCaptionLangs;

  function trimGetWatchBytes(bytes, isJson) {
    if (config.trimWatchPayload && !ctx.hasJsonParseHook && isJson && bytes.byteLength > 0 && bytes.byteLength <= MAX_GET_WATCH_SCAN_BYTES) {
      const decoder = rt.dec();
      const encoder = rt.enc();
      if (decoder && encoder) {
        try {
          const trimRes = wtTrimPayloadAndCount(trimGetWatchPayload, decoder.decode(bytes), config, stats);
          if (trimRes.trimmedItems > 0) bytes = encoder.encode(trimRes.text);
        } catch {}
      }
    }
    return bytes;
  }

  function prefetchGetWatch(target, { urgent = false, priority = null, lowPriority = false, preferSplit = false, nextPriority = null } = {}) {
    if (!config.enabled || !config.warpWatchPrefetch || !target) return false;
    if (target.videoId === (rt.curVid ? rt.curVid() : extractCurrentVideoId(win.location?.href))) return false;
    const specExp = rt.ytSpecGw?.get(target.videoId);
    if (specExp && specExp > Date.now()) return false;

    const lookupKeys = getWatchLookupKeys(target);
    const key = lookupKeys[0];
    const cachedHitKey =
      rt.gwC?.size > 0
        ? findMatchingWatchKey(rt.gwC, target, null, true, Date.now(), (r) => !r.claimedPlayer && !r.claimedNext)
        : null;
    if (cachedHitKey) {
      const cachedRec = rt.gwC.get(cachedHitKey);
      if (urgent) {
        rt.abortHover(lookupKeys, { includeUrgent: true });
        emitRecordOrigins(scannerApi, cachedRec);
      }
      return true;
    }
    const existingInFlight =
      rt.gwF.size > 0
        ? findMatchingWatchKey(rt.gwF, target, null, false, Date.now(), (e) => !e.claimedPlayer && !e.claimedNext)
        : null;
    if (existingInFlight) {
      if (urgent) {
        const ex = rt.gwF.get(existingInFlight);
        if (ex) {
          ex.urgent = true;
          ex.lowPriority = false;
        }
        rt.abortHover(existingInFlight, { includeUrgent: true });
      }
      return true;
    }

    if (urgent) {
      rt.abortHover(lookupKeys, { includeUrgent: true });
    } else if (lowPriority) {
      let lowCount = 0;
      for (const ex of rt.gwF.values()) {
        if (!ex.lowPriority) return false;
        lowCount += 1;
      }
      if (lowCount >= 2) return false;
    } else if (rt.gwF.size >= 3) {
      rt.abortHover(lookupKeys, { includeUrgent: false, lowPriorityOnly: true });
      if (rt.gwF.size >= 3) {
        rt.abortHover(lookupKeys, { includeUrgent: false });
      }
    }

    if (urgent && rt.isAuthStale?.() && rt.nf && rt.ctx() && !win.navigator?.connection?.saveData) {
      const authP = rt.refreshAuth?.({ force: true });
      if (rt.isAuthExpired?.()) {
        // In non-streaming mode, kick off /next immediately so urgent clicks don't stall behind auth RTT.
        if (!rt.isStream?.()) prefetchWatchNext(target, { urgent: true });
        if (authP) {
          const startGen = rt.wGen;
          authP.then((ok) => {
            const samePendingNav = rt.navW?.target?.videoId === target.videoId;
            if (ok && rt.wGen === startGen && (!rt.navPending || samePendingNav)) {
              prefetchGetWatch(target, { urgent, priority, lowPriority });
            }
          });
          return true;
        }
        return false;
      }
      // Auth is 180-300s old (still valid): background refresh is kicked off above, proceed immediately!
    }

    if (!rt.canStart(lowPriority ? 2 : 3, urgent)) return false;

    // Never fire a PO-token-less /player or /get_watch prefetch before a PO token has been
    // captured on a fresh tab / cold watch or after it expires (>10m): fall back to /next on
    // urgent click so watch-next metadata is ready instead of leaving the click with zero prefetch.
    const poToken = rt.getPoToken?.() || null;
    if (!poToken && (rt.expectsPoToken?.() || rt.hasSeenPoToken?.())) {
      // Only fall back to /next in legacy non-streaming mode; in streaming /get_watch mode,
      // YouTube requests /get_watch (not /next) and split-watch is disabled without a PO token,
      // so prefetching /next here would miss ~84% of the time.
      if (urgent && !rt.isStream?.()) prefetchWatchNext(target, { urgent: true });
      return false;
    }

    const startGen = rt.wGen;
    const { context, playerRequest, watchNextRequest } = wtBuildWatchRequestPayloads(
      win,
      config,
      rt,
      rt.ctx(),
      target,
      null,
      poToken
    );

    const abortController = wtCreateAbortController(win);
    let abortTimer = null;
    if (abortController) {
      const st = win.setTimeout || globalThis.setTimeout;
      if (isFn(st)) {
        abortTimer = st(() => { try { abortController.abort(); } catch {} }, 8000);
      }
    }
    const entry = {
      promise: null,
      bodyPromise: null,
      streamState: null,
      abortController,
      claimed: false,
      claimedPlayer: false,
      claimedNext: false,
      claimedFull: false,
      urgent,
      startGen,
      releaseSlot: null,
    };
    let released = false;
    const releaseSlot = () => {
      if (released) return;
      released = true;
      if (abortTimer !== null) {
        try { (win.clearTimeout || globalThis.clearTimeout)(abortTimer); } catch {}
        abortTimer = null;
      }
      rt.actPf = Math.max(0, rt.actPf - 1);
      if (rt.gwF.get(key) === entry) {
        rt.gwF.delete(key);
      }
    };
    entry.releaseSlot = releaseSlot;

    rt.actPf += 1;
    entry.lowPriority = lowPriority;
    if (
      shouldUseSplitWatch(win, rt) ||
      (preferSplit && canUseSplitWatch(win, rt)) ||
      (!rt.isStream?.() && canUseSplitWatch(win, rt))
    ) {
      startSplitWatchPrefetch(
        ctx,
        rt,
        scannerApi,
        target,
        key,
        { context, playerRequest, watchNextRequest },
        { urgent, priority, lowPriority, startGen, abortController, entry, releaseSlot, nextPriority }
      );
      rt.gwF.set(key, entry);
      return true;
    }
    const rawWatchPayload = { context, playerRequest, watchNextRequest };
    const watchPayload = ctx.patchPlaybackPayload
      ? ctx.patchPlaybackPayload(rawWatchPayload, { speculative: true })
      : rawWatchPayload;
    const shieldPatched = watchPayload !== rawWatchPayload;
    entry.shieldPatched = shieldPatched;
    const fetchOpts = {
      method: 'POST',
      credentials: 'include',
      priority: priority || (lowPriority ? 'low' : 'high'),
      headers: rt.authHdr(),
      body: JSON.stringify(watchPayload),
    };
    if (abortController) fetchOpts.signal = abortController.signal;
    const fetchStartMs = Date.now();
    let firstChunkMs = 0;
    const p = rt.nf(rt.apiUrl('get_watch', rt.cap.getWatchUrl), fetchOpts)
      .then((res) => {
        if (!res || res.status !== 200) {
          if (res && (res.status === 401 || res.status === 403)) {
            rt.onAuthRejected?.(res.status);
          }
          cancelBodySafe(res);
          releaseSlot();
          return null;
        }
        if (entry.claimed) {
          releaseSlot();
          return res;
        }
        if (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen) {
          cancelBodySafe(res);
          releaseSlot();
          return null;
        }
        if (canStreamResponse(win, res)) {
          if (abortTimer !== null) {
            try { (win.clearTimeout || globalThis.clearTimeout)(abortTimer); } catch {}
            abortTimer = null;
          }
          const reader = res.body.getReader();
          const st = {
            reader,
            abortController,
            videoId: target.videoId,
            chunks: [],
            totalBytes: 0,
            done: false,
            failed: false,
            error: null,
            cancelled: false,
            oversized: false,
            controller: null,
            pullResolve: null,
            onDone: null,
            rec: null,
            gvOrigins: new Set(),
            shieldPatched,
            statusText: res.statusText || 'OK',
            contentType: res.headers?.get?.('Content-Type') || 'application/json',
            isJson: isJsonResponse(res),
          };
          entry.streamState = st;
          const scanner = scannerApi.makeScanner((origin) => {
            st.gvOrigins.add(origin);
            if (config.enabled && (entry.claimed || rt.wGen === startGen)) {
              ctx.onPreconnectOrigin?.(origin);
            }
          }, MAX_GET_WATCH_SCAN_BYTES);
          const emitStreamChunk = (outChunk) => {
            if (!outChunk || !outChunk.byteLength) return true;
            if (st.controller) {
              try {
                st.controller.enqueue(outChunk);
                return true;
              } catch {
                st.controller = null;
                st.cancelled = true;
                return false;
              }
            }
            if (!st.oversized) {
              if (st.totalBytes + outChunk.byteLength <= MAX_GET_WATCH_CACHE_BYTES) {
                st.chunks.push(outChunk);
                st.totalBytes += outChunk.byteLength;
                return true;
              }
              st.oversized = true;
              st.chunks.length = 0;
              return false;
            }
            return true;
          };
          (async () => {
            try {
              while (true) {
                if (st.cancelled) {
                  cancelReader(reader);
                  return;
                }
                while (st.controller) {
                  const ds = st.controller.desiredSize;
                  if (ds === null) {
                    st.controller = null;
                    st.cancelled = true;
                    cancelReader(reader);
                    return;
                  }
                  if (ds > 0) break;
                  let pullTimedOut = false;
                  await new Promise((resolve) => {
                    let settled = false;
                    let bpTimer = null;
                    const finish = (isTimeout) => {
                      if (settled) return;
                      settled = true;
                      if (bpTimer !== null) {
                        try { (win.clearTimeout || globalThis.clearTimeout)(bpTimer); } catch {}
                        bpTimer = null;
                      }
                      pullTimedOut = isTimeout;
                      resolve();
                    };
                    st.pullResolve = () => finish(false);
                    const stFn = win.setTimeout || globalThis.setTimeout;
                    if (isFn(stFn)) bpTimer = stFn(() => finish(true), 5000);
                  });
                  st.pullResolve = null;
                  if (pullTimedOut) {
                    cancelReader(reader);
                    throw makeTimeoutError('get_watch stream backpressure timeout');
                  }
                  if (st.cancelled) {
                    cancelReader(reader);
                    return;
                  }
                }
                const readOut = await wtReadWithIdleTimeout(win, reader, 5000);
                if (readOut.timedOut) {
                  cancelReader(reader);
                  throw makeTimeoutError('get_watch stream idle timeout');
                }
                const { value, done } = readOut;
                if (done) break;
                if (st.cancelled) {
                  cancelReader(reader);
                  return;
                }
                if (!entry.claimed && (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen)) {
                  st.cancelled = true;
                  st.chunks.length = 0;
                  cancelReader(reader);
                  return;
                }
                if (!value || !value.byteLength) continue;
                if (firstChunkMs === 0) firstChunkMs = Date.now();
                const chunk = toUint8Array(value);
                if (!emitStreamChunk(chunk)) {
                  cancelReader(reader);
                  return;
                }
                if (!scanner.isDone()) scanner.feed(chunk);
              }
              scanner.finish();
              st.done = true;
              if (
                firstChunkMs > 0 &&
                firstChunkMs - fetchStartMs >= 450 &&
                Date.now() - firstChunkMs <= 80 &&
                st.totalBytes >= 65536
              ) {
                rt.markBufferedGw?.();
              }
              if (st.controller) {
                const ctrl = st.controller;
                st.controller = null;
                try {
                  ctrl.close();
                } catch {
                  // Ignore already-closed stream
                }
              } else if (
                !entry.claimed &&
                !st.cancelled &&
                !st.oversized &&
                config.enabled &&
                config.warpWatchPrefetch &&
                rt.wGen === startGen
              ) {
                const rawBytes = concatUint8Chunks(st.chunks, st.totalBytes);
                st.chunks.length = 0;
                const bytes = trimGetWatchBytes(rawBytes, st.isJson);
                const rec = makeGetWatchRecord(
                  bytes,
                  st.statusText,
                  st.contentType,
                  [...st.gvOrigins],
                  shieldPatched
                );
                st.rec = rec;
                storeBoundedGetWatch(rt.gwC, key, rec);
                stats.getWatchPrefetched += 1;
              } else {
                st.chunks.length = 0;
              }
            } catch (err) {
              st.failed = true;
              st.error = err;
              st.chunks.length = 0;
              cancelReader(reader);
              if (st.controller) {
                const ctrl = st.controller;
                st.controller = null;
                try {
                  ctrl.error(err);
                } catch {
                  // Ignore already-errored stream
                }
              }
            } finally {
              st.pullResolve = null;
              if (st.onDone) {
                const fn = st.onDone;
                st.onDone = null;
                fn();
              }
              releaseSlot();
            }
          })();
          return null;
        }
        entry.bodyPromise = res
          .arrayBuffer()
          .then((buf) => {
            if (!entry.claimed && (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen)) {
              return null;
            }
            let bytes = new Uint8Array(buf);
            const scanBytes =
              bytes.byteLength > MAX_GET_WATCH_SCAN_BYTES
                ? bytes.subarray(0, MAX_GET_WATCH_SCAN_BYTES)
                : bytes;
            const googlevideoOrigins = extractGooglevideoOriginsFromBytes(scanBytes, 2);
            scannerApi.emitGv(googlevideoOrigins);
            if (!ctx.hasJsonParseHook && config.trimWatchPayload) {
              bytes = trimGetWatchBytes(bytes, isJsonResponse(res));
            }
            const rec = makeGetWatchRecord(
              bytes,
              res.statusText || 'OK',
              res.headers?.get?.('Content-Type') || 'application/json',
              googlevideoOrigins,
              shieldPatched
            );
            if (
              !entry.claimed &&
              bytes.byteLength <= MAX_GET_WATCH_CACHE_BYTES &&
              config.enabled &&
              config.warpWatchPrefetch &&
              rt.wGen === startGen
            ) {
              storeBoundedGetWatch(rt.gwC, key, rec);
              stats.getWatchPrefetched += 1;
            }
            return rec;
          })
          .catch(() => null)
          .finally(releaseSlot);
        return null;
      })
      .catch(() => {
        releaseSlot();
        return null;
      });

    entry.promise = p;
    rt.gwF.set(key, entry);
    return true;
  }

  return {
    next: prefetchWatchNext,
    getWatch: prefetchGetWatch,
    browse: browsePf.browse,
    search: browsePf.search,
  };
}
