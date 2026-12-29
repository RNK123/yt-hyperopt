import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const MIME_TYPES = {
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
  let decoded;
  try {
    decoded = decodeURIComponent(rawRelPath || '');
  } catch {
    return null;
  }
  const normalized = decoded.replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0')) return null;
  const resolvedBase = path.resolve(baseDir);
  const candidate = path.resolve(resolvedBase, normalized);
  if (candidate !== resolvedBase && !candidate.startsWith(resolvedBase + path.sep)) {
    return null;
  }
  if (fs.existsSync(candidate)) {
    try {
      const realCandidate = fs.realpathSync(candidate);
      const realBase = fs.realpathSync(resolvedBase);
      if (realCandidate !== realBase && !realCandidate.startsWith(realBase + path.sep)) {
        return null;
      }
    } catch {
      return null;
    }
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

export function listDirFiles(dirPath) {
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

