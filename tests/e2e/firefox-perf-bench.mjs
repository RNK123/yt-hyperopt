#!/usr/bin/env node
/**
 * Multi-scenario real-browser Firefox 161 YouTube performance benchmark harness for yt-hyperopt.
 * Uses zero-dep Node + Firefox --headless + a lightweight local bench-driver WebExtension.
 *
 * Usage:
 *   bench-run node tests/e2e/firefox-perf-bench.mjs [options]
 *
 * Options:
 *   --rounds=N                 Interleaved rounds (default: 3)
 *   --modes=no-ext,ext         Comma-separated modes (default: no-ext,ext)
 *   --ext-dir=<path>           Extension dir or .xpi for 'ext' mode (default: dist/firefox-extension)
 *   --ext-a=<path>             Extension dir/.xpi A (enables A/B mode instead of no-ext,ext)
 *   --ext-b=<path>             Extension dir/.xpi B (for A/B mode)
 *   --label-a=<name>           Label for ext-a (default: baseline)
 *   --label-b=<name>           Label for ext-b (default: optimized)
 *   --scenarios=<csv>          cold-watch,cold-ui,cold-home,warm-home,spa-home-watch,spa-watch-watch,ui-responsiveness,spa-watch-home,warm-watch
 *   --video=<id>               Watch video ID (default: jNQXAC9IVRw)
 *   --video2=<id>              Warm watch video ID (default: aqz-KE-bpKQ)
 *   --firefox=<path>           Firefox binary path (default: /home/eren/.local/bin/firefox)
 *   --json                     Print JSON summary to stdout
 *   --out=<path>               Write full JSON report to file
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createDriverXpi, installTargetExtension, writeUserJs } from './firefox-bench-driver.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

const args = process.argv.slice(2);
const getArg = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const ROUNDS = Math.max(1, Number(getArg('rounds', '3')));
const VIDEO_ID = getArg('video', 'jNQXAC9IVRw');
const VIDEO_ID_2 = getArg('video2', 'aqz-KE-bpKQ');
const HOME_URL = 'https://www.youtube.com/';
const WATCH_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`;
const WARM_WATCH_URL = `https://www.youtube.com/watch?v=${VIDEO_ID_2}`;
const EXT_DIR = path.resolve(getArg('ext-dir', path.join(ROOT, 'dist', 'firefox-extension')));
const EXT_A = getArg('ext-a', '');
const EXT_B = getArg('ext-b', '');
const LABEL_A = getArg('label-a', 'baseline');
const LABEL_B = getArg('label-b', 'optimized');
const JSON_OUT = args.includes('--json');
const OUT_PATH = getArg('out', '');
const FIREFOX_BIN = getArg('firefox', '/home/eren/.local/bin/firefox');

const ALL_SCENARIOS = [
  'cold-watch',
  'cold-ui',
  'cold-home',
  'warm-home',
  'spa-home-watch',
  'spa-watch-watch',
  'ui-responsiveness',
  'spa-watch-home',
  'warm-watch',
];
const SCENARIOS = getArg('scenarios', ALL_SCENARIOS.join(','))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function buildModes() {
  if (EXT_A && EXT_B) {
    return [
      { id: LABEL_A, extPath: path.resolve(EXT_A) },
      { id: LABEL_B, extPath: path.resolve(EXT_B) },
    ];
  }
  const raw = getArg('modes', 'no-ext,ext').split(',').map((s) => s.trim()).filter(Boolean);
  return raw.map((id) => ({
    id,
    extPath: id === 'no-ext' ? null : EXT_DIR,
  }));
}

async function runModeRound(mode) {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `ytho-ffb-${mode.id}-`));
  let resolveDone;
  const donePromise = new Promise((r) => { resolveDone = r; });

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.writeHead(200, { 'Access-Control-Allow-Origin': '*' });
      res.end('ok');
      if (req.url === '/done') {
        try { resolveDone(JSON.parse(body)); } catch (e) { resolveDone({ ok: false, error: String(e), results: {} }); }
      }
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  writeUserJs(profileDir);
  createDriverXpi(profileDir, port, SCENARIOS, HOME_URL, WATCH_URL, WARM_WATCH_URL);
  if (mode.extPath) installTargetExtension(profileDir, mode.extPath);

  const proc = spawn(
    FIREFOX_BIN,
    ['--headless', '--no-remote', '--profile', profileDir, 'about:blank'],
    { stdio: ['ignore', 'ignore', 'ignore'] }
  );

  try {
    const payload = await Promise.race([
      donePromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error(`Firefox round timeout (${mode.id})`)), 140000)),
    ]);
    if (!payload.ok) throw new Error(`Driver error (${mode.id}): ${payload.error}`);
    return payload.results || {};
  } finally {
    try { proc.kill('SIGTERM'); } catch {}
    await new Promise((r) => setTimeout(r, 400));
    try { proc.kill('SIGKILL'); } catch {}
    server.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
}

function median(arr) {
  const nums = arr.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

function stats(arr) {
  const nums = arr.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) {
    const bools = arr.filter((v) => typeof v === 'boolean');
    if (bools.length) return { med: bools.every(Boolean), min: null, max: null, n: bools.length };
    return { med: null, min: null, max: null, n: 0 };
  }
  const mean = nums.reduce((a, b) => a + b, 0) / nums.length;
  return {
    med: Math.round(median(nums) * 100) / 100,
    mean: Math.round(mean * 100) / 100,
    min: Math.round(nums[0] * 100) / 100,
    max: Math.round(nums[nums.length - 1] * 100) / 100,
    n: nums.length,
  };
}

function summarize(rawByMode, modes) {
  const summary = {};
  for (const sc of SCENARIOS) {
    summary[sc] = {};
    const keys = new Set();
    for (const m of modes) {
      for (const r of rawByMode[m.id]) {
        if (r[sc]) for (const k of Object.keys(r[sc])) keys.add(k);
      }
    }
    for (const key of keys) {
      summary[sc][key] = {};
      for (const m of modes) {
        summary[sc][key][m.id] = stats(rawByMode[m.id].map((r) => r[sc]?.[key]));
      }
    }
  }
  return summary;
}

function printTable(summary, modes) {
  const m0 = modes[0].id;
  const m1 = modes[1]?.id;
  for (const sc of SCENARIOS) {
    console.log(`\n=== ${sc} (median of ${ROUNDS} rounds) ===`);
    const header = m1
      ? `${'Metric'.padEnd(26)} | ${m0.padEnd(14)} | ${m1.padEnd(14)} | Delta`
      : `${'Metric'.padEnd(26)} | ${m0}`;
    console.log(header);
    console.log('-'.repeat(header.length + 10));
    for (const [metric, byMode] of Object.entries(summary[sc] || {})) {
      const s0 = byMode[m0];
      const f0 = s0?.med !== null && s0?.med !== undefined ? `${s0.med}` : 'n/a';
      if (m1) {
        const s1 = byMode[m1];
        const f1 = s1?.med !== null && s1?.med !== undefined ? `${s1.med}` : 'n/a';
        let delta = 'n/a';
        if (typeof s0?.med === 'number' && typeof s1?.med === 'number') {
          const d = Math.round((s1.med - s0.med) * 100) / 100;
          const pct = s0.med > 0 ? Math.round(((s1.med - s0.med) / s0.med) * 100) : 0;
          delta = `${d >= 0 ? '+' : ''}${d} (${pct >= 0 ? '+' : ''}${pct}%)`;
        }
        console.log(`${metric.padEnd(26)} | ${f0.padEnd(14)} | ${f1.padEnd(14)} | ${delta}`);
      } else {
        console.log(`${metric.padEnd(26)} | ${f0}`);
      }
    }
  }
}

async function main() {
  if (!fs.existsSync(FIREFOX_BIN)) {
    console.error(`Firefox binary not found: ${FIREFOX_BIN}`);
    process.exit(1);
  }
  const modes = buildModes();
  for (const m of modes) {
    if (m.extPath && !fs.existsSync(m.extPath)) {
      console.error(`Extension path not found: ${m.extPath}`);
      process.exit(1);
    }
  }

  const rawByMode = Object.fromEntries(modes.map((m) => [m.id, []]));
  for (let r = 0; r < ROUNDS; r++) {
    for (const mode of modes) {
      if (!JSON_OUT) console.log(`[ff-perf] Round ${r + 1}/${ROUNDS}: ${mode.id}...`);
      const res = await runModeRound(mode);
      rawByMode[mode.id].push(res);
    }
  }

  const summary = summarize(rawByMode, modes);
  const payload = {
    timestamp: new Date().toISOString(),
    browser: FIREFOX_BIN,
    rounds: ROUNDS,
    videoId: VIDEO_ID,
    videoId2: VIDEO_ID_2,
    scenarios: SCENARIOS,
    modes: modes.map((m) => ({ id: m.id, extPath: m.extPath })),
    summary,
    raw: rawByMode,
  };

  if (OUT_PATH) {
    fs.mkdirSync(path.dirname(path.resolve(OUT_PATH)), { recursive: true });
    fs.writeFileSync(OUT_PATH, JSON.stringify(payload, null, 2));
  }
  if (JSON_OUT) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    printTable(summary, modes);
    if (OUT_PATH) console.log(`\nSaved JSON report to ${OUT_PATH}`);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
