#!/usr/bin/env node
/**
 * Usage: bench-run node tests/e2e/fullscreen-timing.mjs [--cycles=5] [--warmup=1] [--bisect] [--headed] [--video=<id>] [--xpi=<path>] [--only=<csv>] [--json]
 * Flags: --cycles/--warmup control N enter/exit loops; --bisect toggles individual config features; --headed shows the Firefox window (headless by default); --xpi tests an alternate build; --only filters configs.
 * Measures: Firefox enter/exit fullscreen latency (t->fullscreenchange, #movie_player/<video> final rect, post-final paint, rAF max delta, and MessageChannel stalls/TBT).
 *
 * Launches real Firefox (/home/eren/.local/bin/firefox) with a clean temporary profile
 * (never touches the user's real Firefox profile) and a tiny temporary MV2 helper XPI
 * that drives YouTube's real .ytp-fullscreen-button (with
 * full-screen-api.allow-trusted-requests-only=false in temp user.js) and posts
 * high-resolution metrics back to a local Node HTTP server.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

const args = process.argv.slice(2);
const getArg = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const XPI_PATH = path.resolve(getArg('xpi', path.join(ROOT, 'dist', 'yt-hyperopt-firefox.xpi')));
const VIDEO_ID = getArg('video', 'aqz-KE-bpKQ');
const WATCH_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`;
const CYCLES = Math.max(1, Number(getArg('cycles', '5')));
const WARMUP = Math.max(0, Number(getArg('warmup', '1')));
const HEADED = args.includes('--headed');
const HEADLESS = !HEADED;
const RUN_BISECT = args.includes('--bisect');
const JSON_OUT = args.includes('--json');
const ONLY = getArg('only', '');

const YTHO_ADDON_ID = '{b8c9f4e2-7a31-4d58-9c6b-2e1f8a4d90c3}';
const HELPER_ADDON_ID = 'ytho-fs-bench-helper@local';

function findFirefox() {
  for (const bin of ['/home/eren/.local/bin/firefox', '/usr/bin/firefox']) {
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}

// Minimal uncompressed ZIP builder (store method=0) for building the temporary helper XPI in-process
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const crc = crc32(dataBuf);

    const lh = Buffer.alloc(30 + nameBuf.length);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(0, 8); // store
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(dataBuf.length, 18);
    lh.writeUInt32LE(dataBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    nameBuf.copy(lh, 30);
    locals.push(lh, dataBuf);

    const ch = Buffer.alloc(46 + nameBuf.length);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(0, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(dataBuf.length, 20);
    ch.writeUInt32LE(dataBuf.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    nameBuf.copy(ch, 46);
    centrals.push(ch);

    offset += lh.length + dataBuf.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuf, eocd]);
}

function buildHelperXpi(port, runConfig) {
  const manifest = {
    manifest_version: 2,
    name: 'YTHO FS Bench Helper',
    version: '1.0.0',
    browser_specific_settings: {
      gecko: { id: HELPER_ADDON_ID },
    },
    permissions: ['http://127.0.0.1/*', 'https://www.youtube.com/*'],
    background: { scripts: ['bg.js'] },
    content_scripts: [
      {
        matches: ['https://www.youtube.com/*'],
        js: ['content.js'],
        run_at: 'document_start',
        all_frames: false,
      },
    ],
  };

  const bgJs = `
browser.runtime.onMessage.addListener((msg) => {
  if (!msg || !msg.__ythoBench) return;
  fetch('http://127.0.0.1:${port}/' + msg.endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(msg.payload),
  }).catch(() => {});
});
`;

  // Page-world runner injected via <script> tag from content.js so it can read ytcfg, click button, measure rAF
  const pageRunnerSrc = `((CFG) => {
    if (window.__YTHO_FS_RUNNER_STARTED__) return;
    window.__YTHO_FS_RUNNER_STARTED__ = true;

    const send = (endpoint, payload) => {
      window.dispatchEvent(new CustomEvent('__ytho_fs_bench_msg__', {
        detail: JSON.stringify({ endpoint, payload }),
      }));
    };

    // Seed localStorage on /robots.txt then navigate to /watch
    if (location.pathname === '/robots.txt') {
      try {
        if (CFG.configOverride) {
          localStorage.setItem('__yt_hyperopt_cfg_v1', JSON.stringify(CFG.configOverride));
        } else {
          localStorage.removeItem('__yt_hyperopt_cfg_v1');
        }
      } catch (e) {
        send('log', { msg: 'seed localStorage error: ' + String(e) });
      }
      location.replace(CFG.watchUrl);
      return;
    }

    if (!location.pathname.startsWith('/watch')) return;

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    async function waitReady() {
      const deadline = Date.now() + 25000;
      while (Date.now() < deadline) {
        const player = document.getElementById('movie_player');
        const video = document.querySelector('video.html5-main-video, video');
        const btn = document.querySelector('.ytp-fullscreen-button');
        const pr = player ? player.getBoundingClientRect() : null;
        if (document.readyState === 'complete' && player && pr && pr.width > 200 && video && video.readyState >= 2 && btn) {
          return true;
        }
        await sleep(250);
      }
      return false;
    }

    async function runTransition(targetFs) {
      const btn = document.querySelector('.ytp-fullscreen-button');
      const player = document.getElementById('movie_player');
      const video = document.querySelector('video.html5-main-video, video');
      const p0 = player.getBoundingClientRect();
      const v0 = video.getBoundingClientRect();
      const initPW = Math.round(p0.width);
      const initPH = Math.round(p0.height);
      const initVW = Math.round(v0.width);
      const initVH = Math.round(v0.height);

      let t0 = 0;
      let fsChangeAt = null;
      let fsTag = null;
      let playerFirstChangeAt = null;
      let playerFinalAt = null;
      let videoFinalAt = null;
      let paintAfterFinalAt = null;
      let finalPW = initPW, finalPH = initPH, finalVW = initVW, finalVH = initVH;
      let lastPW = -1, lastPH = -1, pStable = 0;
      let lastVW = -1, lastVH = -1, vStable = 0;
      let rafMaxDelta = 0;
      let rafGapsOver32 = 0;
      let lastRafAt = 0;
      let active = true;

      // Synthetic long-task / main-thread stall detector via MessageChannel heartbeat
      const stalls = [];
      let hbLast = 0;
      const mc = new MessageChannel();
      mc.port1.onmessage = () => {
        if (!active) return;
        const now = performance.now();
        const gap = now - hbLast;
        if (gap >= 50) {
          stalls.push({ start: hbLast, dur: gap, afterFs: fsChangeAt !== null });
        }
        hbLast = now;
        setTimeout(() => { if (active) mc.port2.postMessage(null); }, 4);
      };

      const onFsChange = () => {
        const now = performance.now();
        const isFs = Boolean(document.fullscreenElement);
        if (isFs === targetFs && fsChangeAt === null) {
          fsChangeAt = now;
          const el = document.fullscreenElement;
          fsTag = el ? (el.tagName + (el.id ? '#' + el.id : '')) : null;
        }
      };
      document.addEventListener('fullscreenchange', onFsChange, { capture: true, passive: true });

      const rafTick = () => {
        if (!active) return;
        const now = performance.now();
        if (lastRafAt > 0) {
          const dt = now - lastRafAt;
          if (dt > rafMaxDelta) rafMaxDelta = dt;
          if (dt > 32) rafGapsOver32 += 1;
        }
        lastRafAt = now;

        const pl = document.getElementById('movie_player');
        const vid = document.querySelector('video.html5-main-video, video');
        const pr = pl ? pl.getBoundingClientRect() : null;
        const vr = vid ? vid.getBoundingClientRect() : null;
        const pw = pr ? Math.round(pr.width) : 0;
        const ph = pr ? Math.round(pr.height) : 0;
        const vw = vr ? Math.round(vr.width) : 0;
        const vh = vr ? Math.round(vr.height) : 0;

        const pChanged = Math.abs(pw - initPW) > 10 || Math.abs(ph - initPH) > 10;
        if (pChanged && playerFirstChangeAt === null) playerFirstChangeAt = now;

        const fsMatches = Boolean(document.fullscreenElement) === targetFs;
        if (fsMatches && fsChangeAt !== null) {
          if (pChanged || (targetFs && pw >= window.innerWidth - 4)) {
            if (Math.abs(pw - lastPW) <= 2 && Math.abs(ph - lastPH) <= 2) {
              pStable += 1;
              if (pStable === 1 && paintAfterFinalAt === null) paintAfterFinalAt = now;
            } else {
              pStable = 0;
              playerFinalAt = now;
              paintAfterFinalAt = null;
            }
            lastPW = pw; lastPH = ph;
            finalPW = pw; finalPH = ph;
          }
          const vChanged = Math.abs(vw - initVW) > 10 || Math.abs(vh - initVH) > 10;
          if (vChanged || (targetFs && vw >= window.innerWidth - 4)) {
            if (Math.abs(vw - lastVW) <= 2 && Math.abs(vh - lastVH) <= 2) {
              vStable += 1;
            } else {
              vStable = 0;
              videoFinalAt = now;
            }
            lastVW = vw; lastVH = vh;
            finalVW = vw; finalVH = vh;
          }
        }
        requestAnimationFrame(rafTick);
      };

      t0 = performance.now();
      hbLast = t0;
      lastRafAt = t0;
      requestAnimationFrame(rafTick);
      mc.port2.postMessage(null);

      // Trigger fullscreen via YouTube's real fullscreen button click
      btn.click();

      // Wait until fullscreenchange + player & video stable + 450ms settle (max 2500ms)
      const deadline = performance.now() + 2500;
      while (performance.now() < deadline) {
        await sleep(60);
        if (fsChangeAt !== null && pStable >= 4 && vStable >= 4 && (performance.now() - fsChangeAt) >= 450) {
          break;
        }
      }
      await sleep(150);

      active = false;
      document.removeEventListener('fullscreenchange', onFsChange, { capture: true });
      mc.port1.close();
      mc.port2.close();

      let stallTotal = 0, stallMax = 0, tbt = 0, preFsStall = 0, postFsStall = 0;
      for (const s of stalls) {
        stallTotal += s.dur;
        if (s.dur > stallMax) stallMax = s.dur;
        if (s.dur > 50) tbt += (s.dur - 50);
        if (s.afterFs) postFsStall += s.dur;
        else preFsStall += s.dur;
      }
      const rel = (ts) => (ts !== null ? +(ts - t0).toFixed(1) : null);

      return {
        targetFs,
        actualFs: Boolean(document.fullscreenElement),
        fsTag,
        fsChangeMs: rel(fsChangeAt),
        playerFirstChangeMs: rel(playerFirstChangeAt),
        playerFinalMs: rel(playerFinalAt),
        videoFinalMs: rel(videoFinalAt),
        paintAfterFinalMs: rel(paintAfterFinalAt),
        postFsResizeMs: (fsChangeAt !== null && playerFinalAt !== null) ? +(playerFinalAt - fsChangeAt).toFixed(1) : null,
        rafMaxDeltaMs: +rafMaxDelta.toFixed(1),
        rafGapsOver32,
        stallCount: stalls.length,
        stallTotalMs: +stallTotal.toFixed(1),
        stallMaxMs: +stallMax.toFixed(1),
        tbtMs: +tbt.toFixed(1),
        preFsStallMs: +preFsStall.toFixed(1),
        postFsStallMs: +postFsStall.toFixed(1),
        initPlayer: initPW + 'x' + initPH,
        finalPlayer: finalPW + 'x' + finalPH,
        initVideo: initVW + 'x' + initVH,
        finalVideo: finalVW + 'x' + finalVH,
      };
    }

    (async () => {
      try {
        const ok = await waitReady();
        if (!ok) {
          send('result', { error: 'Watch page did not become ready within 25s', url: location.href });
          return;
        }

        // Scroll down & back up to hydrate sidebar/comments (realistic watch DOM)
        window.scrollTo(0, 700);
        await sleep(450);
        window.scrollTo(0, 0);
        await sleep(1000);

        const extReady = document.documentElement?.getAttribute?.('data-ytho-ready') === '1';
        let storedCfg = null;
        try { storedCfg = JSON.parse(localStorage.getItem('__yt_hyperopt_cfg_v1') || 'null'); } catch {}
        let externalFsFlag = null;
        try { externalFsFlag = window.ytcfg?.get?.('EXPERIMENT_FLAGS')?.externalFullscreen ?? window.ytcfg?.get?.('EXTERNAL_FULLSCREEN') ?? null; } catch {}
        const pageMeta = {
          extReady,
          domNodes: document.getElementsByTagName('*').length,
          innerSize: window.innerWidth + 'x' + window.innerHeight,
          storedCfg,
          externalFsFlag,
          htmlAttrs: [...document.documentElement.attributes].filter((a) => a.name.startsWith('data-ytho')).map((a) => a.name + '=' + a.value),
        };

        const enters = [];
        const exits = [];
        const total = CFG.warmup + CFG.cycles;
        for (let c = 0; c < total; c++) {
          const enterRes = await runTransition(true);
          await sleep(550);
          const exitRes = await runTransition(false);
          await sleep(650);

          if (c === 0 && !enterRes.actualFs) {
            send('result', { error: 'Fullscreen did not engage', pageMeta, enterRes });
            return;
          }
          if (c >= CFG.warmup) {
            enters.push(enterRes);
            exits.push(exitRes);
          }
        }
        send('result', { ok: true, pageMeta, enters, exits });
      } catch (err) {
        send('result', { error: String(err && err.stack ? err.stack : err) });
      }
    })();
  })(${JSON.stringify(runConfig)});`;

  const contentJs = `
window.addEventListener('__ytho_fs_bench_msg__', (ev) => {
  try {
    const data = JSON.parse(ev.detail);
    browser.runtime.sendMessage({ __ythoBench: true, endpoint: data.endpoint, payload: data.payload });
  } catch {}
});
const s = document.createElement('script');
s.textContent = ${JSON.stringify(pageRunnerSrc)};
(document.head || document.documentElement).appendChild(s);
s.remove();
`;

  return buildZip({
    'manifest.json': JSON.stringify(manifest),
    'bg.js': bgJs,
    'content.js': contentJs,
  });
}

function startResultServer() {
  let resolveResult = null;
  const resultPromise = new Promise((r) => { resolveResult = r; });

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk.toString(); });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      try {
        const data = JSON.parse(body);
        if (req.url === '/log') {
          console.error('  [page-log]', data.msg);
        } else if (req.url === '/result' && resolveResult) {
          const fn = resolveResult;
          resolveResult = null;
          fn(data);
        }
      } catch {}
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port, resultPromise });
    });
  });
}

function writeTempProfile(profDir, { withExt, xpiPath, helperXpiBuf, zeroFade }) {
  const extDir = path.join(profDir, 'extensions');
  fs.mkdirSync(extDir, { recursive: true });
  fs.writeFileSync(path.join(extDir, `${HELPER_ADDON_ID}.xpi`), helperXpiBuf);
  if (withExt) {
    fs.copyFileSync(xpiPath, path.join(extDir, `${YTHO_ADDON_ID}.xpi`));
  }

  // Pre-grant MV3 host permissions for yt-hyperopt in Firefox extension-preferences.json
  if (withExt) {
    const extPrefs = {
      [YTHO_ADDON_ID]: {
        permissions: ['storage', 'tabs', 'alarms', 'declarativeNetRequest'],
        origins: ['https://www.youtube.com/*', 'https://m.youtube.com/*'],
      },
    };
    fs.writeFileSync(path.join(profDir, 'extension-preferences.json'), JSON.stringify(extPrefs));
  }

  const prefs = [
    'user_pref("xpinstall.signatures.required", false);',
    'user_pref("extensions.autoDisableScopes", 0);',
    'user_pref("extensions.enabledScopes", 15);',
    'user_pref("extensions.startupScanScopes", 15);',
    'user_pref("full-screen-api.allow-trusted-requests-only", false);',
    'user_pref("media.autoplay.default", 0);',
    'user_pref("media.volume_scale", "0.0");',
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("browser.startup.homepage_override.mstone", "ignore");',
    'user_pref("datareporting.policy.firstRunURL", "");',
    'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
    'user_pref("browser.tabs.warnOnClose", false);',
    'user_pref("browser.sessionstore.resume_from_crash", false);',
  ];
  if (zeroFade) {
    prefs.push(
      'user_pref("full-screen-api.transition-duration.enter", "0 0");',
      'user_pref("full-screen-api.transition-duration.leave", "0 0");',
      'user_pref("full-screen-api.warning.timeout", 0);',
      'user_pref("full-screen-api.warning.delay", 0);',
    );
  }
  fs.writeFileSync(path.join(profDir, 'user.js'), prefs.join('\n') + '\n');
}

async function runFirefoxConfig(bin, tmpRoot, cfg) {
  const { server, port, resultPromise } = await startResultServer();
  const profDir = path.join(tmpRoot, `ff-${cfg.name.replace(/[^a-z0-9_-]/gi, '_')}-${Date.now()}`);
  fs.mkdirSync(profDir, { recursive: true });

  const fullOverride = cfg.patch ? { configVersion: 14, ...cfg.patch } : null;
  const helperXpiBuf = buildHelperXpi(port, {
    watchUrl: WATCH_URL,
    cycles: CYCLES,
    warmup: WARMUP,
    configOverride: fullOverride,
  });

  writeTempProfile(profDir, {
    withExt: cfg.withExt,
    xpiPath: cfg.xpiPath || XPI_PATH,
    helperXpiBuf,
    zeroFade: Boolean(cfg.zeroFade),
  });

  const ffArgs = [
    '--profile', profDir,
    '--no-remote',
    '--width', '1280',
    '--height', '800',
  ];
  if (HEADLESS) ffArgs.push('--headless');
  // Open /robots.txt first so helper seeds localStorage before /watch loads
  ffArgs.push('https://www.youtube.com/robots.txt');

  const proc = spawn(bin, ffArgs, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d.toString(); });

  let timeoutId = null;
  try {
    const timeoutPromise = new Promise((resolve) => {
      timeoutId = setTimeout(() => resolve({ error: `Timeout after 75s waiting for Firefox result. stderr=${stderr.slice(-400)}` }), 75000);
    });
    const result = await Promise.race([resultPromise, timeoutPromise]);
    return { name: cfg.name, withExt: cfg.withExt, zeroFade: Boolean(cfg.zeroFade), ...result };
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
    try { proc.kill('SIGTERM'); } catch {}
    await new Promise((r) => setTimeout(r, 400));
    try { proc.kill('SIGKILL'); } catch {}
    try { server.closeAllConnections?.(); } catch {}
    server.close();
    fs.rmSync(profDir, { recursive: true, force: true });
  }
}

function stats(arr) {
  const vals = arr.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (vals.length === 0) return { n: 0, med: null, min: null, max: null, avg: null };
  const mid = Math.floor(vals.length / 2);
  const med = vals.length % 2 ? vals[mid] : +((vals[mid - 1] + vals[mid]) / 2).toFixed(1);
  const avg = +(vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(1);
  return { n: vals.length, med, min: vals[0], max: vals[vals.length - 1], avg };
}

function summarize(runs) {
  return {
    fsChangeMs: stats(runs.map((r) => r.fsChangeMs)),
    playerFinalMs: stats(runs.map((r) => r.playerFinalMs)),
    videoFinalMs: stats(runs.map((r) => r.videoFinalMs)),
    paintAfterFinalMs: stats(runs.map((r) => r.paintAfterFinalMs)),
    postFsResizeMs: stats(runs.map((r) => r.postFsResizeMs)),
    rafMaxDeltaMs: stats(runs.map((r) => r.rafMaxDeltaMs)),
    stallTotalMs: stats(runs.map((r) => r.stallTotalMs)),
    stallCount: stats(runs.map((r) => r.stallCount)),
    tbtMs: stats(runs.map((r) => r.tbtMs)),
    preFsStallMs: stats(runs.map((r) => r.preFsStallMs)),
    postFsStallMs: stats(runs.map((r) => r.postFsStallMs)),
    fsTag: runs.find((r) => r.fsTag)?.fsTag || null,
  };
}

function fmt(s) {
  return s && s.med !== null ? String(s.med) : 'n/a';
}

const BASE_CONFIGS = [
  { name: 'no_ext_default_fade', withExt: false, zeroFade: false, patch: null },
  { name: 'ext_def_default_fade', withExt: true, zeroFade: false, patch: null },
  { name: 'ext_fastFs_default_fade', withExt: true, zeroFade: false, patch: { fastFullscreen: true } },
  { name: 'no_ext_zero_fade', withExt: false, zeroFade: true, patch: null },
  { name: 'ext_def_zero_fade', withExt: true, zeroFade: true, patch: null },
  { name: 'ext_fastFs_zero_fade', withExt: true, zeroFade: true, patch: { fastFullscreen: true } },
];

const BISECT_CONFIGS = [
  { name: 'zf_ext_disabled', withExt: true, zeroFade: true, patch: { enabled: false } },
  { name: 'zf_no_flashbang', withExt: true, zeroFade: true, patch: { flashbangDefender: false } },
  { name: 'zf_no_cssContainment', withExt: true, zeroFade: true, patch: { cssContainment: false } },
  { name: 'zf_no_heavyTrans', withExt: true, zeroFade: true, patch: { disableHeavyTransitions: false } },
  { name: 'zf_no_offloadImgs', withExt: true, zeroFade: true, patch: { offloadOffscreenImages: false } },
  { name: 'zf_no_resizeGuard', withExt: true, zeroFade: true, patch: { resizeLoopGuard: false } },
  { name: 'zf_no_patchYtcfg', withExt: true, zeroFade: true, patch: { patchYtcfg: false } },
  { name: 'zf_no_watchTurbo', withExt: true, zeroFade: true, patch: { warpWatchPrefetch: false, warpBrowsePrefetch: false, warpHydrationBoost: false, instantWatchPaint: false, predictiveWatchUi: false } },
];

async function main() {
  if (!fs.existsSync(XPI_PATH)) {
    throw new Error(`XPI not found at ${XPI_PATH}. Run: bg-build node scripts/build.mjs`);
  }
  const bin = findFirefox();
  if (!bin) {
    console.error('No Firefox binary found.');
    process.exit(1);
  }

  let configs = [...BASE_CONFIGS];
  if (RUN_BISECT) configs = configs.concat(BISECT_CONFIGS);
  if (ONLY) {
    const set = new Set(ONLY.split(',').map((s) => s.trim()).filter(Boolean));
    configs = configs.filter((c) => set.has(c.name));
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ytho-ff-fs-'));
  console.error(`[ff-fs-timing] Firefox=${bin}, headless=${HEADLESS}, video=${VIDEO_ID}, cycles=${CYCLES} (+${WARMUP} warmup), xpi=${path.basename(XPI_PATH)}`);

  try {
    const results = [];
    for (const cfg of configs) {
      console.error(`[ff-fs-timing] Running ${cfg.name} ...`);
      const res = await runFirefoxConfig(bin, tmpRoot, cfg);
      if (res.error) {
        console.error(`  ERROR (${cfg.name}): ${res.error}`);
        results.push(res);
        continue;
      }
      const enter = summarize(res.enters);
      const exit = summarize(res.exits);
      results.push({ name: cfg.name, withExt: cfg.withExt, zeroFade: cfg.zeroFade, pageMeta: res.pageMeta, enter, exit, raw: res });
      console.error(
        `  ${cfg.name.padEnd(24)} extReady=${res.pageMeta?.extReady} fsEl=${enter.fsTag}` +
        ` | ENTER fs=${fmt(enter.fsChangeMs)}ms size=${fmt(enter.playerFinalMs)}ms paint=${fmt(enter.paintAfterFinalMs)}ms postFs=${fmt(enter.postFsResizeMs)}ms rAFmax=${fmt(enter.rafMaxDeltaMs)}ms stall=${fmt(enter.stallTotalMs)}ms` +
        ` | EXIT fs=${fmt(exit.fsChangeMs)}ms size=${fmt(exit.playerFinalMs)}ms paint=${fmt(exit.paintAfterFinalMs)}ms postFs=${fmt(exit.postFsResizeMs)}ms rAFmax=${fmt(exit.rafMaxDeltaMs)}ms stall=${fmt(exit.stallTotalMs)}ms`
      );
    }

    if (JSON_OUT) {
      console.log(JSON.stringify({ video: WATCH_URL, headless: HEADLESS, cycles: CYCLES, xpi: XPI_PATH, results }, null, 2));
      return;
    }

    console.log(`\n=== Firefox Fullscreen Enter/Exit Timing (${WATCH_URL}, headless=${HEADLESS}, N=${CYCLES} cycles) ===`);
    console.log(
      'Config'.padEnd(25) +
      ' | ext | fsTarget        ' +
      ' | ENTER fsChg / pSize / paint / postFs / rAFmax / stall(TBT)' +
      ' | EXIT  fsChg / pSize / paint / postFs / rAFmax / stall(TBT)'
    );
    console.log('-'.repeat(170));
    for (const r of results) {
      if (r.error) {
        console.log(`${r.name.padEnd(25)} | ERROR: ${r.error}`);
        continue;
      }
      const fmtSide = (s) =>
        `${fmt(s.fsChangeMs).padStart(5)} / ${fmt(s.playerFinalMs).padStart(5)} / ${fmt(s.paintAfterFinalMs).padStart(5)} / ${fmt(s.postFsResizeMs).padStart(6)} / ${fmt(s.rafMaxDeltaMs).padStart(6)} / ${fmt(s.stallTotalMs).padStart(5)}(${fmt(s.tbtMs)})`;
      console.log(
        `${r.name.padEnd(25)} | ${String(Boolean(r.pageMeta?.extReady)).padEnd(3)} | ${String(r.enter.fsTag || '-').padEnd(15)}` +
        ` | ${fmtSide(r.enter).padEnd(57)} | ${fmtSide(r.exit)}`
      );
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[ff-fs-timing] FAILED:', err);
  process.exit(1);
});
