export function installShieldIframeGuard(win, config, winTeProto) {
  const doc = win?.document;
  const patchedIframes = new WeakSet();
  const patchedWindows = new WeakSet();
  // Use win.frames (true O(1) browsing-context child count, zero DOM walk / zero Gecko nsContentList mutation observer)
  const hasNativeFrames = Boolean(
    win && win.frames && typeof win.frames === 'object' && 'length' in win.frames
  );

  function patchWindowContext(cw) {
    if (!cw || cw === win || patchedWindows.has(cw)) return false;
    try {
      if (typeof win.fetch === 'function') cw.fetch = win.fetch;
      if (typeof win.XMLHttpRequest === 'function') cw.XMLHttpRequest = win.XMLHttpRequest;
      if (typeof win.Request === 'function') cw.Request = win.Request;
      if (cw.JSON && win.JSON) {
        cw.JSON.stringify = win.JSON.stringify;
        cw.JSON.parse = win.JSON.parse;
      }
      if (typeof win.TextEncoder === 'function') {
        cw.TextEncoder = win.TextEncoder;
      }
      if (cw.TextEncoder?.prototype && winTeProto?.encode) {
        cw.TextEncoder.prototype.encode = winTeProto.encode;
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
    let patchedCount = 0;
    if (hasNativeFrames) {
      const frames = win.frames;
      for (let i = frames.length - 1; i >= 0; i--) {
        try {
          const cw = frames[i];
          if (!cw || cw === win || patchedWindows.has(cw)) continue;
          const href = cw.location?.href;
          if (href && href !== 'about:blank' && href !== 'about:srcdoc') continue;
          if (patchWindowContext(cw)) patchedCount += 1;
        } catch {
          // Cross-origin frame
        }
      }
      if (patchedCount > 0) return;
    }
    if (doc && typeof doc.querySelectorAll === 'function') {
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
    if (!node || typeof node !== 'object' || node.nodeType !== 11) return out;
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
    if (typeof node.querySelectorAll === 'function') {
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
    if (!config.enabled || !config.proactiveAdShield) {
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
    if (!proto || typeof proto[methodName] !== 'function') return;
    try {
      const desc = Object.getOwnPropertyDescriptor(proto, methodName);
      if (desc && !desc.writable) return;
      const rawFn = bindNativeMethod(proto[methodName]);
      const isInsertBefore = methodName === 'insertBefore';
      proto[methodName] = isInsertBefore
        ? function hyperShieldInsertBefore(node, ref) {
            if (!node) return rawFn(this, node, ref);
            const nt = node.nodeType;
            if (nt === 3 || nt === 8) return rawFn(this, node, ref);
            if (nt === 1 && node.tagName !== 'IFRAME') return rawFn(this, node, ref);
            if (nt !== 11 && nt !== 1 && nt !== undefined) return rawFn(this, node, ref);
            return finishPotentialIframeInsert(node, nt, this, rawFn, true, ref);
          }
        : function hyperShieldAppendChild(node) {
            if (!node) return rawFn(this, node);
            const nt = node.nodeType;
            if (nt === 3 || nt === 8) return rawFn(this, node);
            if (nt === 1 && node.tagName !== 'IFRAME') return rawFn(this, node);
            if (nt !== 11 && nt !== 1 && nt !== undefined) return rawFn(this, node);
            return finishPotentialIframeInsert(node, nt, this, rawFn, false, undefined);
          };
    } catch {
      // Ignore non-writable DOM prototype method
    }
  }

  function wrapMultiNodeInsert(proto, methodName) {
    if (!proto || typeof proto[methodName] !== 'function') return;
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
          if (nt === 3 || nt === 8) return rawFn(this, arg);
          if (nt === 1 && arg.tagName !== 'IFRAME') return rawFn(this, arg);
          if (nt !== 11 && nt !== 1 && nt !== undefined) return rawFn(this, arg);
          return finishPotentialIframeInsert(arg, nt, this, rawFn, false, undefined);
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
            if (!arg || typeof arg !== 'object') continue;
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
