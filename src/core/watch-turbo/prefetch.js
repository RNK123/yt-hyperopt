import {
  trimBrowseOrSearchPayload,
  trimGetWatchPayload,
  trimWatchNextPayload,
} from '../payload-trimmer.js';
import { extractCurrentVideoId, getYtcfgValue, setBounded } from '../dom-helpers.js';
import {
  MAX_GET_WATCH_CACHE_BYTES,
  MAX_GET_WATCH_SCAN_BYTES,
  getBrowseCacheKey,
} from './constants.js';
import {
  extractBrowseTarget,
  extractCommentsContinuation,
  extractGooglevideoOrigin,
  extractGooglevideoOrigins,
} from './extractors.js';
import {
  canStreamResponse,
  cancelReader,
  concatUint8Chunks,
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
import { shouldUseSplitWatch, startSplitWatchPrefetch } from './split-watch.js';

export function createWatchTurboPrefetcher(ctx, rt, com) {
  const { win, config, stats } = ctx;

  function buildWatchContext(baseCtx, videoId) {
    if (!baseCtx || typeof baseCtx !== 'object') return baseCtx;
    const client = baseCtx.client;
    if (!client || typeof client !== 'object') return baseCtx;
    const rawGraft = client.mainAppWebInfo?.graftUrl;
    const badGraft =
      typeof rawGraft === 'string' &&
      rawGraft.length > 0 &&
      !rawGraft.startsWith('/watch') &&
      !rawGraft.includes('/watch?');
    const cs = client.clientScreen;
    const badScreen = cs === 'SHORTS' || cs === 'CHANNEL' || cs === 'BROWSE' || cs === 'SEARCH';
    const hasStaleClick = Boolean(baseCtx.clickTracking);
    if (!badGraft && !badScreen && !hasStaleClick) return baseCtx;
    const nextClient = badGraft || badScreen ? { ...client } : client;
    if (badScreen) nextClient.clientScreen = 'WATCH';
    if (badGraft) {
      nextClient.mainAppWebInfo = {
        ...client.mainAppWebInfo,
        graftUrl: videoId ? `/watch?v=${videoId}` : '/watch',
      };
    }
    const nextCtx = { ...baseCtx, client: nextClient };
    if (hasStaleClick) delete nextCtx.clickTracking;
    return nextCtx;
  }

  function prefetchWatchNext(target, { eager = false, urgent = false } = {}) {
    if (!config.enabled || !config.warpWatchPrefetch || !target) return;
    if (!rt.canStart(2, urgent)) return;
    if (target.videoId === extractCurrentVideoId(win.location?.href)) return;

    const key = getNextCacheKey(target.videoId, target.playlistId, target.playlistIndex);
    const cached = getFreshCache(rt.nextC, key);
    if (cached) {
      if (eager) {
        if (cached.commentsToken) com.prefetch(cached.commentsToken);
        com.prewarm(cached.bodyText);
      }
      return;
    }

    if (rt.nextF.has(key)) {
      if (eager) {
        rt.nextF.get(key).then((rec) => {
          if (rec) {
            if (rec.commentsToken) com.prefetch(rec.commentsToken);
            com.prewarm(rec.bodyText);
          }
        });
      }
      return;
    }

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
        const { text: bodyText, trimmedItems, commentsToken: trimmedToken } = trimWatchNextPayload(rawText, config);
        const commentsToken = trimmedToken || extractCommentsContinuation(rawText);
        if (trimmedItems > 0) stats.payloadItemsTrimmed += trimmedItems;
        const rec = makeTextRecord(res, bodyText, 90_000, { commentsToken });
        setBounded(rt.nextC, key, rec, 6);
        stats.watchNextPrefetched += 1;
        if (eager) {
          if (commentsToken) com.prefetch(commentsToken);
          com.prewarm(bodyText);
        }
        return rec;
      })
      .catch(() => null)
      .finally(() => {
        rt.actPf = Math.max(0, rt.actPf - 1);
        if (rt.nextF.get(key) === p) rt.nextF.delete(key);
      });

    rt.nextF.set(key, p);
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
    if (!raw || typeof raw !== 'string') return null;
    let langs;
    if (raw === cachedCaptionRaw) {
      if (cachedCaptionExp && cachedCaptionExp <= Date.now()) return null;
      langs = cachedCaptionLangs;
    } else {
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return null;
      }
      let exp = 0;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (parsed.expiration) {
          exp = Number(parsed.expiration) || 0;
          if (exp && exp <= Date.now()) return null;
        }
        if (typeof parsed.data === 'string') {
          try {
            parsed = JSON.parse(parsed.data);
          } catch {
            return null;
          }
        } else {
          parsed = parsed.data;
        }
      }
      if (!Array.isArray(parsed)) return null;
      langs = parsed.filter((x) => typeof x === 'string' && x.length > 0);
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

  function prefetchGetWatch(target, { urgent = false, priority = null, lowPriority = false } = {}) {
    if (!config.enabled || !config.warpWatchPrefetch || !target) return false;
    if (target.videoId === extractCurrentVideoId(win.location?.href)) return false;

    const lookupKeys = getWatchLookupKeys(target);
    const key = lookupKeys[0];
    const cachedHitKey = findMatchingWatchKey(rt.gwC, target, null, true);
    if (cachedHitKey) {
      const cachedRec = rt.gwC.get(cachedHitKey);
      if (urgent) {
        rt.abortHover(lookupKeys, { includeUrgent: true });
        if (Array.isArray(cachedRec?.googlevideoOrigins) && cachedRec.googlevideoOrigins.length > 0) {
          com.emitGv(cachedRec.googlevideoOrigins);
        } else if (cachedRec?.googlevideoOrigin) {
          ctx.onPreconnectOrigin?.(cachedRec.googlevideoOrigin);
        }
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
    if (typeof target.params === 'string' && target.params) {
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
      rt.onSlotFreed?.();
    };
    entry.releaseSlot = releaseSlot;

    rt.actPf += 1;
    entry.lowPriority = lowPriority;
    if (shouldUseSplitWatch(win, rt)) {
      startSplitWatchPrefetch(
        ctx,
        rt,
        com,
        target,
        key,
        { context, playerRequest, watchNextRequest },
        { urgent, priority, lowPriority, startGen, abortController, entry, releaseSlot }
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
    entry.lowPriority = lowPriority;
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
          if (res && (res.status === 429 || res.status === 403)) {
            rt.onPrefetchBackoff?.(res.status);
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
            commentsToken: null,
            commentsTriggered: false,
            claimLinkedComment: false,
            claimComGen: rt.cGen,
            gvOrigins: new Set(),
            shieldPatched,
            statusText: res.statusText || 'OK',
            contentType: res.headers?.get?.('Content-Type') || 'application/json',
            isJson: isJsonResponse(res),
          };
          entry.streamState = st;
          const canTriggerClaimedComments = () =>
            !st.claimLinkedComment &&
            rt.cGen === st.claimComGen &&
            com.canFor(st.videoId);
          const scanner = com.makeScanner(
            (origin) => {
              st.gvOrigins.add(origin);
              if (config.enabled && (entry.claimed || rt.wGen === startGen)) {
                ctx.onPreconnectOrigin?.(origin);
              }
            },
            (token) => {
              st.commentsToken = token;
              if (entry.claimed && !st.commentsTriggered && canTriggerClaimedComments()) {
                if (rt.isVideoLoading?.()) {
                  com.defer(st.videoId, token);
                  st.commentsTriggered = true;
                } else if (com.prefetch(token, { priority: 'low' })) {
                  st.commentsTriggered = true;
                }
              }
            },
            () =>
              Boolean(
                config.enabled &&
                config.warpCommentsPrefetch &&
                (!entry.claimed || canTriggerClaimedComments())
              )
          );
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
                let bytes = concatUint8Chunks(st.chunks, st.totalBytes);
                st.chunks.length = 0;
                let commentsToken = st.commentsToken;
                if (
                  config.trimWatchPayload &&
                  st.isJson &&
                  bytes.byteLength > 0 &&
                  bytes.byteLength <= MAX_GET_WATCH_SCAN_BYTES
                ) {
                  const decoder = rt.dec();
                  const encoder = rt.enc();
                  if (decoder && encoder) {
                    try {
                      const rawText = decoder.decode(bytes);
                      const trimRes = trimGetWatchPayload(rawText, config);
                      if (trimRes.commentsToken && !commentsToken) commentsToken = trimRes.commentsToken;
                      if (trimRes.trimmedItems > 0) {
                        bytes = encoder.encode(trimRes.text);
                        stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + trimRes.trimmedItems;
                      }
                    } catch {
                      // Preserve untrimmed bytes on decode/trim edge cases
                    }
                  }
                }
                const rec = makeGetWatchRecord(
                  bytes,
                  st.statusText,
                  st.contentType,
                  commentsToken,
                  [...st.gvOrigins],
                  shieldPatched
                );
                st.rec = rec;
                storeBoundedGetWatch(rt.gwC, key, rec);
                stats.getWatchPrefetched += 1;
                rt.onGwReady?.(target.videoId, rec);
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
            let text = '';
            const decoder = rt.dec();
            if (decoder) {
              try {
                text = decoder.decode(scanBytes);
              } catch {
                text = '';
              }
            }
            const googlevideoOrigins = extractGooglevideoOrigins(text, 2);
            com.emitGv(googlevideoOrigins);
            let commentsToken = null;
            if (
              config.trimWatchPayload &&
              bytes.byteLength <= MAX_GET_WATCH_SCAN_BYTES &&
              text &&
              isJsonResponse(res)
            ) {
              const trimRes = trimGetWatchPayload(text, config);
              if (trimRes.commentsToken) commentsToken = trimRes.commentsToken;
              if (trimRes.trimmedItems > 0) {
                const encoder = rt.enc();
                if (encoder) {
                  bytes = encoder.encode(trimRes.text);
                  stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + trimRes.trimmedItems;
                }
              }
            }
            if (!commentsToken && config.warpCommentsPrefetch) {
              commentsToken = extractCommentsContinuation(text);
            }
            const rec = makeGetWatchRecord(
              bytes,
              res.statusText || 'OK',
              res.headers?.get?.('Content-Type') || 'application/json',
              commentsToken,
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
              rt.onGwReady?.(target.videoId, rec);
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

  function prefetchShorts(videoId, params = null, { urgent = false } = {}) {
    if (!config.enabled || !config.warpWatchPrefetch || !videoId) return;
    if (urgent) rt.abortHover(null);
    if (!rt.canStart(3, urgent)) return;
    if (videoId === extractCurrentVideoId(win.location?.href)) return;

    const cleanParams = typeof params === 'string' && params ? params : null;
    const cached = getFreshCache(rt.shC, videoId);
    if (cached && cached.params === cleanParams) return;
    const existingFlight = rt.shF.get(videoId);
    if (existingFlight && existingFlight.params === cleanParams) return;

    const url = rt.cap.reelItemWatchUrl || rt.apiUrl('reel/reel_item_watch');
    if (!url) return;
    const context = rt.ctx();
    if (!context) return;

    const headers = rt.authHdr();
    // Adapt to YouTube's observed reel_item_watch disablePlayerResponse flag (defaults to !isMobile)
    const disablePlayerResponse =
      typeof rt.cap.shortsDisablePr === 'boolean' ? rt.cap.shortsDisablePr : !rt.isMob();
    const payload = {
      context,
      playerRequest: { videoId },
      disablePlayerResponse,
    };
    if (cleanParams) payload.params = cleanParams;
    const body = JSON.stringify(payload);
    const startGen = rt.wGen;
    rt.actPf += 1;

    const entry = { promise: null, disablePlayerResponse, params: cleanParams };
    const p = rt.nf
      .call(win, url, {
        method: 'POST',
        headers,
        body,
        credentials: 'include',
        priority: 'high',
      })
      .then((res) => {
        if (!res || res.status !== 200) return null;
        return res.text().then((bodyText) => {
          if (!config.enabled || !config.warpWatchPrefetch || rt.wGen !== startGen) {
            return null;
          }
          const googlevideoOrigin = extractGooglevideoOrigin(bodyText);
          if (googlevideoOrigin) ctx.onPreconnectOrigin?.(googlevideoOrigin);
          const rec = makeTextRecord(res, bodyText, 60_000, {
            googlevideoOrigin,
            disablePlayerResponse,
            params: cleanParams,
          });
          setBounded(rt.shC, videoId, rec, 6);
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
      });

    entry.promise = p;
    rt.shF.set(videoId, entry);
  }

  function prefetchBrowse(target, anchorHref = null, { urgent = false } = {}) {
    if (!config.enabled || !config.warpBrowsePrefetch || !target?.browseId) return;
    if (urgent) rt.abortHover(null);
    if (!rt.canStart(3, urgent)) return;

    const key = getBrowseCacheKey(target.browseId, target.params);
    if (!key) return;

    if (anchorHref && win.location?.href) {
      try {
        const dest = new URL(anchorHref, win.location.origin);
        const cur = new URL(win.location.href);
        if (dest.pathname === cur.pathname && dest.search === cur.search) return;
      } catch {
        // Fall through to browseId check
      }
    }
    if (!target.params) {
      const currentBrowse = extractBrowseTarget(win.location?.href, win.location?.origin);
      if (currentBrowse && currentBrowse.browseId === target.browseId) return;
    }

    if (getFreshCache(rt.brC, key)) return;
    if (rt.brF.has(key)) return;

    const startGen = rt.bGen;
    const context = rt.ctx();
    const bodyObj = target.params
      ? { context, browseId: target.browseId, params: target.params }
      : { context, browseId: target.browseId };
    rt.actPf += 1;
    const p = rt.nf(rt.apiUrl('browse', rt.cap.browseUrl), {
      method: 'POST',
      credentials: 'include',
      priority: 'high',
      headers: rt.authHdr(),
      body: JSON.stringify(bodyObj),
    })
      .then(async (res) => {
        if (!res || res.status !== 200) return null;
        const rawText = await res.text();
        if (!config.enabled || !config.warpBrowsePrefetch || rt.bGen !== startGen) {
          return null;
        }
        const { text: bodyText, trimmedItems } = trimBrowseOrSearchPayload(rawText, config);
        if (trimmedItems > 0) {
          stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + trimmedItems;
        }
        const rec = makeTextRecord(res, bodyText, 30_000);
        setBounded(rt.brC, key, rec, 4);
        stats.browsePrefetched += 1;
        return rec;
      })
      .catch(() => null)
      .finally(() => {
        rt.actPf = Math.max(0, rt.actPf - 1);
        if (rt.brF.get(key) === p) rt.brF.delete(key);
      });

    rt.brF.set(key, p);
  }

  function prefetchSearch(query) {
    const q = typeof query === 'string' ? query.trim() : '';
    if (!q || q.length > 256 || !config.enabled || !config.warpBrowsePrefetch) return;
    if (!rt.canStart(3)) return;
    const authKey = rt.authKey();
    const sKey = `${q}::${authKey}`;
    if (getFreshCache(rt.srC, sKey)) return;
    if (rt.srF.has(sKey)) return;

    const startGen = rt.bGen;
    const context = rt.ctx();
    rt.actPf += 1;
    const entry = { promise: null };
    const p = rt.nf(rt.apiUrl('search', rt.cap.searchUrl), {
      method: 'POST',
      credentials: 'include',
      priority: 'high',
      headers: rt.authHdr(),
      body: JSON.stringify({ context, query: q }),
    })
      .then(async (res) => {
        if (!res || res.status !== 200) return null;
        const rawText = await res.text();
        if (!config.enabled || !config.warpBrowsePrefetch || rt.bGen !== startGen) {
          return null;
        }
        const { text: bodyText, trimmedItems } = trimBrowseOrSearchPayload(rawText, config);
        if (trimmedItems > 0) {
          stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + trimmedItems;
        }
        const rec = makeTextRecord(res, bodyText, 8_000);
        setBounded(rt.srC, sKey, rec, 4);
        stats.browsePrefetched += 1;
        return rec;
      })
      .catch(() => null)
      .finally(() => {
        rt.actPf = Math.max(0, rt.actPf - 1);
        if (rt.srF.get(sKey) === entry) {
          rt.srF.delete(sKey);
        }
      });
    entry.promise = p;
    rt.srF.set(sKey, entry);
  }

  return {
    next: prefetchWatchNext,
    getWatch: prefetchGetWatch,
    shorts: prefetchShorts,
    browse: prefetchBrowse,
    search: prefetchSearch,
  };
}
