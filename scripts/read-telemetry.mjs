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

function uncompressSnappy(buf) {
  const { val: targetLen, pos: start } = readVarint(buf, 0);
  const out = Buffer.allocUnsafe(targetLen);
  let pos = start;
  let o = 0;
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
      buf.copy(out, o, pos, pos + len);
      pos += len;
      o += len;
    } else {
      let len = 0;
      let offset = 0;
      if (type === 1) {
        len = ((tag >>> 2) & 0x07) + 4;
        offset = ((tag & 0xe0) << 3) | buf[pos++];
      } else if (type === 2) {
        len = (tag >>> 2) + 1;
        offset = buf[pos] | (buf[pos + 1] << 8);
        pos += 2;
      } else {
        len = (tag >>> 2) + 1;
        offset = (buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16) | (buf[pos + 3] << 24)) >>> 0;
        pos += 4;
      }
      let src = o - offset;
      for (let i = 0; i < len; i++) out[o++] = out[src++];
    }
  }
  return out.subarray(0, o);
}

function decodeStructuredClone(buf) {
  let pos = 0;
  const readPair = () => {
    if (pos + 8 > buf.length) throw new Error('Unexpected EOF in StructuredClone');
    const lo = buf.readUInt32LE(pos);
    const hi = buf.readUInt32LE(pos + 4);
    pos += 8;
    return { lo, hi };
  };
  const readDoubleAt = (p) => buf.readDoubleLE(p);
  const readString = (lo) => {
    const isLatin1 = (lo & 0x80000000) !== 0;
    const len = lo & 0x7fffffff;
    const byteLen = isLatin1 ? len : len * 2;
    const slice = buf.subarray(pos, pos + byteLen);
    pos += (byteLen + 7) & ~7;
    return isLatin1 ? slice.toString('latin1') : slice.toString('utf16le');
  };

  if (buf.length >= 8 && buf.readUInt32LE(4) === 0xfff10000) {
    pos += 8;
  }

  const allObjects = [];
  const stack = [];
  const readValue = () => {
    const startPos = pos;
    const { lo, hi } = readPair();
    if (hi < 0xfff00000) return readDoubleAt(startPos);
    switch (hi) {
      case 0xffff0000: return null;
      case 0xffff0001: return undefined;
      case 0xffff0002: return Boolean(lo);
      case 0xffff0003: return lo | 0;
      case 0xffff0004: return readString(lo);
      case 0xffff0005: {
        const d = buf.readDoubleLE(pos);
        pos += 8;
        return new Date(d).toISOString();
      }
      case 0xffff0007: {
        const arr = [];
        allObjects.push(arr);
        stack.push({ type: 'arr', target: arr });
        return arr;
      }
      case 0xffff0008: {
        const obj = {};
        allObjects.push(obj);
        stack.push({ type: 'obj', target: obj });
        return obj;
      }
      case 0xffff0009:
        return allObjects[lo] ?? null;
      default:
        return undefined;
    }
  };

  const root = readValue();
  while (stack.length > 0 && pos + 8 <= buf.length) {
    const top = stack[stack.length - 1];
    const peekHi = buf.readUInt32LE(pos + 4);
    if (peekHi === 0xffff0013) {
      pos += 8;
      stack.pop();
      continue;
    }
    const key = readValue();
    const val = readValue();
    if (top.type === 'arr' && typeof key === 'number') {
      top.target[key] = val;
    } else if (key !== undefined) {
      top.target[String(key)] = val;
    }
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
      const prev = entries.get(key);
      if (!prev || seq >= prev.seq) entries.set(key, { seq, deleted: type === 0, val });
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
      const prev = entries.get(userKey);
      if (!prev || seq >= prev.seq) {
        entries.set(userKey, { seq, deleted: type === 0, val: type === 1 ? valBuf.toString('utf8') : null });
      }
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

function summarize(raw) {
  const totals = raw?.totals || {};
  const timings = raw?.timings || {};
  const resources = raw?.resources || {};
  const events = Array.isArray(raw?.recentEvents) ? raw.recentEvents : [];
  const pct = (hits, pref) => (pref > 0 ? Math.round((hits / pref) * 100) : null);

  return {
    extensionVersion: raw?.extensionVersion || 'unknown',
    updatedAt: raw?.updatedAt ? new Date(raw.updatedAt).toISOString() : null,
    sessions: totals.sessions || 0,
    flushes: totals.flushes || 0,
    longTasks: totals.longTasks || 0,
    spaNavCount: totals.spaNavCount || 0,
    telemetrySilenced: totals.telemetrySilenced || 0,
    payloadItemsTrimmed: totals.payloadItemsTrimmed || 0,
    playerShieldRecoveries: totals.playerShieldRecoveries || 0,
    hardResetsTriggered: totals.hardResetsTriggered || 0,
    latenciesMs: {
      coldFcpP50: percentile(timings.coldLoadFcpMs, 50),
      coldFinishP50: percentile(timings.coldLoadToFinishMs, 50),
      coldLoadP50: percentile(timings.coldLoadToPlayingMs, 50),
      coldLoadP95: percentile(timings.coldLoadToPlayingMs, 95),
      spaFinishP50: percentile(timings.spaNavToFinishMs, 50),
      spaFinishP95: percentile(timings.spaNavToFinishMs, 95),
      watchPlayP50: percentile(timings.spaNavToWatchPlayingMs, 50),
      shortsPlayP50: percentile(timings.spaNavToShortsPlayingMs, 50),
    },
    prefetchHitPct: {
      getWatch: pct(totals.getWatchHits || 0, totals.getWatchPrefetched || 0),
      watchNext: pct(totals.watchNextHits || 0, totals.watchNextPrefetched || 0),
      browse: pct(totals.browseHits || 0, totals.browsePrefetched || 0),
      comments: pct(totals.commentsHits || 0, totals.commentsPrefetched || 0),
    },
    watchBreakdown: {
      cacheHits: totals.getWatchCacheHits || 0,
      splitFastPaths: totals.getWatchSplitFastPaths || 0,
      misses: totals.getWatchMisses || 0,
      playerPreloads: totals.playerPreloads || 0,
    },
    resources: {
      peakJsHeapMB: resources.peakJsHeapMB ?? null,
      peakDomNodes: resources.peakDomNodes ?? 0,
      maxLongTaskMs: resources.maxLongTaskMs ?? 0,
    },
    recentEvents: events,
    errorEvents: events.filter((e) => e?.mod === 'background' || e?.mod === 'runtime' || /error|reject/i.test(e?.code || '')),
  };
}

function parseArgs(argv) {
  const opts = { browser: 'all', json: false, raw: false };
  for (const arg of argv) {
    if (arg === '--json') opts.json = true;
    else if (arg === '--raw') opts.raw = true;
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
  if (opts.browser === 'all' || opts.browser === 'brave') {
    items.push(...readChromiumTelemetry('brave', path.join(HOME, '.config', 'BraveSoftware', 'Brave-Browser'), TELEMETRY_STORE_KEY));
  }
  if (opts.browser === 'all' || opts.browser === 'helium') {
    items.push(...readChromiumTelemetry('helium', path.join(HOME, '.config', 'net.imput.helium'), TELEMETRY_STORE_KEY));
  }

  const reports = items.map((it) => ({
    browser: it.browser,
    profile: it.profile,
    extId: it.extId,
    summary: summarize(it.raw),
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
    const l = s.latenciesMs;
    const h = s.prefetchHitPct;
    console.log(`\n=== yt-hyperopt Telemetry [${entry.browser} / ${entry.profile}] (${entry.extId}) v${s.extensionVersion} ===`);
    console.log(
      `  Sessions: ${s.sessions} | SPA navs: ${s.spaNavCount} | Updated: ${s.updatedAt || '-'}`
    );
    console.log(
      `  Latencies (ms): coldFcp=${l.coldFcpP50 ?? '-'} | coldFinish=${l.coldFinishP50 ?? '-'} | coldLoad p50=${l.coldLoadP50 ?? '-'}/p95=${l.coldLoadP95 ?? '-'} | spaFinish p50=${l.spaFinishP50 ?? '-'}/p95=${l.spaFinishP95 ?? '-'} | watchPlay p50=${l.watchPlayP50 ?? '-'} | shortsPlay p50=${l.shortsPlayP50 ?? '-'}`
    );
    console.log(
      `  Prefetch hit %: getWatch=${h.getWatch ?? '-'}% | watchNext=${h.watchNext ?? '-'}% | browse=${h.browse ?? '-'}% | comments=${h.comments ?? '-'}%`
    );
    if (s.watchBreakdown) {
      const wb = s.watchBreakdown;
      console.log(
        `  Watch breakdown: cacheHits=${wb.cacheHits} | splitFastPaths=${wb.splitFastPaths} | misses=${wb.misses} | playerPreloads=${wb.playerPreloads}`
      );
    }
    console.log(
      `  Resources: peakHeap=${s.resources.peakJsHeapMB ?? '-'}MB | peakDOM=${s.resources.peakDomNodes} | longTasks=${s.longTasks} (max ${s.resources.maxLongTaskMs}ms)`
    );
    console.log(
      `  Shield/Resets: recoveries=${s.playerShieldRecoveries} | hardResets=${s.hardResetsTriggered} | errorEvents=${s.errorEvents.length}`
    );
    if (s.recentEvents.length > 0) {
      console.log(`  Recent diagnostic events (${s.recentEvents.length}):`);
      for (const ev of s.recentEvents.slice(-10).reverse()) {
        const when = ev.ts ? new Date(ev.ts).toISOString() : '';
        console.log(`    - [${when}] ${ev.mod}.${ev.code}: ${ev.msg}`);
      }
    } else {
      console.log('  Recent diagnostic events: 0');
    }
  }
}

main();
