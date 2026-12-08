#!/usr/bin/env node
/**
 * Real Chromium (Brave) E2E extension log & telemetry check for yt-hyperopt.
 * Loads dist/chromium-extension/ unpacked via CDP and verifies:
 *   - Background Service Worker boots with 0 uncaught exceptions and 0 console.error / Log errors
 *   - Telemetry store (TELEMETRY_GET_REPORT) responds cleanly with 0 error events
 *   - popup.html renders with 0 uncaught exceptions and 0 console.error / Log errors
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const EXT_DIR = path.join(ROOT, 'dist', 'chromium-extension');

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
      }, 15000);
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

async function launchBrowser(bin, userDataDir) {
  const args = [
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-gpu',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    `--disable-extensions-except=${EXT_DIR}`,
    `--load-extension=${EXT_DIR}`,
    'about:blank',
  ];
  const proc = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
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

function formatConsoleArgs(args = []) {
  return args.map((a) => a.value ?? a.description ?? a.type).join(' ');
}

async function main() {
  if (!fs.existsSync(path.join(EXT_DIR, 'manifest.json'))) {
    throw new Error('dist/chromium-extension/ not built. Run: node scripts/build.mjs');
  }
  const bin = findBrowser();
  if (!bin) {
    console.log('SKIP: No Chromium/Brave binary found.');
    return;
  }

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytho-e2e-'));
  let proc = null;
  let cdp = null;
  try {
    const launched = await launchBrowser(bin, userDataDir);
    proc = launched.proc;
    cdp = new CdpClient(launched.wsUrl);
    await cdp.ready;

    // Wait for extension service worker target
    let sw = null;
    for (let i = 0; i < 40; i += 1) {
      const { targetInfos } = await cdp.send('Target.getTargets');
      sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'));
      if (sw) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(sw, 'yt-hyperopt service worker did not start');
    const extId = new URL(sw.url).host;

    const swErrors = [];
    const popupErrors = [];
    let swSid = null;
    let popSid = null;

    cdp.on('Runtime.exceptionThrown', (params, sid) => {
      const desc = `${params.exceptionDetails.text}: ${params.exceptionDetails.exception?.description || ''}`;
      if (sid === swSid) swErrors.push(`[exception] ${desc}`);
      if (sid === popSid) popupErrors.push(`[exception] ${desc}`);
    });
    cdp.on('Runtime.consoleAPICalled', (params, sid) => {
      if (params.type !== 'error') return;
      const msg = formatConsoleArgs(params.args);
      if (sid === swSid) swErrors.push(`[console.error] ${msg}`);
      if (sid === popSid) popupErrors.push(`[console.error] ${msg}`);
    });
    cdp.on('Log.entryAdded', (params, sid) => {
      if (params.entry?.level !== 'error') return;
      const msg = `${params.entry.source}: ${params.entry.text}`;
      if (sid === swSid) swErrors.push(`[log.error] ${msg}`);
      if (sid === popSid) popupErrors.push(`[log.error] ${msg}`);
    });

    ({ sessionId: swSid } = await cdp.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true }));
    await cdp.send('Runtime.enable', {}, swSid);
    await cdp.send('Log.enable', {}, swSid).catch(() => {});

    // Verify telemetry store is live inside Service Worker
    const evalSw = await cdp.send(
      'Runtime.evaluate',
      {
        expression: `globalThis.__YTHO_TELEMETRY_STORE__ ? globalThis.__YTHO_TELEMETRY_STORE__.createTelemetryStore(chrome).getReport() : null`,
        awaitPromise: true,
        returnByValue: true,
      },
      swSid
    );
    const report = evalSw.result?.value;
    assert.ok(report && typeof report === 'object', 'telemetryStore.getReport() must return an object');
    const bgErrorEvents = (report.recentEvents || []).filter(
      (e) => e.mod === 'background' || e.mod === 'runtime' || /error|reject/i.test(e.code || '')
    );
    assert.equal(bgErrorEvents.length, 0, `Unexpected telemetry error events: ${JSON.stringify(bgErrorEvents)}`);

    // Open popup.html and check for 0 console/runtime errors
    const { targetId: popTid } = await cdp.send('Target.createTarget', {
      url: `chrome-extension://${extId}/popup.html`,
    });
    ({ sessionId: popSid } = await cdp.send('Target.attachToTarget', { targetId: popTid, flatten: true }));
    await cdp.send('Runtime.enable', {}, popSid);
    await cdp.send('Log.enable', {}, popSid).catch(() => {});
    await new Promise((r) => setTimeout(r, 800));

    const popCheck = await cdp.send(
      'Runtime.evaluate',
      {
        expression: `({ title: document.title, hasDiagBtn: Boolean(document.getElementById('btn-copy-diag')) })`,
        returnByValue: true,
      },
      popSid
    );
    assert.equal(popCheck.result?.value?.hasDiagBtn, true, 'popup.html should render diagnostic copy button');

    assert.equal(swErrors.length, 0, `Service Worker errors:\n${swErrors.join('\n')}`);
    assert.equal(popupErrors.length, 0, `Popup errors:\n${popupErrors.join('\n')}`);
    console.log(`yt-hyperopt E2E logs check PASSED (extId=${extId}, SW errors=0, popup errors=0, telemetry errors=0).`);
  } finally {
    if (cdp) cdp.close();
    if (proc) {
      proc.kill('SIGKILL');
      await new Promise((r) => proc.once('exit', r));
    }
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('yt-hyperopt E2E logs check FAILED:', err);
  process.exit(1);
});
