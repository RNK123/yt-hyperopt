import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { readPopupCssSource, readPopupSource } from '../src/popup/files.mjs';
import { tokenizeJs } from './build/js-tokenizer.mjs';
import { minifyJs } from './build/js-minifier.mjs';
import { minifyCss, minifyHtml } from './build/css-minifier.mjs';

export { tokenizeJs, minifyJs, minifyCss };

const ROOT = path.resolve(import.meta.dirname, '..');
const DIST = path.join(ROOT, 'dist');
const RELEASES = path.join(ROOT, 'releases');
const EXT_SRC = path.join(ROOT, 'extension');
const FIREFOX_DIST = path.join(DIST, 'firefox-extension');
const CHROMIUM_DIST = path.join(DIST, 'chromium-extension');
const FIREFOX_RELEASE = path.join(RELEASES, 'firefox-extension');
const CHROMIUM_RELEASE = path.join(RELEASES, 'chromium-extension');

export const CORE_BOOT_FILES = [
  'src/core/config.js',
  'src/core/stats.js',
  'src/core/dom-helpers/primitives.js',
  'src/core/dom-helpers/events.js',
  'src/core/dom-helpers.js',
  'src/core/ytcfg-patcher/flags.js',
  'src/core/ytcfg-patcher.js',
  'src/core/polymer-optimizer/watch-comments.js',
  'src/core/polymer-optimizer/cold-feed.js',
  'src/core/polymer-optimizer/watch-ui.js',
  'src/core/polymer-optimizer.js',
  'src/core/telemetry-silencer.js',
  'src/core/player-shield/payload.js',
  'src/core/player-shield/request-hooks.js',
  'src/core/player-shield.js',
  'src/core/payload-trimmer/feed-ads.js',
  'src/core/payload-trimmer.js',
  'src/core/page-load-accelerator/cold-preload.js',
  'src/core/page-load-accelerator/warmups.js',
  'src/core/page-load-accelerator/font-defer.js',
  'src/core/page-load-accelerator.js',
  'src/core/net-pipeline.js',
  'src/core/timer-scheduler.js',
  'src/core/dom-write-dedup.js',
  'src/core/watch-turbo/idle-scheduler.js',
  'src/core/bootstrap.js',
];

export const CORE_DEFERRED_FILES = [
  'src/core/dom-helpers/deferred-utils.js',
  'src/core/polymer-optimizer/fullscreen.js',
  'src/core/polymer-optimizer/shorts-snap.js',
  'src/core/player-shield/iframe-guard.js',
  'src/core/player-shield/dom-recovery.js',
  'src/core/payload-trimmer/raw-json.js',
  'src/core/payload-trimmer/menus.js',
  'src/core/page-load-accelerator/deferred-warmups.js',
  'src/core/page-load-accelerator/menu-height.js',
  'src/core/watch-turbo/constants.js',
  'src/core/watch-turbo/extractors.js',
  'src/core/watch-turbo/body-utils.js',
  'src/core/watch-turbo/auth-context.js',
  'src/core/watch-turbo/stream-scanner.js',
  'src/core/watch-turbo/history-cache.js',
  'src/core/watch-turbo/split-watch.js',
  'src/core/watch-turbo/shorts-turbo.js',
  'src/core/watch-turbo/predictive-browse.js',
  'src/core/watch-turbo/prefetch.js',
  'src/core/watch-turbo/predictive-next.js',
  'src/core/watch-turbo/optimistic-ui.js',
  'src/core/watch-turbo/browse-search-handler.js',
  'src/core/watch-turbo/fetch-handlers.js',
  'src/core/watch-turbo/interactions.js',
  'src/core/watch-turbo.js',
  'src/core/media-optimizer.js',
  'src/core/memory-reclaimer.js',
  'src/core/sponsorblock.js',
  'src/core/flashbang-defender.js',
  'src/core/spa-heap-guard.js',
  'src/core/telemetry-collector.js',
  'src/core/bootstrap-deferred.js',
];

const ALLOWED_BOOT_TO_DEFERRED = new Set([
  'src/core/polymer-optimizer/fullscreen.js',
  'src/core/polymer-optimizer/shorts-snap.js',
  'src/core/player-shield/iframe-guard.js',
  'src/core/player-shield/dom-recovery.js',
  'src/core/payload-trimmer/raw-json.js',
  'src/core/page-load-accelerator/deferred-warmups.js',
  'src/core/page-load-accelerator/menu-height.js',
]);

