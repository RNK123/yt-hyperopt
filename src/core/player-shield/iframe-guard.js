import { getRequestUrl, isFn, isObj, isStr } from '../dom-helpers.js';
import {
  isPlayerApiUrl,
  psTryWrapProp,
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

      // 4. cw.JSON.parse: wrap cw's own parse (preserves cw.Object / cw.Array realm; cw.JSON.stringify left native)
      const cwJson = cw.JSON;
      if (cwJson) {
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

  let origContentWindowGet = null;
  let origContentDocumentGet = null;

  function patchIframeWindow(node, cwOverride = null) {
    if (!node || node.tagName !== 'IFRAME') return cwOverride;
    const src = node.src;
    if (src && src !== 'about:blank') return cwOverride;
    try {
      const cw = cwOverride || (origContentWindowGet ? origContentWindowGet.call(node) : node.contentWindow);
      if (cw && cw !== win && !patchedWindows.has(cw)) {
        const href = cw.location?.href;
        if (!href || href === 'about:blank' || href === 'about:srcdoc') {
          patchWindowContext(cw);
        }
      }
      if (cw && patchedWindows.has(cw)) patchedIframes.add(node);
      return cw;
    } catch {
      return cwOverride;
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

  // Zero-overhead iframe-only interception: hook HTMLIFrameElement.prototype.contentWindow / contentDocument
  // getters so non-iframe DOM insertions (appendChild/insertBefore/append/prepend/replaceWith) pay zero JS cost.
  const iframeProto = win?.HTMLIFrameElement?.prototype;
  if (iframeProto) {
    try {
      const cwDesc = Object.getOwnPropertyDescriptor(iframeProto, 'contentWindow');
      if (cwDesc && isFn(cwDesc.get) && cwDesc.configurable) {
        origContentWindowGet = cwDesc.get;
        Object.defineProperty(iframeProto, 'contentWindow', {
          configurable: true,
          enumerable: cwDesc.enumerable ?? true,
          get: function hyperShieldContentWindow() {
            const cw = origContentWindowGet.call(this);
            if (cw && cw !== win && config.enabled && config.proactiveAdShield && !patchedWindows.has(cw)) {
              patchIframeWindow(this, cw);
            }
            return cw;
          },
        });
      }
    } catch {}

    try {
      const cdDesc = Object.getOwnPropertyDescriptor(iframeProto, 'contentDocument');
      if (cdDesc && isFn(cdDesc.get) && cdDesc.configurable) {
        origContentDocumentGet = cdDesc.get;
        Object.defineProperty(iframeProto, 'contentDocument', {
          configurable: true,
          enumerable: cdDesc.enumerable ?? true,
          get: function hyperShieldContentDocument() {
            const cd = origContentDocumentGet.call(this);
            if (cd && config.enabled && config.proactiveAdShield) {
              const cw = cd.defaultView;
              if (cw && cw !== win && !patchedWindows.has(cw)) {
                patchIframeWindow(this, cw);
              }
            }
            return cd;
          },
        });
      }
    } catch {}
  }

  function watchCreatedIframe(el) {
    if (!el || !config.enabled || !config.proactiveAdShield) return;
    if (isFn(el.addEventListener)) {
      try {
        el.addEventListener(
          'load',
          () => {
            if (config.enabled && config.proactiveAdShield) {
              patchIframeWindow(el);
              if (hasNativeFrames && win.frames.length > 0) patchNewFrames();
            }
          },
          { once: true, passive: true }
        );
      } catch {}
    }
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(() => {
        if (config.enabled && config.proactiveAdShield) {
          const cw = patchIframeWindow(el);
          if (!cw && hasNativeFrames && win.frames.length > 0) patchNewFrames();
        }
      });
    }
  }

  // Fallback only when HTMLIFrameElement.prototype.contentWindow getter is not configurable:
  // O(1) Document.prototype.createElement fast-path for 'iframe'/'IFRAME'.
  const docProto = !origContentWindowGet ? win?.Document?.prototype : null;
  if (docProto) {
    psTryWrapProp(docProto, 'createElement', (nativeCreateElement) =>
      function hyperShieldCreateElement(tagName, options) {
        const el =
          arguments.length <= 1
            ? nativeCreateElement.call(this, tagName)
            : nativeCreateElement.call(this, tagName, options);
        if (
          (tagName === 'iframe' ||
            tagName === 'IFRAME' ||
            (isStr(tagName) && tagName.length === 6 && tagName.toLowerCase() === 'iframe')) &&
          config.enabled &&
          config.proactiveAdShield
        ) {
          watchCreatedIframe(el);
        }
        return el;
      }
    );
  }
}
