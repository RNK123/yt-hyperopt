/**
 * Zero-dependency Firefox & Chromium native update manifest generator and version helpers.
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
  const cleanA = String(a || '').trim().replace(/^v/i, '');
  const cleanB = String(b || '').trim().replace(/^v/i, '');
  const partsA = cleanA.split('.').map((p) => Number.parseInt(p, 10) || 0);
  const partsB = cleanB.split('.').map((p) => Number.parseInt(p, 10) || 0);
  const len = Math.max(partsA.length, partsB.length, 3);
  for (let i = 0; i < len; i++) {
    const va = partsA[i] || 0;
    const vb = partsB[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

export function parseGitHubRepo(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return null;

  const sshMatch = s.match(/^git@github\.com:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/);
  if (sshMatch) return sshMatch[1];

  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      if (u.hostname.toLowerCase() !== 'github.com') return null;
      const segs = u.pathname.replace(/^\/+|\/+$/g, '').split('/');
      if (segs.length >= 2) {
        const owner = segs[0];
        const repo = segs[1].replace(/\.git$/i, '');
        if (/^[A-Za-z0-9_.-]+$/.test(owner) && /^[A-Za-z0-9_.-]+$/.test(repo)) {
          return `${owner}/${repo}`;
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  s = s.replace(/\.git$/i, '');
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s)) {
    return s;
  }
  return null;
}

export function isValidUpdateBaseUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const u = new URL(raw.trim());
    if (u.protocol === 'https:') return Boolean(u.hostname);
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function readUpdateConfigFile(rootDir) {
  if (!rootDir) return null;
  const p = path.join(rootDir, 'update.config.json');
  if (!fs.existsSync(p)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function resolveUpdateConfig(rootDir, version, options = {}) {
  const fileCfg = readUpdateConfigFile(rootDir) || {};
  const cleanVer = String(version || '0.0.0').trim().replace(/^v/i, '');
  const tag = `v${cleanVer}`;

  const rawRepo =
    options.repo ||
    process.env.YTHO_GITHUB_REPO ||
    process.env.GITHUB_REPOSITORY ||
    fileCfg.githubRepo ||
    null;
  const repo = rawRepo ? parseGitHubRepo(rawRepo) : null;

  const rawBaseUrl =
    options.updateBaseUrl ||
    process.env.YTHO_UPDATE_BASE_URL ||
    fileCfg.updateBaseUrl ||
    null;
  const customBaseUrl =
    rawBaseUrl && isValidUpdateBaseUrl(rawBaseUrl) ? rawBaseUrl.trim().replace(/\/+$/, '') : null;

  if (customBaseUrl) {
    return {
      repo,
      tag,
      releasePageUrl: repo ? `https://github.com/${repo}/releases/tag/${tag}` : null,
      assetBaseUrl: customBaseUrl,
      firefoxUpdateUrl: `${customBaseUrl}/updates.json`,
      chromiumUpdateUrl: `${customBaseUrl}/update.xml`,
      metaUrl: `${customBaseUrl}/update-meta.json`,
    };
  }

  if (repo) {
    const latestDownload = `https://github.com/${repo}/releases/latest/download`;
    return {
      repo,
      tag,
      releasePageUrl: `https://github.com/${repo}/releases/tag/${tag}`,
      assetBaseUrl: `https://github.com/${repo}/releases/download/${tag}`,
      firefoxUpdateUrl: `${latestDownload}/updates.json`,
      chromiumUpdateUrl: `${latestDownload}/update.xml`,
      metaUrl: `${latestDownload}/update-meta.json`,
    };
  }

  return {
    repo: null,
    tag,
    releasePageUrl: null,
    assetBaseUrl: null,
    firefoxUpdateUrl: null,
    chromiumUpdateUrl: null,
    metaUrl: null,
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
    version: String(version).replace(/^v/i, ''),
    update_link: xpiUrl,
    update_hash: `sha256:${String(xpiSha256).toLowerCase()}`,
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
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function normalizeChromeMinVersion(minChrome) {
  const raw = String(minChrome || '111').trim();
  const segs = raw.split('.');
  while (segs.length < 4) segs.push('0');
  return segs.slice(0, 4).join('.');
}

export function buildChromiumUpdateXml({ appId, version, crxUrl, crxSha256, minChrome = '111' }) {
  const prodMin = normalizeChromeMinVersion(minChrome);
  const cleanVersion = String(version).replace(/^v/i, '');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gupdate xmlns="http://www.google.com/update2/response" protocol="2.0">',
    `  <app appid="${escapeXmlAttr(appId)}">`,
    `    <updatecheck codebase="${escapeXmlAttr(crxUrl)}" version="${escapeXmlAttr(cleanVersion)}" hash_sha256="${escapeXmlAttr(String(crxSha256).toLowerCase())}" prodversionmin="${escapeXmlAttr(prodMin)}" />`,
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