export function stripModuleSyntax(source) {
  const comments = [];
  const masked = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) => {
    const idx = comments.length;
    comments.push(m);
    return `\u0000C${idx}\u0000`;
  });
  const stripped = masked
    .replace(
      /^\s*import\s+(?:(?:\*(?:\s+as\s+[$\w]+)?|\{[^}]*\}|[$\w]+(?:\s*,\s*(?:\*\s+as\s+[$\w]+|\{[^}]*\}))?)\s+from\s+)?['"][^'"]+['"];?\s*$/gm,
      ''
    )
    .replace(/^\s*export\s+\*\s+(?:as\s+[$\w]+\s+)?from\s+['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^\s*export\s*\{[^}]*\}(?:\s*from\s*['"][^'"]+['"])?;?\s*$/gm, '')
    .replace(/^\s*export\s+default\s+/gm, '')
    .replace(/^\s*export\s+(?=(?:async\s+)?function|const|let|var|class)/gm, '');
  return stripped.replace(/\u0000C(\d+)\u0000/g, (_, idx) => comments[Number(idx)]);
}

function stripBuildBlocks(source) {
  return source.replace(/\/\*\s*@ytho-strip-start\s*\*\/[\s\S]*?\/\*\s*@ytho-strip-end\s*\*\//g, '');
}

function parseNamedImports(rel) {
  const abs = path.join(ROOT, rel);
  const raw = stripBuildBlocks(fs.readFileSync(abs, 'utf8')).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  const out = [];
  for (const m of raw.matchAll(/^\s*import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/gm)) {
    const spec = m[2];
    if (!spec.startsWith('.')) continue;
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
    const syms = m[1]
      .split(',')
      .map((s) => s.trim().split(/\s+as\s+/)[0].trim())
      .filter(Boolean);
    out.push({ target, syms });
  }
  return out;
}

export function computeBootDeferredBridge(bootFiles = CORE_BOOT_FILES, deferredFiles = CORE_DEFERRED_FILES) {
  const bootSet = new Set(bootFiles);
  const deferredSet = new Set(deferredFiles);

  for (const rel of bootFiles) {
    for (const { target, syms } of parseNamedImports(rel)) {
      if (deferredSet.has(target) && !ALLOWED_BOOT_TO_DEFERRED.has(target)) {
        throw new Error(`Boot module ${rel} imports [${syms.join(', ')}] from deferred module ${target}`);
      }
    }
  }

  const deferredDeclared = new Set();
  for (const rel of deferredFiles) {
    const abs = path.join(ROOT, rel);
    const raw = stripBuildBlocks(fs.readFileSync(abs, 'utf8')).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
    for (const m of raw.matchAll(/^\s*export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([$\w]+)/gm)) {
      deferredDeclared.add(m[1]);
    }
  }

  const shared = new Set();
  for (const rel of deferredFiles) {
    for (const { target, syms } of parseNamedImports(rel)) {
      if (bootSet.has(target)) {
        for (const sym of syms) {
          if (!deferredDeclared.has(sym)) shared.add(sym);
        }
      }
    }
  }
  return [...shared].sort();
}

function buildIife(files, footer, header = '') {
  const chunks = files.map((rel) => {
    const abs = path.join(ROOT, rel);
    const raw = stripBuildBlocks(fs.readFileSync(abs, 'utf8'));
    return `// --- ${rel} ---\n${stripModuleSyntax(raw).trim()}`;
  });
  const headBlock = header ? `${header}\n\n` : '';
  return `(() => {\n  'use strict';\n\n${headBlock}${chunks.join('\n\n')}\n\n${footer}\n})();\n`;
}

function shouldSkipAsset(srcPath) {
  return path.extname(srcPath).toLowerCase() === '.svg';
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDir(s, d);
    } else if (!shouldSkipAsset(s)) {
      fs.copyFileSync(s, d);
    }
  }
}

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function collectFilesSorted(srcDir, baseDir = srcDir, out = []) {
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  const dirs = [];
  const files = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.isDirectory()) dirs.push(e.name);
    else files.push(e.name);
  }
  files.sort();
  for (let i = 0; i < files.length; i++) {
    const full = path.join(srcDir, files[i]);
    const rel = path.relative(baseDir, full).split(path.sep).join('/');
    out.push({ full, rel });
  }
  dirs.sort();
  for (let i = 0; i < dirs.length; i++) {
    collectFilesSorted(path.join(srcDir, dirs[i]), baseDir, out);
  }
  return out;
}

