import { isFn, isStr } from '../dom-helpers.js';
import { MAX_GET_WATCH_SCAN_BYTES, wtIsAsciiHostByte } from './constants.js';
import { extractGooglevideoOrigins } from './extractors.js';
import { cancelReader, hasLinkedCommentParam, toUint8Array, wtReadWithIdleTimeout } from './body-utils.js';

// ASCII byte codes for '.googlevideo.com' (16 bytes)
const GV_BYTES = [46, 103, 111, 111, 103, 108, 101, 118, 105, 100, 101, 111, 46, 99, 111, 109];
const GV_BYTES_LEN = GV_BYTES.length;
const GV_TAIL_BYTES = 96;

export function bytesIncludesAscii(bytes, needle) {
  if (!bytes || !needle) return false;
  const nLen = needle.length;
  const bLen = bytes.byteLength;
  if (nLen === 0) return true;
  if (bLen < nLen) return false;
  const first = needle[0];
  if (nLen === 1) return bytes.indexOf(first) !== -1;
  const lastOff = nLen - 1;
  const last = needle[lastOff];
  const maxI = bLen - nLen;
  let anchorOff = first === 34 ? 1 : 0;
  for (let k = 0; k < nLen; k++) {
    const c = needle[k];
    if (c >= 65 && c <= 90) {
      anchorOff = k;
      break;
    }
  }
  const anchorByte = needle[anchorOff];
  const maxPos = maxI + anchorOff;
  let pos = bytes.indexOf(anchorByte, anchorOff);
  while (pos !== -1 && pos <= maxPos) {
    const start = pos - anchorOff;
    if (bytes[start] === first && bytes[start + lastOff] === last) {
      let j = 1;
      while (j < lastOff && bytes[start + j] === needle[j]) j += 1;
      if (j >= lastOff) return true;
    }
    pos = bytes.indexOf(anchorByte, pos + 1);
  }
  return false;
}

function netFindByte46(bytes, u32, u32Base, u32End, from, limit) {
  let i = from;
  if (u32 && i < u32End) {
    if (i < u32Base) {
      const headEnd = limit < u32Base ? limit : u32Base;
      for (; i < headEnd; i++) {
        if (bytes[i] === 46) return i;
      }
    }
    if (i < limit && i < u32End) {
      const mis = (i - u32Base) & 3;
      if (mis !== 0) {
        const alignEnd = i + (4 - mis);
        const headEnd = limit < alignEnd ? limit : alignEnd;
        for (; i < headEnd; i++) {
          if (bytes[i] === 46) return i;
        }
      }
      const wStart = (i - u32Base) >> 2;
      const maxByte = limit < u32End ? limit : u32End;
      const wEnd = (maxByte - u32Base) >> 2;
      for (let w = wStart; w < wEnd; w++) {
        const x = (u32[w] ^ 0x2e2e2e2e) >>> 0;
        if ((((x - 0x01010101) & ~x & 0x80808080) >>> 0) !== 0) {
          const base = u32Base + (w << 2);
          if (bytes[base] === 46) return base;
          if (bytes[base + 1] === 46) return base + 1;
          if (bytes[base + 2] === 46) return base + 2;
          return base + 3;
        }
      }
      i = u32Base + (wEnd << 2);
    }
  }
  for (; i < limit; i++) {
    if (bytes[i] === 46) return i;
  }
  return -1;
}

