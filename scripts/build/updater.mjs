import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256FileHex(filePath) {
  return sha256Hex(fs.readFileSync(filePath));
}

export function compareVersions(a, b) {
  const parse = (v) =>
    String(v || '')
      .trim()
      .replace(/^v/i, '')
      .split('.')
      .map((p) => {
        const n = Number.parseInt(p, 10);
        return Number.isFinite(n) ? n : 0;
      });
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

export function parseGitHubRepo(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  const direct = trimmed.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/);
  if (direct) return `${direct[1]}/${direct[2]}`;
  const httpsMatch = trimmed.match(/^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
  if (httpsMatch) return `${httpsMatch[1]}/${httpsMatch[2]}`;
  const sshMatch = trimmed.match(/^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/i);
  if (sshMatch) return `${sshMatch[1]}/${sshMatch[2]}`;
  return null;
}

export function isValidUpdateBaseUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol === 'https:') return Boolean(u.hostname);
    if (u.protocol === 'http:') {
      return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
    }
    return false;
  } catch {
    return false;
  }
}

export function readUpdateConfigFile(rootDir) {
  try {
    const cfgPath = path.join(rootDir, 'update.config.json');
    if (!fs.existsSync(cfgPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function resolveUpdateConfig(rootDir, version, options = {}) {
  const fileCfg = readUpdateConfigFile(rootDir) || {};
  const tag = `v${String(version || '').replace(/^v/i, '')}`;
  const rawRepo = options.repo || process.env.YTHO_GITHUB_REPO || fileCfg.githubRepo || null;
  const repo = parseGitHubRepo(rawRepo);

  let rawBase = options.updateBaseUrl || process.env.YTHO_UPDATE_BASE_URL || fileCfg.updateBaseUrl || null;
  if (rawBase && !isValidUpdateBaseUrl(rawBase)) rawBase = null;
  const cleanBase = rawBase ? rawBase.trim().replace(/\/+$/, '') : null;

  const assetBaseUrl = cleanBase || (repo ? `https://github.com/${repo}/releases/download/${tag}` : null);
  const manifestBaseUrl = cleanBase || (repo ? `https://github.com/${repo}/releases/latest/download` : null);
  const releasePageUrl = repo ? `https://github.com/${repo}/releases/tag/${tag}` : null;

  return {
    version,
    tag,
    repo,
    assetBaseUrl,
    releasePageUrl,
    firefoxUpdateUrl: manifestBaseUrl ? `${manifestBaseUrl}/updates.json` : null,
    chromiumUpdateUrl: manifestBaseUrl ? `${manifestBaseUrl}/update.xml` : null,
    metaUrl: manifestBaseUrl ? `${manifestBaseUrl}/update-meta.json` : null,
  };
}

export function buildFirefoxUpdatesJson({
  addonId,
  version,
  xpiUrl,
  xpiSha256,
  minGecko = '140.0',
  minGeckoAndroid = '142.0',
  releaseNotesUrl = null,
}) {
  const entry = {
    version,
    update_link: xpiUrl,
    ...(xpiSha256 ? { update_hash: `sha256:${xpiSha256}` } : {}),
    ...(releaseNotesUrl ? { update_info_url: releaseNotesUrl } : {}),
    applications: {
      gecko: { strict_min_version: minGecko },
      gecko_android: { strict_min_version: minGeckoAndroid },
    },
  };
  return {
    addons: {
      [addonId]: {
        updates: [entry],
      },
    },
  };
}

function escapeXml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function normalizeChromeProdVersion(minChrome) {
  const parts = String(minChrome || '111')
    .trim()
    .split('.')
    .map((p) => (Number.isFinite(Number.parseInt(p, 10)) ? String(Number.parseInt(p, 10)) : '0'));
  while (parts.length < 4) parts.push('0');
  return parts.slice(0, 4).join('.');
}

export function buildChromiumUpdateXml({
  appId,
  version,
  crxUrl,
  crxSha256,
  minChrome = '111',
}) {
  const prodMin = normalizeChromeProdVersion(minChrome);
  const hashAttr = crxSha256 ? ` hash_sha256="${escapeXml(crxSha256)}"` : '';
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gupdate xmlns="http://www.google.com/update2/response" protocol="2.0">',
    `  <app appid="${escapeXml(appId)}">`,
    `    <updatecheck codebase="${escapeXml(crxUrl)}" version="${escapeXml(version)}" prodversionmin="${escapeXml(prodMin)}"${hashAttr} />`,
    '  </app>',
    '</gupdate>',
    '',
  ].join('\n');
}

export function buildUpdateMetaJson(meta) {
  return {
    schemaVersion: 1,
    name: 'yt-hyperopt',
    ...meta,
  };
}