function zipDirectory(srcDir, outZip, deflateCache = null) {
  fs.rmSync(outZip, { force: true });
  const files = collectFilesSorted(srcDir);
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (let i = 0; i < files.length; i++) {
    const { full, rel } = files[i];
    const nameBuf = Buffer.from(rel, 'utf8');
    const raw = fs.readFileSync(full);
    let cached = null;
    const cacheKey = deflateCache && rel !== 'manifest.json' ? rel : null;
    if (cacheKey) cached = deflateCache.get(cacheKey);
    let crc, payload, method;
    if (cached && cached.raw.equals(raw)) {
      crc = cached.crc;
      payload = cached.payload;
      method = cached.method;
    } else {
      crc = crc32(raw);
      const compressed = zlib.deflateRawSync(raw, { level: 9 });
      const useDeflate = compressed.length < raw.length;
      payload = useDeflate ? compressed : raw;
      method = useDeflate ? 8 : 0;
      if (cacheKey) deflateCache.set(cacheKey, { raw, crc, payload, method });
    }

    const localHdr = Buffer.alloc(30 + nameBuf.length);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0, 6);
    localHdr.writeUInt16LE(method, 8);
    localHdr.writeUInt16LE(0, 10);
    localHdr.writeUInt16LE(0x21, 12);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(payload.length, 18);
    localHdr.writeUInt32LE(raw.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);
    nameBuf.copy(localHdr, 30);

    localParts.push(localHdr, payload);

    const centralHdr = Buffer.alloc(46 + nameBuf.length);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE(20, 4);
    centralHdr.writeUInt16LE(20, 6);
    centralHdr.writeUInt16LE(0, 8);
    centralHdr.writeUInt16LE(method, 10);
    centralHdr.writeUInt16LE(0, 12);
    centralHdr.writeUInt16LE(0x21, 14);
    centralHdr.writeUInt32LE(crc, 16);
    centralHdr.writeUInt32LE(payload.length, 20);
    centralHdr.writeUInt32LE(raw.length, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt16LE(0, 30);
    centralHdr.writeUInt16LE(0, 32);
    centralHdr.writeUInt16LE(0, 34);
    centralHdr.writeUInt16LE(0, 36);
    centralHdr.writeUInt32LE(0, 38);
    centralHdr.writeUInt32LE(offset, 42);
    nameBuf.copy(centralHdr, 46);
    centralParts.push(centralHdr);

    offset += localHdr.length + payload.length;
  }

  let centralSize = 0;
  for (let i = 0; i < centralParts.length; i++) centralSize += centralParts[i].length;

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.writeFileSync(outZip, Buffer.concat([...localParts, ...centralParts, eocd]));
}

function writeExtensionTarget(targetDir, manifest, filesMap) {
  fs.rmSync(targetDir, { recursive: true, force: true });
  copyDir(EXT_SRC, targetDir);
  for (const [name, body] of Object.entries(filesMap)) {
    fs.writeFileSync(path.join(targetDir, name), body, 'utf8');
  }
  fs.writeFileSync(path.join(targetDir, 'manifest.json'), JSON.stringify(manifest), 'utf8');
  return targetDir;
}

