import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getMimeType,
  resolveSafeDistFile,
  readPackageMeta,
  collectBundleReport,
  ensureDistBuilt,
  runExtensionBuild,
  buildPopupPreviewHtml,
} from './bundle-report.mjs';
import { renderPreviewShimJs } from './preview-shim.mjs';
import { renderStudioHtml } from './studio-template.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export function sendText(res, statusCode, contentType, body) {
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
