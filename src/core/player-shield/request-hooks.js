import { isFn, isObj, isStr } from '../dom-helpers.js';
import {
  psTryWrapProp,
  psWrapRequestCtor,
  psWrapTextEncode,
} from './payload.js';

export function installShieldRequestHooks(ctx, env) {
  const { win, config } = ctx;
  const { isActiveForCurrentPage, maybePatchObject, handleParsedResponse, patchedObjects } = env;

  const recentPatchedJsons = [];
  let recentPatchedJsonPos = 0;
  let recentPatchedU8_0 = null;
  let recentPatchedU8_1 = null;

  function hasRecentPatchedJson(str) {
    const len = str.length;
    for (let i = 0; i < recentPatchedJsons.length; i += 1) {
      const entry = recentPatchedJsons[i];
      if (entry && entry.len === len && entry.str === str) return true;
    }
    return false;
  }

  function rememberPatchedJson(str) {
    if (!isStr(str)) return str;
    if (!hasRecentPatchedJson(str)) {
      recentPatchedJsons[recentPatchedJsonPos] = { len: str.length, str };
      recentPatchedJsonPos = (recentPatchedJsonPos + 1) % 6;
    }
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

  const trimmedWatchNextObjs = new WeakSet();
  const trimmedFeedObjs = ctx.trimmedFeedObjs || (ctx.trimmedFeedObjs = new WeakSet());

  function maybeTrimFeedInPlace(res, contents) {
    if (
      (isObj(contents) &&
        (contents.twoColumnBrowseResultsRenderer !== undefined ||
          contents.singleColumnBrowseResultsRenderer !== undefined ||
          contents.twoColumnSearchResultsRenderer !== undefined)) ||
      res.onResponseReceivedActions !== undefined ||
      res.overlay?.reelPlayerOverlayRenderer !== undefined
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
      const res = arguments.length <= 1 ? nativeParse(text) : nativeParse(text, reviver);
      if (res === null || typeof res !== 'object' || !config.enabled) return res;
      if (typeof text === 'string') {
        const tlen = text.length;
        if (tlen < 24) return res;
        let c0 = text.charCodeAt(0);
        if (c0 !== 123 && c0 !== 91) {
          if (c0 > 32) return res;
          let idx = 1;
          while (idx < tlen && text.charCodeAt(idx) <= 32) idx += 1;
          c0 = idx < tlen ? text.charCodeAt(idx) : 0;
          if (c0 !== 123 && c0 !== 91) return res;
        }
      }
      if (Array.isArray(res)) {
        const len = res.length;
        if (len === 0) return res;
        const first = res[0];
        if (first === null || typeof first !== 'object') return res;
        if (!config.proactiveAdShield && !(config.trimWatchPayload && ctx.onWatchNextParsed)) {
          return res;
        }
        const lim = len < 8 ? len : 8;
        let hasPlayer = false;
        let hasWatchNext = false;
        for (let i = 0; i < lim; i++) {
          const item = res[i];
          if (item !== null && typeof item === 'object') {
            if (item.playerResponse !== undefined) hasPlayer = true;
            if (item.watchNextResponse !== undefined) hasWatchNext = true;
          }
        }
        if (hasPlayer && config.proactiveAdShield) handleParsedResponse(res);
        if (hasWatchNext && config.trimWatchPayload && ctx.onWatchNextParsed) {
          for (let i = 0; i < lim; i++) trimWnOnce(res[i]?.watchNextResponse);
        }
      } else {
        if (res.responseContext === undefined) {
          if (res.expiration !== undefined && res.playabilityStatus === undefined) return res;
          if (
            typeof text === 'string' &&
            reviver === undefined &&
            text.length < 2048 &&
            !text.includes('playabilityStatus') &&
            !text.includes('Response') &&
            !text.includes('"contents"') &&
            !text.includes('"actions"') &&
            !text.includes('"items"') &&
            !text.includes('"overlay"')
          ) {
            return res;
          }
        }
        const ps = res.playabilityStatus;
        const pr = res.playerResponse;
        const contents = res.contents;
        const wnResp = res.watchNextResponse;
        const actions = res.actions;
        const items = res.items;
        const rra = res.onResponseReceivedActions;
        const overlay = res.overlay;
        if (
          ps === undefined &&
          pr === undefined &&
          contents === undefined &&
          wnResp === undefined &&
          actions === undefined &&
          items === undefined &&
          rra === undefined &&
          overlay === undefined
        ) {
          return res;
        }
        if (config.proactiveAdShield && (ps !== undefined || pr !== undefined)) {
          handleParsedResponse(res);
        }
        if (config.trimWatchPayload) {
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
            (contents !== undefined || rra !== undefined || overlay !== undefined)
          ) {
            maybeTrimFeedInPlace(res, contents);
          }
        }
        if (
          config.cleanMenus &&
          ctx.onMenuParsed &&
          ((actions !== undefined && Array.isArray(actions)) ||
            (items !== undefined && Array.isArray(items)))
        ) {
          ctx.onMenuParsed(res);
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
