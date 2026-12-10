#!/usr/bin/env node
/**
 * Cold new-tab YouTube /watch load profiler for yt-hyperopt.
 * Measures WITH vs WITHOUT extension (interleaved) in real Chromium/Brave via CDP:
 *   - navigationStart -> DOMContentLoaded
 *   - navigationStart -> first <video> playing / currentTime > 0
 *   - navigationStart -> ytd-watch-flexy visible
 *   - LCP (largest-contentful-paint)
 *   - Total Long Task ms & count
 *   - Main-thread CPU time in extension content scripts (core.js / bridge.js) via V8 Profiler
 *   - /youtubei/v1/player & /youtubei/v1/next network + resource timing
 *   - Feature-flag bisect mode (--bisect)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

const DEFAULT_VIDEO = 'jNQXAC9IVRw';
const args = process.argv.slice(2);
const getArg = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const EXT_DIR = path.resolve(getArg('ext-dir', path.join(ROOT, 'dist', 'chromium-extension')));
const ROUNDS = Number(getArg('rounds', '5'));
const VIDEO_ID = getArg('video', DEFAULT_VIDEO);
const WATCH_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`;
const RUN_BISECT = args.includes('--bisect');
const JSON_OUT = args.includes('--json');

function findBrowser() {
  for (const bin of ['/usr/bin/brave', '/usr/bin/chromium', '/usr/bin/google-chrome']) {
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.events = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        const handlers = this.events.get(msg.method);
        if (handlers) for (const fn of handlers) fn(msg.params, msg.sessionId);
      }
    });
  }
  send(method, params = {}, sessionId = undefined) {
    const id = ++this.id;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 25000);
      this.pending.set(id, {
        resolve: (r) => { clearTimeout(timer); resolve(r); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify(payload));
    });
  }
  on(method, fn) {
    if (!this.events.has(method)) this.events.set(method, []);
    this.events.get(method).push(fn);
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

async function launchBrowser(bin, userDataDir, withExt) {
  const flags = [
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-gpu',
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
  ];
  if (withExt) {
    flags.push(`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`);
  } else {
    flags.push('--disable-extensions');
  }
  flags.push('about:blank');

  const proc = spawn(bin, flags, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Browser launch timeout:\n${stderr}`)), 20000);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Browser exited early (${code}):\n${stderr}`));
    });
  });
  return { proc, wsUrl };
}

async function closeBrowser(proc, cdp) {
  if (cdp) cdp.close();
  if (proc) {
    proc.kill('SIGKILL');
    await new Promise((r) => proc.once('exit', r));
  }
}

// Injected at document_start before page scripts to record milestones cleanly
const PROBE_SCRIPT = `(() => {
  if (window.__YTHO_BENCH_PROBE__) return;
  const state = (window.__YTHO_BENCH_PROBE__ = {
    lcpMs: null,
    longTaskMs: 0,
    longTaskCount: 0,
    longTasks: [],
    flexyVisibleMs: null,
    videoPlayingMs: null,
    videoCurrentTimeMs: null,
    videoReadyState2Ms: null,
    coreReadyMs: null,
    finalUrl: null,
  });

  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) state.lcpMs = e.startTime;
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch {}

  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        state.longTaskMs += e.duration;
        state.longTaskCount += 1;
        state.longTasks.push({ start: Math.round(e.startTime), dur: Math.round(e.duration) });
      }
    }).observe({ type: 'longtask', buffered: true });
  } catch {}

  window.addEventListener('yt-hyperopt:ready', () => {
    if (state.coreReadyMs === null) state.coreReadyMs = performance.now();
  }, { once: true });

  const checkDom = () => {
    const now = performance.now();
    if (state.coreReadyMs === null && document.documentElement?.getAttribute?.('data-ytho-ready') === '1') {
      state.coreReadyMs = now;
    }
    if (state.flexyVisibleMs === null) {
      const flexy = document.querySelector('ytd-watch-flexy');
      if (flexy) {
        const rect = flexy.getBoundingClientRect();
        if (rect.height > 0 && rect.width > 0) state.flexyVisibleMs = now;
      }
    }
    const video = document.querySelector('video.html5-main-video, video');
    if (video) {
      if (state.videoReadyState2Ms === null && video.readyState >= 2) {
        state.videoReadyState2Ms = now;
      }
      if (state.videoCurrentTimeMs === null && video.currentTime > 0) {
        state.videoCurrentTimeMs = now;
      }
      if (!video.__ythoBenchBound) {
        video.__ythoBenchBound = true;
        video.addEventListener('playing', () => {
          if (state.videoPlayingMs === null) state.videoPlayingMs = performance.now();
        }, { once: true });
        video.addEventListener('timeupdate', () => {
          if (state.videoCurrentTimeMs === null && video.currentTime > 0) {
            state.videoCurrentTimeMs = performance.now();
          }
        });
      }
    }
    if (state.flexyVisibleMs === null || state.videoCurrentTimeMs === null || state.videoPlayingMs === null) {
      requestAnimationFrame(checkDom);
    }
  };
  requestAnimationFrame(checkDom);
})();`;

function analyzeCpuProfile(profile) {
  if (!profile || !Array.isArray(profile.nodes) || !Array.isArray(profile.samples)) {
    return { totalMs: 0, coreMs: 0, bridgeMs: 0, extOtherMs: 0, topExtFns: [] };
  }
  const nodeMap = new Map();
  for (const n of profile.nodes) nodeMap.set(n.id, n);

  const timeDeltas = profile.timeDeltas || [];
  let totalUs = 0;
  let coreUs = 0;
  let bridgeUs = 0;
  let extOtherUs = 0;
  const fnUs = new Map();

  for (let i = 0; i < profile.samples.length; i++) {
    const dt = timeDeltas[i] || 0;
    const node = nodeMap.get(profile.samples[i]);
    if (!node || !node.callFrame) continue;
    const cf = node.callFrame;
    const fnName = cf.functionName || '(anonymous)';
    if (fnName === '(idle)' || fnName === '(program)') continue;
    totalUs += dt;
    const url = cf.url || '';
    if (url.includes('core.js')) {
      coreUs += dt;
      const key = `${fnName}@${cf.lineNumber + 1}:${cf.columnNumber + 1}`;
      fnUs.set(key, (fnUs.get(key) || 0) + dt);
    } else if (url.includes('bridge.js')) {
      bridgeUs += dt;
      const key = `bridge:${fnName}@${cf.lineNumber + 1}:${cf.columnNumber + 1}`;
      fnUs.set(key, (fnUs.get(key) || 0) + dt);
    } else if (url.startsWith('chrome-extension://')) {
      extOtherUs += dt;
    }
  }

  const topExtFns = [...fnUs.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([fn, us]) => ({ fn, ms: +(us / 1000).toFixed(2) }));

  return {
    totalMs: +(totalUs / 1000).toFixed(2),
    coreMs: +(coreUs / 1000).toFixed(2),
    bridgeMs: +(bridgeUs / 1000).toFixed(2),
    extOtherMs: +(extOtherUs / 1000).toFixed(2),
    topExtFns,
  };
}

async function runSingleMeasurement(bin, userDataDir, withExt, configOverride = null) {
  const { proc, wsUrl } = await launchBrowser(bin, userDataDir, withExt);
  const cdp = new CdpClient(wsUrl);
  try {
    await cdp.ready;

    // If configOverride is provided and withExt is true, write it to chrome.storage.local via SW
    if (withExt && configOverride) {
      let sw = null;
      for (let i = 0; i < 40; i++) {
        const { targetInfos } = await cdp.send('Target.getTargets');
        sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'));
        if (sw) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (sw) {
        const { sessionId: swSid } = await cdp.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
        await cdp.send('Runtime.enable', {}, swSid);
        await cdp.send('Runtime.evaluate', {
          expression: `chrome.storage.local.set({ ytHyperOptConfig: ${JSON.stringify(configOverride)} })`,
          awaitPromise: true,
        }, swSid);
      }
    }

    // Create a fresh tab (cold new-tab /watch load)
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Network.enable', {}, sessionId);
    await cdp.send('Profiler.enable', {}, sessionId);
    await cdp.send('Profiler.setSamplingInterval', { interval: 100 }, sessionId);

    // If configOverride is provided, also seed localStorage before core.js runs
    if (withExt && configOverride) {
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `try { localStorage.setItem('__yt_hyperopt_cfg_v1', ${JSON.stringify(JSON.stringify(configOverride))}); } catch {}`,
      }, sessionId);
    }

    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PROBE_SCRIPT }, sessionId);

    const netRequests = new Map();
    let docNavStartTs = null;

    cdp.on('Network.requestWillBeSent', (params, sid) => {
      if (sid !== sessionId) return;
      if (params.type === 'Document' && docNavStartTs === null && params.request.url.includes('youtube.com/watch')) {
        docNavStartTs = params.timestamp;
      }
      const u = params.request.url;
      if (u.includes('/youtubei/v1/player') || u.includes('/youtubei/v1/next')) {
        netRequests.set(params.requestId, {
          url: u.includes('/youtubei/v1/player') ? 'player' : 'next',
          startTs: params.timestamp,
          endTs: null,
          status: null,
        });
      }
    });
    cdp.on('Network.responseReceived', (params, sid) => {
      if (sid !== sessionId) return;
      const rec = netRequests.get(params.requestId);
      if (rec) rec.status = params.response.status;
    });
    cdp.on('Network.loadingFinished', (params, sid) => {
      if (sid !== sessionId) return;
      const rec = netRequests.get(params.requestId);
      if (rec) rec.endTs = params.timestamp;
    });

    await cdp.send('Profiler.start', {}, sessionId);
    await cdp.send('Page.navigate', { url: WATCH_URL }, sessionId);

    // Wait until video is playing/currentTime>0 + flexy visible, or 15s max
    const deadline = Date.now() + 15000;
    let probe = null;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      const ev = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const p = window.__YTHO_BENCH_PROBE__ || {};
          const nav = performance.getEntriesByType('navigation')[0];
          return {
            url: location.href,
            readyState: document.readyState,
            dclMs: nav ? nav.domContentLoadedEventEnd : null,
            loadMs: nav ? nav.loadEventEnd : null,
            flexyVisibleMs: p.flexyVisibleMs,
            videoPlayingMs: p.videoPlayingMs,
            videoCurrentTimeMs: p.videoCurrentTimeMs,
            videoReadyState2Ms: p.videoReadyState2Ms,
            lcpMs: p.lcpMs,
            longTaskMs: p.longTaskMs,
            longTaskCount: p.longTaskCount,
            coreReadyMs: p.coreReadyMs,
          };
        })()`,
        returnByValue: true,
      }, sessionId).catch(() => null);
      probe = ev?.result?.value;
      if (probe && probe.dclMs > 0 && probe.flexyVisibleMs !== null && (probe.videoPlayingMs !== null || probe.videoCurrentTimeMs !== null)) {
        // Give 600ms extra to capture trailing long tasks & LCP
        await new Promise((r) => setTimeout(r, 600));
        break;
      }
    }

    const { profile } = await cdp.send('Profiler.stop', {}, sessionId);
    const cpu = analyzeCpuProfile(profile);

    // Final snapshot including resource timing for /youtubei/v1/player and /next
    const finalEv = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const p = window.__YTHO_BENCH_PROBE__ || {};
        const nav = performance.getEntriesByType('navigation')[0];
        const res = performance.getEntriesByType('resource')
          .filter(r => r.name.includes('/youtubei/v1/player') || r.name.includes('/youtubei/v1/next'))
          .map(r => ({
            api: r.name.includes('/youtubei/v1/player') ? 'player' : 'next',
            startMs: Math.round(r.startTime),
            endMs: Math.round(r.responseEnd),
            durMs: Math.round(r.duration),
          }));
        return {
          url: location.href,
          dclMs: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
          loadMs: nav ? Math.round(nav.loadEventEnd) : null,
          flexyVisibleMs: p.flexyVisibleMs !== null ? Math.round(p.flexyVisibleMs) : null,
          videoPlayingMs: p.videoPlayingMs !== null ? Math.round(p.videoPlayingMs) : null,
          videoCurrentTimeMs: p.videoCurrentTimeMs !== null ? Math.round(p.videoCurrentTimeMs) : null,
          videoReadyState2Ms: p.videoReadyState2Ms !== null ? Math.round(p.videoReadyState2Ms) : null,
          lcpMs: p.lcpMs !== null ? Math.round(p.lcpMs) : null,
          longTaskMs: Math.round(p.longTaskMs || 0),
          longTaskCount: p.longTaskCount || 0,
          coreReadyMs: p.coreReadyMs !== null ? Math.round(p.coreReadyMs) : null,
          ytApiResources: res,
        };
      })()`,
      returnByValue: true,
    }, sessionId);

    const metrics = finalEv.result.value;
    const netYtApi = [...netRequests.values()].map((r) => ({
      api: r.url,
      startMs: docNavStartTs ? Math.round((r.startTs - docNavStartTs) * 1000) : null,
      endMs: docNavStartTs && r.endTs ? Math.round((r.endTs - docNavStartTs) * 1000) : null,
      durMs: r.endTs ? Math.round((r.endTs - r.startTs) * 1000) : null,
      status: r.status,
    }));

    return { ...metrics, cpu, netYtApi };
  } finally {
    await closeBrowser(proc, cdp);
  }
}

function stats(arr) {
  const vals = arr.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (vals.length === 0) return { n: 0, med: null, min: null, max: null };
  const mid = Math.floor(vals.length / 2);
  const med = vals.length % 2 ? vals[mid] : Math.round((vals[mid - 1] + vals[mid]) / 2);
  return { n: vals.length, med, min: vals[0], max: vals[vals.length - 1] };
}

function fmtStat(s) {
  if (s.n === 0) return 'n/a';
  return `${s.med} (${s.min}..${s.max})`;
}

function copyProfileClean(src, dst) {
  fs.cpSync(src, dst, { recursive: true });
  for (const lock of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try { fs.rmSync(path.join(dst, lock), { force: true }); } catch {}
  }
}

async function warmupProfile(bin, baseProfile) {
  const { proc, wsUrl } = await launchBrowser(bin, baseProfile, false);
  const cdp = new CdpClient(wsUrl);
  try {
    await cdp.ready;
    const { targetId } = await cdp.send('Target.createTarget', { url: 'https://www.youtube.com/' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, sessionId);
    await new Promise((r) => setTimeout(r, 3000));
  } finally {
    await closeBrowser(proc, cdp);
  }
}

async function main() {
  if (!fs.existsSync(path.join(EXT_DIR, 'manifest.json'))) {
    throw new Error('dist/chromium-extension/ not built. Run: bg-build node scripts/build.mjs');
  }
  const bin = findBrowser();
  if (!bin) {
    console.error('No Chromium/Brave binary found.');
    process.exit(1);
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ytho-cold-watch-'));
  const baseProfile = path.join(tmpRoot, 'base');
  const profWith = path.join(tmpRoot, 'with');
  const profWithout = path.join(tmpRoot, 'without');

  try {
    console.error(`[cold-watch] Warming up base profile on https://www.youtube.com/ ...`);
    await warmupProfile(bin, baseProfile);
    copyProfileClean(baseProfile, profWith);
    copyProfileClean(baseProfile, profWithout);

    const withRuns = [];
    const withoutRuns = [];

    for (let i = 1; i <= ROUNDS; i++) {
      console.error(`[cold-watch] Round ${i}/${ROUNDS}: WITH extension...`);
      const rWith = await runSingleMeasurement(bin, profWith, true);
      withRuns.push(rWith);
      console.error(`  WITH:    DCL=${rWith.dclMs}ms flexy=${rWith.flexyVisibleMs}ms play=${rWith.videoPlayingMs ?? rWith.videoCurrentTimeMs}ms LCP=${rWith.lcpMs}ms LT=${rWith.longTaskMs}ms coreCPU=${rWith.cpu.coreMs}ms url=${rWith.url.slice(0, 50)}`);

      console.error(`[cold-watch] Round ${i}/${ROUNDS}: WITHOUT extension...`);
      const rWithout = await runSingleMeasurement(bin, profWithout, false);
      withoutRuns.push(rWithout);
      console.error(`  WITHOUT: DCL=${rWithout.dclMs}ms flexy=${rWithout.flexyVisibleMs}ms play=${rWithout.videoPlayingMs ?? rWithout.videoCurrentTimeMs}ms LCP=${rWithout.lcpMs}ms LT=${rWithout.longTaskMs}ms url=${rWithout.url.slice(0, 50)}`);
    }

    const summary = {
      video: WATCH_URL,
      rounds: ROUNDS,
      with: {
        dclMs: stats(withRuns.map((r) => r.dclMs)),
        flexyVisibleMs: stats(withRuns.map((r) => r.flexyVisibleMs)),
        videoPlayingMs: stats(withRuns.map((r) => r.videoPlayingMs ?? r.videoCurrentTimeMs)),
        lcpMs: stats(withRuns.map((r) => r.lcpMs)),
        longTaskMs: stats(withRuns.map((r) => r.longTaskMs)),
        coreCpuMs: stats(withRuns.map((r) => r.cpu.coreMs)),
        bridgeCpuMs: stats(withRuns.map((r) => r.cpu.bridgeMs)),
        coreReadyMs: stats(withRuns.map((r) => r.coreReadyMs)),
      },
      without: {
        dclMs: stats(withoutRuns.map((r) => r.dclMs)),
        flexyVisibleMs: stats(withoutRuns.map((r) => r.flexyVisibleMs)),
        videoPlayingMs: stats(withoutRuns.map((r) => r.videoPlayingMs ?? r.videoCurrentTimeMs)),
        lcpMs: stats(withoutRuns.map((r) => r.lcpMs)),
        longTaskMs: stats(withoutRuns.map((r) => r.longTaskMs)),
      },
      withRuns,
      withoutRuns,
    };

    if (JSON_OUT) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(`\n=== Cold New-Tab /watch (${WATCH_URL}, ${ROUNDS} interleaved rounds) ===`);
      console.log(`Metric                | WITH ext (med, min..max) | WITHOUT ext (med, min..max) | Delta`);
      console.log(`----------------------+--------------------------+-----------------------------+------`);
      for (const [label, key] of [
        ['DOMContentLoaded (ms)', 'dclMs'],
        ['ytd-watch-flexy (ms) ', 'flexyVisibleMs'],
        ['video playing (ms)   ', 'videoPlayingMs'],
        ['LCP (ms)             ', 'lcpMs'],
        ['Long tasks total (ms)', 'longTaskMs'],
      ]) {
        const w = summary.with[key];
        const wo = summary.without[key];
        const delta = w.med !== null && wo.med !== null ? `${w.med - wo.med >= 0 ? '+' : ''}${w.med - wo.med}ms` : 'n/a';
        console.log(`${label} | ${fmtStat(w).padEnd(24)} | ${fmtStat(wo).padEnd(27)} | ${delta}`);
      }
      console.log(`core.js CPU (ms)      | ${fmtStat(summary.with.coreCpuMs)}`);
      console.log(`bridge.js CPU (ms)    | ${fmtStat(summary.with.bridgeCpuMs)}`);
      console.log(`core ready (ms)       | ${fmtStat(summary.with.coreReadyMs)}`);

      // Aggregate top extension functions across runs
      const fnTotals = new Map();
      for (const r of withRuns) {
        for (const f of r.cpu.topExtFns) {
          fnTotals.set(f.fn, (fnTotals.get(f.fn) || 0) + f.ms);
        }
      }
      const topFns = [...fnTotals.entries()]
        .map(([fn, sum]) => ({ fn, avgMs: +(sum / withRuns.length).toFixed(2) }))
        .sort((a, b) => b.avgMs - a.avgMs)
        .slice(0, 8);
      if (topFns.length) {
        console.log(`\nTop extension CPU functions (avg ms/run):`);
        for (const f of topFns) console.log(`  ${f.avgMs}ms  ${f.fn}`);
      }

      // Summarize /youtubei/v1/player and /next resource timing
      const showApi = (name, runs) => {
        const entries = runs.flatMap((r) => r.netYtApi);
        const byApi = { player: [], next: [] };
        for (const e of entries) if (byApi[e.api]) byApi[e.api].push(e);
        console.log(`\n/youtubei/v1/ network (${name}): player=${byApi.player.length} calls, next=${byApi.next.length} calls`);
        for (const api of ['player', 'next']) {
          if (byApi[api].length) {
            const endS = stats(byApi[api].map((e) => e.endMs));
            const durS = stats(byApi[api].map((e) => e.durMs));
            console.log(`  ${api}: resolveEnd=${fmtStat(endS)}ms, dur=${fmtStat(durS)}ms`);
          }
        }
      };
      showApi('WITH', withRuns);
      showApi('WITHOUT', withoutRuns);
    }

    if (RUN_BISECT) {
      console.log(`\n=== Feature-Flag Bisect (3 runs each, disabling 1 group at a time) ===`);
      const groups = [
        { name: 'all_disabled (enabled:false)', patch: { enabled: false } },
        { name: 'no_watch_turbo', patch: { warpWatchPrefetch: false, warpBrowsePrefetch: false, warpHydrationBoost: false, instantWatchPaint: false, predictiveWatchUi: false } },
        { name: 'no_player_shield', patch: { proactiveAdShield: false } },
        { name: 'no_payload_trimmer', patch: { trimWatchPayload: false, cleanMenus: false } },
        { name: 'no_ytcfg_patcher', patch: { patchYtcfg: false } },
        { name: 'no_sponsorblock', patch: { sponsorBlock: false } },
        { name: 'no_flashbang', patch: { flashbangDefender: false } },
        { name: 'no_dom_opts', patch: { offloadOffscreenImages: false, cssContainment: false, disableAmbientMode: false, disableLottieAnimations: false, disableRipples: false, disableHeavyTransitions: false } },
      ];
      for (const g of groups) {
        const gProf = path.join(tmpRoot, `bisect-${g.name.replace(/[^a-z0-9]/gi, '_')}`);
        copyProfileClean(baseProfile, gProf);
        const runs = [];
        for (let r = 0; r < 3; r++) {
          runs.push(await runSingleMeasurement(bin, gProf, true, g.patch));
        }
        const dcl = stats(runs.map((x) => x.dclMs));
        const flexy = stats(runs.map((x) => x.flexyVisibleMs));
        const play = stats(runs.map((x) => x.videoPlayingMs ?? x.videoCurrentTimeMs));
        const lt = stats(runs.map((x) => x.longTaskMs));
        const cpu = stats(runs.map((x) => x.cpu.coreMs));
        console.log(`${g.name.padEnd(28)} | DCL=${fmtStat(dcl)} | flexy=${fmtStat(flexy)} | play=${fmtStat(play)} | LT=${fmtStat(lt)} | coreCPU=${fmtStat(cpu)}`);
      }
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[cold-watch] FAILED:', err);
  process.exit(1);
});
