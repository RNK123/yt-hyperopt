import { getRequestUrl, isFn, isObj, isStr } from '../dom-helpers.js';
import {
  isPlayerApiUrl,
  psTryWrapProp,
  psWrapJsonStringify,
  psWrapRequestCtor,
  psWrapTextEncode,
} from './payload.js';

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
  const hasNativeFrames = Boolean(win && isObj(win.frames) && 'length' in win.frames);

  function patchWindowContext(cw) {
    if (!cw || cw === win || patchedWindows.has(cw)) return false;
    try {
      // 1. cw.fetch: wrap cw's own fetch; fast-path non-player URLs (BotGuard/WebPO/timedtext) untouched
      psTryWrapProp(cw, 'fetch', (nativeCwFetch) =>
        function hyperShieldCwFetch(input, init) {
          const urlStr = getRequestUrl(input);
          if (!isPlayerApiUrl(urlStr)) return nativeCwFetch.apply(cw, arguments);
          let nextInput = input;
          let nextInit = init;
          if (config.enabled && config.proactiveAdShield && handleOutboundFetch) {
            const patched = handleOutboundFetch(input, init, urlStr);
            if (patched) { nextInput = patched.input; nextInit = patched.init; }
          }
          const promise = arguments.length <= 1 ? nativeCwFetch.call(cw, nextInput) : nativeCwFetch.call(cw, nextInput, nextInit);
          return handleFetchResponse ? handleFetchResponse(urlStr, promise) : promise;
        },
        true
      );

      // 2. cw.Request: subclass cw's own Request (preserves instanceof cw.Request)
      psWrapRequestCtor(cw, isActive, patchRequestBody);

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
              if (url != null) cwXhrUrls.set(this, isStr(url) ? url : String(url));
              else cwXhrUrls.delete(this);
              return nativeCwOpen.apply(this, arguments);
            };
            cwXhrProto.send = function hyperShieldCwXhrSend(body) {
              const url = cwXhrUrls.get(this);
              if (url && isPlayerApiUrl(url) && body != null && handleXhrSend) {
                const nextBody = handleXhrSend(url, body);
                if (nextBody !== body) return nativeCwSend.call(this, nextBody);
              }
              return nativeCwSend.apply(this, arguments);
            };
          }
        } catch {}
      }

      // 4. cw.JSON.stringify & cw.JSON.parse: wrap cw's own methods (preserves cw.Object / cw.Array realm)
      const cwJson = cw.JSON;
      if (cwJson) {
        psWrapJsonStringify(cwJson, config, { onPoToken: onPoTokenCaptured, patchedObjects, maybePatchObject });
        psTryWrapProp(cwJson, 'parse', (nativeCwParse) =>
          function hyperShieldCwParse(text, reviver) {
            const res = nativeCwParse.apply(this, arguments);
            if (
              config.enabled &&
              config.proactiveAdShield &&
              handleParsedResponse &&
              isObj(res) &&
              (!isStr(text) || text.length >= 20)
            ) {
              if (Array.isArray(res)) {
                const lim = Math.min(res.length, 8);
                for (let i = 0; i < lim; i++) {
                  if (isObj(res[i]) && res[i].playerResponse !== undefined) {
                    handleParsedResponse(res);
                    break;
                  }
                }
              } else if (res.playabilityStatus !== undefined || res.playerResponse !== undefined) {
                handleParsedResponse(res);
              }
            }
            return res;
          }
        );
      }

      // 5. cw.TextEncoder.prototype.encode: wrap cw's own encode (returns same-realm cw.Uint8Array)
      psWrapTextEncode(cw.TextEncoder?.prototype, config, { isActive, patchJsonStringBody });

      patchedWindows.add(cw);
      return true;
    } catch {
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
    } catch {}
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
        } catch {}
      }
      return;
    }
    if (doc && isFn(doc.querySelectorAll)) {
      try {
        const list = doc.querySelectorAll('iframe');
        for (let i = list.length - 1; i >= 0; i--) patchIframeWindow(list[i]);
      } catch {}
    }
  }

  function collectFragmentIframes(node, out) {
    if (!isObj(node) || node.nodeType !== 11) return out;
    const first = node.firstElementChild;
    if (first !== undefined) {
      if (!first) return out;
      if (first === node.lastElementChild && !first.firstElementChild) {
        if (first.tagName === 'IFRAME') (out || (out = [])).push(first);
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
      if (kids[i]?.tagName === 'IFRAME') (out || (out = [])).push(kids[i]);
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
      const first = node.firstElementChild;
      if (first === null) {
        return hasRef ? rawFn(target, node, ref) : rawFn(target, node);
      }
      if (first !== undefined && first === node.lastElementChild && !first.firstElementChild && first.tagName !== 'IFRAME') {
        return hasRef ? rawFn(target, node, ref) : rawFn(target, node);
      }
      const beforeCount = win.frames.length;
      const res = hasRef ? rawFn(target, node, ref) : rawFn(target, node);
      if (win.frames.length > beforeCount) patchNewFrames();
      return res;
    }
    const pending = nt === 11 ? collectFragmentIframes(node, null) : null;
    const res = hasRef ? rawFn(target, node, ref) : rawFn(target, node);
    if (nt === 11) {
      if (pending) for (let i = 0; i < pending.length; i++) patchIframeWindow(pending[i]);
    } else {
      patchIframeWindow(node);
    }
    return res;
  }

  function wrapSingleNodeInsert(proto, methodName) {
    const hasRef = methodName === 'insertBefore';
    psTryWrapProp(proto, methodName, (nativeFn) => {
      const rawFn = bindNativeMethod(nativeFn);
      if (hasRef) {
        return function hyperShieldInsertBefore(node, ref) {
          if (!node || (node.tagName !== 'IFRAME' && node.nodeType !== 11)) {
            return rawFn(this, node, ref);
          }
          return config.enabled && config.proactiveAdShield
            ? finishPotentialIframeInsert(node, node.nodeType, this, rawFn, true, ref)
            : rawFn(this, node, ref);
        };
      }
      return function hyperShieldAppendChild(node) {
        if (!node || (node.tagName !== 'IFRAME' && node.nodeType !== 11)) {
          return rawFn(this, node);
        }
        return config.enabled && config.proactiveAdShield
          ? finishPotentialIframeInsert(node, node.nodeType, this, rawFn, false, undefined)
          : rawFn(this, node);
      };
    });
  }

  function wrapMultiNodeInsert(proto, methodName) {
    psTryWrapProp(proto, methodName, (nativeFn) => {
      const rawFn = bindNativeMethod(nativeFn);
      return function hyperShieldMultiInsert() {
        const len = arguments.length;
        if (len === 0) return rawFn(this);
        if (len === 1) {
          const arg = arguments[0];
          if (!arg || (arg.tagName !== 'IFRAME' && arg.nodeType !== 11)) return rawFn(this, arg);
          return config.enabled && config.proactiveAdShield
            ? finishPotentialIframeInsert(arg, arg.nodeType, this, rawFn, false, undefined)
            : rawFn(this, arg);
        }
        let hasCandidate = false;
        for (let i = 0; i < len; i++) {
          const arg = arguments[i];
          if (arg && (arg.tagName === 'IFRAME' || arg.nodeType === 11)) {
            hasCandidate = true;
            break;
          }
        }
        if (!hasCandidate || !config.enabled || !config.proactiveAdShield) {
          return nativeFn.apply(this, arguments);
        }
        if (hasNativeFrames) {
          if (this?.isConnected === false) return nativeFn.apply(this, arguments);
          if (this?.isConnected === true) {
            const beforeCount = win.frames.length;
            const res = nativeFn.apply(this, arguments);
            if (win.frames.length > beforeCount) patchNewFrames();
            return res;
          }
        }
        let pending = null;
        for (let i = 0; i < len; i++) {
          const arg = arguments[i];
          if (!arg || typeof arg !== 'object') continue;
          if (arg.nodeType === 11) pending = collectFragmentIframes(arg, pending);
          else if (arg.tagName === 'IFRAME') (pending || (pending = [])).push(arg);
        }
        const res = nativeFn.apply(this, arguments);
        if (pending) for (let i = 0; i < pending.length; i++) patchIframeWindow(pending[i]);
        return res;
      };
    });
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
