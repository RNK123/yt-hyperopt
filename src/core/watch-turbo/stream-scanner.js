import { isFn, isStr } from '../dom-helpers.js';
import { MAX_GET_WATCH_SCAN_BYTES } from './constants.js';
import { extractGooglevideoOrigins } from './extractors.js';
import { cancelReader, hasLinkedCommentParam, toUint8Array } from './body-utils.js';

export function createStreamScanner(ctx, rt) {
  const { win, config } = ctx;

  function isCurrentLocationLinkedComment() {
    const href = win.location?.href;
    if (isStr(href) && href) {
      if (hasLinkedCommentParam(win, href)) return true;
      const search = win.location?.search;
      if (isStr(search) && hasLinkedCommentParam(win, search)) {
        try {
          const hrefSearch = new URL(href, win.location?.origin || 'https://www.youtube.com').search;
          if (!hrefSearch) return true;
        } catch {
          // Ignore malformed href
        }
      }
      return false;
    }
    return hasLinkedCommentParam(win, win.location?.search);
  }

  function isLinkedCommentForTarget(targetVideoId = null) {
    const nav = rt.getPend();
    if (nav && nav.url) {
      if (!targetVideoId || !nav.videoId || nav.videoId === targetVideoId) {
        return nav.hasLc;
      }
    }
    return isCurrentLocationLinkedComment();
  }

  function emitGooglevideoOrigins(origins) {
    if (!origins || !ctx.onPreconnectOrigin) return;
    for (let i = 0; i < origins.length; i++) {
      if (origins[i]) ctx.onPreconnectOrigin(origins[i]);
    }
  }

  function createGetWatchScanner(onOrigin, maxScanBytes = 131_072) {
    const TD = win.TextDecoder || globalThis.TextDecoder;
    let decoder = null;
    if (typeof TD === 'function') {
      try {
        decoder = new TD();
      } catch {
        decoder = null;
      }
    }
    const gvOrigins = new Set();
    let gvTail = '';
    let totalBytes = 0;

    const originsComplete = () => !onOrigin || gvOrigins.size >= 2 || (gvOrigins.size >= 1 && totalBytes > 65_536);
    const isDone = () => !decoder || totalBytes >= maxScanBytes || originsComplete();

    const inspectText = (text) => {
      if (!text || originsComplete()) return;
      const gvBuf = gvTail + text;
      const found = extractGooglevideoOrigins(gvBuf, 2);
      for (let i = 0; i < found.length && gvOrigins.size < 2; i++) {
        if (!gvOrigins.has(found[i])) {
          gvOrigins.add(found[i]);
          onOrigin?.(found[i]);
        }
      }
      gvTail = !originsComplete() ? gvBuf.slice(-96) : '';
    };

    return {
      isDone,
      feed(chunk) {
        if (!chunk || !chunk.byteLength || isDone()) return;
        const u8 = toUint8Array(chunk);
        const remaining = maxScanBytes - totalBytes;
        const slice = u8.byteLength > remaining ? u8.subarray(0, remaining) : u8;
        totalBytes += slice.byteLength;
        try {
          inspectText(decoder.decode(slice, { stream: true }));
        } catch {
          decoder = null;
        }
        if (totalBytes >= maxScanBytes) {
          gvTail = '';
          decoder = null;
        }
      },
      finish() {
        if (decoder && totalBytes < maxScanBytes && !originsComplete()) {
          try {
            inspectText(decoder.decode());
          } catch {
            // Ignore malformed trailing UTF-8
          }
        }
        gvTail = '';
      },
    };
  }

  function tapGetWatchClone(res) {
    if (!res || !isFn(res.clone) || !config.cdnPreconnect || !ctx.onPreconnectOrigin) return;
    const startWatchGen = rt.wGen;
    if (
      res.body &&
      isFn(res.body.getReader) &&
      typeof (win.TextDecoder || globalThis.TextDecoder) !== 'function'
    ) {
      return;
    }
    let cloned;
    try {
      cloned = res.clone();
    } catch {
      return;
    }
    if (cloned?.body && isFn(cloned.body.getReader)) {
      const reader = cloned.body.getReader();
      const scanner = createGetWatchScanner((origin) => {
        if (config.enabled && rt.wGen === startWatchGen) ctx.onPreconnectOrigin?.(origin);
      }, 131_072);
      const shouldStop = () => !config.enabled || rt.wGen !== startWatchGen || scanner.isDone();
      if (shouldStop()) {
        cancelReader(reader);
        return;
      }
      (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (shouldStop()) { cancelReader(reader); return; }
            if (value) scanner.feed(value);
            if (shouldStop()) { cancelReader(reader); return; }
          }
          if (config.enabled && rt.wGen === startWatchGen) scanner.finish();
        } catch {
          // Ignore clone read failures
        }
      })();
      return;
    }
    cloned
      .text()
      .then((text) => {
        if (!config.enabled || rt.wGen !== startWatchGen) return;
        const scanText = text.length > MAX_GET_WATCH_SCAN_BYTES ? text.slice(0, MAX_GET_WATCH_SCAN_BYTES) : text;
        emitGooglevideoOrigins(extractGooglevideoOrigins(scanText, 2));
      })
      .catch(() => {});
  }

  return {
    isLcFor: isLinkedCommentForTarget,
    emitGv: emitGooglevideoOrigins,
    makeScanner: createGetWatchScanner,
    tapClone: tapGetWatchClone,
  };
}
