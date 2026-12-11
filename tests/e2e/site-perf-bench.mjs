#!/usr/bin/env node
/**
 * Multi-scenario real-browser YouTube performance benchmark harness for yt-hyperopt.
 * Uses zero-dep Node + Chromium/Brave CDP (--headless=new) with interleaved rounds.
 *
 * Usage:
 *   bench-run node tests/e2e/site-perf-bench.mjs [options]
 *
 * Options:
 *   --rounds=N                 Interleaved rounds (default: 3)
 *   --modes=no-ext,ext         Comma-separated modes (default: no-ext,ext)
 *   --ext-dir=<path>           Extension dir for 'ext' mode (default: dist/chromium-extension)
 *   --ext-a=<path>             Extension dir A (enables A/B mode instead of no-ext,ext)
 *   --ext-b=<path>             Extension dir B (for A/B mode)
 *   --label-a=<name>           Label for ext-a (default: baseline)
 *   --label-b=<name>           Label for ext-b (default: optimized)
 *   --scenarios=<csv>          cold-home,cold-watch,spa-home-watch,spa-watch-watch,scroll-inp
 *   --video=<id>               Watch video ID (default: jNQXAC9IVRw)
 *   --json                     Print JSON summary to stdout
 *   --out=<path>               Write full JSON report to file
 */
import fs from 'node:fs';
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

