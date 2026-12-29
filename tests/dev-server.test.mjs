import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  buildPopupPreviewHtml,
  collectBundleReport,
  createDevServer,
  getMimeType,
  resolveSafeDistFile,
} from '../scripts/dev-server.mjs';

describe('dev-server pure helpers', () => {
  it('maps common asset MIME types accurately', () => {
    assert.equal(getMimeType('popup.html'), 'text/html; charset=utf-8');
    assert.equal(getMimeType('popup.js'), 'text/javascript; charset=utf-8');
    assert.equal(getMimeType('popup.css'), 'text/css; charset=utf-8');
    assert.equal(getMimeType('icon.png'), 'image/png');
    assert.equal(getMimeType('manifest.json'), 'application/json; charset=utf-8');
  });

  it('blocks path traversal outside dist directory', () => {
    const base = '/tmp/fake-dist';
    assert.equal(resolveSafeDistFile(base, '../package.json'), null);
    assert.equal(resolveSafeDistFile(base, '..%2F..%2Fetc/passwd'), null);
    assert.equal(resolveSafeDistFile(base, ''), null);
    assert.equal(resolveSafeDistFile(base, '%E0%A4%A'), null);
    assert.equal(resolveSafeDistFile(base, 'popup.js'), path.resolve(base, 'popup.js'));
  });

  it('blocks symlinks escaping dist directory', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ytho-dev-safe-'));
    const distDir = path.join(tmpRoot, 'dist');
    const secretFile = path.join(tmpRoot, 'secret.txt');
    const linkFile = path.join(distDir, 'leak.txt');
    const okFile = path.join(distDir, 'ok.txt');
    try {
      fs.mkdirSync(distDir, { recursive: true });
      fs.writeFileSync(secretFile, 'secret');
      fs.writeFileSync(okFile, 'ok');
      fs.symlinkSync(secretFile, linkFile);
      assert.equal(resolveSafeDistFile(distDir, 'leak.txt'), null);
      assert.equal(resolveSafeDistFile(distDir, 'ok.txt'), fs.realpathSync(okFile));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('injects preview-shim.js before config-shared.js in popup HTML', () => {
    const raw = '<body><script src="config-shared.js"></script><script src="popup.js"></script></body>';
    const out = buildPopupPreviewHtml(raw);
    const shimIdx = out.indexOf('preview-shim.js');
    const cfgIdx = out.indexOf('config-shared.js');
    assert.ok(shimIdx >= 0 && cfgIdx > shimIdx);
  });

  it('collects built Firefox and Chromium bundle reports', () => {
    const report = collectBundleReport();
    assert.equal(report.name, 'yt-hyperopt');
    assert.equal(report.built, true);
    assert.ok(report.targets.firefox.totalBytes > 0);
    assert.ok(report.targets.chromium.totalBytes > 0);
  });
});

describe('dev-server HTTP endpoints', () => {
  const server = createDevServer();
  let baseUrl = '';

  const ready = new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('serves health check, studio index, popup preview, shim, assets, and bundles API', async () => {
    await ready;

    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, name: 'yt-hyperopt' });

    const index = await fetch(`${baseUrl}/`);
    assert.equal(index.status, 200);
    const indexHtml = await index.text();
    assert.ok(indexHtml.includes('YT-HyperOpt'));
    assert.ok(indexHtml.includes('/ext/popup-preview.html'));

    const popup = await fetch(`${baseUrl}/ext/popup-preview.html?mode=youtube`);
    assert.equal(popup.status, 200);
    const popupHtml = await popup.text();
    assert.ok(popupHtml.includes('preview-shim.js'));
    assert.ok(popupHtml.includes('popup.js'));

    const shim = await fetch(`${baseUrl}/ext/preview-shim.js`);
    assert.equal(shim.status, 200);
    assert.ok((await shim.text()).includes('ytHyperOptConfig'));

    const popupJs = await fetch(`${baseUrl}/ext/popup.js`);
    assert.equal(popupJs.status, 200);

    const bundles = await fetch(`${baseUrl}/api/bundles`);
    assert.equal(bundles.status, 200);
    const bundleJson = await bundles.json();
    assert.equal(bundleJson.built, true);
    assert.ok(bundleJson.targets.firefox.files.some((f) => f.name === 'core.js'));

    const blocked = await fetch(`${baseUrl}/ext/..%2F..%2Fpackage.json`);
    assert.equal(blocked.status, 404);

    const missing = await fetch(`${baseUrl}/does-not-exist`);
    assert.equal(missing.status, 404);
  });
});