function runBuild() {
  const { version: VERSION } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const manifestPkg = JSON.parse(fs.readFileSync(path.join(EXT_SRC, 'manifest.json'), 'utf8'));
  if (manifestPkg.version !== VERSION) {
    throw new Error(`Version mismatch: package.json=${VERSION} vs extension/manifest.json=${manifestPkg.version}`);
  }
  const dnrRules = JSON.parse(fs.readFileSync(path.join(EXT_SRC, 'dnr-telemetry.json'), 'utf8'));
  if (!Array.isArray(dnrRules) || dnrRules.length === 0) {
    throw new Error('extension/dnr-telemetry.json must be a non-empty JSON array of rules');
  }
  fs.mkdirSync(DIST, { recursive: true });

  const sharedBootSymbols = computeBootDeferredBridge(CORE_BOOT_FILES, CORE_DEFERRED_FILES);
  const bootFooter = `  bootHyperOpt(globalThis, { exports: { ${sharedBootSymbols.join(', ')} } });`;
  const deferredHeader = [
    "  const __ythoBoot = globalThis[Symbol.for('ytho.boot.v1')];",
    '  if (!__ythoBoot || !__ythoBoot.exports) return;',
    `  const { ${sharedBootSymbols.join(', ')} } = __ythoBoot.exports;`,
  ].join('\n');

  const filesMap = {
    'core.js': minifyJs(buildIife(CORE_BOOT_FILES, bootFooter)),
    'core-deferred.js': minifyJs(buildIife(CORE_DEFERRED_FILES, '  bootHyperOptDeferred(globalThis);', deferredHeader)),
    'config-shared.js': minifyJs(
      buildIife(
        ['src/core/config.js'],
        '  globalThis.__YTHO_CONFIG__ = Object.freeze({ CURRENT_CONFIG_VERSION, DEFAULT_CONFIG, sanitizeConfig, migrateConfig });'
      )
    ),
    'content.css': minifyCss(fs.readFileSync(path.join(EXT_SRC, 'content.css'), 'utf8')),
    'live-chat.css': minifyCss(fs.readFileSync(path.join(EXT_SRC, 'live-chat.css'), 'utf8')),
    'popup.css': minifyCss(readPopupCssSource(ROOT)),
    'dnr-telemetry.json': `${JSON.stringify(dnrRules)}\n`,
    'popup.html': minifyHtml(fs.readFileSync(path.join(EXT_SRC, 'popup.html'), 'utf8')),
    'popup.js': minifyJs(`(() => {\n${stripBuildBlocks(readPopupSource(ROOT))}\n})();\n`),
  };
  for (const name of ['bridge.js', 'telemetry-store.js', 'background.js', 'live-chat.js']) {
    filesMap[name] = minifyJs(stripBuildBlocks(fs.readFileSync(path.join(EXT_SRC, name), 'utf8')));
  }

  const { browser_specific_settings: _ignored, ...chromiumBase } = manifestPkg;
  const firefoxManifest = { ...manifestPkg, background: { scripts: ['config-shared.js', 'telemetry-store.js', 'background.js'] } };
  const chromiumManifest = { ...chromiumBase, minimum_chrome_version: '111', background: { service_worker: 'background.js' } };
  fs.mkdirSync(RELEASES, { recursive: true });
  const targets = [
    [FIREFOX_DIST, firefoxManifest],
    [CHROMIUM_DIST, chromiumManifest],
    [FIREFOX_RELEASE, firefoxManifest],
    [CHROMIUM_RELEASE, chromiumManifest],
  ];
  for (const [dir, manifest] of targets) writeExtensionTarget(dir, manifest, filesMap);

  for (const name of ['core.js', 'core-deferred.js', 'config-shared.js', 'telemetry-store.js', 'bridge.js', 'background.js', 'live-chat.js', 'popup.js']) {
    new vm.Script(filesMap[name], { filename: name });
  }

  const xpiPath = path.join(DIST, 'yt-hyperopt-firefox.xpi');
  const chromiumZipPath = path.join(DIST, 'yt-hyperopt-chromium.zip');
  const zipDeflateCache = new Map();
  zipDirectory(FIREFOX_DIST, xpiPath, zipDeflateCache);
  zipDirectory(CHROMIUM_DIST, chromiumZipPath, zipDeflateCache);
  const releaseXpiPath = path.join(RELEASES, 'yt-hyperopt-firefox.xpi');
  const releaseChromiumZipPath = path.join(RELEASES, 'yt-hyperopt-chromium.zip');
  fs.copyFileSync(xpiPath, releaseXpiPath);
  fs.copyFileSync(chromiumZipPath, releaseChromiumZipPath);

  const outputs = [
    path.join(FIREFOX_DIST, 'core.js'),
    path.join(FIREFOX_DIST, 'core-deferred.js'),
    path.join(CHROMIUM_DIST, 'core.js'),
    path.join(CHROMIUM_DIST, 'core-deferred.js'),
    path.join(FIREFOX_DIST, 'config-shared.js'),
    path.join(FIREFOX_DIST, 'content.css'),
    xpiPath,
    chromiumZipPath,
    releaseXpiPath,
    releaseChromiumZipPath,
  ];
  for (const out of outputs) {
    console.log(`Built ${path.relative(ROOT, out)} (${(fs.statSync(out).size / 1024).toFixed(1)} KB)`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runBuild();
}