export function extractGooglevideoOriginsFromBytes(bytes, limit = 2) {
  if (!bytes || bytes.byteLength < 24 || limit <= 0) return [];
  const len = bytes.byteLength;
  const out = [];
  let first = null;
  const maxI = len - GV_BYTES_LEN;
  const scanEnd = maxI + 1;
  // Construct one aligned Uint32Array view per call (zero per-match allocation)
  const misalign = (bytes.byteOffset + 8) & 3;
  const u32Base = 8 + (misalign === 0 ? 0 : 4 - misalign);
  const u32Count = scanEnd > u32Base ? (scanEnd - u32Base) >> 2 : 0;
  const u32 = u32Count > 0 ? new Uint32Array(bytes.buffer, bytes.byteOffset + u32Base, u32Count) : null;
  const u32End = u32Base + (u32Count << 2);
  let i = netFindByte46(bytes, u32, u32Base, u32End, 8, scanEnd);
  while (i !== -1 && out.length < limit) {
    // Fast check: '.' followed by 'g'/'G' and trailing 'm'/'M'
    if (
      (bytes[i + 1] | 32) === 103 &&
      (bytes[i + GV_BYTES_LEN - 1] | 32) === 109
    ) {
      let match = true;
      for (let j = 2; j < GV_BYTES_LEN - 1; j++) {
        const expected = GV_BYTES[j];
        const actual = bytes[i + j];
        if (actual !== expected && (expected < 97 || (actual | 32) !== expected)) {
          match = false;
          break;
        }
      }
      if (match) {
        let start = i;
        const minStart = i > 80 ? i - 80 : 0;
        while (start > minStart && wtIsAsciiHostByte(bytes[start - 1])) start -= 1;
        if (i - start >= 3 && (bytes[start] | 32) === 114 && (bytes[start + 1] | 32) === 114) {
          let p = start;
          if (p >= 8 && bytes[p - 1] === 47) {
            p -= 1;
            if (p > 0 && bytes[p - 1] === 92) p -= 1;
            if (p > 0 && bytes[p - 1] === 47) {
              p -= 1;
              if (p > 0 && bytes[p - 1] === 92) p -= 1;
              if (
                p >= 6 &&
                bytes[p - 1] === 58 &&
                (bytes[p - 6] | 32) === 104 &&
                (bytes[p - 5] | 32) === 116 &&
                (bytes[p - 4] | 32) === 116 &&
                (bytes[p - 3] | 32) === 112 &&
                (bytes[p - 2] | 32) === 115
              ) {
                const end = i + GV_BYTES_LEN;
                const host = String.fromCharCode.apply(null, bytes.subarray(start, end)).toLowerCase();
                const origin = `https://${host}`;
                if (first === null) {
                  first = origin;
                  out.push(origin);
                } else if (origin !== first && !out.includes(origin)) {
                  out.push(origin);
                }
              }
            }
          }
        }
        i = netFindByte46(bytes, u32, u32Base, u32End, i + GV_BYTES_LEN, scanEnd);
        continue;
      }
    }
    i = netFindByte46(bytes, u32, u32Base, u32End, i + 1, scanEnd);
  }
  return out;
}

export function extractOriginsFromPlayerObj(playerObj, limit = 2) {
  const sd = playerObj?.streamingData;
  if (!sd || typeof sd !== 'object' || limit <= 0) return [];
  const out = [];
  const tryUrl = (rawUrl) => {
    if (!isStr(rawUrl) || out.length >= limit) return;
    if (!rawUrl.startsWith('https://')) return;
    const slash = rawUrl.indexOf('/', 8);
    if (slash <= 10) return;
    const host = rawUrl.slice(8, slash).toLowerCase();
    if (!host.startsWith('rr') || !host.endsWith('.googlevideo.com')) return;
    const origin = `https://${host}`;
    if (!out.includes(origin)) out.push(origin);
  };
  if (sd.serverAbrStreamingUrl) tryUrl(sd.serverAbrStreamingUrl);
  const adaptive = sd.adaptiveFormats;
  if (Array.isArray(adaptive) && out.length < limit) {
    let sawVideo = false;
    let sawAudio = false;
    for (let i = 0; i < adaptive.length && out.length < limit; i++) {
      const f = adaptive[i];
      if (!f || !isStr(f.url)) continue;
      const mime = isStr(f.mimeType) ? f.mimeType : '';
      if (!sawVideo && mime.startsWith('video/')) {
        sawVideo = true;
        tryUrl(f.url);
      } else if (!sawAudio && mime.startsWith('audio/')) {
        sawAudio = true;
        tryUrl(f.url);
      } else if (!mime) {
        tryUrl(f.url);
      }
      if (sawVideo && sawAudio) break;
    }
    if (out.length === 0) {
      for (let i = 0; i < adaptive.length && out.length < limit; i++) {
        if (adaptive[i]?.url) tryUrl(adaptive[i].url);
      }
    }
  }
  const formats = sd.formats;
  if (Array.isArray(formats) && out.length < limit) {
    for (let i = 0; i < formats.length && out.length < limit; i++) {
      if (formats[i]?.url) tryUrl(formats[i].url);
    }
  }
  return out;
}