const ROUNDS = Math.max(1, Number(getArg('rounds', '3')));
const VIDEO_ID = getArg('video', 'jNQXAC9IVRw');
const HOME_URL = 'https://www.youtube.com/';
const WATCH_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`;
const EXT_DIR = path.resolve(getArg('ext-dir', path.join(ROOT, 'dist', 'chromium-extension')));
const EXT_A = getArg('ext-a', '');
const EXT_B = getArg('ext-b', '');
const LABEL_A = getArg('label-a', 'baseline');
const LABEL_B = getArg('label-b', 'optimized');
const JSON_OUT = args.includes('--json');
const OUT_PATH = getArg('out', '');

const ALL_SCENARIOS = ['cold-home', 'cold-watch', 'spa-home-watch', 'spa-watch-watch', 'scroll-inp'];
const SCENARIOS = getArg('scenarios', ALL_SCENARIOS.join(','))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function buildModes() {
  if (EXT_A && EXT_B) {
    return [
      { id: LABEL_A, extDir: path.resolve(EXT_A) },
      { id: LABEL_B, extDir: path.resolve(EXT_B) },
    ];
  }
  const raw = getArg('modes', 'no-ext,ext').split(',').map((s) => s.trim()).filter(Boolean);
  return raw.map((id) => ({
    id,
    extDir: id === 'no-ext' ? null : EXT_DIR,
  }));
}

function findBrowser() {
  for (const bin of ['/usr/bin/brave', '/home/eren/.local/bin/brave', '/usr/bin/chromium', '/usr/bin/google-chrome']) {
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

async function launchBrowser(bin, userDataDir, extDir) {
  const flags = [
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-gpu',
    '--window-size=1440,900',
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
  ];
  if (extDir) {
    flags.push(`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`);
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

  const cdp = new CdpClient(wsUrl);
  await cdp.ready;
  return { proc, cdp };
}

async function closeBrowser(proc, cdp) {
  try { await cdp.send('Browser.close'); } catch {}
  cdp.close();
  await new Promise((resolve) => {
    const t = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 3000);
    proc.on('exit', () => { clearTimeout(t); resolve(); });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function median(arr) {
  const nums = arr.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

function stats(arr) {
  const nums = arr.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return { med: null, min: null, max: null, n: 0 };
  return {
    med: Math.round(median(nums) * 100) / 100,
    min: Math.round(nums[0] * 100) / 100,
    max: Math.round(nums[nums.length - 1] * 100) / 100,
    n: nums.length,
  };
}

function extractCoreCpuMs(profile) {
  if (!profile || !Array.isArray(profile.nodes) || !Array.isArray(profile.samples)) return 0;
  const nodes = new Map(profile.nodes.map((n) => [n.id, n]));
  const deltas = profile.timeDeltas || [];
  let us = 0;
  for (let i = 0; i < profile.samples.length; i++) {
    const node = nodes.get(profile.samples[i]);
    const url = node?.callFrame?.url || '';
    if (url.includes('core.js') || url.includes('core-deferred.js')) {
      us += deltas[i] || 0;
    }
  }
  return Math.round((us / 1000) * 100) / 100;
}

const OBSERVER_INIT_SCRIPT = `(() => {
  if (window.__ythoBench) return;
  const b = window.__ythoBench = {
    fcp: null,
    lcp: null,
    longTasksMs: 0,
    longTaskCount: 0,
    navFinishAt: null,
    interactions: [],
  };
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.name === 'first-contentful-paint' && b.fcp === null) b.fcp = e.startTime;
      }
    }).observe({ type: 'paint', buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      const entries = list.getEntries();
      if (entries.length) b.lcp = entries[entries.length - 1].startTime;
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        b.longTasksMs += e.duration;
        b.longTaskCount += 1;
      }
    }).observe({ type: 'longtask', buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.interactionId || e.duration >= 16) b.interactions.push(e.duration);
      }
    }).observe({ type: 'event', buffered: true, durationThreshold: 16 });
  } catch {}
  document.addEventListener('yt-navigate-finish', () => {
    b.navFinishAt = performance.now();
  }, true);
})();`;

async function createMeasuredTab(cdp) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Performance.enable', {}, sessionId);
  await cdp.send('Network.enable', {}, sessionId);
  await cdp.send('Profiler.enable', {}, sessionId);
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: OBSERVER_INIT_SCRIPT }, sessionId);
  return { targetId, sessionId };
}

async function getHeapAndDom(cdp, sessionId) {
  const { metrics } = await cdp.send('Performance.getMetrics', {}, sessionId);
  const map = Object.fromEntries(metrics.map((m) => [m.name, m.value]));
  const evalRes = await cdp.send('Runtime.evaluate', {
    expression: 'document.getElementsByTagName("*").length',
    returnByValue: true,
  }, sessionId);
  return {
    domNodes: evalRes.result?.value ?? null,
    jsHeapMB: map.JSHeapUsedSize ? Math.round((map.JSHeapUsedSize / (1024 * 1024)) * 100) / 100 : null,
  };
}

async function measureColdHome(cdp) {
  const tab = await createMeasuredTab(cdp);
  const { sessionId } = tab;
  await cdp.send('Profiler.start', {}, sessionId);
  await cdp.send('Page.navigate', { url: HOME_URL }, sessionId);

  const deadline = Date.now() + 18000;
  let firstCardMs = null;
  let feedHydratedMs = null;
  while (Date.now() < deadline) {
    const res = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const nav = performance.getEntriesByType('navigation')[0];
        const cards = Array.from(document.querySelectorAll('ytd-rich-item-renderer, ytd-video-renderer'));
        let visCards = 0;
        for (const c of cards) {
          const r = c.getBoundingClientRect();
          if (r.width > 50 && r.height > 50) visCards++;
        }
        const card = document.querySelector('ytd-rich-item-renderer a#thumbnail img, ytd-rich-item-renderer yt-thumbnail-view-model img, ytd-rich-item-renderer img.ytCoreImageHost');
        const cardReady = !!(card && card.complete && card.naturalWidth > 0);
        return {
          dcl: nav ? nav.domContentLoadedEventEnd : 0,
          load: nav ? nav.loadEventEnd : 0,
          visCards,
          cardReady,
          now: performance.now(),
        };
      })()`,
      returnByValue: true,
    }, sessionId);
    const v = res.result?.value || {};
    if ((v.cardReady || v.visCards >= 1) && firstCardMs === null) firstCardMs = Math.round(v.now);
    if (v.visCards >= 6 && feedHydratedMs === null) feedHydratedMs = Math.round(v.now);
    if (v.dcl > 0 && firstCardMs !== null && (feedHydratedMs !== null || v.now > 6500) && v.now > Math.max(2500, firstCardMs + 600)) break;
    await sleep(120);
  }

  const prof = await cdp.send('Profiler.stop', {}, sessionId);
  const coreCpuMs = extractCoreCpuMs(prof.profile);
  const res = await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      const b = window.__ythoBench || {};
      return {
        responseEndMs: nav ? Math.round(nav.responseEnd) : null,
        dcl: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
        fcp: b.fcp !== null ? Math.round(b.fcp) : null,
        lcp: b.lcp !== null ? Math.round(b.lcp) : null,
        longTasksMs: Math.round(b.longTasksMs || 0),
        longTaskCount: b.longTaskCount || 0,
        cardCount: document.querySelectorAll('ytd-rich-item-renderer, ytd-video-renderer').length,
      };
    })()`,
    returnByValue: true,
  }, sessionId);
  const fin = res.result?.value || {};
  const postResponseToFirstCardMs = (firstCardMs !== null && fin.responseEndMs !== null) ? Math.max(0, firstCardMs - fin.responseEndMs) : null;
  const postResponseToHydratedMs = (feedHydratedMs !== null && fin.responseEndMs !== null) ? Math.max(0, feedHydratedMs - fin.responseEndMs) : null;
  const postDclToFirstCardMs = (firstCardMs !== null && fin.dcl !== null) ? Math.max(0, firstCardMs - fin.dcl) : null;
  const postDclToHydratedMs = (feedHydratedMs !== null && fin.dcl !== null) ? Math.max(0, feedHydratedMs - fin.dcl) : null;
  const mem = await getHeapAndDom(cdp, sessionId);
  return {
    tab,
    metrics: {
      ...fin,
      firstCardMs,
      feedHydratedMs,
      postResponseToFirstCardMs,
      postResponseToHydratedMs,
      postDclToFirstCardMs,
      postDclToHydratedMs,
      coreCpuMs,
      ...mem,
    },
  };
}

async function measureColdWatch(cdp) {
  const tab = await createMeasuredTab(cdp);
  const { sessionId } = tab;
  let nextCalls = 0;
  let playerCalls = 0;
  cdp.on('Network.requestWillBeSent', (p, sid) => {
    if (sid !== sessionId) return;
    const u = p.request?.url || '';
    if (u.includes('/youtubei/v1/next')) nextCalls++;
    else if (u.includes('/youtubei/v1/player')) playerCalls++;
  });

  await cdp.send('Profiler.start', {}, sessionId);
  await cdp.send('Page.navigate', { url: WATCH_URL }, sessionId);

  const deadline = Date.now() + 20000;
  let flexyMs = null;
  let playMs = null;
  while (Date.now() < deadline) {
    const res = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const nav = performance.getEntriesByType('navigation')[0];
        const flexy = document.querySelector('ytd-watch-flexy');
        const flexyVis = !!(flexy && flexy.offsetHeight > 100);
        const vid = document.querySelector('video.html5-main-video');
        const playing = !!(vid && vid.readyState >= 2 && vid.currentTime > 0);
        return { dcl: nav ? nav.domContentLoadedEventEnd : 0, flexyVis, playing, now: performance.now() };
      })()`,
      returnByValue: true,
    }, sessionId);
    const v = res.result?.value || {};
    if (v.flexyVis && flexyMs === null) flexyMs = Math.round(v.now);
    if (v.playing && playMs === null) playMs = Math.round(v.now);
    if (v.dcl > 0 && flexyMs !== null && (playMs !== null || v.now > 6500) && v.now > 3000) break;
    await sleep(100);
  }

  const prof = await cdp.send('Profiler.stop', {}, sessionId);
  const coreCpuMs = extractCoreCpuMs(prof.profile);
  const res = await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      const b = window.__ythoBench || {};
      return {
        dcl: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
        fcp: b.fcp !== null ? Math.round(b.fcp) : null,
        lcp: b.lcp !== null ? Math.round(b.lcp) : null,
        longTasksMs: Math.round(b.longTasksMs || 0),
        longTaskCount: b.longTaskCount || 0,
      };
    })()`,
    returnByValue: true,
  }, sessionId);
  const mem = await getHeapAndDom(cdp, sessionId);
  return {
    tab,
    metrics: {
      ...res.result?.value,
      flexyMs,
      playMs,
      coreCpuMs,
      nextCalls,
      playerCalls,
      ...mem,
    },
  };
}

async function measureSpaClick(cdp, sessionId, selector) {
  const targetRes = await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      const links = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
      for (const a of links) {
        const href = a.getAttribute('href') || '';
        if (!href.includes('/watch?v=')) continue;
        const r = a.getBoundingClientRect();
        if (r.width >= 40 && r.height >= 20 && r.top >= 0 && r.bottom <= window.innerHeight) {
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), href };
        }
      }
      return null;
    })()`,
    returnByValue: true,
  }, sessionId);
  const pt = targetRes.result?.value;
  if (!pt) return { navFinishMs: null, playMs: null, longTasksMs: null, domNodes: null, jsHeapMB: null };

  // Hover 250ms before click to exercise hover prefetch
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y }, sessionId);
  await sleep(250);

  const preRes = await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      const b = window.__ythoBench || {};
      b.navFinishAt = null;
      const vid = document.querySelector('video.html5-main-video');
      return {
        t0: performance.now(),
        lt0: b.longTasksMs || 0,
        prevUrl: location.href,
        prevSrc: vid ? vid.currentSrc : '',
      };
    })()`,
    returnByValue: true,
  }, sessionId);
  const pre = preRes.result?.value || {};

  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 }, sessionId);
  await sleep(40);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 }, sessionId);

  const deadline = Date.now() + 14000;
  let navFinishMs = null;
  let playMs = null;
  let fallbackClicked = false;
  while (Date.now() < deadline) {
    const poll = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const b = window.__ythoBench || {};
        const vid = document.querySelector('video.html5-main-video');
        const urlChanged = location.href !== ${JSON.stringify(pre.prevUrl)};
        const playing = !!(urlChanged && vid && vid.readyState >= 2 && vid.currentTime > 0 && (vid.currentSrc !== ${JSON.stringify(pre.prevSrc)} || vid.currentTime < 2));
        return {
          navFinishAt: b.navFinishAt,
          urlChanged,
          playing,
          now: performance.now(),
          lt: b.longTasksMs || 0,
        };
      })()`,
      returnByValue: true,
    }, sessionId);
    const v = poll.result?.value || {};
    if (!v.urlChanged && !fallbackClicked && v.now - pre.t0 > 600) {
      fallbackClicked = true;
      await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const links = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
          const a = links.find((el) => (el.getAttribute('href') || '') === ${JSON.stringify(pt.href)}) || links[0];
          if (a) a.click();
        })()`,
      }, sessionId);
    }
    if (v.navFinishAt && navFinishMs === null) navFinishMs = Math.max(0, Math.round(v.navFinishAt - pre.t0));
    if (v.playing && playMs === null) playMs = Math.max(0, Math.round(v.now - pre.t0));
    if (navFinishMs !== null && (playMs !== null || v.now - pre.t0 > 5500)) break;
    await sleep(80);
  }

  const endRes = await cdp.send('Runtime.evaluate', {
    expression: `Math.round((window.__ythoBench?.longTasksMs || 0) - ${pre.lt0 || 0})`,
    returnByValue: true,
  }, sessionId);
  const mem = await getHeapAndDom(cdp, sessionId);
  return {
    navFinishMs,
    playMs,
    longTasksMs: endRes.result?.value ?? null,
    ...mem,
  };
}

async function measureScrollAndInp(cdp, sessionId) {
  await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      window.__ythoRafDeltas = [];
      window.__ythoRafRunning = true;
      let last = performance.now();
      function tick(now) {
        window.__ythoRafDeltas.push(now - last);
        last = now;
        if (window.__ythoRafRunning) requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
      if (window.__ythoBench) window.__ythoBench.interactions = [];
    })()`,
  }, sessionId);

  let peakDomNodes = 0;
  let peakJsHeapMB = 0;
  for (let i = 0; i < 6; i++) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: 720,
      y: 450,
      deltaX: 0,
      deltaY: 600,
    }, sessionId);
    await sleep(180);
    const mem = await getHeapAndDom(cdp, sessionId);
    if (mem.domNodes > peakDomNodes) peakDomNodes = mem.domNodes;
    if (mem.jsHeapMB > peakJsHeapMB) peakJsHeapMB = mem.jsHeapMB;
  }
  // Synthetic pointerdown/up on body safe area to sample EventTiming
  for (let i = 0; i < 3; i++) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 10, y: 120 + i * 20, button: 'left', clickCount: 1 }, sessionId);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 10, y: 120 + i * 20, button: 'left', clickCount: 1 }, sessionId);
    await sleep(120);
  }

  const res = await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      window.__ythoRafRunning = false;
      const d = (window.__ythoRafDeltas || []).slice(1).sort((a, b) => a - b);
      const p95 = d.length ? d[Math.min(d.length - 1, Math.floor(d.length * 0.95))] : null;
      const max = d.length ? d[d.length - 1] : null;
      const ints = (window.__ythoBench?.interactions || []).slice().sort((a, b) => a - b);
      const inpP95 = ints.length ? ints[Math.min(ints.length - 1, Math.floor(ints.length * 0.95))] : 0;
      return {
        rafP95Ms: p95 !== null ? Math.round(p95 * 10) / 10 : null,
        rafMaxMs: max !== null ? Math.round(max * 10) / 10 : null,
        inpP95Ms: Math.round(inpP95),
      };
    })()`,
    returnByValue: true,
  }, sessionId);

  return {
    ...res.result?.value,
    peakDomNodes,
    peakJsHeapMB,
  };
}

async function warmupBaseProfile(bin, baseProfileDir) {
  const { proc, cdp } = await launchBrowser(bin, baseProfileDir, null);
  try {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Network.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    const expires = Math.floor(Date.now() / 1000) + 365 * 86400;
    await cdp.send('Network.setCookie', {
      name: 'SOCS',
      value: 'CAISHAgBEhJnd3NfMjAyNDAxMDItMF9SQzIaAmVuIAEaBgiA_LyuBg',
      domain: '.youtube.com',
      path: '/',
      secure: true,
      expires,
    }, sessionId);
    await cdp.send('Network.setCookie', {
      name: 'CONSENT',
      value: 'YES+cb.20240101-00-p0.en+FX+999',
      domain: '.youtube.com',
      path: '/',
      secure: true,
      expires,
    }, sessionId);
    const dismissConsentExpr = `(() => {
      const btns = Array.from(document.querySelectorAll('ytd-consent-bump-v2-lightbox button, form[action*="consent.youtube.com"] button'));
      const visible = btns.filter((b) => {
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      const target =
        visible.find((b) => /reject all|refuse|decline|tout refuser/i.test(b.textContent || b.getAttribute('aria-label') || '')) ||
        visible.find((b) => /accept all|agree|tout accepter/i.test(b.textContent || b.getAttribute('aria-label') || '')) ||
        visible[0];
      if (target) target.click();
    })()`;
    await cdp.send('Page.navigate', { url: HOME_URL }, sessionId);
    await sleep(3500);
    await cdp.send('Runtime.evaluate', { expression: dismissConsentExpr }, sessionId);
    await sleep(1500);
    await cdp.send('Page.navigate', { url: WATCH_URL }, sessionId);
    await sleep(2500);
    await cdp.send('Runtime.evaluate', { expression: dismissConsentExpr }, sessionId);
    await sleep(1000);
  } finally {
    await closeBrowser(proc, cdp);
  }
}

async function runModeRound(bin, baseProfileDir, mode) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `ytho-spb-${mode.id}-`));
  fs.cpSync(path.join(baseProfileDir, 'Default'), path.join(tmpDir, 'Default'), { recursive: true });
  const { proc, cdp } = await launchBrowser(bin, tmpDir, mode.extDir);
  const out = {};
  try {
    let activeTab = null;

    if (SCENARIOS.includes('cold-home') || SCENARIOS.includes('spa-home-watch')) {
      const home = await measureColdHome(cdp);
      activeTab = home.tab;
      if (SCENARIOS.includes('cold-home')) out['cold-home'] = home.metrics;
    }

    if (SCENARIOS.includes('spa-home-watch') && activeTab) {
      let spaHome = await measureSpaClick(
        cdp,
        activeTab.sessionId,
        'ytd-rich-item-renderer a#thumbnail[href*="/watch?v="], ytd-rich-item-renderer a[href*="/watch?v="]'
      );
      // Logged-out YouTube Home can show an empty "Try searching" state; fall back to /results
      if (spaHome.navFinishMs === null && spaHome.playMs === null) {
        await cdp.send('Page.navigate', { url: 'https://www.youtube.com/results?search_query=music' }, activeTab.sessionId);
        await sleep(3000);
        spaHome = await measureSpaClick(
          cdp,
          activeTab.sessionId,
          'ytd-video-renderer a#thumbnail[href*="/watch?v="], ytd-video-renderer a#video-title[href*="/watch?v="]'
        );
      }
      out['spa-home-watch'] = spaHome;
      await sleep(800);
    }

    if (SCENARIOS.includes('spa-watch-watch')) {
      const onWatch = activeTab && out['spa-home-watch']?.navFinishMs !== null;
      if (!onWatch) {
        const w = await measureColdWatch(cdp);
        activeTab = w.tab;
      }
      out['spa-watch-watch'] = await measureSpaClick(
        cdp,
        activeTab.sessionId,
        'a.ytLockupViewModelContentImage[href*="/watch?v="], a.ytLockupMetadataViewModelTitle[href*="/watch?v="], ytd-compact-video-renderer a#thumbnail[href*="/watch?v="], yt-lockup-view-model a[href*="/watch?v="]'
      );
    }

    if (SCENARIOS.includes('scroll-inp') && activeTab) {
      out['scroll-inp'] = await measureScrollAndInp(cdp, activeTab.sessionId);
    }

    if (SCENARIOS.includes('cold-watch')) {
      const cw = await measureColdWatch(cdp);
      out['cold-watch'] = cw.metrics;
    }
  } finally {
    await closeBrowser(proc, cdp);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return out;
}

function summarize(rawByMode, modes) {
  const summary = {};
  for (const sc of SCENARIOS) {
    summary[sc] = {};
    const sampleKeys = new Set();
    for (const m of modes) {
      for (const r of rawByMode[m.id]) {
        if (r[sc]) for (const k of Object.keys(r[sc])) sampleKeys.add(k);
      }
    }
    for (const key of sampleKeys) {
      summary[sc][key] = {};
      for (const m of modes) {
        const vals = rawByMode[m.id].map((r) => r[sc]?.[key]);
        summary[sc][key][m.id] = stats(vals);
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
      ? `${'Metric'.padEnd(18)} | ${m0.padEnd(16)} | ${m1.padEnd(16)} | Delta`
      : `${'Metric'.padEnd(18)} | ${m0}`;
    console.log(header);
    console.log('-'.repeat(header.length + 6));
    for (const [metric, byMode] of Object.entries(summary[sc] || {})) {
      const s0 = byMode[m0];
      const f0 = s0?.med !== null ? `${s0.med}` : 'n/a';
      if (m1) {
        const s1 = byMode[m1];
        const f1 = s1?.med !== null ? `${s1.med}` : 'n/a';
        let delta = 'n/a';
        if (s0?.med !== null && s1?.med !== null) {
          const d = Math.round((s1.med - s0.med) * 100) / 100;
          const pct = s0.med > 0 ? Math.round(((s1.med - s0.med) / s0.med) * 100) : 0;
          delta = `${d >= 0 ? '+' : ''}${d} (${pct >= 0 ? '+' : ''}${pct}%)`;
        }
        console.log(`${metric.padEnd(18)} | ${f0.padEnd(16)} | ${f1.padEnd(16)} | ${delta}`);
      } else {
        console.log(`${metric.padEnd(18)} | ${f0}`);
      }
    }
  }
}

async function main() {
  const bin = findBrowser();
  if (!bin) {
    console.error('No Chromium/Brave browser found.');
    process.exit(1);
  }
  const modes = buildModes();
  for (const m of modes) {
    if (m.extDir && !fs.existsSync(path.join(m.extDir, 'manifest.json'))) {
      console.error(`Extension directory missing manifest.json: ${m.extDir}`);
      process.exit(1);
    }
  }

  const baseProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytho-spb-base-'));
  const rawByMode = Object.fromEntries(modes.map((m) => [m.id, []]));
  try {
    if (!JSON_OUT) console.log(`[site-perf] Warming up base profile on ${HOME_URL} (${bin})...`);
    await warmupBaseProfile(bin, baseProfileDir);

    for (let r = 0; r < ROUNDS; r++) {
      for (const mode of modes) {
        if (!JSON_OUT) console.log(`[site-perf] Round ${r + 1}/${ROUNDS}: ${mode.id}...`);
        const res = await runModeRound(bin, baseProfileDir, mode);
        rawByMode[mode.id].push(res);
      }
    }
  } finally {
    fs.rmSync(baseProfileDir, { recursive: true, force: true });
  }

  const summary = summarize(rawByMode, modes);
  const payload = {
    timestamp: new Date().toISOString(),
    browser: bin,
    rounds: ROUNDS,
    videoId: VIDEO_ID,
    scenarios: SCENARIOS,
    modes: modes.map((m) => ({ id: m.id, extDir: m.extDir })),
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
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
