import { isFn, isObj, isStr } from '../dom-helpers.js';
import {
  psTryWrapProp,
  psWrapRequestCtor,
  psWrapTextEncode,
} from './payload.js';

export function installShieldRequestHooks(ctx, env) {
  const { win, config } = ctx;
  const { isActiveForCurrentPage, maybePatchObject, handleParsedResponse } = env;

  const recentPatchedJsons = [];
  let recentPatchedJsonPos = 0;
  let recentPatchedU8_0 = null;
  let recentPatchedU8_1 = null;

  function hashJsonPair(str) {
    const len = str.length;
    let h1 = 2166136261 ^ len;
    let h2 = 5381;
    const step = len > 1024 ? (len >>> 8) : 1;
    for (let i = 0; i < len; i += step) {
      const c = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 16777619);
      h2 = ((h2 << 5) + h2) ^ c;
    }
    if (len > 0) {
      const last = str.charCodeAt(len - 1);
      h1 = Math.imul(h1 ^ last, 16777619);
      h2 = ((h2 << 5) + h2) ^ last;
    }
    return { len, h1: h1 >>> 0, h2: h2 >>> 0 };
  }

  function hasRecentPatchedJson(str) {
    if (!isStr(str) || recentPatchedJsons.length === 0) return false;
    const len = str.length;
    let sig = null;
    for (let i = 0; i < recentPatchedJsons.length; i += 1) {
      const entry = recentPatchedJsons[i];
      if (!entry || entry.len !== len) continue;
      if (!sig) sig = hashJsonPair(str);
      if (entry.h1 === sig.h1 && entry.h2 === sig.h2) return true;
    }
    return false;
  }

  function rememberPatchedJson(str) {
    if (!isStr(str)) return str;
    const sig = hashJsonPair(str);
    for (let i = 0; i < recentPatchedJsons.length; i += 1) {
      const entry = recentPatchedJsons[i];
      if (entry && entry.len === sig.len && entry.h1 === sig.h1 && entry.h2 === sig.h2) return str;
    }
    recentPatchedJsons[recentPatchedJsonPos] = sig;
    recentPatchedJsonPos = (recentPatchedJsonPos + 1) % 6;
    return str;
  }

  function rememberPatchedU8(u8) {
    if (!u8) return u8;
    if (u8 !== recentPatchedU8_0) {
      recentPatchedU8_1 = recentPatchedU8_0;
      recentPatchedU8_0 = u8;
    }
    return u8;
  }

  const jsonObj = win.JSON || globalThis.JSON;
  const nativeStringify = jsonObj.stringify;
  const nativeParse = jsonObj.parse;

  const TextEncoderCtor = win.TextEncoder || globalThis.TextEncoder;
  const TextDecoderCtor = win.TextDecoder || globalThis.TextDecoder;
  const winTeProto = win.TextEncoder?.prototype || null;
  const nativeTextEncode = isFn(TextEncoderCtor?.prototype?.encode) ? TextEncoderCtor.prototype.encode : null;
  const nativeWinTextEncode = isFn(winTeProto?.encode) ? winTeProto.encode : null;
  if (!isFn(ctx.nativeTextEncode) && (nativeWinTextEncode || nativeTextEncode)) {
    ctx.nativeTextEncode = nativeWinTextEncode || nativeTextEncode;
  }
  let sharedEncoder = null;
  let sharedDecoder = null;

  function encodeUtf8Native(str) {
    if (!nativeTextEncode || !isFn(TextEncoderCtor)) return null;
    if (!sharedEncoder) sharedEncoder = new TextEncoderCtor();
    return nativeTextEncode.call(sharedEncoder, str);
  }

  function decodeUtf8Native(bytes) {
    if (!isFn(TextDecoderCtor)) return null;
    if (!sharedDecoder) sharedDecoder = new TextDecoderCtor();
    return sharedDecoder.decode(bytes);
  }

  function patchJsonStringBody(rawBody, skipRecentCheck = false) {
    if (!isStr(rawBody)) return rawBody;
    const len = rawBody.length;
    if (len < 48 || rawBody.charCodeAt(0) !== 123 || rawBody.charCodeAt(len - 1) !== 125) return rawBody;
    if (!skipRecentCheck && hasRecentPatchedJson(rawBody)) return rawBody;
    if (!rawBody.includes('"playbackContext"') && !rawBody.includes('"playerRequest"')) return rawBody;
    if (!isActiveForCurrentPage()) return rawBody;
    let parsed;
    try { parsed = nativeParse(rawBody); } catch { return rawBody; }
    const sid = parsed?.serviceIntegrityDimensions || parsed?.playerRequest?.serviceIntegrityDimensions;
    if (sid) ctx.onPoTokenCaptured?.(sid);
    const patched = maybePatchObject(parsed);
    if (patched === parsed) return rawBody;
    try { return rememberPatchedJson(nativeStringify(patched)); } catch { return rawBody; }
  }

  function patchRequestBody(body) {
    if (isStr(body)) return patchJsonStringBody(body);
    if (body && (body instanceof ArrayBuffer || ArrayBuffer.isView(body))) {
      if (body === recentPatchedU8_0 || body === recentPatchedU8_1) return body;
      const u8 =
        body instanceof Uint8Array
          ? body
          : body instanceof ArrayBuffer
            ? new Uint8Array(body)
            : new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
      const matchesU8 = (ref) =>
        ref && u8.buffer === ref.buffer && u8.byteOffset === ref.byteOffset && u8.byteLength === ref.byteLength;
      if (matchesU8(recentPatchedU8_0) || matchesU8(recentPatchedU8_1)) return body;
      const blen = u8.byteLength;
      if (blen < 48 || u8[0] !== 123 || u8[blen - 1] !== 125) return body;
      const text = decodeUtf8Native(u8);
      if (!text) return body;
      const next = patchJsonStringBody(text);
      if (next === text) return body;
      const encoded = encodeUtf8Native(next);
      return encoded ? rememberPatchedU8(encoded) : body;
    }
    return body;
  }

  // Note: win.JSON.stringify is intentionally NOT wrapped (avoids V8 builtin deopt on every YouTube JSON.stringify);
  // outbound /player & /get_watch bodies are patched at fetch/Request/XHR.send & TextEncoder.encode boundaries.

  const trimmedWatchNextObjs = ctx.trimmedWatchNextObjs || (ctx.trimmedWatchNextObjs = new WeakSet());
  const trimmedFeedObjs = ctx.trimmedFeedObjs || (ctx.trimmedFeedObjs = new WeakSet());

  function maybeTrimFeedInPlace(res, contents) {
    if (
      (isObj(contents) &&
        (contents.twoColumnBrowseResultsRenderer !== undefined ||
          contents.singleColumnBrowseResultsRenderer !== undefined ||
          contents.twoColumnSearchResultsRenderer !== undefined ||
          contents.sectionListRenderer !== undefined)) ||
      res.onResponseReceivedActions !== undefined ||
      res.onResponseReceivedCommands !== undefined ||
      res.onResponseReceivedEndpoints !== undefined ||
      res.overlay?.reelPlayerOverlayRenderer !== undefined ||
      (Array.isArray(res.entries) && res.responseContext !== undefined) ||
      isObj(res.reelWatchSequenceResponse)
    ) {
      if (trimmedFeedObjs.has(res)) return;
      trimmedFeedObjs.add(res);
      ctx.onFeedParsed(res);
    }
  }

  function trimWnOnce(wn) {
    const wnContents = wn?.contents;
    if ((!wnContents?.twoColumnWatchNextResults && !wnContents?.singleColumnWatchNextResults) || trimmedWatchNextObjs.has(wn)) {
      return false;
    }
    trimmedWatchNextObjs.add(wn);
    ctx.onWatchNextParsed(wn);
    return true;
  }

  // 1b. JSON.parse wrapper (response cleaning + zero-copy payload/feed/menu trimming)
  psTryWrapProp(jsonObj, 'parse', () => {
    ctx.hasJsonParseHook = true;
    return function hyperShieldParse(text, reviver) {
      if (!config.enabled || (typeof text === 'string' && text.length < 24)) {
        return arguments.length <= 1 ? nativeParse(text) : nativeParse(text, reviver);
      }
      if (typeof text === 'string') {
        const wantShortsMeta = Boolean(config.hideLowViewRecs && ctx.onShortsMetaParsed);
        const wantTrim = Boolean(config.trimWatchPayload || config.hideLowViewRecs);
        const wantMenus = Boolean(config.cleanMenus && ctx.onMenuParsed);
        const commentGuard = ctx.commentGuard;
        const mayMatch =
          text.includes('playabilityStatus') ||
          text.includes('playerResponse') ||
          text.includes('captions') ||
          (commentGuard &&
            (text.includes('watchNextResponse') ||
              text.includes('twoColumnWatchNextResults') ||
              text.includes('singleColumnWatchNextResults') ||
              commentGuard.hasRecentText(text))) ||
          (wantShortsMeta && (text.includes('videoDetails') || text.includes('overlay'))) ||
          (wantTrim &&
            ((ctx.onWatchNextParsed &&
              (text.includes('watchNextResponse') ||
                text.includes('twoColumnWatchNextResults') ||
                text.includes('singleColumnWatchNextResults'))) ||
              (ctx.onFeedParsed &&
                (text.includes('contents') ||
                  text.includes('onResponseReceived') ||
                  text.includes('overlay') ||
                  text.includes('entries') ||
                  text.includes('reelWatchSequenceResponse'))))) ||
          (wantMenus && (text.includes('actions') || text.includes('items')));
        if (!mayMatch) {
          return arguments.length <= 1 ? nativeParse(text) : nativeParse(text, reviver);
        }
      }
      const res = arguments.length <= 1 ? nativeParse(text) : nativeParse(text, reviver);
      if (res === null || typeof res !== 'object') return res;
      if (Array.isArray(res)) {
        const len = res.length;
        if (len === 0) return res;
        const first = res[0];
        if (first === null || typeof first !== 'object') return res;
        const wantPlayer = config.enabled;
        const wantWn = Boolean((config.trimWatchPayload || config.hideLowViewRecs) && ctx.onWatchNextParsed);
        if (!wantPlayer && !wantWn) return res;
        const lim = len < 8 ? len : 8;
        let hasPlayer = false;
        let hasWatchNext = false;
        for (let i = 0; i < lim; i++) {
          const item = res[i];
          if (item !== null && typeof item === 'object') {
            if (wantPlayer && (item.playerResponse !== undefined || item.captions !== undefined)) hasPlayer = true;
            if (wantWn && item.watchNextResponse !== undefined) hasWatchNext = true;
          }
        }
        if (hasPlayer) handleParsedResponse(res);
        if (hasWatchNext || ctx.commentGuard) {
          for (let i = 0; i < lim; i++) {
            const wnItem = res[i]?.watchNextResponse;
            if (!wnItem) continue;
            ctx.commentGuard?.ingestWatchNext?.(wnItem);
            if (hasWatchNext) trimWnOnce(wnItem);
          }
        }
      } else {
        if (res.expiration !== undefined && res.responseContext === undefined && res.playabilityStatus === undefined) {
          return res;
        }
        if (ctx.commentGuard) {
          if (res.watchNextResponse !== undefined) {
            ctx.commentGuard.ingestWatchNext(res.watchNextResponse);
          } else if (
            res.contents !== undefined &&
            res.contents !== null &&
            typeof res.contents === 'object' &&
            (res.contents.twoColumnWatchNextResults !== undefined || res.contents.singleColumnWatchNextResults !== undefined)
          ) {
            ctx.commentGuard.ingestWatchNext(res);
          }
          if (typeof text === 'string') {
            const ownerVid = ctx.commentGuard.consumeRecentTextOwner(text);
            if (ownerVid) ctx.commentGuard.ingestAndStampResponse(res, ownerVid);
          }
        }
        if (config.enabled && (res.playabilityStatus !== undefined || res.playerResponse !== undefined || res.captions !== undefined)) {
          handleParsedResponse(res);
        }
        if (
          config.hideLowViewRecs &&
          ctx.onShortsMetaParsed &&
          (res.videoDetails?.videoId !== undefined ||
            res.playerResponse?.videoDetails?.videoId !== undefined ||
            (res.overlay !== undefined && Array.isArray(res.engagementPanels)))
        ) {
          try { ctx.onShortsMetaParsed(res); } catch {}
        }
        if ((config.trimWatchPayload || config.hideLowViewRecs) && (ctx.onWatchNextParsed || ctx.onFeedParsed)) {
          const contents = res.contents;
          const wnResp = res.watchNextResponse;
          if (
            ctx.onWatchNextParsed &&
            (wnResp !== undefined ||
              (contents !== undefined &&
                contents !== null &&
                typeof contents === 'object' &&
                (contents.twoColumnWatchNextResults !== undefined || contents.singleColumnWatchNextResults !== undefined)))
          ) {
            if (!trimWnOnce(res)) trimWnOnce(wnResp);
          } else if (
            ctx.onFeedParsed &&
            (contents !== undefined ||
              res.onResponseReceivedActions !== undefined ||
              res.onResponseReceivedCommands !== undefined ||
              res.onResponseReceivedEndpoints !== undefined ||
              res.overlay !== undefined ||
              res.entries !== undefined ||
              res.reelWatchSequenceResponse !== undefined)
          ) {
            maybeTrimFeedInPlace(res, contents);
          }
        }
        if (config.cleanMenus && ctx.onMenuParsed) {
          const actions = res.actions;
          const items = res.items;
          if ((actions !== undefined && Array.isArray(actions)) || (items !== undefined && Array.isArray(items))) {
            ctx.onMenuParsed(res);
          }
        }
      }
      return res;
    };
  });

  // 1c. TextEncoder.prototype.encode wrapper (catches binary-encoded /player & /get_watch)
  psWrapTextEncode(winTeProto, config, {
    isActive: isActiveForCurrentPage,
    patchJsonStringBody,
    hasRecentJson: hasRecentPatchedJson,
    onEncoded: rememberPatchedU8,
  });

  // 1d. window.Request subclass (catches new Request('/youtubei/v1/player|get_watch', { body }))
  psWrapRequestCtor(win, isActiveForCurrentPage, patchRequestBody);

  return { patchJsonStringBody, patchRequestBody };
}