export function createStreamScanner(ctx, rt) {
  const { win, config } = ctx;
  const recentGvOrigins = [];
  let lastKnownGvWarmAt = 0;
  let lastGvEmittedAt = 0;
  const getWarmOriginFn = () => ctx.onWarmMediaOrigin || ctx.onPreconnectOrigin || null;

  function rememberGvOrigin(origin) {
    if (!origin || !isStr(origin)) return;
    const idx = recentGvOrigins.indexOf(origin);
    if (idx === 0) return;
    if (idx > 0) recentGvOrigins.splice(idx, 1);
    recentGvOrigins.unshift(origin);
    if (recentGvOrigins.length > 2) recentGvOrigins.length = 2;
  }

  function warmKnownGooglevideoOrigins() {
    const warmOrigin = getWarmOriginFn();
    if (!config.enabled || !config.cdnPreconnect || !warmOrigin) return false;
    if (recentGvOrigins.length === 0) return false;
    const now = Date.now();
    if (now - lastKnownGvWarmAt < 2_000) return false;
    lastKnownGvWarmAt = now;
    lastGvEmittedAt = now;
    for (let i = 0; i < recentGvOrigins.length; i++) {
      warmOrigin(recentGvOrigins[i]);
    }
    return true;
  }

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
    if (!origins) return;
    const warmOrigin = getWarmOriginFn();
    let emitted = false;
    for (let i = 0; i < origins.length; i++) {
      const origin = origins[i];
      if (!origin) continue;
      rememberGvOrigin(origin);
      if (warmOrigin) {
        warmOrigin(origin);
        emitted = true;
      }
    }
    if (emitted) {
      lastGvEmittedAt = Date.now();
    }
  }

  function warmFromInitialPlayerResponse() {
    if (!config.enabled || !config.cdnPreconnect) return false;
    const pr = win.ytInitialPlayerResponse;
    if (!pr || typeof pr !== 'object') return false;
    const origins = extractOriginsFromPlayerObj(pr, 2);
    if (origins.length === 0) return false;
    emitGooglevideoOrigins(origins);
    return true;
  }

  function createGetWatchScanner(onOrigin, maxScanBytes = 131_072) {
    const gvOrigins = new Set();
    const tailBuf = new Uint8Array(GV_TAIL_BYTES);
    let bridgeBuf = null;
    let tailLen = 0;
    let totalBytes = 0;

    const originsComplete = () => !onOrigin || gvOrigins.size >= 2 || (gvOrigins.size >= 1 && totalBytes > 65_536);
    const isDone = () => totalBytes >= maxScanBytes || originsComplete();

    const emitFound = (found) => {
      for (let i = 0; i < found.length && gvOrigins.size < 2; i++) {
        if (!gvOrigins.has(found[i])) {
          gvOrigins.add(found[i]);
          onOrigin?.(found[i]);
        }
      }
    };

    const inspectBytes = (slice) => {
      if (!slice || !slice.byteLength || originsComplete()) return;
      const sliceLen = slice.byteLength;
      let scanSlice = slice;
      if (tailLen > 0) {
        const headLen = sliceLen < GV_TAIL_BYTES ? sliceLen : GV_TAIL_BYTES;
        if (!bridgeBuf) bridgeBuf = new Uint8Array(GV_TAIL_BYTES * 2);
        bridgeBuf.set(tailBuf.subarray(0, tailLen), 0);
        bridgeBuf.set(slice.subarray(0, headLen), tailLen);
        emitFound(extractGooglevideoOriginsFromBytes(bridgeBuf.subarray(0, tailLen + headLen), 2));
        if (sliceLen <= GV_TAIL_BYTES) {
          scanSlice = null;
        }
      }
      if (!originsComplete() && scanSlice && scanSlice.byteLength >= 24) {
        emitFound(extractGooglevideoOriginsFromBytes(scanSlice, 2));
      }
      if (originsComplete() || totalBytes >= maxScanBytes) {
        tailLen = 0;
        return;
      }
      if (sliceLen >= GV_TAIL_BYTES) {
        tailBuf.set(slice.subarray(sliceLen - GV_TAIL_BYTES), 0);
        tailLen = GV_TAIL_BYTES;
      } else {
        const combined = tailLen + sliceLen;
        if (combined <= GV_TAIL_BYTES) {
          tailBuf.set(slice, tailLen);
          tailLen = combined;
        } else {
          const keep = GV_TAIL_BYTES - sliceLen;
          tailBuf.copyWithin(0, tailLen - keep, tailLen);
          tailBuf.set(slice, keep);
          tailLen = GV_TAIL_BYTES;
        }
      }
    };

    return {
      isDone,
      feed(chunk) {
        if (!chunk || !chunk.byteLength || isDone()) return;
        const u8 = toUint8Array(chunk);
        const remaining = maxScanBytes - totalBytes;
        const slice = u8.byteLength > remaining ? u8.subarray(0, remaining) : u8;
        totalBytes += slice.byteLength;
        inspectBytes(slice);
        if (totalBytes >= maxScanBytes) {
          tailLen = 0;
        }
      },
      finish() {
        tailLen = 0;
      },
    };
  }

  function tapGetWatchClone(res, reqSignal = null) {
    const warmOrigin = getWarmOriginFn();
    if (!res || !isFn(res.clone) || !config.cdnPreconnect || !warmOrigin) return;
    const startWatchGen = rt.wGen;
    if (recentGvOrigins.length >= 2 && Date.now() - lastGvEmittedAt < 20_000) {
      return;
    }
    if (reqSignal?.aborted) return;
    let cloned;
    try {
      cloned = res.clone();
    } catch {
      return;
    }
    if (cloned?.body && isFn(cloned.body.getReader)) {
      const reader = cloned.body.getReader();
      const scanner = createGetWatchScanner((origin) => {
        rememberGvOrigin(origin);
        if (config.enabled && rt.wGen === startWatchGen) {
          (getWarmOriginFn())?.(origin);
          lastGvEmittedAt = Date.now();
        }
      }, 131_072);
      const shouldStop = () => !config.enabled || reqSignal?.aborted || rt.wGen !== startWatchGen || scanner.isDone();
      const onAbort = () => {
        try { cancelReader(reader); } catch {}
      };
      if (reqSignal && isFn(reqSignal.addEventListener)) {
        try { reqSignal.addEventListener('abort', onAbort, { once: true }); }
        catch { try { reqSignal.addEventListener('abort', onAbort); } catch {} }
      }
      if (reqSignal?.aborted || shouldStop()) {
        try { reqSignal?.removeEventListener?.('abort', onAbort); } catch {}
        cancelReader(reader);
        return;
      }
      (async () => {
        try {
          while (true) {
            if (shouldStop()) { cancelReader(reader); return; }
            const readResult = await wtReadWithIdleTimeout(win, reader, 2500);
            if (readResult && readResult.timedOut) { cancelReader(reader); return; }
            const rr = readResult || {};
            const { value, done } = rr;
            if (done) break;
            if (shouldStop()) { cancelReader(reader); return; }
            if (value) scanner.feed(value);
            if (shouldStop()) { cancelReader(reader); return; }
          }
          if (!reqSignal?.aborted && config.enabled && rt.wGen === startWatchGen) scanner.finish();
        } catch {
          // Ignore clone read failures
        } finally {
          try { reqSignal?.removeEventListener?.('abort', onAbort); } catch {}
          cancelReader(reader);
        }
      })();
      return;
    }
    if (isFn(cloned.arrayBuffer)) {
      cloned
        .arrayBuffer()
        .then((buf) => {
          if (!config.enabled || rt.wGen !== startWatchGen || !buf || !buf.byteLength) return;
          const scanLen = buf.byteLength > MAX_GET_WATCH_SCAN_BYTES ? MAX_GET_WATCH_SCAN_BYTES : buf.byteLength;
          emitGooglevideoOrigins(extractGooglevideoOriginsFromBytes(new Uint8Array(buf, 0, scanLen), 2));
        })
        .catch(() => {});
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
    warmKnownGv: warmKnownGooglevideoOrigins,
    warmInitialPlayer: warmFromInitialPlayerResponse,
    makeScanner: createGetWatchScanner,
    tapClone: tapGetWatchClone,
  };
}
