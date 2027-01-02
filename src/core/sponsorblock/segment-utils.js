import { isFn } from '../dom-helpers.js';

export const SB_CONFIG_KEYS = new Set(['enabled', 'sponsorBlock', 'sponsorBlockCategories']);
export const SB_CACHE_TTL_MS = 600_000;
export const SB_MAX_IN_FLIGHT = 8;
export const SB_NEGATIVE_CACHE_TTL_MS = 45000;

export const CATEGORY_META = {
  sponsor: ['#00d400', 'Sponsor'], selfpromo: ['#ffff00', 'Auto-promo'],
  interaction: ['#cc00ff', 'Rappel abo/like'], intro: ['#00ffff', 'Intro'],
  outro: ['#0202ed', 'Outro'], music_offtopic: ['#ff9900', 'Hors-sujet'],
  preview: ['#008fd6', 'Aperçu'], filler: ['#7300ff', 'Remplissage'],
};

export const TEXT_ENCODER = typeof TextEncoder === 'function' ? new TextEncoder() : null;

export async function computeHashPrefix(videoId, subtle) {
  if (!videoId || !subtle || !isFn(subtle.digest) || !TEXT_ENCODER) return null;
  const arr = new Uint8Array(await subtle.digest('SHA-256', TEXT_ENCODER.encode(String(videoId))));
  let hex = '';
  for (let i = 0; i < 2 && i < arr.length; i++) hex += arr[i].toString(16).padStart(2, '0');
  return hex;
}

export const dom2SbSortedMeta = new WeakMap();

export function dom2GetSbSortedMeta(segments) {
  const len = segments.length;
  let meta = dom2SbSortedMeta.get(segments);
  if (meta && meta.len === len) return meta;
  let sorted = true;
  let prevStart = -Infinity;
  let maxEnd = -Infinity;
  const prefixMaxEnds = new Array(len);
  for (let i = 0; i < len; i++) {
    const bounds = segments[i] && segments[i].segment;
    if (!Array.isArray(bounds) || !Number.isFinite(bounds[0]) || !Number.isFinite(bounds[1])) {
      sorted = false;
      break;
    }
    if (bounds[0] < prevStart) {
      sorted = false;
      break;
    }
    prevStart = bounds[0];
    if (bounds[1] > maxEnd) maxEnd = bounds[1];
    prefixMaxEnds[i] = maxEnd;
  }
  const drawOrder =
    len > 1
      ? segments.slice().sort((a, b) => {
          const da = a && Array.isArray(a.segment) ? a.segment[1] - a.segment[0] : 0;
          const db = b && Array.isArray(b.segment) ? b.segment[1] - b.segment[0] : 0;
          return db - da;
        })
      : segments;
  if (meta) {
    meta.len = len;
    meta.sorted = sorted;
    meta.prefixMaxEnds = sorted ? prefixMaxEnds : null;
    meta.drawOrder = drawOrder;
  } else {
    meta = { len, sorted, prefixMaxEnds: sorted ? prefixMaxEnds : null, drawOrder };
    dom2SbSortedMeta.set(segments, meta);
  }
  return meta;
}

export function findActiveSegment(segments, currentTime, skippedSet, extraSkipped = null) {
  if (!Array.isArray(segments) || !Number.isFinite(currentTime)) return null;
  const len = segments.length;
  if (len === 0) return null;
  if (len >= 8) {
    const meta = dom2GetSbSortedMeta(segments);
    if (meta.sorted && meta.prefixMaxEnds) {
      const threshold = currentTime + 0.15;
      let lo = 0;
      let hi = len;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (meta.prefixMaxEnds[mid] > threshold) hi = mid;
        else lo = mid + 1;
      }
      for (let i = lo; i < len; i++) {
        const seg = segments[i];
        const bounds = seg.segment;
        if (bounds[0] > currentTime) break;
        if (currentTime < bounds[1] - 0.15) {
          const uuid = seg.UUID;
          if (!uuid || ((!skippedSet || !skippedSet.has(uuid)) && (!extraSkipped || !extraSkipped.has(uuid)))) return seg;
        }
      }
      return null;
    }
  }
  for (let i = 0; i < len; i++) {
    const seg = segments[i];
    if (!seg || !Array.isArray(seg.segment)) continue;
    const uuid = seg.UUID;
    if (uuid && ((skippedSet && skippedSet.has(uuid)) || (extraSkipped && extraSkipped.has(uuid)))) continue;
    if (currentTime >= seg.segment[0] && currentTime < seg.segment[1] - 0.15) return seg;
  }
  return null;
}

export function filterValidSegments(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const s = raw[i];
    if (
      s &&
      Array.isArray(s.segment) &&
      s.segment.length >= 2 &&
      (!s.actionType || s.actionType === 'skip') &&
      Number.isFinite(s.segment[0]) &&
      Number.isFinite(s.segment[1]) &&
      s.segment[1] > s.segment[0] + 0.2
    ) {
      out.push(s);
    }
  }
  const len = out.length;
  if (len <= 1) return out;
  if (len <= 24) {
    for (let i = 1; i < len; i++) {
      const cur = out[i];
      const curStart = cur.segment[0];
      let j = i - 1;
      while (j >= 0 && out[j].segment[0] > curStart) {
        out[j + 1] = out[j];
        j -= 1;
      }
      out[j + 1] = cur;
    }
    return out;
  }
  return out.sort((a, b) => a.segment[0] - b.segment[0]);
}

export function sbProbeNextSegmentAndTrigger(segments, prefixMaxEnds, currentTime, skippedSet, extraSkipped) {
  const len = segments.length;
  if (len === 0) return { triggerTime: Infinity, soonestSeg: null, soonestDelta: Infinity };
  const threshold = currentTime + 0.15;
  let lo = 0;
  let hi = len;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (prefixMaxEnds[mid] > threshold) hi = mid;
    else lo = mid + 1;
  }
  let triggerTime = Infinity;
  let soonestSeg = null;
  let soonestDelta = Infinity;
  for (let i = lo; i < len; i++) {
    const seg = segments[i];
    if (!seg || !Array.isArray(seg.segment)) continue;
    const uuid = seg.UUID;
    if (uuid && ((skippedSet && skippedSet.has(uuid)) || (extraSkipped && extraSkipped.has(uuid)))) continue;
    const start = seg.segment[0];
    const end = seg.segment[1];
    if (currentTime < end - 0.15) {
      if (triggerTime === Infinity) triggerTime = start - 3.0;
      const delta = start - currentTime;
      if (delta > 3.0) break;
      if (delta > 0 && delta < soonestDelta) {
        soonestSeg = seg;
        soonestDelta = delta;
      }
    }
  }
  return { triggerTime, soonestSeg, soonestDelta };
}