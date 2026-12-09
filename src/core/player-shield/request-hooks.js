import { getRequestUrl, isFn, isObj, isStr } from '../dom-helpers.js';
import { isPlayerApiUrl } from './payload.js';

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
  const nativeTextEncode =
    typeof TextEncoderCtor?.prototype?.encode === 'function'
      ? TextEncoderCtor.prototype.encode
      : null;
  const nativeWinTextEncode = isFn(winTeProto?.encode) ? winTeProto.encode : null;
  if (!isFn(ctx.nativeTextEncode) && (nativeWinTextEncode || nativeTextEncode)) {
    ctx.nativeTextEncode = nativeWinTextEncode || nativeTextEncode;
  }
  let sharedEncoder = null;
  let sharedDecoder = null;

  function encodeUtf8Native(str) {
    if (!nativeTextEncode || typeof TextEncoderCtor !== 'function') return null;
    if (!sharedEncoder) sharedEncoder = new TextEncoderCtor();
    return nativeTextEncode.call(sharedEncoder, str);
  }

  function decodeUtf8Native(bytes) {
    if (typeof TextDecoderCtor !== 'function') return null;
    if (!sharedDecoder) sharedDecoder = new TextDecoderCtor();
    return sharedDecoder.decode(bytes);
  }

  function patchJsonStringBody(rawBody, skipRecentCheck = false) {
    if (!isStr(rawBody) || rawBody.length < 20) return rawBody;
    if (!skipRecentCheck && hasRecentPatchedJson(rawBody)) {
      return rawBody;
    }
    if (!rawBody.includes('"playbackContext"') && !rawBody.includes('"playerRequest"')) {
      return rawBody;
    }
    if (!isActiveForCurrentPage()) return rawBody;
    let parsed;
    try {
      parsed = nativeParse(rawBody);
    } catch {
      return rawBody;
    }
    const patched = maybePatchObject(parsed);
    if (patched === parsed) return rawBody;
    try {
      return rememberPatchedJson(nativeStringify(patched));
    } catch {
      return rawBody;
    }
  }

  function patchRequestBody(body) {
    if (isStr(body)) {
      return patchJsonStringBody(body);
    }
    if (body && (body instanceof ArrayBuffer || ArrayBuffer.isView(body))) {
      if (body === recentPatchedU8_0 || body === recentPatchedU8_1) {
        return body;
      }
      const u8 =
        body instanceof Uint8Array
          ? body
          : body instanceof ArrayBuffer
            ? new Uint8Array(body)
            : new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
      const matchesU8 = (ref) =>
        ref &&
        u8.buffer === ref.buffer &&
        u8.byteOffset === ref.byteOffset &&
        u8.byteLength === ref.byteLength;
      if (matchesU8(recentPatchedU8_0) || matchesU8(recentPatchedU8_1)) {
        return body;
      }
      if (u8.byteLength < 20 || (u8[0] === 0x1f && u8[1] === 0x8b)) {
        return body;
      }
      const text = decodeUtf8Native(u8);
      if (!text) return body;
      const next = patchJsonStringBody(text);
      if (next === text) return body;
      const encoded = encodeUtf8Native(next);
      return encoded ? rememberPatchedU8(encoded) : body;
    }
    return body;
  }

  // 1a. JSON.stringify wrapper (poToken capture + outbound player payload patching)
  try {
    const strDesc = Object.getOwnPropertyDescriptor(jsonObj, 'stringify');
    if (!strDesc || strDesc.writable) {
      jsonObj.stringify = function hyperShieldStringify(value, replacer, space) {
        if (
          typeof value === 'object' &&
          value !== null &&
          !Array.isArray(value) &&
          config.enabled &&
          value.context !== undefined &&
          (value.playbackContext !== undefined || value.playerRequest !== undefined)
        ) {
          if (ctx.onPoTokenCaptured) {
            const sid = value.serviceIntegrityDimensions || value.playerRequest?.serviceIntegrityDimensions;
            if (sid) ctx.onPoTokenCaptured(sid);
          }
          if (
            config.proactiveAdShield &&
            value.context?.client !== undefined &&
            !patchedObjects.has(value)
          ) {
            const patched = maybePatchObject(value);
            if (patched !== value) {
              return rememberPatchedJson(nativeStringify(patched, replacer, space));
            }
          }
        }
        return nativeStringify(value, replacer, space);
      };
    }
  } catch {
    // Non-writable JSON.stringify: fallback hooks in TextEncoder/Request/fetch/XHR still apply
  }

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
    if (
      (!wnContents?.twoColumnWatchNextResults && !wnContents?.singleColumnWatchNextResults) ||
      trimmedWatchNextObjs.has(wn)
    ) {
      return false;
    }
    trimmedWatchNextObjs.add(wn);
    ctx.onWatchNextParsed(wn);
    return true;
  }

  // 1b. JSON.parse wrapper (response cleaning + zero-copy payload/feed/menu trimming)
  try {
    const parseDesc = Object.getOwnPropertyDescriptor(jsonObj, 'parse');
    if (!parseDesc || parseDesc.writable) {
      ctx.hasJsonParseHook = true;
      jsonObj.parse = function hyperShieldParse(text, reviver) {
        const res = nativeParse(text, reviver);
        if (
          res !== null &&
          typeof res === 'object' &&
          (!isStr(text) || text.length >= 20) &&
          config.enabled
        ) {
          if (Array.isArray(res)) {
            const len = res.length;
            if (len > 0) {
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
              if (hasPlayer && config.proactiveAdShield) {
                handleParsedResponse(res);
              }
              if (hasWatchNext && config.trimWatchPayload && ctx.onWatchNextParsed) {
                for (let i = 0; i < lim; i++) trimWnOnce(res[i]?.watchNextResponse);
              }
            }
          } else {
            if (
              config.proactiveAdShield &&
              (res.playabilityStatus !== undefined || res.playerResponse !== undefined)
            ) {
              handleParsedResponse(res);
            }
            if (config.trimWatchPayload) {
              const contents = res.contents;
              if (
                ctx.onWatchNextParsed &&
                (res.watchNextResponse !== undefined ||
                  (isObj(contents) &&
                    (contents.twoColumnWatchNextResults !== undefined ||
                      contents.singleColumnWatchNextResults !== undefined)))
              ) {
                if (!trimWnOnce(res)) trimWnOnce(res.watchNextResponse);
              } else if (ctx.onFeedParsed) {
                maybeTrimFeedInPlace(res, contents);
              }
            }
            if (
              config.cleanMenus &&
              ctx.onMenuParsed &&
              (Array.isArray(res.actions) || Array.isArray(res.items))
            ) {
              ctx.onMenuParsed(res);
            }
          }
        }
        return res;
      };
    }
  } catch {
    // Non-writable JSON.parse: per-response .json() hook still applies
  }

  // 1c. TextEncoder.prototype.encode wrapper (catches binary-encoded /player & /get_watch)
  if (winTeProto && nativeWinTextEncode) {
    try {
      const encDesc = Object.getOwnPropertyDescriptor(winTeProto, 'encode');
      if (!encDesc || encDesc.writable) {
        winTeProto.encode = function hyperShieldTextEncode(input) {
          if (isStr(input)) {
            if (
              config.enabled &&
              config.proactiveAdShield &&
              input.length >= 20 &&
              input.length <= 131_072 &&
              input.charCodeAt(0) === 123
            ) {
              if (hasRecentPatchedJson(input)) {
                return rememberPatchedU8(nativeWinTextEncode.call(this, input));
              }
              if (
                isActiveForCurrentPage() &&
                (input.includes('"contentPlaybackContext"') || input.includes('"adSignalsInfo"'))
              ) {
                const next = patchJsonStringBody(input, true);
                if (next !== input) {
                  return rememberPatchedU8(nativeWinTextEncode.call(this, next));
                }
              }
            }
            return nativeWinTextEncode.call(this, input);
          }
          return nativeWinTextEncode.apply(this, arguments);
        };
      }
    } catch {
      // Ignore non-writable TextEncoder.prototype.encode
    }
  }

  // 1d. window.Request subclass (catches new Request('/youtubei/v1/player|get_watch', { body }))
  if (isFn(win.Request)) {
    try {
      const reqDesc = Object.getOwnPropertyDescriptor(win, 'Request');
      if (!reqDesc || reqDesc.writable || reqDesc.configurable) {
        const NativeRequest = win.Request;
        win.Request = class HyperShieldRequest extends NativeRequest {
          constructor(input, init) {
            if (arguments.length <= 1) {
              super(input);
              return;
            }
            if (init && init.body != null && isActiveForCurrentPage()) {
              const urlStr = getRequestUrl(input);
              if (isPlayerApiUrl(urlStr)) {
                const nextBody = patchRequestBody(init.body);
                if (nextBody !== init.body) {
                  super(input, { ...init, body: nextBody });
                  return;
                }
              }
            }
            super(input, init);
          }
        };
      }
    } catch {
      // Ignore non-writable Request constructor
    }
  }

  return {
    winTeProto,
    patchJsonStringBody,
    patchRequestBody,
  };
}
