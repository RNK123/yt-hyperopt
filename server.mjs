/**
 * Zero-dependency preview server for the yt-hyperopt MV3 browser extension.
 * Builds the Firefox & Chromium extension bundles if missing, then serves the
 * real extension popup UI with a browser-extension API shim on 0.0.0.0:3000.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = import.meta.dirname;
const DIST_DIR = path.join(ROOT, 'dist');
const EXT_DIR = path.join(DIST_DIR, 'chromium-extension');
const PORT = process.env.PORT !== undefined ? Number(process.env.PORT) : 3000;
const HOST = '0.0.0.0';
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '0.0.0';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.zip': 'application/zip',
  '.xpi': 'application/x-xpinstall',
  '.crx': 'application/x-chrome-extension',
  '.xml': 'application/xml; charset=utf-8',
};

function ensureBuilt() {
  const required = [
    path.join(EXT_DIR, 'popup.html'),
    path.join(EXT_DIR, 'popup.js'),
    path.join(EXT_DIR, 'popup.css'),
    path.join(EXT_DIR, 'config-shared.js'),
    path.join(DIST_DIR, 'yt-hyperopt-firefox.xpi'),
    path.join(DIST_DIR, 'yt-hyperopt-chromium.zip'),
  ];
  if (required.every((p) => fs.existsSync(p))) return;
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build.mjs')], {
    cwd: ROOT,
    stdio: 'inherit',
  });
}

function getBuildSummary() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const sizeKb = (p) => (fs.existsSync(p) ? `${(fs.statSync(p).size / 1024).toFixed(1)} KB` : '—');
  return {
    name: pkg.name,
    version: pkg.version,
    firefoxXpiSize: sizeKb(path.join(DIST_DIR, 'yt-hyperopt-firefox.xpi')),
    chromiumZipSize: sizeKb(path.join(DIST_DIR, 'yt-hyperopt-chromium.zip')),
    coreSize: sizeKb(path.join(EXT_DIR, 'core.js')),
    deferredSize: sizeKb(path.join(EXT_DIR, 'core-deferred.js')),
  };
}

function renderHostHtml(summary) {
  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>YT-HyperOpt v${summary.version} — Extension Preview</title>
  <style>
    :root {
      color-scheme: dark;
      --page-bg: #09090d;
      --panel-bg: #121219;
      --border: #242430;
      --text: #f4f4f7;
      --muted: #9a9ab0;
      --accent: #ff3b4e;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 16px;
      padding: 20px;
      background: var(--page-bg);
      color: var(--text);
      font: 13px/1.45 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: center;
      gap: 8px;
    }
    .toolbar-btn, .toolbar-link {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--panel-bg);
      color: var(--text);
      border-radius: 8px;
      padding: 6px 11px;
      font: 600 12px/1.2 inherit;
      text-decoration: none;
      cursor: pointer;
    }
    .toolbar-btn[aria-pressed="true"] {
      border-color: rgba(34, 197, 94, 0.45);
      color: #4ade80;
    }
    .toolbar-btn:hover, .toolbar-link:hover {
      border-color: #3a3a4f;
    }
    .popup-shell {
      width: 362px;
      height: 542px;
      border: 1px solid var(--border);
      border-radius: 12px;
      overflow: hidden;
      background: #0f0f13;
      box-shadow: 0 20px 60px rgba(0, 0, 0, 0.55);
    }
    .popup-frame {
      display: block;
      width: 360px;
      height: 540px;
      border: 0;
      background: #0f0f13;
    }
    .meta {
      font-size: 11.5px;
      color: var(--muted);
      text-align: center;
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <button id="mode-yt" class="toolbar-btn" type="button" aria-pressed="true">Mode onglet YouTube</button>
    <button id="mode-off" class="toolbar-btn" type="button" aria-pressed="false">Mode hors YouTube</button>
    <a class="toolbar-link" href="/dist/yt-hyperopt-firefox.xpi" download>Firefox XPI (${summary.firefoxXpiSize})</a>
    <a class="toolbar-link" href="/dist/yt-hyperopt-chromium.zip" download>Chromium ZIP (${summary.chromiumZipSize})</a>
  </div>

  <div class="popup-shell">
    <iframe id="popup-frame" class="popup-frame" src="/popup.html?tab=youtube" title="YT-HyperOpt Extension Popup"></iframe>
  </div>

  <div class="meta">
    yt-hyperopt v${summary.version} · core.js ${summary.coreSize} · core-deferred.js ${summary.deferredSize}
  </div>

  <script>
    const frame = document.getElementById('popup-frame');
    const btnYt = document.getElementById('mode-yt');
    const btnOff = document.getElementById('mode-off');
    function setMode(mode) {
      const isYt = mode === 'youtube';
      btnYt.setAttribute('aria-pressed', String(isYt));
      btnOff.setAttribute('aria-pressed', String(!isYt));
      frame.src = '/popup.html?tab=' + encodeURIComponent(mode);
    }
    btnYt.addEventListener('click', () => setMode('youtube'));
    btnOff.addEventListener('click', () => setMode('off'));
  </script>
</body>
</html>`;
}

const PREVIEW_SHIM_JS = `(() => {
  'use strict';
  if (globalThis.browser?.storage?.local || globalThis.chrome?.storage?.local) return;

  const STORAGE_KEY = 'ytHyperOptConfig';
  const params = new URLSearchParams(location.search);
  const onYouTube = params.get('tab') !== 'off';
  const listeners = new Set();

  function readStore() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function writeStore(cfg) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
    } catch {}
  }

  let liveConfig = readStore() || {};
  const stats = {
    domNodes: 2480,
    jsHeapMB: 94,
    spaNavCount: 6,
    getWatchHits: 5,
    browseHits: 4,
    ytcfgFlagsPatched: 23,
    payloadItemsTrimmed: 41,
    sponsorsSkipped: 3,
    sponsorSecondsSaved: 84,
    playerShieldMode: 'CLEAN',
    playerShieldExhausted: false,
    playerShieldPatched: 4,
    playerShieldRecoveries: 0,
    playerShieldToastsHidden: 1,
    fbEnabled: true,
    fbBrightnessPct: 55,
    currentlyOffloadedImages: 14,
    imagesOffloaded: 38,
    telemetrySilenced: 127,
    liveChatPruned: 0,
    mseSecondsFreed: 45,
    titlesRestored: 4,
  };

  let diagReport = {
    daysTracked: 3,
    sessions: 9,
    extensionVersion: ${JSON.stringify(PKG_VERSION)},
    timings: {
      spaNavToWatchPlayingMs: { p50Ms: 268, p95Ms: 412 },
      spaNavToFinishMs: { p50Ms: 142, p95Ms: 245 },
    },
    resources: {
      peakJsHeapMB: 118,
      peakDomNodes: 4120,
      maxLongTaskMs: 42,
    },
    totals: {
      longTasks: 2,
      playerShieldRecoveries: 0,
    },
    prefetchHitRates: { overallPct: 89 },
    recentEvents: [{ type: 'watch_ready', ms: 268 }],
  };

  const previewBrowser = params.get('browser') === 'chromium' ? 'chromium' : 'firefox';
  let updateState = {
    currentVersion: ${JSON.stringify(PKG_VERSION)},
    browser: previewBrowser,
    source: '',
    effectiveSource: '',
    autoCheck: true,
    autoApply: true,
    hasNativeUpdateUrl: true,
    canRequestNativeCheck: previewBrowser === 'chromium',
    latestVersion: null,
    nativeReadyVersion: null,
    nativeDownloading: false,
    updateAvailable: false,
    downloadUrl: null,
    releaseUrl: null,
    checkedAt: null,
    error: null,
  };

  function getFullConfig() {
    const api = globalThis.__YTHO_CONFIG__;
    const defaults = api?.DEFAULT_CONFIG ? { ...api.DEFAULT_CONFIG } : {};
    const merged = { ...defaults, ...liveConfig };
    return api?.sanitizeConfig ? api.sanitizeConfig(merged) : merged;
  }

  function currentSnapshot() {
    const cfg = getFullConfig();
    stats.fbEnabled = Boolean(cfg.flashbangDefender);
    stats.fbBrightnessPct = stats.fbEnabled ? (cfg.flashbangBrightness ?? 55) : 100;
    return { config: cfg, stats: { ...stats } };
  }

  const shim = {
    storage: {
      local: {
        async get(key) {
          const val = readStore();
          if (typeof key === 'string') return val ? { [key]: val } : {};
          return val ? { [STORAGE_KEY]: val } : {};
        },
        async set(obj) {
          if (obj && STORAGE_KEY in obj) {
            const oldValue = readStore();
            liveConfig = obj[STORAGE_KEY];
            writeStore(liveConfig);
            const changes = { [STORAGE_KEY]: { oldValue, newValue: liveConfig } };
            for (const fn of listeners) {
              try { fn(changes, 'local'); } catch {}
            }
          }
        },
      },
      onChanged: {
        addListener(fn) { listeners.add(fn); },
        removeListener(fn) { listeners.delete(fn); },
      },
    },
    tabs: {
      async query() {
        return [
          {
            id: 1,
            active: true,
            url: onYouTube ? 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' : 'https://example.com/',
          },
        ];
      },
      async sendMessage(_tabId, msg) {
        if (!onYouTube || !msg) return null;
        if (msg.type === 'GET_SNAPSHOT') return currentSnapshot();
        if (msg.type === 'UPDATE_CONFIG') {
          liveConfig = { ...getFullConfig(), ...(msg.payload || {}) };
          writeStore(liveConfig);
          return currentSnapshot();
        }
        if (msg.type === 'PURGE_NOW') {
          stats.jsHeapMB = Math.max(48, stats.jsHeapMB - 16);
          stats.domNodes = Math.max(1400, stats.domNodes - 320);
          stats.mseSecondsFreed += 15;
          return currentSnapshot();
        }
        if (msg.type === 'HARD_RELOAD_KEEP_TIME') {
          return { ok: true };
        }
        if (msg.type === 'FLUSH_TELEMETRY') {
          return { ok: true };
        }
        return null;
      },
    },
    runtime: {
      async sendMessage(msg) {
        if (!msg) return { ok: false };
        if (msg.type === 'TELEMETRY_GET_REPORT') {
          return { ok: true, report: diagReport };
        }
        if (msg.type === 'TELEMETRY_RESET') {
          diagReport = null;
          return { ok: true, report: null };
        }
        if (msg.type === 'UPDATE_GET_STATE') {
          return { ok: true, state: { ...updateState } };
        }
        if (msg.type === 'UPDATE_SET_CONFIG') {
          const p = msg.payload || {};
          if (typeof p.source === 'string') {
            updateState.source = p.source.trim();
            updateState.effectiveSource = updateState.source;
          }
          if (typeof p.autoCheck === 'boolean') {
            updateState.autoCheck = p.autoCheck;
          }
          if (typeof p.autoApply === 'boolean') {
            updateState.autoApply = p.autoApply;
          }
          updateState.error = null;
          return { ok: true, state: { ...updateState } };
        }
        if (msg.type === 'UPDATE_CHECK_NOW') {
          const src = (typeof msg.source === 'string' && msg.source.trim()) || updateState.effectiveSource;
          updateState.checkedAt = Date.now();
          if (updateState.browser === 'chromium' && updateState.hasNativeUpdateUrl) {
            updateState.error = null;
            updateState.latestVersion = '9.10.0';
            updateState.nativeReadyVersion = '9.10.0';
            updateState.updateAvailable = true;
            return { ok: true, native: true, state: { ...updateState } };
          }
          if (!src) {
            updateState.error = 'Aucune source configurée (ex. utilisateur/yt-hyperopt).';
            updateState.updateAvailable = false;
            return { ok: false, error: updateState.error, state: { ...updateState } };
          }
          updateState.error = null;
          updateState.latestVersion = '9.10.0';
          updateState.updateAvailable = true;
          updateState.downloadUrl = '/dist/yt-hyperopt-firefox.xpi';
          updateState.releaseUrl = '/dist/update-meta.json';
          return { ok: true, state: { ...updateState } };
        }
        if (msg.type === 'UPDATE_APPLY_NOW') {
          if (updateState.nativeReadyVersion) {
            updateState.currentVersion = updateState.nativeReadyVersion;
            updateState.nativeReadyVersion = null;
            updateState.updateAvailable = false;
            return { ok: true, reloading: true };
          }
          return { ok: false };
        }
        if (msg.type === 'UPDATE_OPEN_DOWNLOAD') {
          return { ok: true, url: updateState.downloadUrl || '/dist/yt-hyperopt-firefox.xpi' };
        }
        return { ok: false };
      },
    },
  };

  globalThis.browser = shim;
  globalThis.chrome = shim;
})();
`;

function safeJoin(baseDir, reqPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(reqPath);
  } catch {
    return { badRequest: true, target: null };
  }
  if (decoded.includes('\0')) return { badRequest: true, target: null };
  const resolved = path.resolve(baseDir, '.' + decoded);
  if (!resolved.startsWith(baseDir + path.sep) && resolved !== baseDir) {
    return { badRequest: false, target: null };
  }
  return { badRequest: false, target: resolved };
}

function streamFile(req, res, target, headers) {
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(target);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    res.end();
  });
  stream.pipe(res);
}

ensureBuilt();

const server = http.createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
    res.end('Method Not Allowed');
    return;
  }

  let url;
  try {
    url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }
  const pathname = url.pathname;
  const isHead = req.method === 'HEAD';

  if (pathname === '/' || pathname === '/index.html') {
    const html = renderHostHtml(getBuildSummary());
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(isHead ? undefined : html);
    return;
  }

  if (pathname === '/preview-shim.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(isHead ? undefined : PREVIEW_SHIM_JS);
    return;
  }

  if (pathname === '/popup.html') {
    const rawHtml = fs.readFileSync(path.join(EXT_DIR, 'popup.html'), 'utf8');
    const injected = rawHtml.replace(
      /<script\s+src="config-shared\.js"><\/script>/i,
      '<script src="/preview-shim.js"></script><script src="config-shared.js"></script>'
    );
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(isHead ? undefined : injected);
    return;
  }

  if (pathname.startsWith('/dist/')) {
    const fileName = pathname.slice('/dist/'.length);
    const allowedDist = new Set([
      'yt-hyperopt-firefox.xpi',
      'yt-hyperopt-chromium.zip',
      'yt-hyperopt-chromium.crx',
      'updates.json',
      'update.xml',
      'update-meta.json',
    ]);
    if (allowedDist.has(fileName)) {
      const target = path.join(DIST_DIR, fileName);
      if (fs.existsSync(target)) {
        const ext = path.extname(target).toLowerCase();
        const isDownload = ext === '.xpi' || ext === '.zip' || ext === '.crx';
        streamFile(req, res, target, {
          'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          ...(isDownload ? { 'Content-Disposition': `attachment; filename="${fileName}"` } : { 'Cache-Control': 'no-cache' }),
        });
        return;
      }
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(isHead ? undefined : 'Not Found');
    return;
  }

  const { badRequest, target } = safeJoin(EXT_DIR, pathname);
  if (badRequest) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(isHead ? undefined : 'Bad Request');
    return;
  }
  if (target && fs.existsSync(target) && fs.statSync(target).isFile()) {
    const ext = path.extname(target).toLowerCase();
    streamFile(req, res, target, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(isHead ? undefined : 'Not Found');
});

server.listen(PORT, HOST, () => {
  console.log(`yt-hyperopt preview server listening on http://${HOST}:${PORT}`);
});
