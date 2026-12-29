import { isFn } from '../dom-helpers.js';

export const SB_CONFIG_KEYS = new Set(['enabled', 'sponsorBlock', 'sponsorBlockCategories']);
export const SB_CACHE_TTL_MS = 600_000;
export const SB_MAX_IN_FLIGHT = 64;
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
  let sorted = true, prevStart = -Infinity, maxDur = 0;
  for (let i = 0; i < len; i++) {
    const bounds = segments[i] && segments[i].segment;
    if (!Array.isArray(bounds) || !Number.isFinite(bounds[0]) || !Number.isFinite(bounds[1]) || bounds[0] < prevStart) {
      sorted = false;
      break;
    }
    prevStart = bounds[0];
    const dur = bounds[1] - bounds[0];
    if (dur > maxDur) maxDur = dur;
  }
  meta = { len, sorted, maxDur };
  dom2SbSortedMeta.set(segments, meta);
  return meta;
}

export function findActiveSegment(segments, currentTime, skippedSet, extraSkipped = null) {
  if (!Array.isArray(segments) || !Number.isFinite(currentTime)) return null;
  const len = segments.length;
  if (len === 0) return null;
  if (len >= 8) {
    const meta = dom2GetSbSortedMeta(segments);
    if (meta.sorted) {
      let lo = 0, hi = len - 1, right = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (segments[mid].segment[0] <= currentTime) { right = mid; lo = mid + 1; } else { hi = mid - 1; }
      }
      if (right === -1) return null;
      const minStart = currentTime - meta.maxDur;
      let left = right;
      while (left > 0 && segments[left - 1].segment[0] >= minStart) left--;
      for (let i = left; i <= right; i++) {
        const seg = segments[i];
        if (currentTime < seg.segment[1] - 0.15) {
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
  return raw
    .filter(
      (s) =>
        s &&
        Array.isArray(s.segment) &&
        s.segment.length >= 2 &&
        (!s.actionType || s.actionType === 'skip') &&
        Number.isFinite(s.segment[0]) &&
        Number.isFinite(s.segment[1]) &&
        s.segment[1] > s.segment[0] + 0.2
    )
    .sort((a, b) => a.segment[0] - b.segment[0]);
}