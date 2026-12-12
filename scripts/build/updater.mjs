/**
 * Auto-update metadata, manifest builders (Firefox updates.json / Chromium update.xml),
 * version comparison, and SHA-256 helpers for yt-hyperopt.
 */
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
      .map((n) => {
        const parsed = Number.parseInt(n, 10);
        return Number.isFinite(parsed) ? parsed : 0;
      });
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

export function parseGitHubRepo(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ssh = trimmed.match(/^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/i);
  if (ssh) return `${ssh[1]}/${ssh[2]}`;
  const https = trimmed.match(/^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git|\/.*)?$/i);
  if (https) return `${https[1]}/${https[2]}`;
  const slug = trimmed.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (slug) return `${slug[1]}/${slug[2]}`;
  return null;
}

export function isValidUpdateBaseUrl(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol === 'https:') return Boolean(u.hostname);
    if (u.protocol === 'http:') {
      return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
    }
    return false;
  } catch {
    return false;
  }
}

export function readUpdateConfigFile(rootDir) {
  if (!rootDir) return null;
  const cfgPath = path.join(rootDir, 'update.config.json');
  if (!fs.existsSync(cfgPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function resolveUpdateConfig(rootDir, version, options = {}) {
  const fileCfg = readUpdateConfigFile(rootDir) || {};
  const tag = `v${String(version || '').replace(/^v/i, '')}`;

  const rawRepo =
    options.repo ??
    process.env.YTHO_GITHUB_REPO ??
    process.env.GITHUB_REPOSITORY ??
    fileCfg.githubRepo ??
    null;
  const repo = parseGitHubRepo(rawRepo);

  const rawBaseUrl =
    options.updateBaseUrl ??
    process.env.YTHO_UPDATE_BASE_URL ??
    fileCfg.updateBaseUrl ??
    null;
  const cleanBaseUrl = isValidUpdateBaseUrl(rawBaseUrl) ? rawBaseUrl.trim().replace(/\/+$/, '') : null;

  let assetBaseUrl = null;
  let firefoxUpdateUrl = null;
  let chromiumUpdateUrl = null;
  let metaUrl = null;
  let releasePageUrl = null;

  if (cleanBaseUrl) {
    assetBaseUrl = cleanBaseUrl;
    firefoxUpdateUrl = `${cleanBaseUrl}/updates.json`;
    chromiumUpdateUrl = `${cleanBaseUrl}/update.xml`;
    metaUrl = `${cleanBaseUrl}/update-meta.json`;
  } else if (repo) {
    const latestBase = `https://github.com/${repo}/releases/latest/download`;
    assetBaseUrl = `https://github.com/${repo}/releases/download/${tag}`;
    firefoxUpdateUrl = `${latestBase}/updates.json`;
    chromiumUpdateUrl = `${latestBase}/update.xml`;
    metaUrl = `${latestBase}/update-meta.json`;
    releasePageUrl = `https://github.com/${repo}/releases/tag/${tag}`;
  }

  return {
    repo,
    tag,
    assetBaseUrl,
    firefoxUpdateUrl,
    chromiumUpdateUrl,
    metaUrl,
    releasePageUrl,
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

function escapeXmlAttr(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function normalizeChromeProdVersion(minChrome) {
  const parts = String(minChrome || '111')
    .trim()
    .split('.')
    .filter(Boolean);
  while (parts.length < 4) parts.push('0');
  return parts.slice(0, 4).join('.');
}

export function buildChromiumUpdateXml({ appId, version, crxUrl, crxSha256, minChrome = '111' }) {
  const prodMin = normalizeChromeProdVersion(minChrome);
  const hashAttr = crxSha256 ? ` hash_sha256="${escapeXmlAttr(crxSha256)}"` : '';
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gupdate xmlns="http://www.google.com/update2/response" protocol="2.0">',
    `  <app appid="${escapeXmlAttr(appId)}">`,
    `    <updatecheck codebase="${escapeXmlAttr(crxUrl)}" version="${escapeXmlAttr(version)}" prodversionmin="${escapeXmlAttr(prodMin)}"${hashAttr} />`,
    '  </app>',
    '</gupdate>',
    '',
  ].join('\n');
}

export function buildUpdateMetaJson(payload) {
  return {
    schemaVersion: 1,
    name: 'yt-hyperopt',
    ...payload,
  };
}
