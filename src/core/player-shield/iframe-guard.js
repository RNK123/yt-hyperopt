import { getRequestUrl, isFn, isObj, isStr } from '../dom-helpers.js';
import { isPlayerApiUrl } from './payload.js';

export function installShieldIframeGuard(win, config, hooks = null) {
  const doc = win?.document;
  const patchedIframes = new WeakSet();
  const patchedWindows = new WeakSet();
  const isActive = isFn(hooks?.isActiveForCurrentPage)
    ? hooks.isActiveForCurrentPage
    : () => Boolean(config?.enabled && config?.proactiveAdShield);
  const maybePatchObject = isFn(hooks?.maybePatchObject) ? hooks.maybePatchObject : (obj) => obj;
  const handleParsedResponse = isFn(hooks?.handleParsedResponse) ? hooks.handleParsedResponse : null;
  const patchedObjects = hooks?.patchedObjects || null;
  const patchJsonStringBody = isFn(hooks?.patchJsonStringBody) ? hooks.patchJsonStringBody : (s) => s;
  const patchRequestBody = isFn(hooks?.patchRequestBody) ? hooks.patchRequestBody : (b) => b;
  const handleOutboundFetch = isFn(hooks?.handleOutboundFetch) ? hooks.handleOutboundFetch : null;
  const handleFetchResponse = isFn(hooks?.handleFetchResponse) ? hooks.handleFetchResponse : null;
  const handleXhrSend = isFn(hooks?.handleXhrSend) ? hooks.handleXhrSend : null;
  const onPoTokenCaptured = isFn(hooks?.onPoTokenCaptured) ? hooks.onPoTokenCaptured : null;

  // Use win.frames (true O(1) browsing-context child count, zero DOM walk / zero Gecko nsContentList mutation observer)
  const hasNativeFrames = Boolean(
    win && isObj(win.frames) && 'length' in win.frames
  );

  function patchWindowContext(cw) {
    if (!cw || cw === win || patchedWindows.has(cw)) return false;
    try {
      // 1. cw.fetch: wrap cw's own fetch; fast-path non-player URLs (BotGuard/WebPO/timedtext) untouched
      if (isFn(cw.fetch)) {
        try {
          const fetchDesc = Object.getOwnPropertyDescriptor(cw, 'fetch');
          if (!fetchDesc || fetchDesc.writable || fetchDesc.configurable) {
            const nativeCwFetch = cw.fetch;
            cw.fetch = function hyperShieldCwFetch(input, init) {
              const urlStr = getRequestUrl(input);
              if (!isPlayerApiUrl(urlStr)) {
                return nativeCwFetch.apply(cw, arguments);
              }
              let nextInput = input;
              let nextInit = init;
              if (config.enabled && config.proactiveAdShield && handleOutboundFetch) {
                const patched = handleOutboundFetch(input, init, urlStr);
                if (patched) {
                  nextInput = patched.input;
                  nextInit = patched.init;
                }
              }
              const promise =
                arguments.length <= 1
                  ? nativeCwFetch.call(cw, nextInput)
                  : nativeCwFetch.call(cw, nextInput, nextInit);
              return handleFetchResponse ? handleFetchResponse(urlStr, promise) : promise;
            };
          }
        } catch {
          // Ignore non-writable cw.fetch
        }
      }

      // 2. cw.Request: subclass cw's own Request (preserves instanceof cw.Request)
      if (isFn(cw.Request)) {
        try {
          const reqDesc = Object.getOwnPropertyDescriptor(cw, 'Request');
          if (!reqDesc || reqDesc.writable || reqDesc.configurable) {
            const CwNativeRequest = cw.Request;
            cw.Request = class HyperShieldCwRequest extends CwNativeRequest {
              constructor(input, init) {
                if (arguments.length <= 1) {
                  super(input);
                  return;
                }
                if (init && init.body != null && isActive()) {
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
          // Ignore non-writable cw.Request
        }
      }

      // 3. cw.XMLHttpRequest: wrap cw's own prototype open/send (never overwrite constructor)
      const cwXhrProto = cw.XMLHttpRequest?.prototype;
      if (cwXhrProto && isFn(cwXhrProto.open) && isFn(cwXhrProto.send)) {
        try {
          const openDesc = Object.getOwnPropertyDescriptor(cwXhrProto, 'open');
          const sendDesc = Object.getOwnPropertyDescriptor(cwXhrProto, 'send');
          if ((!openDesc || openDesc.writable) && (!sendDesc || sendDesc.writable)) {
            const nativeCwOpen = cwXhrProto.open;
            const nativeCwSend = cwXhrProto.send;
            const cwXhrUrls = new WeakMap();
            cwXhrProto.open = function hyperShieldCwXhrOpen(method, url) {
              if (url != null) {
                cwXhrUrls.set(this, isStr(url) ? url : String(url));
              } else {
                cwXhrUrls.delete(this);
              }
              return nativeCwOpen.apply(this, arguments);
            };
            cwXhrProto.send = function hyperShieldCwXhrSend(body) {
              const url = cwXhrUrls.get(this);
              if (url && isPlayerApiUrl(url) && body != null && handleXhrSend) {
                const nextBody = handleXhrSend(url, body);
                if (nextBody !== body) {
                  return nativeCwSend.call(this, nextBody);
                }
              }
              return nativeCwSend.apply(this, arguments);
            };
          }
        } catch {
          // Ignore non-writable cw.XMLHttpRequest.prototype methods
        }
      }

      // 4. cw.JSON.stringify & cw.JSON.parse: wrap cw's own methods (preserves cw.Object / cw.Array realm)
      const cwJson = cw.JSON;
      if (cwJson) {
        if (isFn(cwJson.stringify)) {
          try {
            const strDesc = Object.getOwnPropertyDescriptor(cwJson, 'stringify');
            if (!strDesc || strDesc.writable) {
              const nativeCwStringify = cwJson.stringify;
              cwJson.stringify = function hyperShieldCwStringify(value, replacer, space) {
                if (
                  config.enabled &&
                  isObj(value) &&
                  !Array.isArray(value) &&
                  value.context !== undefined &&
                  (value.playbackContext !== undefined || value.playerRequest !== undefined)
                ) {
                  if (onPoTokenCaptured) {
                    const sid =
                      value.serviceIntegrityDimensions ||
                      value.playerRequest?.serviceIntegrityDimensions;
                    if (sid) onPoTokenCaptured(sid);
                  }
                  if (
                    config.proactiveAdShield &&
                    value.context?.client !== undefined &&
                    (!patchedObjects || !patchedObjects.has(value))
                  ) {
                    const patched = maybePatchObject(value);
                    if (patched !== value) {
                      return nativeCwStringify.call(this, patched, replacer, space);
                    }
                  }
                }
                return nativeCwStringify.apply(this, arguments);
              };
            }
          } catch {
            // Ignore non-writable cw.JSON.stringify
          }
        }
        if (isFn(cwJson.parse)) {
          try {
            const parseDesc = Object.getOwnPropertyDescriptor(cwJson, 'parse');
            if (!parseDesc || parseDesc.writable) {
              const nativeCwParse = cwJson.parse;
              cwJson.parse = function hyperShieldCwParse(text, reviver) {
                const res = nativeCwParse.apply(this, arguments);
                if (
                  config.enabled &&
                  config.proactiveAdShield &&
                  handleParsedResponse &&
                  isObj(res) &&
                  (!isStr(text) || text.length >= 20)
                ) {
                  if (Array.isArray(res)) {
                    const len = res.length;
                    if (len > 0) {
                      const lim = len < 8 ? len : 8;
                      for (let i = 0; i < lim; i++) {
                        const item = res[i];
                        if (isObj(item) && item.playerResponse !== undefined) {
                          handleParsedResponse(res);
                          break;
                        }
                      }
                    }
                  } else if (res.playabilityStatus !== undefined || res.playerResponse !== undefined) {
                    handleParsedResponse(res);
                  }
                }
                return res;
              };
            }
          } catch {
            // Ignore non-writable cw.JSON.parse
          }
        }
      }

      // 5. cw.TextEncoder.prototype.encode: wrap cw's own encode (returns same-realm cw.Uint8Array)
      const cwTeProto = cw.TextEncoder?.prototype;
      if (cwTeProto && isFn(cwTeProto.encode)) {
        try {
          const encDesc = Object.getOwnPropertyDescriptor(cwTeProto, 'encode');
          if (!encDesc || encDesc.writable) {
            const nativeCwEncode = cwTeProto.encode;
            cwTeProto.encode = function hyperShieldCwTextEncode(input) {
              if (
                config.enabled &&
                config.proactiveAdShield &&
                isStr(input) &&
                input.length >= 20 &&
                input.length <= 131_072 &&
                input.charCodeAt(0) === 123 &&
                isActive() &&
                (input.includes('"contentPlaybackContext"') || input.includes('"adSignalsInfo"'))
              ) {
                const next = patchJsonStringBody(input, true);
                if (next !== input) {
                  return nativeCwEncode.call(this, next);
                }
              }
              return nativeCwEncode.apply(this, arguments);
            };
          }
        } catch {
          // Ignore non-writable cw.TextEncoder.prototype.encode
        }
      }

      patchedWindows.add(cw);
      return true;
    } catch {
      // Cross-origin or sandboxed iframe
      return false;
    }
  }

  function patchIframeWindow(node) {
    if (!node || node.tagName !== 'IFRAME' || patchedIframes.has(node)) return;
    if (node.src && node.src !== 'about:blank') return;
    try {
      const cw = node.contentWindow;
      if (cw && cw !== win) {
        patchWindowContext(cw);
        patchedIframes.add(node);
      }
    } catch {
      // Cross-origin or sandboxed iframe
    }
  }

  function patchNewFrames() {
    if (hasNativeFrames) {
      const frames = win.frames;
      for (let i = frames.length - 1; i >= 0; i--) {
        try {
          const cw = frames[i];
          if (!cw || cw === win || patchedWindows.has(cw)) continue;
          const href = cw.location?.href;
          if (href && href !== 'about:blank' && href !== 'about:srcdoc') continue;
          patchWindowContext(cw);
        } catch {
          // Cross-origin frame
        }
      }
      return;
    }
    if (doc && isFn(doc.querySelectorAll)) {
      try {
        const list = doc.querySelectorAll('iframe');
        for (let i = list.length - 1; i >= 0; i--) {
          patchIframeWindow(list[i]);
        }
      } catch {
        // Ignore query errors
      }
    }
  }

  function collectFragmentIframes(node, out) {
    if (!isObj(node) || node.nodeType !== 11) return out;
    const first = node.firstElementChild;
    if (first !== undefined) {
      if (!first) return out;
      const last = node.lastElementChild;
      if (first === last && !first.firstElementChild) {
        if (first.tagName === 'IFRAME') {
          if (!out) out = [];
          out.push(first);
        }
        return out;
      }
    }
    if (isFn(node.querySelectorAll)) {
      const list = node.querySelectorAll('iframe');
      if (list.length > 0) {
        if (!out) out = [];
        for (let i = 0; i < list.length; i++) out.push(list[i]);
      }
      return out;
    }
    const kids = node.childNodes || node.children;
    if (!kids) return out;
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i];
      if (k && k.tagName === 'IFRAME') {
        if (!out) out = [];
        out.push(k);
      }
    }
    return out;
  }

  function bindNativeMethod(nativeFn) {
    return typeof Function.prototype.call?.bind === 'function'
      ? Function.prototype.call.bind(nativeFn)
      : function fallbackCall() {
          return nativeFn.apply(arguments[0], Array.prototype.slice.call(arguments, 1));
        };
  }

  function finishPotentialIframeInsert(node, nt, target, rawFn, hasRef, ref) {
    if (nt !== 11 && nt !== 1 && (nt !== undefined || node.tagName !== 'IFRAME')) {
      return hasRef ? rawFn(target, node, ref) : rawFn(target, node);
    }
    if (target && target.isConnected === false) {
      return hasRef ? rawFn(target, node, ref) : rawFn(target, node);
    }
    if (nt === 11 && hasNativeFrames) {
      if (node.firstElementChild === null) {
        return hasRef ? rawFn(target, node, ref) : rawFn(target, node);
      }
      const beforeCount = win.frames.length;
      const res = hasRef ? rawFn(target, node, ref) : rawFn(target, node);
      if (win.frames.length > beforeCount) {
        patchNewFrames();
      }
      return res;
    }
    const pending = nt === 11 ? collectFragmentIframes(node, null) : null;
    const res = hasRef ? rawFn(target, node, ref) : rawFn(target, node);
    if (nt === 11) {
      if (pending) {
        for (let i = 0; i < pending.length; i++) patchIframeWindow(pending[i]);
      }
    } else {
      patchIframeWindow(node);
    }
    return res;
  }

  function wrapSingleNodeInsert(proto, methodName) {
    if (!proto || !isFn(proto[methodName])) return;
    try {
      const desc = Object.getOwnPropertyDescriptor(proto, methodName);
      if (desc && !desc.writable) return;
      const rawFn = bindNativeMethod(proto[methodName]);
      proto[methodName] =
        methodName === 'insertBefore'
          ? function hyperShieldInsertBefore(node, ref) {
              if (!node || typeof node !== 'object') return rawFn(this, node, ref);
              const nt = node.nodeType;
              if (nt === 3 || nt === 8 || (nt === 1 && node.tagName !== 'IFRAME')) {
                return rawFn(this, node, ref);
              }
              return config.enabled && config.proactiveAdShield
                ? finishPotentialIframeInsert(node, nt, this, rawFn, true, ref)
                : rawFn(this, node, ref);
            }
          : function hyperShieldAppendChild(node) {
              if (!node || typeof node !== 'object') return rawFn(this, node);
              const nt = node.nodeType;
              if (nt === 3 || nt === 8 || (nt === 1 && node.tagName !== 'IFRAME')) {
                return rawFn(this, node);
              }
              return config.enabled && config.proactiveAdShield
                ? finishPotentialIframeInsert(node, nt, this, rawFn, false, undefined)
                : rawFn(this, node);
            };
    } catch {
      // Ignore non-writable DOM prototype method
    }
  }

  function wrapMultiNodeInsert(proto, methodName) {
    if (!proto || !isFn(proto[methodName])) return;
    try {
      const desc = Object.getOwnPropertyDescriptor(proto, methodName);
      if (desc && !desc.writable) return;
      const nativeFn = proto[methodName];
      const rawFn = bindNativeMethod(nativeFn);
      proto[methodName] = function hyperShieldMultiInsert() {
        const len = arguments.length;
        if (len === 0) return rawFn(this);
        if (len === 1) {
          const arg = arguments[0];
          if (!arg || typeof arg !== 'object') return rawFn(this, arg);
          const nt = arg.nodeType;
          if (nt === 3 || nt === 8 || (nt === 1 && arg.tagName !== 'IFRAME')) return rawFn(this, arg);
          if (nt !== 11 && nt !== 1 && nt !== undefined) return rawFn(this, arg);
          return config.enabled && config.proactiveAdShield
            ? finishPotentialIframeInsert(arg, nt, this, rawFn, false, undefined)
            : rawFn(this, arg);
        }
        if (hasNativeFrames && config.enabled && config.proactiveAdShield) {
          if (this?.isConnected === false) {
            return nativeFn.apply(this, arguments);
          }
          if (this?.isConnected === true) {
            const beforeCount = win.frames.length;
            const res = nativeFn.apply(this, arguments);
            if (win.frames.length > beforeCount) {
              patchNewFrames();
            }
            return res;
          }
        }
        let pending = null;
        if (config.enabled && config.proactiveAdShield) {
          for (let i = 0; i < len; i++) {
            const arg = arguments[i];
            if (!isObj(arg)) continue;
            const nt = arg.nodeType;
            if (nt === 11) {
              pending = collectFragmentIframes(arg, pending);
            } else if ((nt === 1 || nt === undefined) && arg.tagName === 'IFRAME') {
              if (!pending) pending = [];
              pending.push(arg);
            }
          }
        }
        const res = nativeFn.apply(this, arguments);
        if (pending) {
          for (let i = 0; i < pending.length; i++) patchIframeWindow(pending[i]);
        }
        return res;
      };
    } catch {
      // Ignore non-writable DOM prototype method
    }
  }

  if (win.Node?.prototype) {
    wrapSingleNodeInsert(win.Node.prototype, 'appendChild');
    wrapSingleNodeInsert(win.Node.prototype, 'insertBefore');
  }
  if (win.Element?.prototype) {
    wrapMultiNodeInsert(win.Element.prototype, 'append');
    wrapMultiNodeInsert(win.Element.prototype, 'prepend');
    wrapMultiNodeInsert(win.Element.prototype, 'replaceWith');
  }
}
