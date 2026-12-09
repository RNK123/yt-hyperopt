import {
  trimBrowseOrSearchPayload,
  trimGetWatchPayload,
  trimWatchNextPayload,
} from '../payload-trimmer.js';
import { NATIVE_JSON_PARSE, extractCurrentVideoId, getYtcfgValue, isFn, isObj, isStr, setBounded } from '../dom-helpers.js';
import {
  MAX_GET_WATCH_CACHE_BYTES,
  MAX_GET_WATCH_SCAN_BYTES,
  getBrowseCacheKey,
} from './constants.js';
import {
  extractBrowseTarget,
  extractCommentsContinuation,
  extractGooglevideoOrigins,
} from './extractors.js';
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
import { shouldUseSplitWatch, startSplitWatchPrefetch } from './split-watch.js';

export function createWatchTurboPrefetcher(ctx, rt, com) {
  const { win, config, stats } = ctx;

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

  function prefetchWatchNext(target, { eager = false, urgent = false } = {}) {
    if (!config.enabled || !config.warpWatchPrefetch || !target) return;
    if (!rt.canStart(2, urgent)) return;
    if (target.videoId === extractCurrentVideoId(win.location?.href)) return;

    const triggerEagerNext = (rec) => {
      if (!eager || !rec) return;
      if (rec.commentsToken) com.prefetch(rec.commentsToken);
      com.prewarm(rec.bodyText);
    };

    const key = getNextCacheKey(target.videoId, target.playlistId, target.playlistIndex);
    const cached = getFreshCache(rt.nextC, key);
    if (cached) { triggerEagerNext(cached); return; }
    if (rt.nextF.has(key)) {
      if (eager) rt.nextF.get(key).then(triggerEagerNext);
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
        let bodyText = rawText;
        let commentsToken = null;
        if (!ctx.hasJsonParseHook) {
          const trimRes = trimWatchNextPayload(rawText, config);
          bodyText = trimRes.text;
          commentsToken = trimRes.commentsToken || null;
          if (trimRes.trimmedItems > 0) stats.payloadItemsTrimmed += trimRes.trimmedItems;
        }
        if (!commentsToken && config.warpCommentsPrefetch) {
          commentsToken = extractCommentsContinuation(rawText);
        }
        const rec = makeTextRecord(res, bodyText, 90_000, { commentsToken });
        setBounded(rt.nextC, key, rec, 4);
        stats.watchNextPrefetched += 1;
        triggerEagerNext(rec);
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
        emitRecordOrigins(ctx, com, cachedRec);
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
                const trimmed = trimGetWatchBytes(bytes, st.isJson, '', st.commentsToken);
                const rec = makeGetWatchRecord(
                  trimmed.bytes,
                  st.statusText,
                  st.contentType,
                  trimmed.commentsToken,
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
            const trimmed = text ? trimGetWatchBytes(bytes, isJsonResponse(res), text, null) : { bytes, commentsToken: null };
            bytes = trimmed.bytes;
            let commentsToken = trimmed.commentsToken;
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

  function trimGetWatchBytes(bytes, isJson, existingText, existingToken) {
    let commentsToken = existingToken || null;
    if (config.trimWatchPayload && isJson && bytes.byteLength > 0 && bytes.byteLength <= MAX_GET_WATCH_SCAN_BYTES) {
      const decoder = rt.dec();
      const encoder = rt.enc();
      if (decoder && encoder) {
        try {
          const text = existingText || decoder.decode(bytes);
          const trimRes = trimGetWatchPayload(text, config);
          if (trimRes.commentsToken && !commentsToken) commentsToken = trimRes.commentsToken;
          if (trimRes.trimmedItems > 0) {
            bytes = encoder.encode(trimRes.text);
            stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + trimRes.trimmedItems;
          }
        } catch {}
      }
    }
    return { bytes, commentsToken };
  }

  function buildBrowseContext(baseCtx, browseId) {
    const client = baseCtx?.client;
    const cs = client?.clientScreen;
    const rawGraft = client?.mainAppWebInfo?.graftUrl;
    return buildYtiContext(
      baseCtx,
      cs === 'WATCH' || cs === 'SHORTS' || cs === 'CHANNEL',
      'BROWSE',
      browseId === 'FEwhat_to_watch' &&
        isStr(rawGraft) &&
        (rawGraft.startsWith('/watch') || rawGraft.startsWith('/shorts/') || rawGraft.startsWith('/live/')),
      '/'
    );
  }

  function trimBrowseOrSearchAndCount(rawText) {
    const { text, trimmedItems } = trimBrowseOrSearchPayload(rawText, config);
    if (trimmedItems > 0) stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + trimmedItems;
    return text;
  }

  function prefetchBrowse(target, anchorHref = null, { urgent = false, lowPriority = false, ttlMs = null } = {}) {
    if (!config.enabled || !config.warpBrowsePrefetch || !target?.browseId) return;
    if (urgent) rt.abortHover(null, { includeUrgent: true });
    else if (!lowPriority && rt.actPf >= 3) {
      rt.abortHover(null, { includeUrgent: false, lowPriorityOnly: true });
    }
    let pendingAuth = null;
    if (urgent && rt.isAuthStale?.()) {
      if (!rt.nf || !rt.ctx() || win.navigator?.connection?.saveData) return;
      pendingAuth = rt.refreshAuth?.({ force: true }) || null;
      if (!pendingAuth && rt.isAuthExpired?.()) return;
    } else if (!rt.canStart(lowPriority ? 2 : 3, urgent)) {
      return;
    }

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

    const authKey = rt.authKey();
    if (
      key === 'FEwhat_to_watch' &&
      rt.homeRec &&
      rt.homeRec.expiresAt > Date.now() &&
      rt.homeWarmedAuth === authKey
    ) {
      return;
    }
    if (getFreshCache(rt.brC, key)) return;
    if (rt.brF.has(key)) return;

    const startGen = rt.bGen;
    const context = buildBrowseContext(rt.ctx(), target.browseId);
    const bodyObj = target.params
      ? { context, browseId: target.browseId, params: target.params }
      : { context, browseId: target.browseId };
    if (target.browseId === 'FEsubscriptions' && rt.cap.subsSettingsState) {
      bodyObj.subscriptionSettingsState = rt.cap.subsSettingsState;
    }
    const effectiveTtl = ttlMs || (key === 'FEwhat_to_watch' ? 300_000 : 30_000);
    const AC = win.AbortController || globalThis.AbortController;
    const abortController = typeof AC === 'function' ? new AC() : null;
    const entry = { promise: null, claimed: false, abortController };
    rt.actPf += 1;
    const fireBrowse = () => {
      const fetchOpts = {
        method: 'POST',
        credentials: 'include',
        priority: lowPriority ? 'low' : 'high',
        headers: rt.authHdr(),
        body: JSON.stringify(bodyObj),
      };
      if (abortController) fetchOpts.signal = abortController.signal;
      return rt.nf(rt.apiUrl('browse', rt.cap.browseUrl), fetchOpts);
    };
    const fetchPromise = pendingAuth
      ? pendingAuth.then((ok) => {
          if (!config.enabled || !config.warpBrowsePrefetch || rt.bGen !== startGen) return null;
          if (!ok && rt.isAuthExpired?.()) return null;
          return fireBrowse();
        })
      : fireBrowse();
    const p = fetchPromise
      .then(async (res) => {
        if (!res || res.status !== 200) {
          if (res && (res.status === 401 || res.status === 403)) {
            rt.onAuthRejected?.(res.status);
          }
          if (res && (res.status === 429 || res.status === 403)) {
            rt.onPrefetchBackoff?.(res.status);
          }
          return null;
        }
        if (entry.claimed && ctx.hasJsonParseHook) {
          stats.browsePrefetched += 1;
          return { rawRes: res };
        }
        let rec;
        if (ctx.hasJsonParseHook && isFn(res.arrayBuffer)) {
          const buf = await res.arrayBuffer();
          if (!entry.claimed && (!config.enabled || !config.warpBrowsePrefetch || rt.bGen !== startGen)) {
            return null;
          }
          rec = {
            bytes: new Uint8Array(buf),
            status: res.status,
            statusText: res.statusText || 'OK',
            contentType: res.headers?.get?.('Content-Type') || 'application/json',
            expiresAt: Date.now() + effectiveTtl,
          };
        } else {
          const rawText = await res.text();
          if (!entry.claimed && (!config.enabled || !config.warpBrowsePrefetch || rt.bGen !== startGen)) {
            return null;
          }
          const bodyText = ctx.hasJsonParseHook ? rawText : trimBrowseOrSearchAndCount(rawText);
          rec = makeTextRecord(res, bodyText, effectiveTtl);
        }
        if (!entry.claimed) {
          setBounded(rt.brC, key, rec, 3);
          if (key === 'FEwhat_to_watch') {
            rt.homeRec = rec;
            rt.homeWarmedAt = Date.now();
            rt.homeWarmedAuth = authKey;
          }
        }
        stats.browsePrefetched += 1;
        return rec;
      })
      .catch(() => null)
      .finally(() => {
        rt.actPf = Math.max(0, rt.actPf - 1);
        if (rt.brF.get(key) === entry) rt.brF.delete(key);
        rt.onSlotFreed?.();
      });

    entry.promise = p;
    rt.brF.set(key, entry);
  }

  function prefetchSearch(query) {
    const q = isStr(query) ? query.trim() : '';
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
        const bodyText = ctx.hasJsonParseHook ? rawText : trimBrowseOrSearchAndCount(rawText);
        const rec = makeTextRecord(res, bodyText, 8_000);
        setBounded(rt.srC, sKey, rec, 2);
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
    browse: prefetchBrowse,
    search: prefetchSearch,
  };
}
