import { trimGetWatchPayload, trimWatchNextPayload } from '../payload-trimmer.js';
import { NATIVE_JSON_PARSE, extractCurrentVideoId, getYtcfgValue, isObj, isStr, setBounded } from '../dom-helpers.js';
import { MAX_GET_WATCH_CACHE_BYTES, MAX_GET_WATCH_SCAN_BYTES } from './constants.js';
import { extractGooglevideoOriginsFromBytes } from './stream-scanner.js';
import {
  buildYtiContext,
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
} from './body-utils.js';
import { canUseSplitWatch, shouldUseSplitWatch, startSplitWatchPrefetch } from './split-watch.js';
import { createBrowsePrefetcher } from './browse-prefetch.js';

export function createWatchTurboPrefetcher(ctx, rt, scannerApi) {
  const { win, config, stats } = ctx;
  const browsePf = createBrowsePrefetcher(ctx, rt);

  function buildWatchContext(baseCtx, videoId) {
    const client = baseCtx?.client;
    const rawGraft = client?.mainAppWebInfo?.graftUrl;
    const cs = client?.clientScreen;
    return buildYtiContext(
      baseCtx,
      cs === 'SHORTS' || cs === 'CHANNEL' || cs === 'BROWSE' || cs === 'SEARCH',
      'WATCH',
      isStr(rawGraft) && rawGraft.length > 0 && !rawGraft.startsWith('/watch') && !rawGraft.includes('/watch?'),
      videoId ? `/watch?v=${videoId}` : '/watch'
    );
  }

  function prefetchWatchNext(target, { urgent = false } = {}) {
    if (!config.enabled || !config.warpWatchPrefetch || !target) return;
    if (!rt.canStart(2, urgent)) return;
    if (target.videoId === extractCurrentVideoId(win.location?.href)) return;

    const key = getNextCacheKey(target.videoId, target.playlistId, target.playlistIndex);
    if (getFreshCache(rt.nextC, key) || rt.nextF.has(key)) return;

    const context = rt.ctx();
    const apiUrl = rt.apiUrl('next', rt.cap.apiUrl);
    const payload = {
      context,
      videoId: target.videoId,
      racyCheckOk: false,
      contentCheckOk: false,
    };
    if (target.playlistId) payload.playlistId = target.playlistId;
    if (target.playlistIndex !== null) payload.playlistIndex = target.playlistIndex;

    const startGen = rt.wGen;
    rt.actPf += 1;
    const p = rt.nf(apiUrl, {
      method: 'POST',
      credentials: 'include',
      headers: rt.authHdr(),
      body: JSON.stringify(payload),
    })
      .then(async (res) => {
        if (!res || res.status !== 200) return null;
        const rawText = await res.text();
        if (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen) {
          return null;
        }
        let bodyText = rawText;
        if (!ctx.hasJsonParseHook) {
          const trimRes = trimWatchNextPayload(rawText, config);
          bodyText = trimRes.text;
          if (trimRes.trimmedItems > 0) stats.payloadItemsTrimmed += trimRes.trimmedItems;
        }
        const rec = makeTextRecord(res, bodyText, 90_000);
        setBounded(rt.nextC, key, rec, 4);
        stats.watchNextPrefetched += 1;
        return rec;
      })
      .catch(() => null)
      .finally(() => {
        rt.actPf = Math.max(0, rt.actPf - 1);
        if (rt.nextF.get(key) === p) rt.nextF.delete(key);
      });

    rt.nextF.set(key, p);
  }

  function prefetchCommentsContinuation(token) {
    if (!config.enabled || !config.warpWatchPrefetch || !isStr(token) || token.length <= 8) return false;
    if (scannerApi.isLcFor()) return false;
    if (getFreshCache(rt.ctC, token) || rt.ctF.has(token)) return true;
    if (!rt.canStart(3, false)) return false;

    const context = rt.ctx();
    if (!context) return false;
    const apiUrl = rt.apiUrl('next', rt.cap.apiUrl);
    const startGen = rt.wGen;
    rt.actPf += 1;
    const p = rt.nf(apiUrl, {
      method: 'POST',
      credentials: 'include',
      priority: 'auto',
      headers: rt.authHdr(),
      body: JSON.stringify({ context, continuation: token }),
    })
      .then(async (res) => {
        if (!res || res.status !== 200) {
          if (res && (res.status === 401 || res.status === 403)) {
            rt.onAuthRejected?.(res.status);
          }
          return null;
        }
        const rawText = await res.text();
        if (!rawText || !config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen) {
          return null;
        }
        const rec = makeTextRecord(res, rawText, 30_000);
        setBounded(rt.ctC, token, rec, 2);
        return rec;
      })
      .catch(() => null)
      .finally(() => {
        rt.actPf = Math.max(0, rt.actPf - 1);
        if (rt.ctF.get(token) === p) rt.ctF.delete(token);
      });

    rt.ctF.set(token, p);
    return true;
  }

  let cachedCaptionRaw = null;
  let cachedCaptionExp = 0;
  let cachedCaptionLangs = null;

  function readViewerCaptionLangs() {
    const flags = getYtcfgValue(win, 'EXPERIMENT_FLAGS');
    if (flags?.captions_prefs_killswitch) return null;
    let raw = null;
    try {
      raw = win.localStorage?.getItem?.('yt-player-caption-language-preferences');
    } catch {
      return null;
    }
    if (!raw || !isStr(raw)) return null;
    let langs;
    if (raw === cachedCaptionRaw) {
      if (cachedCaptionExp && cachedCaptionExp <= Date.now()) return null;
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
          if (exp && exp <= Date.now()) return null;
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

  function trimGetWatchBytes(bytes, isJson, existingText) {
    if (config.trimWatchPayload && !ctx.hasJsonParseHook && isJson && bytes.byteLength > 0 && bytes.byteLength <= MAX_GET_WATCH_SCAN_BYTES) {
      const decoder = rt.dec();
      const encoder = rt.enc();
      if (decoder && encoder) {
        try {
          const text = existingText || decoder.decode(bytes);
          const trimRes = trimGetWatchPayload(text, config);
          if (trimRes.trimmedItems > 0) {
            bytes = encoder.encode(trimRes.text);
            stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + trimRes.trimmedItems;
          }
        } catch {}
      }
    }
    return bytes;
  }

  function prefetchGetWatch(target, { urgent = false, priority = null, lowPriority = false } = {}) {
    if (!config.enabled || !config.warpWatchPrefetch || !target) return false;
    if (target.videoId === extractCurrentVideoId(win.location?.href)) return false;
    const specExp = rt.ytSpecGw?.get(target.videoId);
    if (specExp && specExp > Date.now()) return false;

    const lookupKeys = getWatchLookupKeys(target);
    const key = lookupKeys[0];
    const cachedHitKey = findMatchingWatchKey(rt.gwC, target, null, true);
    if (cachedHitKey) {
      const cachedRec = rt.gwC.get(cachedHitKey);
      if (urgent) {
        rt.abortHover(lookupKeys, { includeUrgent: true });
        emitRecordOrigins(scannerApi, cachedRec);
      }
      return true;
    }
    const existingInFlight = findMatchingWatchKey(rt.gwF, target, null, false);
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
    } else if (rt.gwF.size >= 2) {
      rt.abortHover(lookupKeys, { includeUrgent: false, lowPriorityOnly: true });
      if (rt.gwF.size >= 2) {
        rt.abortHover(lookupKeys, { includeUrgent: false });
      }
    }

    if (urgent && rt.isAuthStale?.() && rt.nf && rt.ctx() && !win.navigator?.connection?.saveData) {
      const authP = rt.refreshAuth?.({ force: true });
      if (rt.isAuthExpired?.()) {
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

    const startGen = rt.wGen;
    const context = buildWatchContext(rt.ctx(), target.videoId);
    const sts = getYtcfgValue(win, 'STS');
    const contentPlaybackContext = {
      html5Preference: 'HTML5_PREF_WANTS',
      referer: win.location?.href || 'https://www.youtube.com/',
    };
    if (sts !== undefined && sts !== null) contentPlaybackContext.signatureTimestamp = sts;
    if (config.disableAmbientMode) {
      contentPlaybackContext.watchAmbientModeContext = { watchAmbientModeEnabled: false };
    }

    const playerRequest = {
      videoId: target.videoId,
      playbackContext: {
        contentPlaybackContext,
        devicePlaybackCapabilities: { supportsVp9Encoding: true, supportXhr: true },
      },
      racyCheckOk: false,
      contentCheckOk: false,
    };
    const viewerLangs = readViewerCaptionLangs();
    if (viewerLangs) {
      playerRequest.captionParams = { viewerSelectedCaptionLangs: viewerLangs };
    }
    const watchNextRequest = {
      videoId: target.videoId,
      autonavState: 'STATE_NONE',
      racyCheckOk: false,
      contentCheckOk: false,
    };
    if (target.playlistId) {
      playerRequest.playlistId = target.playlistId;
      watchNextRequest.playlistId = target.playlistId;
    }
    if (target.playlistIndex !== null && target.playlistIndex !== undefined) {
      const zeroIdx = target.indexIsZeroBased
        ? target.playlistIndex
        : Math.max(0, target.playlistIndex - 1);
      playerRequest.playlistIndex = zeroIdx + 1;
      watchNextRequest.playlistIndex = zeroIdx;
    }
    if (target.startTimeSecs) {
      playerRequest.startTimeSecs = target.startTimeSecs;
    }
    if (isStr(target.params) && target.params) {
      playerRequest.params = target.params;
    }
    const poToken = rt.getPoToken?.();
    if (poToken) {
      playerRequest.serviceIntegrityDimensions = poToken;
    }

    const AC = win.AbortController || globalThis.AbortController;
    const abortController = typeof AC === 'function' ? new AC() : null;
    const entry = {
      promise: null,
      bodyPromise: null,
      streamState: null,
      abortController,
      claimed: false,
      urgent,
      startGen,
      releaseSlot: null,
    };
    let released = false;
    const releaseSlot = () => {
      if (released) return;
      released = true;
      rt.actPf = Math.max(0, rt.actPf - 1);
      if (rt.gwF.get(key) === entry) {
        rt.gwF.delete(key);
      }
    };
    entry.releaseSlot = releaseSlot;

    rt.actPf += 1;
    entry.lowPriority = lowPriority;
    const preloadedNextPromise = canUseSplitWatch(win, rt)
      ? rt.claimSpecNext?.(target, abortController?.signal || null)
      : null;
    if (shouldUseSplitWatch(win, rt) || preloadedNextPromise) {
      startSplitWatchPrefetch(
        ctx,
        rt,
        scannerApi,
        target,
        key,
        { context, playerRequest, watchNextRequest },
        { urgent, priority, lowPriority, startGen, abortController, entry, releaseSlot, preloadedNextPromise }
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
          releaseSlot();
          return null;
        }
        if (entry.claimed) {
          releaseSlot();
          return res;
        }
        if (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen) {
          res.body?.cancel?.().catch(() => {});
          releaseSlot();
          return null;
        }
        if (canStreamResponse(win, res)) {
          const reader = res.body.getReader();
          const st = {
            reader,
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
                  await new Promise((resolve) => {
                    st.pullResolve = resolve;
                  });
                  if (st.cancelled) {
                    cancelReader(reader);
                    return;
                  }
                }
                const { value, done } = await reader.read();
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
                const bytes = trimGetWatchBytes(rawBytes, st.isJson, '');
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
              bytes = trimGetWatchBytes(bytes, isJsonResponse(res), '');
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
    comments: prefetchCommentsContinuation,
    getWatch: prefetchGetWatch,
    browse: browsePf.browse,
    search: browsePf.search,
  };
}
