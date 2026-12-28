#!/usr/bin/env node
/**
 * Zero-dependency CLI telemetry reader for yt-hyperopt across Firefox, Brave, and Helium.
 * Strictly read-only: copies Firefox SQLite (+WAL) to a temp dir before reading,
 * and parses Chromium LevelDB (.ldb + .log) directly from disk without locking.
 *
 * Usage:
 *   node scripts/read-telemetry.mjs [--browser=all|firefox|brave|helium] [--json] [--raw]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const HOME = os.homedir();
const TELEMETRY_STORE_KEY = 'ytHyperOptTelemetry';
const FIREFOX_ADDON_ID = '{b8c9f4e2-7a31-4d58-9c6b-2e1f8a4d90c3}';
const FALLBACK_CHROMIUM_IDS = ['nbjdoneljfenkflbobcjoicofcfncfbp'];
const MATCH_PATH_SUBSTR = 'yt-hyperopt';

function readVarint(buf, pos) {
  let val = 0;
  let shift = 0;
  while (pos < buf.length) {
    const b = buf[pos++];
    val |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { val: val >>> 0, pos };
    shift += 7;
  }
  throw new Error('Truncated varint');
}

const MAX_SNAPPY_UNCOMPRESSED = 64 * 1024 * 1024;

function uncompressSnappy(buf) {
  const { val: targetLen, pos: start } = readVarint(buf, 0);
  if (targetLen > MAX_SNAPPY_UNCOMPRESSED || (buf.length > 0 && targetLen > Math.max(64 * 1024, buf.length * 1024))) {
    throw new Error('Snappy uncompressed length exceeds safety limit: ' + targetLen);
  }
  const out = Buffer.allocUnsafe(targetLen);
  let pos = start, o = 0;
  while (pos < buf.length) {
    const tag = buf[pos++];
    const type = tag & 0x03;
    if (type === 0) {
      let len = (tag >>> 2) + 1;
      if (len > 60) {
        const extra = len - 60;
        len = 0;
        for (let i = 0; i < extra; i++) len |= buf[pos++] << (8 * i);
        len += 1;
      }
      if (pos + len > buf.length || o + len > targetLen) throw new Error('Snappy literal out of bounds');
      buf.copy(out, o, pos, pos + len);
      pos += len;
      o += len;
    } else {
      const len = type === 1 ? ((tag >>> 2) & 0x07) + 4 : (tag >>> 2) + 1;
      const offset =
        type === 1 ? ((tag & 0xe0) << 3) | buf[pos++]
        : type === 2 ? (pos += 2, buf.readUInt16LE(pos - 2))
        : (pos += 4, buf.readUInt32LE(pos - 4));
      let src = o - offset;
      if (offset <= 0 || src < 0 || o + len > targetLen) throw new Error('Snappy copy out of bounds');
      for (let i = 0; i < len; i++) out[o++] = out[src++];
    }
  }
  return out.subarray(0, o);
}

function decodeStructuredClone(buf) {
  let pos = buf.length >= 8 && buf.readUInt32LE(4) === 0xfff10000 ? 8 : 0;
  const allObjects = [];
  const stack = [];
  const readString = (lo) => {
    const isLatin1 = (lo & 0x80000000) !== 0;
    const len = lo & 0x7fffffff;
    const byteLen = isLatin1 ? len : len * 2;
    const slice = buf.subarray(pos, pos + byteLen);
    pos += (byteLen + 7) & ~7;
    return slice.toString(isLatin1 ? 'latin1' : 'utf16le');
  };
  const pushContainer = (type, target) => (allObjects.push(target), stack.push({ type, target }), target);
  const readValue = () => {
    if (pos + 8 > buf.length) throw new Error('Unexpected EOF in StructuredClone');
    const startPos = pos;
    const lo = buf.readUInt32LE(pos), hi = buf.readUInt32LE(pos + 4);
    pos += 8;
    if (hi < 0xfff00000) return buf.readDoubleLE(startPos);
    switch (hi) {
      case 0xffff0000: return null;
      case 0xffff0001: return undefined;
      case 0xffff0002: return Boolean(lo);
      case 0xffff0003: return lo | 0;
      case 0xffff0004: return readString(lo);
      case 0xffff0005: return (pos += 8, new Date(buf.readDoubleLE(pos - 8)).toISOString());
      case 0xffff0007: return pushContainer('arr', []);
      case 0xffff0008: return pushContainer('obj', {});
      case 0xffff0009: return allObjects[lo] ?? null;
      default: return undefined;
    }
  };

  const root = readValue();
  while (stack.length > 0 && pos + 8 <= buf.length) {
    const top = stack[stack.length - 1];
    if (buf.readUInt32LE(pos + 4) === 0xffff0013) { pos += 8; stack.pop(); continue; }
    const key = readValue(), val = readValue();
    if (top.type === 'arr' && typeof key === 'number') top.target[key] = val;
    else if (key !== undefined) top.target[String(key)] = val;
  }
  return root;
}

function encodeFirefoxIdbStringKey(str) {
  const out = Buffer.alloc(str.length + 1);
  out[0] = 0x30;
  for (let i = 0; i < str.length; i++) out[i + 1] = str.charCodeAt(i) + 1;
  return out;
}

function findFirefoxProfiles() {
  const roots = [
    path.join(HOME, '.config', 'mozilla', 'firefox'),
    path.join(HOME, '.mozilla', 'firefox'),
  ];
  const found = [];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const iniPath = path.join(root, 'profiles.ini');
    const activePaths = new Set();
    if (fs.existsSync(iniPath)) {
      const ini = fs.readFileSync(iniPath, 'utf8');
      for (const m of ini.matchAll(/^Default=(.+)$/gm)) {
        const rel = m[1].trim();
        if (rel && rel !== '1' && rel !== '0') {
          activePaths.add(path.isAbsolute(rel) ? rel : path.join(root, rel));
        }
      }
      for (const section of ini.split(/\r?\n(?=\[)/)) {
        const pathMatch = /^Path=(.+)$/m.exec(section);
        if (!pathMatch) continue;
        const pVal = pathMatch[1].trim();
        if (!pVal) continue;
        const relMatch = /^IsRelative=(\d)$/m.exec(section);
        const isRel = relMatch ? relMatch[1] !== '0' : !path.isAbsolute(pVal);
        activePaths.add(isRel ? path.join(root, pVal) : pVal);
      }
    }
    if (activePaths.size === 0) {
      for (const d of fs.readdirSync(root)) {
        if (/backup|crashrecovery/i.test(d)) continue;
        const full = path.join(root, d);
        if (fs.existsSync(path.join(full, 'prefs.js'))) activePaths.add(full);
      }
    }
    for (const p of activePaths) {
      if (fs.existsSync(path.join(p, 'prefs.js'))) found.push(p);
    }
  }
  return found;
}

function readFirefoxTelemetry(key) {
  const results = [];
  for (const profDir of findFirefoxProfiles()) {
    const prefsTxt = fs.readFileSync(path.join(profDir, 'prefs.js'), 'utf8');
    const m = prefsTxt.match(/user_pref\("extensions\.webextensions\.uuids",\s*"(.+?)"\);/);
    if (!m) continue;
    const uuids = JSON.parse(m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\'));
    const uuid = uuids[FIREFOX_ADDON_ID];
    if (!uuid) continue;

    const storageBase = path.join(profDir, 'storage', 'default');
    if (!fs.existsSync(storageBase)) continue;
    const prefix = `moz-extension+++${uuid}`;
    const extDirs = fs.readdirSync(storageBase).filter((d) => d.startsWith(prefix));
    for (const ed of extDirs) {
      const idbDir = path.join(storageBase, ed, 'idb');
      if (!fs.existsSync(idbDir)) continue;
      const sqliteFiles = fs.readdirSync(idbDir).filter((f) => f.endsWith('.sqlite'));
      for (const sf of sqliteFiles) {
        const src = path.join(idbDir, sf);
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytho-ff-tel-'));
        try {
          for (const suf of ['', '-wal', '-shm']) {
            if (fs.existsSync(src + suf)) fs.copyFileSync(src + suf, path.join(tmpDir, 'db.sqlite' + suf));
          }
          const db = new DatabaseSync(path.join(tmpDir, 'db.sqlite'), { readOnly: false });
          try {
            const keyBuf = encodeFirefoxIdbStringKey(key);
            const row = db.prepare('SELECT data FROM object_data WHERE key = ?').get(keyBuf);
            if (row && row.data) {
              const rawBlob = Buffer.from(row.data);
              let decoded;
              try {
                decoded = decodeStructuredClone(uncompressSnappy(rawBlob));
              } catch {
                decoded = decodeStructuredClone(rawBlob);
              }
              results.push({
                browser: 'firefox',
                profile: path.basename(profDir),
                extId: FIREFOX_ADDON_ID,
                raw: decoded,
              });
            }
          } finally {
            db.close();
          }
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    }
  }
  return results;
}

function upsertEntry(entries, key, seq, deleted, val) {
  const prev = entries.get(key);
  if (!prev || seq >= prev.seq) entries.set(key, { seq, deleted, val });
}

function parseLevelDbLog(buf, entries) {
  const BLOCK_SIZE = 32768;
  let blockStart = 0;
  let frag = [];
  const consumeRecord = (rec) => {
    if (rec.length < 12) return;
    let seq = Number(rec.readBigUInt64LE(0));
    const count = rec.readUInt32LE(8);
    let p = 12;
    for (let i = 0; i < count && p < rec.length; i++) {
      const type = rec[p++];
      const kLen = readVarint(rec, p); p = kLen.pos;
      const key = rec.subarray(p, p + kLen.val).toString('utf8');
      p += kLen.val;
      let val = null;
      if (type === 1) {
        const vLen = readVarint(rec, p); p = vLen.pos;
        val = rec.subarray(p, p + vLen.val).toString('utf8');
        p += vLen.val;
      }
      upsertEntry(entries, key, seq, type === 0, val);
      seq += 1;
    }
  };

  while (blockStart < buf.length) {
    const blockEnd = Math.min(blockStart + BLOCK_SIZE, buf.length);
    let pos = blockStart;
    while (pos + 7 <= blockEnd) {
      const len = buf.readUInt16LE(pos + 4);
      const type = buf[pos + 6];
      if (type === 0 && len === 0) break;
      const dataStart = pos + 7;
      const dataEnd = dataStart + len;
      if (dataEnd > blockEnd) break;
      const chunk = buf.subarray(dataStart, dataEnd);
      pos = dataEnd;
      if (type === 1) {
        frag = [];
        try { consumeRecord(chunk); } catch {}
      } else if (type === 2) {
        frag = [chunk];
      } else if (type === 3) {
        frag.push(chunk);
      } else if (type === 4) {
        frag.push(chunk);
        try { consumeRecord(Buffer.concat(frag)); } catch {}
        frag = [];
      }
    }
    blockStart += BLOCK_SIZE;
  }
}

function parseLevelDbTable(buf, entries) {
  if (buf.length < 48) return;
  const magicLo = buf.readUInt32LE(buf.length - 8);
  const magicHi = buf.readUInt32LE(buf.length - 4);
  if (magicLo !== 0xdb477524 || magicHi !== 0x8b80fb57) return;

  const readBlock = (offset, size) => {
    const compType = buf[offset + size];
    const slice = buf.subarray(offset, offset + size);
    return compType === 1 ? uncompressSnappy(slice) : slice;
  };
  const iterBlock = (block, cb) => {
    if (block.length < 4) return;
    const numRestarts = block.readUInt32LE(block.length - 4);
    const limit = block.length - 4 - numRestarts * 4;
    let p = 0;
    let prevKey = Buffer.alloc(0);
    while (p < limit) {
      const shared = readVarint(block, p); p = shared.pos;
      const nonShared = readVarint(block, p); p = nonShared.pos;
      const valLen = readVarint(block, p); p = valLen.pos;
      const key = Buffer.concat([prevKey.subarray(0, shared.val), block.subarray(p, p + nonShared.val)]);
      p += nonShared.val;
      const val = block.subarray(p, p + valLen.val);
      p += valLen.val;
      prevKey = key;
      cb(key, val);
    }
  };

  let fp = buf.length - 48;
  const miOff = readVarint(buf, fp); fp = miOff.pos;
  const miSz = readVarint(buf, fp); fp = miSz.pos;
  const ixOff = readVarint(buf, fp); fp = ixOff.pos;
  const ixSz = readVarint(buf, fp);
  const indexBlock = readBlock(ixOff.val, ixSz.val);
  iterBlock(indexBlock, (_k, handle) => {
    const hOff = readVarint(handle, 0);
    const hSz = readVarint(handle, hOff.pos);
    const dataBlock = readBlock(hOff.val, hSz.val);
    iterBlock(dataBlock, (ikey, valBuf) => {
      if (ikey.length < 8) return;
      const userKey = ikey.subarray(0, ikey.length - 8).toString('utf8');
      const tag = ikey.readBigUInt64LE(ikey.length - 8);
      const type = Number(tag & 0xffn);
      const seq = Number(tag >> 8n);
      upsertEntry(entries, userKey, seq, type === 0, type === 1 ? valBuf.toString('utf8') : null);
    });
  });
}

function readLevelDbKey(dir, key) {
  if (!fs.existsSync(dir)) return null;
  const entries = new Map();
  const files = fs.readdirSync(dir).sort();
  for (const f of files) {
    if (f.endsWith('.ldb') || f.endsWith('.sst')) {
      try { parseLevelDbTable(fs.readFileSync(path.join(dir, f)), entries); } catch {}
    }
  }
  for (const f of files) {
    if (f.endsWith('.log')) {
      try { parseLevelDbLog(fs.readFileSync(path.join(dir, f)), entries); } catch {}
    }
  }
  const hit = entries.get(key);
  if (!hit || hit.deleted || !hit.val) return null;
  return JSON.parse(hit.val);
}

function discoverChromiumExtIds(profileDir) {
  const ids = new Set(FALLBACK_CHROMIUM_IDS);
  for (const prefName of ['Preferences', 'Secure Preferences']) {
    const p = path.join(profileDir, prefName);
    if (!fs.existsSync(p)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(p, 'utf8'));
      const settings = data?.extensions?.settings || {};
      for (const [eid, info] of Object.entries(settings)) {
        const hay = `${info?.manifest?.name || ''} ${info?.path || ''}`.toLowerCase();
        if (hay.includes(MATCH_PATH_SUBSTR)) ids.add(eid);
      }
    } catch {}
  }
  return [...ids];
}

function readChromiumTelemetry(browserName, userDataDir, key) {
  if (!fs.existsSync(userDataDir)) return [];
  const profiles = fs.readdirSync(userDataDir).filter((d) => d === 'Default' || d.startsWith('Profile '));
  const results = [];
  for (const prof of profiles) {
    const profDir = path.join(userDataDir, prof);
    for (const eid of discoverChromiumExtIds(profDir)) {
      const extDir = path.join(profDir, 'Local Extension Settings', eid);
      if (!fs.existsSync(extDir)) continue;
      const raw = readLevelDbKey(extDir, key);
      if (raw) {
        results.push({ browser: browserName, profile: prof, extId: eid, raw });
      }
    }
  }
  return results;
}

function percentile(arr, p) {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const sorted = [...arr].filter((n) => typeof n === 'number' && Number.isFinite(n)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

function sampleCount(arr) {
  if (!Array.isArray(arr)) return 0;
  let n = 0;
  for (let i = 0; i < arr.length; i += 1) {
    if (typeof arr[i] === 'number' && Number.isFinite(arr[i])) n += 1;
  }
  return n;
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  return `${h}h${String(m % 60).padStart(2, '0')}m`;
}

function summarize(raw, browser = '') {
  const totals = raw?.totals || {};
  const timings = raw?.timings || {};
  const resources = raw?.resources || {};
  const events = Array.isArray(raw?.recentEvents) ? raw.recentEvents : [];
  const rawCaps = raw?.capabilities && typeof raw.capabilities === 'object' ? raw.capabilities : {};
  const isFirefox = (browser || raw?.browser || '').toLowerCase() === 'firefox';
  const supportsLongTask = typeof rawCaps.longTask === 'boolean' ? rawCaps.longTask : !(isFirefox && (totals.longTasks || 0) === 0);
  const supportsMemory = typeof rawCaps.memory === 'boolean' ? rawCaps.memory : !(isFirefox && resources.peakJsHeapMB == null);
  const pct = (hits, pref) => (pref > 0 ? Math.round((hits / pref) * 100) : null);
  const avg = (sum, n) => (n > 0 ? Math.round(sum / n) : null);

  const out = {
    extensionVersion: raw?.extensionVersion || 'unknown',
    updatedAt: raw?.updatedAt ? new Date(raw.updatedAt).toISOString() : null,
    capabilities: { longTask: supportsLongTask, memory: supportsMemory },
  };
  for (const k of [
    'sessions',
    'flushes',
    'longTasks',
    'slowInteractions',
    'rebuffers',
    'spaNavCount',
    'telemetrySilenced',
    'payloadItemsTrimmed',
    'playerShieldRecoveries',
    'hardResetsTriggered',
  ]) {
    out[k] = totals[k] || 0;
  }
  out.latenciesMs = Object.fromEntries([
    ['coldFcpP50', 'coldLoadFcpMs', 50],
    ['coldLcpP50', 'coldLoadLcpMs', 50],
    ['coldLcpP95', 'coldLoadLcpMs', 95],
    ['coldFinishP50', 'coldLoadToFinishMs', 50],
    ['coldLoadP50', 'coldLoadToPlayingMs', 50],
    ['coldLoadP95', 'coldLoadToPlayingMs', 95],
    ['spaFinishP50', 'spaNavToFinishMs', 50],
    ['spaFinishP95', 'spaNavToFinishMs', 95],
    ['watchPlayP50', 'spaNavToWatchPlayingMs', 50],
    ['shortsPlayP50', 'spaNavToShortsPlayingMs', 50],
    ['shortsCommentOpenP50', 'shortsCommentOpenMs', 50],
    ['fsEnterP50', 'fullscreenEnterMs', 50],
    ['fsEnterP95', 'fullscreenEnterMs', 95],
    ['fsExitP50', 'fullscreenExitMs', 50],
    ['fsExitP95', 'fullscreenExitMs', 95],
    ['seekP50', 'seekMs', 50],
    ['seekP95', 'seekMs', 95],
    ['rebufferP50', 'rebufferMs', 50],
    ['interactionP50', 'interactionMs', 50],
    ['interactionP95', 'interactionMs', 95],
  ].map(([k, src, p]) => [k, percentile(timings[src], p)]));
  out.sampleCounts = Object.fromEntries([
    ['coldFcp', 'coldLoadFcpMs'],
    ['coldLcp', 'coldLoadLcpMs'],
    ['coldFinish', 'coldLoadToFinishMs'],
    ['coldLoad', 'coldLoadToPlayingMs'],
    ['spaFinish', 'spaNavToFinishMs'],
    ['watchPlay', 'spaNavToWatchPlayingMs'],
    ['shortsPlay', 'spaNavToShortsPlayingMs'],
    ['shortsCommentOpen', 'shortsCommentOpenMs'],
    ['fsEnter', 'fullscreenEnterMs'],
    ['fsExit', 'fullscreenExitMs'],
    ['seek', 'seekMs'],
    ['rebuffer', 'rebufferMs'],
    ['interaction', 'interactionMs'],
  ].map(([k, src]) => [k, sampleCount(timings[src])]));
  out.prefetchHitPct = {};
  for (const [k, h, p] of [
    ['getWatch', 'getWatchHits', 'getWatchPrefetched'],
    ['watchNext', 'watchNextHits', 'watchNextPrefetched'],
    ['browse', 'browseHits', 'browsePrefetched'],
  ]) {
    out.prefetchHitPct[k] = pct(totals[h] || 0, totals[p] || 0);
  }
  out.watchBreakdown = {
    cacheHits: totals.getWatchCacheHits || 0,
    splitFastPaths: totals.getWatchSplitFastPaths || 0,
    misses: totals.getWatchMisses || 0,
  };
  const totalFrames = totals.totalVideoFrames || 0;
  const droppedFrames = totals.droppedVideoFrames || 0;
  out.playback = {
    rebuffers: totals.rebuffers || 0,
    rebufferP50Ms: out.latenciesMs.rebufferP50,
    totalVideoFrames: totalFrames,
    droppedVideoFrames: droppedFrames,
    droppedPct: totalFrames > 0 ? +((droppedFrames / totalFrames) * 100).toFixed(2) : null,
  };
  out.interactivity = {
    slowInteractions: totals.slowInteractions || 0,
    maxInteractionMs: resources.maxInteractionMs ?? 0,
    longTasks: totals.longTasks || 0,
    maxLongTaskMs: resources.maxLongTaskMs ?? 0,
  };
  out.savings = {
    sponsorsSkipped: totals.sponsorsSkipped || 0,
    sponsorSecondsSaved: totals.sponsorSecondsSaved || 0,
    imagesOffloaded: totals.imagesOffloaded || 0,
    imagesRestored: totals.imagesRestored || 0,
    mseTrimsPerformed: totals.mseTrimsPerformed || 0,
    mseSecondsFreed: totals.mseSecondsFreed || 0,
    backgroundTimersThrottled: totals.backgroundTimersThrottled || 0,
    dampenedResizeLoops: totals.dampenedResizeLoops || 0,
    telemetrySilenced: totals.telemetrySilenced || 0,
    payloadItemsTrimmed: totals.payloadItemsTrimmed || 0,
    titlesRestored: totals.titlesRestored || 0,
    ytcfgFlagsPatched: totals.ytcfgFlagsPatched || 0,
    ripplesNeutralized: totals.ripplesNeutralized || 0,
    preconnectsInjected: totals.preconnectsInjected || 0,
    liveChatPruned: totals.liveChatPruned || 0,
    previewPlayersCleaned: totals.previewPlayersCleaned || 0,
    schedulerJobsPromoted: totals.schedulerJobsPromoted || 0,
    playerShieldPatched: totals.playerShieldPatched || 0,
    playerShieldToastsHidden: totals.playerShieldToastsHidden || 0,
  };
  out.resources = {
    peakJsHeapMB: resources.peakJsHeapMB ?? null,
    peakDomNodes: resources.peakDomNodes ?? 0,
    maxLongTaskMs: resources.maxLongTaskMs ?? 0,
    maxInteractionMs: resources.maxInteractionMs ?? 0,
  };
  const rawDaily = raw?.daily && typeof raw.daily === 'object' ? raw.daily : {};
  out.daily = Object.keys(rawDaily)
    .sort()
    .map((day) => {
      const d = rawDaily[day] || {};
      return {
        day,
        sessions: d.sessions || 0,
        spaNavs: d.spaNavs || 0,
        boostHits: d.boostHits || 0,
        sponsorsSkipped: d.sponsorsSkipped || 0,
        recoveries: d.recoveries || 0,
        hardResets: d.hardResets || 0,
        peakDomNodes: d.peakDomNodes || 0,
        longTasks: d.longTasks || 0,
        slowInteractions: d.slowInteractions || 0,
        rebuffers: d.rebuffers || 0,
        coldPlayAvgMs: avg(d.coldPlaySum || 0, d.coldPlayN || 0),
        spaFinAvgMs: avg(d.spaFinSum || 0, d.spaFinN || 0),
        fsEnterAvgMs: avg(d.fsEnterSum || 0, d.fsEnterN || 0),
        interAvgMs: avg(d.interSum || 0, d.interN || 0),
      };
    });
  const rawByVer = raw?.byVersion && typeof raw.byVersion === 'object' ? raw.byVersion : {};
  out.byVersion = Object.entries(rawByVer)
    .sort((a, b) => (a[1]?.lastSeen || 0) - (b[1]?.lastSeen || 0))
    .map(([ver, v]) => {
      const vt = v?.timings || {};
      const tf = v?.totalVideoFrames || 0;
      const df = v?.droppedVideoFrames || 0;
      return {
        version: ver,
        sessions: v?.sessions || 0,
        spaNavs: v?.spaNavs || 0,
        longTasks: v?.longTasks || 0,
        slowInteractions: v?.slowInteractions || 0,
        rebuffers: v?.rebuffers || 0,
        hardResets: v?.hardResets || 0,
        recoveries: v?.recoveries || 0,
        peakDomNodes: v?.peakDomNodes || 0,
        peakJsHeapMB: v?.peakJsHeapMB ?? null,
        droppedPct: tf > 0 ? +((df / tf) * 100).toFixed(2) : null,
        prefetchHitPct: {
          getWatch: pct(v?.getWatchHits || 0, v?.getWatchPrefetched || 0),
          watchNext: pct(v?.watchNextHits || 0, v?.watchNextPrefetched || 0),
          browse: pct(v?.browseHits || 0, v?.browsePrefetched || 0),
        },
        coldLcpP50: percentile(vt.coldLoadLcpMs, 50),
        coldLoadP50: percentile(vt.coldLoadToPlayingMs, 50),
        spaFinishP50: percentile(vt.spaNavToFinishMs, 50),
        fsEnterP50: percentile(vt.fullscreenEnterMs, 50),
        seekP50: percentile(vt.seekMs, 50),
        interactionP95: percentile(vt.interactionMs, 95),
      };
    });
  out.recentEvents = events;
  out.errorEvents = events.filter((e) => e?.mod === 'background' || e?.mod === 'runtime' || /error|reject/i.test(e?.code || ''));

  const activeVer =
    raw?.extensionVersion && raw?.byVersion && Object.prototype.hasOwnProperty.call(raw.byVersion, raw.extensionVersion)
      ? raw.byVersion[raw.extensionVersion]
      : null;
  const alertScope = activeVer ? 'currentVersion' : 'lifetime';
  const alertSource = activeVer || totals;
  const alerts = [];
  if (out.errorEvents.length > 0) alerts.push(`${out.errorEvents.length} runtime/background error(s)`);
  const recent24hCutoff = Date.now() - 86_400_000;
  const recentHardResets = events.filter((e) => e?.mod === 'spa-heap-guard' && e?.code === 'hard_reset' && Number(e?.ts) >= recent24hCutoff).length;
  const alertHardResets = activeVer ? activeVer.hardResets || 0 : out.hardResetsTriggered;
  if (recentHardResets >= 3) alerts.push(`${recentHardResets} hard_reset events in last 24h`);
  else if (alertHardResets >= 5) alerts.push(`${alertHardResets} hard_resets (${alertScope})`);
  const recentRecoveries = events.filter((e) => e?.mod === 'player-shield' && e?.code === 'recovery' && Number(e?.ts) >= recent24hCutoff).length;
  if (recentRecoveries >= 2) alerts.push(`${recentRecoveries} player-shield recoveries in last 24h`);
  for (const [label, hitKey, prefKey] of [
    ['getWatch', 'getWatchHits', 'getWatchPrefetched'],
    ['watchNext', 'watchNextHits', 'watchNextPrefetched'],
    ['browse', 'browseHits', 'browsePrefetched'],
  ]) {
    const p = alertSource[prefKey] || 0;
    const hVal = pct(alertSource[hitKey] || 0, p);
    if (p >= 20 && hVal !== null && hVal < 25) {
      alerts.push(`low ${label} prefetch hit rate (${hVal}%, n=${p})`);
    }
  }
  const alertInpP95 = activeVer
    ? percentile(activeVer.timings?.interactionMs, 95)
    : out.latenciesMs.interactionP95;
  if (alertInpP95 != null && alertInpP95 >= 200) {
    alerts.push(`high INP p95 (${alertInpP95}ms)`);
  }
  out.alertScope = alertScope;
  out.alerts = alerts;
  return out;
}

function formatVersionDiff(prev, curr) {
  if (!prev || !curr) return null;
  const parts = [];
  const addPct = (label, a, b, lowerIsBetter = true) => {
    if (a == null || b == null || a <= 0) return;
    const diff = Math.round(((b - a) / a) * 100);
    if (diff === 0) return;
    const sign = diff > 0 ? '+' : '';
    const marker = (lowerIsBetter ? diff < 0 : diff > 0) ? 'better' : 'worse';
    parts.push(`${label} ${a}->${b} (${sign}${diff}% ${marker})`);
  };
  addPct('LCP', prev.coldLcpP50, curr.coldLcpP50, true);
  addPct('cold', prev.coldLoadP50, curr.coldLoadP50, true);
  addPct('spaFin', prev.spaFinishP50, curr.spaFinishP50, true);
  addPct('fs', prev.fsEnterP50, curr.fsEnterP50, true);
  addPct('seek', prev.seekP50, curr.seekP50, true);
  addPct('INPp95', prev.interactionP95, curr.interactionP95, true);
  addPct('peakDOM', prev.peakDomNodes > 0 ? prev.peakDomNodes : null, curr.peakDomNodes > 0 ? curr.peakDomNodes : null, true);
  return parts.length > 0 ? `  Version diff (v${prev.version} -> v${curr.version}): ${parts.join(' | ')}` : null;
}

function parseArgs(argv) {
  const opts = { browser: 'all', json: false, raw: false, versions: false, allVersions: false, compare: false, days: 7 };
  for (const arg of argv) {
    if (arg === '--json') opts.json = true;
    else if (arg === '--raw') opts.raw = true;
    else if (arg === '--versions') opts.versions = true;
    else if (arg === '--all-versions') opts.allVersions = true;
    else if (arg === '--compare') opts.compare = true;
    else if (arg.startsWith('--days=')) opts.days = Math.max(0, Number(arg.split('=')[1]) || 0);
    else if (arg.startsWith('--browser=')) opts.browser = arg.split('=')[1].toLowerCase();
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const items = [];

  if (opts.browser === 'all' || opts.browser === 'firefox') {
    items.push(...readFirefoxTelemetry(TELEMETRY_STORE_KEY));
  }
  for (const [name, dir] of [
    ['brave', path.join(HOME, '.config', 'BraveSoftware', 'Brave-Browser')],
    ['helium', path.join(HOME, '.config', 'net.imput.helium')],
  ]) {
    if (opts.browser === 'all' || opts.browser === name) {
      items.push(...readChromiumTelemetry(name, dir, TELEMETRY_STORE_KEY));
    }
  }

  const reports = items.map((it) => ({
    browser: it.browser,
    profile: it.profile,
    extId: it.extId,
    summary: summarize(it.raw, it.browser),
    ...(opts.raw ? { raw: it.raw } : {}),
  }));

  if (opts.json) {
    console.log(JSON.stringify(reports, null, 2));
    return;
  }

  if (reports.length === 0) {
    console.log(`No yt-hyperopt telemetry (${TELEMETRY_STORE_KEY}) found for browser=${opts.browser}.`);
    return;
  }

  for (const entry of reports) {
    const s = entry.summary;
    const { latenciesMs: l, sampleCounts: n, prefetchHitPct: h, watchBreakdown: wb, playback: pb, interactivity: ia, savings: sv, resources: r } = s;
    const fmtMetric = (p50, p95, count) => {
      if (p50 == null) return '-';
      const body = p95 != null ? `${p50}/${p95}` : `${p50}`;
      return count > 0 ? `${body}(n=${count})` : body;
    };
    const lines = [
      `\n=== yt-hyperopt Telemetry [${entry.browser} / ${entry.profile}] (${entry.extId}) v${s.extensionVersion} ===`,
      `  Sessions: ${s.sessions} | SPA navs: ${s.spaNavCount} | Updated: ${s.updatedAt || '-'}`,
      `  Cold load (ms): FCP=${fmtMetric(l.coldFcpP50, null, n.coldFcp)} | LCP=${fmtMetric(l.coldLcpP50, l.coldLcpP95, n.coldLcp)} | finish=${fmtMetric(l.coldFinishP50, null, n.coldFinish)} | play p50/p95=${fmtMetric(l.coldLoadP50, l.coldLoadP95, n.coldLoad)}`,
      `  SPA nav (ms): finish p50/p95=${fmtMetric(l.spaFinishP50, l.spaFinishP95, n.spaFinish)} | watchPlay=${fmtMetric(l.watchPlayP50, null, n.watchPlay)} | shortsPlay=${fmtMetric(l.shortsPlayP50, null, n.shortsPlay)}`,
      ...(n.fsEnter > 0 || n.fsExit > 0 || n.seek > 0
        ? [`  Player UX (ms): fsEnter=${fmtMetric(l.fsEnterP50, l.fsEnterP95, n.fsEnter)} | fsExit=${fmtMetric(l.fsExitP50, l.fsExitP95, n.fsExit)} | seek=${fmtMetric(l.seekP50, l.seekP95, n.seek)}`]
        : []),
      `  Interactivity: INP p50/p95=${fmtMetric(l.interactionP50, l.interactionP95, n.interaction)}ms (max ${ia.maxInteractionMs}ms, slow>100ms=${ia.slowInteractions}) | longTasks=${s.capabilities.longTask ? `${ia.longTasks} (max ${ia.maxLongTaskMs}ms)` : 'n/a'}`,
      `  Playback quality: rebuffers=${pb.rebuffers}${pb.rebufferP50Ms != null ? ` (p50=${pb.rebufferP50Ms}ms)` : ''} | frames dropped=${pb.droppedVideoFrames}/${pb.totalVideoFrames} (${pb.droppedPct != null ? `${pb.droppedPct}%` : '-'})`,
      `  Prefetch hit %: getWatch=${h.getWatch ?? '-'}% | watchNext=${h.watchNext ?? '-'}% | browse=${h.browse ?? '-'}% | watch(cache=${wb.cacheHits}, split=${wb.splitFastPaths}, miss=${wb.misses})`,
      `  Savings: sponsors=${sv.sponsorsSkipped} (${fmtDuration(sv.sponsorSecondsSaved)}) | imgsOffload=${sv.imagesOffloaded} (restored=${sv.imagesRestored}) | mseTrims=${sv.mseTrimsPerformed} (${fmtDuration(sv.mseSecondsFreed)}) | timers=${sv.backgroundTimersThrottled} | resizes=${sv.dampenedResizeLoops} | telemetryBlocked=${sv.telemetrySilenced} | itemsTrimmed=${sv.payloadItemsTrimmed} | titles=${sv.titlesRestored}`,
      `  Optimizations: ytcfg=${sv.ytcfgFlagsPatched} | preconnects=${sv.preconnectsInjected} | ripples=${sv.ripplesNeutralized} | liveChatPruned=${sv.liveChatPruned} | previewsCleaned=${sv.previewPlayersCleaned} | schedPromoted=${sv.schedulerJobsPromoted} | shieldPatched=${sv.playerShieldPatched} (toastsHidden=${sv.playerShieldToastsHidden})`,
      `  Resources & Shield: peakHeap=${s.capabilities.memory ? `${r.peakJsHeapMB ?? '-'}MB` : 'n/a'} | peakDOM=${r.peakDomNodes} | recoveries=${s.playerShieldRecoveries} | hardResets=${s.hardResetsTriggered} | errorEvents=${s.errorEvents.length}`,
      ...(s.alerts.length > 0 ? [`  Alerts: ${s.alerts.join(' | ')}`] : []),
    ];
    if (opts.days > 0 && s.daily.length > 0) {
      const recentDays = s.daily.slice(-opts.days);
      lines.push(`  Daily trend (last ${recentDays.length}d):`);
      for (const d of recentDays) {
        const avgBits = [
          d.coldPlayAvgMs != null ? `cold=${d.coldPlayAvgMs}ms` : null,
          d.spaFinAvgMs != null ? `spa=${d.spaFinAvgMs}ms` : null,
          d.fsEnterAvgMs != null ? `fs=${d.fsEnterAvgMs}ms` : null,
          d.interAvgMs != null ? `inp=${d.interAvgMs}ms` : null,
        ].filter(Boolean);
        lines.push(
          `    ${d.day}: sess=${d.sessions} spa=${d.spaNavs} hits=${d.boostHits} sb=${d.sponsorsSkipped} slowINP=${d.slowInteractions} rebuf=${d.rebuffers} rec=${d.recoveries}${d.hardResets > 0 ? ` hr=${d.hardResets}` : ''}${avgBits.length > 0 ? ` | avg ${avgBits.join(' ')}` : ''}`
        );
      }
    }
    const activeVersions = opts.allVersions
      ? s.byVersion
      : s.byVersion.filter((v) => v.sessions > 0 || v.spaNavs > 0 || v.coldLcpP50 != null || v.coldLoadP50 != null || v.spaFinishP50 != null);
    if ((opts.versions || opts.compare || activeVersions.length > 1) && activeVersions.length > 0) {
      lines.push('  By version:');
      for (const v of activeVersions) {
        const pfBits = [
          v.prefetchHitPct.getWatch != null ? `gw=${v.prefetchHitPct.getWatch}%` : null,
          v.prefetchHitPct.watchNext != null ? `wn=${v.prefetchHitPct.watchNext}%` : null,
          v.prefetchHitPct.browse != null ? `br=${v.prefetchHitPct.browse}%` : null,
        ].filter(Boolean);
        const extraBits = [
          v.peakDomNodes > 0 ? `dom=${v.peakDomNodes}` : null,
          v.hardResets > 0 ? `hr=${v.hardResets}` : null,
          v.recoveries > 0 ? `rec=${v.recoveries}` : null,
          pfBits.length > 0 ? `pf(${pfBits.join(',')})` : null,
        ].filter(Boolean);
        lines.push(
          `    v${v.version}: sess=${v.sessions} spa=${v.spaNavs} | LCP=${v.coldLcpP50 ?? '-'} cold=${v.coldLoadP50 ?? '-'} spaFin=${v.spaFinishP50 ?? '-'} fs=${v.fsEnterP50 ?? '-'} seek=${v.seekP50 ?? '-'} INPp95=${v.interactionP95 ?? '-'}ms | drop=${v.droppedPct != null ? `${v.droppedPct}%` : '-'} rebuf=${v.rebuffers}${extraBits.length > 0 ? ` | ${extraBits.join(' ')}` : ''}`
        );
      }
      if (activeVersions.length >= 2) {
        const diffLine = formatVersionDiff(activeVersions[activeVersions.length - 2], activeVersions[activeVersions.length - 1]);
        if (diffLine) lines.push(diffLine);
      }
    }
    lines.push(
      s.recentEvents.length > 0
        ? `  Recent diagnostic events (${s.recentEvents.length}):\n` +
          s.recentEvents.slice(-10).reverse().map((ev) => `    - [${ev.ts ? new Date(ev.ts).toISOString() : ''}] ${ev.mod}.${ev.code}: ${ev.msg}`).join('\n')
        : '  Recent diagnostic events: 0'
    );
    console.log(lines.join('\n'));
  }
}

main();
