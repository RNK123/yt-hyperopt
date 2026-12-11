#!/usr/bin/env node
/**
 * Zero-dependency local development & preview server for yt-hyperopt.
 * Serves the interactive MV3 extension popup preview and live build artifact
 * summary on port 3000 (or process.env.PORT).
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(ROOT, 'dist');
const FIREFOX_DIR = path.join(DIST_DIR, 'firefox-extension');
const CHROMIUM_DIR = path.join(DIST_DIR, 'chromium-extension');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

export function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

export function resolveSafeDistFile(baseDir, rawRelPath) {
  const decoded = decodeURIComponent(rawRelPath || '');
  const normalized = decoded.replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0')) return null;
  const resolvedBase = path.resolve(baseDir);
  const candidate = path.resolve(resolvedBase, normalized);
  if (candidate !== resolvedBase && !candidate.startsWith(resolvedBase + path.sep)) {
    return null;
  }
  return candidate;
}

export function readPackageMeta(rootDir = ROOT) {
  const pkgPath = path.join(rootDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  return {
    name: pkg.name || 'yt-hyperopt',
    version: pkg.version || '0.0.0',
    description: pkg.description || '',
  };
}

function listDirFiles(dirPath) {
  if (!fs.existsSync(dirPath)) return [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const stat = fs.statSync(path.join(dirPath, entry.name));
    files.push({ name: entry.name, bytes: stat.size });
  }
  files.sort((a, b) => b.bytes - a.bytes);
  return files;
}

export function collectBundleReport(rootDir = ROOT) {
  const meta = readPackageMeta(rootDir);
  const firefoxDir = path.join(rootDir, 'dist', 'firefox-extension');
  const chromiumDir = path.join(rootDir, 'dist', 'chromium-extension');
  const firefoxFiles = listDirFiles(firefoxDir);
  const chromiumFiles = listDirFiles(chromiumDir);
  return {
    name: meta.name,
    version: meta.version,
    description: meta.description,
    built: firefoxFiles.length > 0 && chromiumFiles.length > 0,
    targets: {
      firefox: {
        totalBytes: firefoxFiles.reduce((sum, f) => sum + f.bytes, 0),
        files: firefoxFiles,
      },
      chromium: {
        totalBytes: chromiumFiles.reduce((sum, f) => sum + f.bytes, 0),
        files: chromiumFiles,
      },
    },
  };
}

export function ensureDistBuilt(rootDir = ROOT) {
  const sentinel = path.join(rootDir, 'dist', 'firefox-extension', 'popup.js');
  if (fs.existsSync(sentinel)) return false;
  runExtensionBuild(rootDir);
  return true;
}

export function runExtensionBuild(rootDir = ROOT) {
  const buildScript = path.join(rootDir, 'scripts', 'build.mjs');
  execFileSync(process.execPath, [buildScript], {
    cwd: rootDir,
    stdio: 'pipe',
  });
}

export function buildPopupPreviewHtml(rawPopupHtml) {
  const shimTag = '<script src="preview-shim.js"></script>';
  if (rawPopupHtml.includes('<script src="config-shared.js"></script>')) {
    return rawPopupHtml.replace(
      '<script src="config-shared.js"></script>',
      `${shimTag}<script src="config-shared.js"></script>`,
    );
  }
  return rawPopupHtml.replace('</body>', `${shimTag}</body>`);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderPreviewShimJs() {
  return `'use strict';
(function () {
  var STORAGE_KEY = 'ytHyperOptConfig';
  var LOCAL_KEY = 'ytho_preview_config_v1';
  var params = new URLSearchParams(window.location.search);
  var mode = params.get('mode') === 'inactive' ? 'inactive' : 'youtube';
  var listeners = [];

  function loadStored() {
    try {
      var raw = window.localStorage.getItem(LOCAL_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch {}
    return {};
  }

  function saveStored(cfg) {
    try {
      window.localStorage.setItem(LOCAL_KEY, JSON.stringify(cfg));
    } catch {}
  }

  var state = {
    config: loadStored(),
    stats: {
      domNodes: 1420,
      jsHeapMB: 68,
      spaNavCount: 6,
      getWatchHits: 5,
      browseHits: 4,
      ytcfgFlagsPatched: 18,
      payloadItemsTrimmed: 24,
      sponsorsSkipped: 3,
      sponsorSecondsSaved: 127,
      playerShieldMode: 'clean',
      playerShieldExhausted: false,
      playerShieldPatched: 4,
      playerShieldRecoveries: 0,
      playerShieldToastsHidden: 2,
      fbEnabled: true,
      fbBrightnessPct: 55,
      currentlyOffloadedImages: 14,
      imagesOffloaded: 42,
      telemetrySilenced: 31,
      liveChatPruned: 0,
      mseSecondsFreed: 95,
    },
    report: {
      timings: {
        spaNavToWatchPlayingMs: { p50: 148, p95: 260, count: 6 },
        spaNavToFinishMs: { p50: 182, p95: 310, count: 6 },
      },
      resources: {
        peakJsHeapMB: 74,
        peakDomNodes: 1680,
      },
      totals: {
        spaNavs: 6,
        sponsorsSkipped: 3,
        telemetrySilenced: 31,
      },
      prefetchHitRates: {
        watch: 0.83,
        browse: 0.75,
      },
    },
  };

  function effectiveConfig() {
    var api = globalThis.__YTHO_CONFIG__;
    var defaults = api && api.DEFAULT_CONFIG ? api.DEFAULT_CONFIG : { enabled: true };
    var merged = Object.assign({}, defaults, state.config);
    return api && api.sanitizeConfig ? api.sanitizeConfig(merged) : merged;
  }

  function buildSnapshot() {
    var cfg = effectiveConfig();
    state.stats.fbEnabled = cfg.flashbangDefender !== false;
    state.stats.fbBrightnessPct = Number(cfg.flashbangBrightness) || 55;
    return {
      config: cfg,
      stats: Object.assign({}, state.stats),
    };
  }

  function notifyHost(eventName, detail) {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ source: 'ytho-preview', event: eventName, detail: detail || null }, window.location.origin);
      }
    } catch {}
  }

  // Prevent browser warning when clicking "Recharger propre" inside the preview iframe
  window.close = function () {
    notifyHost('reload-requested');
  };

  var mockExt = {
    storage: {
      local: {
        get: async function (key) {
          var cfg = effectiveConfig();
          if (typeof key === 'string') {
            var res = {};
            res[key] = cfg;
            return res;
          }
          var all = {};
          all[STORAGE_KEY] = cfg;
          return all;
        },
        set: async function (obj) {
          if (obj && obj[STORAGE_KEY] && typeof obj[STORAGE_KEY] === 'object') {
            var prev = effectiveConfig();
            state.config = Object.assign({}, obj[STORAGE_KEY]);
            saveStored(state.config);
            var next = effectiveConfig();
            notifyHost('config-updated', next);
            var changes = {};
            changes[STORAGE_KEY] = { oldValue: prev, newValue: next };
            for (var i = 0; i < listeners.length; i += 1) {
              try { listeners[i](changes, 'local'); } catch {}
            }
          }
        },
      },
      onChanged: {
        addListener: function (fn) {
          if (typeof fn === 'function') listeners.push(fn);
        },
        removeListener: function (fn) {
          listeners = listeners.filter(function (f) { return f !== fn; });
        },
      },
    },
    tabs: {
      query: async function () {
        if (mode === 'inactive') {
          return [{ id: 1, url: 'https://example.org/' }];
        }
        return [{ id: 1, url: 'https://www.youtube.com/watch?v=ytho-preview' }];
      },
      sendMessage: async function (_tabId, msg) {
        if (mode === 'inactive') return null;
        var type = msg && msg.type;
        if (type === 'GET_SNAPSHOT') return buildSnapshot();
        if (type === 'UPDATE_CONFIG') {
          if (msg.payload && typeof msg.payload === 'object') {
            state.config = Object.assign({}, effectiveConfig(), msg.payload);
            saveStored(state.config);
          }
          return buildSnapshot();
        }
        if (type === 'PURGE_NOW') {
          state.stats.domNodes = Math.max(820, state.stats.domNodes - 140);
          state.stats.jsHeapMB = Math.max(42, state.stats.jsHeapMB - 6);
          state.stats.mseSecondsFreed += 15;
          notifyHost('ram-purged', { domNodes: state.stats.domNodes, jsHeapMB: state.stats.jsHeapMB });
          return buildSnapshot();
        }
        if (type === 'HARD_RELOAD_KEEP_TIME') {
          notifyHost('reload-requested');
          return { ok: true };
        }
        if (type === 'FLUSH_TELEMETRY') {
          return { ok: true };
        }
        return null;
      },
    },
    runtime: {
      sendMessage: async function (msg) {
        if (msg && msg.type === 'TELEMETRY_GET_REPORT') {
          return { ok: true, report: state.report };
        }
        if (msg && msg.type === 'TELEMETRY_RESET') {
          state.report = null;
          return { ok: true, report: null };
        }
        return { ok: false };
      },
    },
  };

  globalThis.browser = mockExt;
  globalThis.chrome = mockExt;
})();
`;
}

export function renderStudioHtml(meta) {
  const title = 'YT-HyperOpt — Extension Preview';
  const desc = meta.description || 'Optimiseur MV3 Firefox & Chromium pour YouTube.';
  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(desc)}">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(desc)}">
  <link rel="icon" type="image/png" href="/ext/icons/icon-48.png">
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b0b0f;
      --panel: #13131a;
      --panel-alt: #181822;
      --border: #242432;
      --border-strong: #343448;
      --text: #f3f3f7;
      --muted: #9898b0;
      --subtle: #6e6e85;
      --accent: #ff3b4e;
      --accent-hover: #ff5464;
      --green: #22c55e;
      --font-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }

    *, *::before, *::after { box-sizing: border-box; }

    html, body {
      margin: 0;
      padding: 0;
      min-height: 100%;
      background:
        radial-gradient(920px 520px at 82% -10%, rgba(255, 59, 78, 0.12), transparent 62%),
        radial-gradient(640px 420px at 8% 100%, rgba(34, 197, 94, 0.06), transparent 60%),
        var(--bg);
      color: var(--text);
      font: 14px/1.5 var(--font-sans);
      -webkit-font-smoothing: antialiased;
    }

    .shell {
      max-width: 1120px;
      margin: 0 auto;
      padding: 28px 24px 40px;
    }

    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding-bottom: 22px;
      border-bottom: 1px solid var(--border);
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
    }

    .brand img {
      width: 34px;
      height: 34px;
      border-radius: 8px;
      display: block;
    }

    .brand-title {
      margin: 0;
      font-size: 20px;
      font-weight: 700;
      letter-spacing: -0.02em;
      line-height: 1.2;
    }

    .brand-sub {
      margin: 2px 0 0;
      font-size: 13px;
      color: var(--muted);
    }

    .toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
    }

    .segmented {
      display: inline-flex;
      padding: 3px;
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      gap: 3px;
    }

    .seg-btn {
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--muted);
      font: 600 12.5px/1.2 var(--font-sans);
      padding: 7px 12px;
      border-radius: 7px;
      cursor: pointer;
      transition: background-color 0.15s ease, color 0.15s ease;
    }

    .seg-btn:hover { color: var(--text); }

    .seg-btn[aria-pressed="true"] {
      background: #232332;
      color: var(--text);
    }

    .action-btn {
      appearance: none;
      border: 1px solid var(--border-strong);
      background: var(--panel-alt);
      color: var(--text);
      font: 600 12.5px/1.2 var(--font-sans);
      padding: 8px 14px;
      border-radius: 9px;
      cursor: pointer;
      transition: background-color 0.15s ease, border-color 0.15s ease;
    }

    .action-btn:hover {
      background: #222230;
      border-color: #464660;
    }

    .action-btn:disabled {
      opacity: 0.55;
      cursor: wait;
    }

    .grid {
      display: grid;
      grid-template-columns: minmax(0, 1fr) 392px;
      gap: 28px;
      margin-top: 26px;
      align-items: start;
    }

    @media (max-width: 900px) {
      .grid {
        grid-template-columns: 1fr;
      }
      .preview-col {
        order: -1;
        display: flex;
        flex-direction: column;
        align-items: center;
      }
    }

    .summary-strip {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 12px;
      margin-bottom: 20px;
    }

    @media (max-width: 560px) {
      .summary-strip {
        grid-template-columns: 1fr;
      }
    }

    .metric-card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px 16px;
    }

    .metric-label {
      font-size: 11.5px;
      font-weight: 600;
      color: var(--muted);
      letter-spacing: 0.02em;
      text-transform: uppercase;
    }

    .metric-value {
      margin-top: 6px;
      font-size: 22px;
      font-weight: 700;
      letter-spacing: -0.02em;
      font-variant-numeric: tabular-nums;
    }

    .metric-sub {
      margin-top: 2px;
      font-size: 12px;
      color: var(--subtle);
    }

    .panel {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 14px;
      overflow: hidden;
    }

    .panel-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 14px 18px;
      border-bottom: 1px solid var(--border);
    }

    .panel-title {
      margin: 0;
      font-size: 14px;
      font-weight: 600;
    }

    .panel-note {
      font-size: 12px;
      color: var(--muted);
      font-family: var(--font-mono);
    }

    .bundle-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }

    .bundle-table th,
    .bundle-table td {
      text-align: left;
      padding: 9px 18px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.04);
    }

    .bundle-table th {
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
      background: rgba(255, 255, 255, 0.015);
    }

    .bundle-table tr:last-child td {
      border-bottom: 0;
    }

    .bundle-table th.col-num,
    .bundle-table td.col-num {
      text-align: right;
      font-family: var(--font-mono);
      font-variant-numeric: tabular-nums;
      color: var(--muted);
      white-space: nowrap;
    }

    .file-name {
      font-family: var(--font-mono);
      color: var(--text);
    }

    .preview-shell {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 14px;
      box-shadow: 0 22px 54px rgba(0, 0, 0, 0.45);
      width: 390px;
      max-width: 100%;
    }

    .preview-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 12px;
      padding: 0 2px;
    }

    .preview-label {
      font-size: 12px;
      font-weight: 600;
      color: var(--muted);
    }

    .preview-toast {
      font-size: 11.5px;
      color: var(--green);
      min-height: 16px;
    }

    .popup-frame {
      display: block;
      width: 360px;
      max-width: 100%;
      height: 598px;
      border: 1px solid var(--border-strong);
      border-radius: 12px;
      background: #0f0f13;
    }
  </style>
</head>
<body>
  <div class="shell">
    <header class="topbar">
      <div class="brand">
        <img src="/ext/icons/icon-96.png" alt="YT-HyperOpt" width="34" height="34">
        <div>
          <h1 class="brand-title">YT-HyperOpt <span id="meta-version">v${escapeHtml(meta.version)}</span></h1>
          <p class="brand-sub">Aperçu interactif de l’extension MV3 Firefox &amp; Chromium</p>
        </div>
      </div>

      <div class="toolbar">
        <div class="segmented" role="group" aria-label="Contexte de l’onglet simulé">
          <button id="mode-youtube" class="seg-btn" type="button" aria-pressed="true">Onglet YouTube</button>
          <button id="mode-inactive" class="seg-btn" type="button" aria-pressed="false">Hors YouTube</button>
        </div>
        <button id="btn-rebuild" class="action-btn" type="button">Reconstruire dist/</button>
      </div>
    </header>

    <main class="grid">
      <section aria-label="Paquets compilés">
        <div class="summary-strip">
          <div class="metric-card">
            <div class="metric-label">Firefox MV3</div>
            <div id="metric-firefox" class="metric-value">—</div>
            <div id="metric-firefox-sub" class="metric-sub">dist/firefox-extension</div>
          </div>
          <div class="metric-card">
            <div class="metric-label">Chromium MV3</div>
            <div id="metric-chromium" class="metric-value">—</div>
            <div id="metric-chromium-sub" class="metric-sub">dist/chromium-extension</div>
          </div>
          <div class="metric-card">
            <div class="metric-label">Boot core.js</div>
            <div id="metric-core" class="metric-value">—</div>
            <div id="metric-core-sub" class="metric-sub">Phase A (document_start)</div>
          </div>
        </div>

        <div class="panel">
          <div class="panel-head">
            <h2 class="panel-title">Artefacts compilés</h2>
            <span id="bundle-count" class="panel-note">Chargement…</span>
          </div>
          <table class="bundle-table">
            <thead>
              <tr>
                <th>Fichier</th>
                <th class="col-num">Firefox</th>
                <th class="col-num">Chromium</th>
              </tr>
            </thead>
            <tbody id="bundle-rows"></tbody>
          </table>
        </div>
      </section>

      <aside class="preview-col" aria-label="Aperçu du popup de l’extension">
        <div class="preview-shell">
          <div class="preview-bar">
            <span class="preview-label">Popup MV3 (360 × 598)</span>
            <span id="preview-toast" class="preview-toast" role="status" aria-live="polite"></span>
          </div>
          <iframe
            id="popup-frame"
            class="popup-frame"
            title="Popup YT-HyperOpt"
            src="/ext/popup-preview.html?mode=youtube"
          ></iframe>
        </div>
      </aside>
    </main>
  </div>

  <script>
    (function () {
      var frame = document.getElementById('popup-frame');
      var btnYt = document.getElementById('mode-youtube');
      var btnOff = document.getElementById('mode-inactive');
      var btnRebuild = document.getElementById('btn-rebuild');
      var toast = document.getElementById('preview-toast');
      var toastTimer = null;
      var currentMode = 'youtube';

      function formatKb(bytes) {
        if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return '—';
        if (bytes < 1024) return bytes + ' o';
        return (bytes / 1024).toFixed(1) + ' Ko';
      }

      function showToast(msg) {
        if (toastTimer) clearTimeout(toastTimer);
        toast.textContent = msg;
        toastTimer = setTimeout(function () {
          toast.textContent = '';
          toastTimer = null;
        }, 2200);
      }

      function setMode(nextMode) {
        currentMode = nextMode === 'inactive' ? 'inactive' : 'youtube';
        btnYt.setAttribute('aria-pressed', currentMode === 'youtube' ? 'true' : 'false');
        btnOff.setAttribute('aria-pressed', currentMode === 'inactive' ? 'true' : 'false');
        frame.src = '/ext/popup-preview.html?mode=' + encodeURIComponent(currentMode) + '&t=' + Date.now();
      }

      function renderBundles(data) {
        if (!data || !data.targets) return;
        var ff = data.targets.firefox;
        var cr = data.targets.chromium;
        document.getElementById('meta-version').textContent = 'v' + (data.version || '');
        document.getElementById('metric-firefox').textContent = formatKb(ff.totalBytes);
        document.getElementById('metric-firefox-sub').textContent = ff.files.length + ' fichiers';
        document.getElementById('metric-chromium').textContent = formatKb(cr.totalBytes);
        document.getElementById('metric-chromium-sub').textContent = cr.files.length + ' fichiers';

        var coreEntry = ff.files.find(function (f) { return f.name === 'core.js'; });
        var defEntry = ff.files.find(function (f) { return f.name === 'core-deferred.js'; });
        document.getElementById('metric-core').textContent = coreEntry ? formatKb(coreEntry.bytes) : '—';
        document.getElementById('metric-core-sub').textContent = defEntry
          ? 'Phase B : ' + formatKb(defEntry.bytes)
          : 'Phase A (document_start)';

        var crMap = new Map(cr.files.map(function (f) { return [f.name, f.bytes]; }));
        var allNames = [];
        var seen = new Set();
        for (var i = 0; i < ff.files.length; i += 1) {
          allNames.push(ff.files[i].name);
          seen.add(ff.files[i].name);
        }
        for (var j = 0; j < cr.files.length; j += 1) {
          if (!seen.has(cr.files[j].name)) allNames.push(cr.files[j].name);
        }
        var ffMap = new Map(ff.files.map(function (f) { return [f.name, f.bytes]; }));

        document.getElementById('bundle-count').textContent = allNames.length + ' fichiers';
        var tbody = document.getElementById('bundle-rows');
        tbody.textContent = '';

        for (var k = 0; k < allNames.length; k += 1) {
          var name = allNames[k];
          var tr = document.createElement('tr');
          var tdName = document.createElement('td');
          tdName.className = 'file-name';
          tdName.textContent = name;
          var tdFf = document.createElement('td');
          tdFf.className = 'col-num';
          tdFf.textContent = ffMap.has(name) ? formatKb(ffMap.get(name)) : '—';
          var tdCr = document.createElement('td');
          tdCr.className = 'col-num';
          tdCr.textContent = crMap.has(name) ? formatKb(crMap.get(name)) : '—';
          tr.appendChild(tdName);
          tr.appendChild(tdFf);
          tr.appendChild(tdCr);
          tbody.appendChild(tr);
        }
      }

      async function loadBundles() {
        var res = await fetch('/api/bundles', { cache: 'no-store' });
        if (!res.ok) return;
        renderBundles(await res.json());
      }

      btnYt.addEventListener('click', function () { setMode('youtube'); });
      btnOff.addEventListener('click', function () { setMode('inactive'); });

      btnRebuild.addEventListener('click', async function () {
        btnRebuild.disabled = true;
        btnRebuild.textContent = 'Compilation…';
        try {
          var res = await fetch('/api/rebuild', { method: 'POST' });
          var data = await res.json();
          if (res.ok && data.ok) {
            renderBundles(data.bundles);
            setMode(currentMode);
            showToast('Build mis à jour');
          } else {
            showToast('Échec du build');
          }
        } catch {
          showToast('Erreur réseau');
        } finally {
          btnRebuild.disabled = false;
          btnRebuild.textContent = 'Reconstruire dist/';
        }
      });

      window.addEventListener('message', function (ev) {
        if (ev.origin !== window.location.origin) return;
        var msg = ev.data;
        if (!msg || msg.source !== 'ytho-preview') return;
        if (msg.event === 'reload-requested') showToast('Rechargement onglet simulé');
        else if (msg.event === 'ram-purged') showToast('RAM purgée');
      });

      loadBundles().catch(function () {});
    })();
  </script>
</body>
</html>
`;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(res, statusCode, contentType, body) {
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export function createDevServer(options = {}) {
  const rootDir = options.rootDir || ROOT;
  const firefoxDir = path.join(rootDir, 'dist', 'firefox-extension');

  return http.createServer((req, res) => {
    const method = req.method || 'GET';
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', 'http://localhost');
    } catch {
      sendJson(res, 400, { error: 'Invalid URL' });
      return;
    }

    const pathname = urlObj.pathname;

    if (pathname === '/health') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'Method Not Allowed' });
        return;
      }
      sendJson(res, 200, { ok: true, name: 'yt-hyperopt' });
      return;
    }

    if (pathname === '/api/bundles') {
      if (method !== 'GET') {
        sendJson(res, 405, { error: 'Method Not Allowed' });
        return;
      }
      try {
        ensureDistBuilt(rootDir);
        sendJson(res, 200, collectBundleReport(rootDir));
      } catch (err) {
        sendJson(res, 500, { error: err?.message || 'Failed to read bundles' });
      }
      return;
    }

    if (pathname === '/api/rebuild') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'Method Not Allowed' });
        return;
      }
      try {
        runExtensionBuild(rootDir);
        sendJson(res, 200, { ok: true, bundles: collectBundleReport(rootDir) });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err?.message || 'Build failed' });
      }
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'Method Not Allowed' });
      return;
    }

    if (pathname === '/' || pathname === '/index.html') {
      try {
        ensureDistBuilt(rootDir);
        const html = renderStudioHtml(readPackageMeta(rootDir));
        sendText(res, 200, 'text/html; charset=utf-8', html);
      } catch (err) {
        sendText(res, 500, 'text/plain; charset=utf-8', err?.message || 'Server error');
      }
      return;
    }

    if (pathname === '/ext/preview-shim.js') {
      sendText(res, 200, 'text/javascript; charset=utf-8', renderPreviewShimJs());
      return;
    }

    if (pathname === '/ext/popup-preview.html') {
      try {
        ensureDistBuilt(rootDir);
        const popupPath = path.join(firefoxDir, 'popup.html');
        const rawHtml = fs.readFileSync(popupPath, 'utf8');
        sendText(res, 200, 'text/html; charset=utf-8', buildPopupPreviewHtml(rawHtml));
      } catch (err) {
        sendText(res, 500, 'text/plain; charset=utf-8', err?.message || 'Popup unavailable');
      }
      return;
    }

    if (pathname.startsWith('/ext/')) {
      const rel = pathname.slice('/ext/'.length);
      let filePath = null;
      try {
        filePath = resolveSafeDistFile(firefoxDir, rel);
      } catch {
        sendJson(res, 400, { error: 'Bad path' });
        return;
      }
      if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        sendJson(res, 404, { error: 'Not Found' });
        return;
      }
      const data = fs.readFileSync(filePath);
      res.writeHead(200, {
        'Content-Type': getMimeType(filePath),
        'Cache-Control': 'no-store',
      });
      res.end(method === 'HEAD' ? undefined : data);
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  ensureDistBuilt(ROOT);
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '0.0.0.0';
  const server = createDevServer({ rootDir: ROOT });
  server.listen(port, host, () => {
    console.log(`yt-hyperopt dev server listening on http://${host}:${port}`);
  });
}
