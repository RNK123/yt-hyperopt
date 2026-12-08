import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readPopupCssSource, readPopupSource } from '../src/popup/files.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIST = path.join(ROOT, 'dist');
const EXT_SRC = path.join(ROOT, 'extension');
const FIREFOX_DIST = path.join(DIST, 'firefox-extension');
const CHROMIUM_DIST = path.join(DIST, 'chromium-extension');

const { version: VERSION } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const manifestPkg = JSON.parse(fs.readFileSync(path.join(EXT_SRC, 'manifest.json'), 'utf8'));
if (manifestPkg.version !== VERSION) {
  throw new Error(`Version mismatch: package.json=${VERSION} vs extension/manifest.json=${manifestPkg.version}`);
}

const dnrPath = path.join(EXT_SRC, 'dnr-telemetry.json');
const dnrRules = JSON.parse(fs.readFileSync(dnrPath, 'utf8'));
if (!Array.isArray(dnrRules) || dnrRules.length === 0) {
  throw new Error('extension/dnr-telemetry.json must be a non-empty JSON array of rules');
}

const CORE_FILES = [
  'src/core/config.js',
  'src/core/stats.js',
  'src/core/dom-helpers.js',
  'src/core/ytcfg-patcher.js',
  'src/core/polymer-optimizer.js',
  'src/core/telemetry-silencer.js',
  'src/core/player-shield/constants.js',
  'src/core/player-shield/payload.js',
  'src/core/player-shield/iframe-guard.js',
  'src/core/player-shield/dom-recovery.js',
  'src/core/player-shield/sabr-probe.js',
  'src/core/player-shield.js',
  'src/core/payload-trimmer/feed-ads.js',
  'src/core/payload-trimmer.js',
  'src/core/payload-trimmer/menus.js',
  'src/core/watch-turbo/constants.js',
  'src/core/watch-turbo/extractors.js',
  'src/core/watch-turbo/body-utils.js',
  'src/core/watch-turbo/idle-scheduler.js',
  'src/core/watch-turbo/comments-scanner.js',
  'src/core/watch-turbo/history-cache.js',
  'src/core/watch-turbo/prefetch.js',
  'src/core/watch-turbo/fetch-handlers.js',
  'src/core/watch-turbo/interactions.js',
  'src/core/watch-turbo.js',
  'src/core/page-load-accelerator/menu-heights.js',
  'src/core/page-load-accelerator/warmups.js',
  'src/core/page-load-accelerator/font-defer.js',
  'src/core/page-load-accelerator.js',
  'src/core/net-pipeline.js',
  'src/core/timer-scheduler.js',
  'src/core/dom-write-dedup.js',
  'src/core/media-optimizer.js',
  'src/core/memory-reclaimer.js',
  'src/core/sponsorblock.js',
  'src/core/flashbang-defender.js',
  'src/core/spa-heap-guard.js',
  'src/core/telemetry-collector.js',
  'src/core/bootstrap.js',
];

function stripModuleSyntax(source) {
  return source
    .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];\s*$/gm, '')
    .replace(/^\s*export\s+\*\s+from\s+['"][^'"]+['"];\s*$/gm, '')
    .replace(/^\s*export\s+(?=(?:async\s+)?function|const|let|var|class)/gm, '');
}

function buildIife(files, footer) {
  const chunks = files.map((rel) => {
    const abs = path.join(ROOT, rel);
    const raw = fs.readFileSync(abs, 'utf8');
    return `// --- ${rel} ---\n${stripModuleSyntax(raw).trim()}`;
  });
  return `(() => {\n  'use strict';\n\n${chunks.join('\n\n')}\n\n${footer}\n})();\n`;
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

function zipDirectory(srcDir, outZip) {
  fs.rmSync(outZip, { force: true });
  execFileSync(
    'python3',
    [
      '-c',
      `import os, zipfile, sys
src, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as zf:
    for root, dirs, files in os.walk(src):
        dirs.sort()
        for f in sorted(files):
            full = os.path.join(root, f)
            zf.write(full, os.path.relpath(full, src))`,
      srcDir,
      outZip,
    ],
    { stdio: 'inherit' }
  );
}

function stripBuildBlocks(source) {
  return source.replace(/\/\*\s*@ytho-strip-start\s*\*\/[\s\S]*?\/\*\s*@ytho-strip-end\s*\*\//g, '');
}

const JS_KEYWORDS = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function',
  'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null',
  'package', 'private', 'protected', 'public', 'return', 'static', 'super', 'switch', 'this',
  'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
  'arguments', 'eval', 'undefined', 'NaN', 'Infinity', 'async', 'of', 'get', 'set', 'from', 'as',
]);

const RESERVED_GLOBALS = new Set([
  ...JS_KEYWORDS,
  ...Object.getOwnPropertyNames(globalThis),
  'window', 'document', 'self', 'top', 'parent', 'frames', 'location', 'navigator', 'history',
  'localStorage', 'sessionStorage', 'chrome', 'browser', 'performance', 'screen', 'visualViewport',
  'Node', 'Element', 'HTMLElement', 'HTMLMediaElement', 'HTMLVideoElement', 'HTMLAnchorElement',
  'HTMLIFrameElement', 'MediaSource', 'SourceBuffer', 'XMLHttpRequest', 'MutationObserver',
  'IntersectionObserver', 'ResizeObserver', 'PerformanceObserver', 'CustomEvent', 'Event',
  'EventTarget', 'Document', 'Window', 'DocumentFragment', 'DOMException', 'DOMParser',
  'AbortController', 'AbortSignal', 'DecompressionStream', 'CompressionStream',
  'Response', 'Request', 'Headers', 'TextEncoder', 'TextDecoder', 'URL', 'URLSearchParams',
  'ReadableStream', 'WritableStream', 'TransformStream', 'Blob', 'File', 'FormData', 'CSS',
  'Image', 'Audio', 'Video', 'crypto', 'SubtleCrypto', 'atob', 'btoa', 'structuredClone',
  'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback',
  'getComputedStyle', 'matchMedia', 'queueMicrotask', 'fetch', 'console',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'ytcfg', 'ytInitialData', 'ytInitialPlayerResponse', 'Polymer', 'trustedTypes',
]);

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'yield', 'await',
  'in', 'instanceof', 'of', 'new', 'else', 'do',
]);
const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with', 'catch', 'switch']);
const BLOCK_PREFIX_KEYWORDS = new Set(['else', 'try', 'catch', 'finally', 'do']);
const OBJ_PREFIX_KEYWORDS = new Set(['return', 'throw', 'yield', 'await', 'case', 'of', 'in', 'const', 'let', 'var']);
const OBJ_PREFIX_PUNCTS = new Set([
  '=', '(', '[', ',', ':', '?', '&&', '||', '??', '!', '~', '+', '-', '*', '/', '%', '**',
  '&', '|', '^', '<', '>', '<=', '>=', '==', '!=', '===', '!==',
  '+=', '-=', '*=', '/=', '%=', '**=', '&=', '|=', '^=', '<<=', '>>=', '>>>=', '&&=', '||=', '??=',
]);
const SAFE_NEWLINE_AFTER_TOK = new Set([
  ';', '{', ',', '(', '[', ':', '?', '=', '=>', '.', '?.', '&&', '||', '??',
  '&', '|', '^', '*', '%', '**', '<', '>', '<=', '>=', '==', '!=', '===', '!==',
  '+', '-', '!', '~', '+=', '-=', '*=', '/=', '%=', '&&=', '||=', '??=',
]);
const SAFE_NEWLINE_BEFORE_TOK = new Set(['}', ')', ']', '.', '?.', '&&', '||', '??', ':', ',']);
const NO_NEWLINE_BEFORE_WORDS = new Set(['else', 'catch', 'finally']);
const MULTI_CHAR_PUNCTS = [
  '>>>=', '===', '!==', '>>>', '**=', '<<=', '>>=', '&&=', '||=', '??=', '...',
  '?.', '??', '&&', '||', '=>', '==', '!=', '<=', '>=', '++', '--', '**', '<<', '>>',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
];

function isIdentStart(ch) {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function isIdentPart(ch) {
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || (code >= 48 && code <= 57);
}

function isDigit(ch) {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function needsSpaceBetween(prev, next) {
  if (!prev || !next) return false;
  if (isIdentPart(prev) && isIdentPart(next)) return true;
  if (prev === '+' && next === '+') return true;
  if (prev === '-' && next === '-') return true;
  if (prev === '/' && (next === '/' || next === '*')) return true;
  if (isDigit(prev) && next === '.') return true;
  if (prev === '<' && next === '!') return true;
  if (prev === '-' && next === '>') return true;
  return false;
}

function tokenizeJs(source) {
  const len = source.length;
  const tokens = [];
  const parenStack = [];
  const templateBraceStack = [];
  let i = 0;
  let lastWord = '';
  let canStartRegex = true;
  let pendingNewline = false;
  let pendingSpace = false;

  function pushTok(type, value) {
    tokens.push({ type, value, nlBefore: pendingNewline, spBefore: pendingSpace });
    pendingNewline = false;
    pendingSpace = false;
  }

  function scanTemplateRest(isHead) {
    const start = isHead ? i : i - 1; // include opening ` or closing }
    if (isHead) i += 1;
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') {
        i += 1;
        pushTok(isHead ? 'tpl' : 'tpl_tail', source.slice(start, i));
        lastWord = '';
        canStartRegex = false;
        return;
      }
      if (ch === '$' && source[i + 1] === '{') {
        i += 2;
        pushTok(isHead ? 'tpl_head' : 'tpl_mid', source.slice(start, i));
        templateBraceStack.push(0);
        lastWord = '';
        canStartRegex = true;
        return;
      }
      i += 1;
    }
    pushTok(isHead ? 'tpl' : 'tpl_tail', source.slice(start, i));
  }

  while (i < len) {
    const ch = source[i];

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') {
      if (ch === '\n' || ch === '\r') pendingNewline = true;
      else pendingSpace = true;
      i += 1;
      continue;
    }

    if (ch === '/') {
      const next = source[i + 1];
      if (next === '/') {
        i += 2;
        while (i < len && source[i] !== '\n' && source[i] !== '\r') i += 1;
        continue;
      }
      if (next === '*') {
        let hadNl = false;
        i += 2;
        while (i < len) {
          if (source[i] === '*' && source[i + 1] === '/') {
            i += 2;
            break;
          }
          if (source[i] === '\n' || source[i] === '\r') hadNl = true;
          i += 1;
        }
        if (hadNl) pendingNewline = true;
        else pendingSpace = true;
        continue;
      }
      if (canStartRegex) {
        const start = i;
        i += 1;
        let inClass = false;
        while (i < len) {
          const rc = source[i];
          if (rc === '\\') {
            i += 2;
            continue;
          }
          if (rc === '[') inClass = true;
          else if (rc === ']') inClass = false;
          else if (rc === '/' && !inClass) {
            i += 1;
            break;
          }
          i += 1;
        }
        while (i < len && /[a-zA-Z]/.test(source[i])) i += 1;
        pushTok('regex', source.slice(start, i));
        lastWord = '';
        canStartRegex = false;
        continue;
      }
      if (next === '=') {
        pushTok('punct', '/=');
        i += 2;
      } else {
        pushTok('punct', '/');
        i += 1;
      }
      lastWord = '';
      canStartRegex = true;
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < len) {
        const sc = source[i];
        if (sc === '\\') {
          i += 2;
          continue;
        }
        if (sc === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      pushTok('str', source.slice(start, i));
      lastWord = '';
      canStartRegex = false;
      continue;
    }

    if (ch === '`') {
      scanTemplateRest(true);
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(source[i])) i += 1;
      const word = source.slice(start, i);
      pushTok('ident', word);
      lastWord = word;
      canStartRegex = REGEX_PREFIX_KEYWORDS.has(word);
      continue;
    }

    if (isDigit(ch)) {
      const start = i;
      i += 1;
      while (i < len) {
        const nc = source[i];
        if ((nc === 'e' || nc === 'E') && (source[i + 1] === '+' || source[i + 1] === '-')) {
          i += 2;
          continue;
        }
        if (isIdentPart(nc) || nc === '.') {
          i += 1;
          continue;
        }
        break;
      }
      // Strip numeric separators (e.g. 300_000 -> 300000)
      const numRaw = source.slice(start, i);
      pushTok('num', numRaw.includes('_') ? numRaw.replace(/_/g, '') : numRaw);
      lastWord = '';
      canStartRegex = false;
      continue;
    }

    if (ch === '(') {
      parenStack.push(CONTROL_PAREN_KEYWORDS.has(lastWord));
      pushTok('punct', '(');
      i += 1;
      lastWord = '';
      canStartRegex = true;
      continue;
    }
    if (ch === ')') {
      const isControl = parenStack.length > 0 ? parenStack.pop() : false;
      pushTok('punct', ')');
      i += 1;
      lastWord = '';
      canStartRegex = isControl;
      continue;
    }
    if (ch === '{') {
      if (templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1] += 1;
      }
      pushTok('punct', '{');
      i += 1;
      lastWord = '';
      canStartRegex = true;
      continue;
    }
    if (ch === '}') {
      if (templateBraceStack.length > 0) {
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop();
          i += 1;
          scanTemplateRest(false);
          continue;
        }
        templateBraceStack[templateBraceStack.length - 1] -= 1;
      }
      pushTok('punct', '}');
      i += 1;
      lastWord = '';
      canStartRegex = true;
      continue;
    }
    if (ch === ']') {
      pushTok('punct', ']');
      i += 1;
      lastWord = '';
      canStartRegex = false;
      continue;
    }

    let matchedPunct = null;
    for (let p = 0; p < MULTI_CHAR_PUNCTS.length; p++) {
      const cand = MULTI_CHAR_PUNCTS[p];
      if (source.startsWith(cand, i)) {
        // Avoid matching `?.` when followed by a digit (e.g. `x?.5:1` is ternary `?` + `.5`)
        if (cand === '?.' && i + 2 < len && isDigit(source[i + 2])) continue;
        matchedPunct = cand;
        break;
      }
    }
    const punct = matchedPunct || ch;
    pushTok('punct', punct);
    i += punct.length;
    lastWord = '';
    canStartRegex = punct !== '++' && punct !== '--' && punct !== '.';
  }

  return tokens;
}

const MANGLE_HEAD = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_$';
const MANGLE_TAIL = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$';

function createNameGenerator(reserved) {
  let idx = 0;
  return function nextShortName() {
    while (true) {
      let n = idx++;
      let name = MANGLE_HEAD[n % MANGLE_HEAD.length];
      n = Math.floor(n / MANGLE_HEAD.length);
      while (n > 0) {
        n -= 1;
        name += MANGLE_TAIL[n % MANGLE_TAIL.length];
        n = Math.floor(n / MANGLE_TAIL.length);
      }
      if (!reserved.has(name)) {
        reserved.add(name);
        return name;
      }
    }
  };
}

function mangleIifeTokens(tokens) {
  const n = tokens.length;
  const delimStack = [{ kind: 'block', ternaryDepth: 0 }];
  const matchParenEnd = new Int32Array(n).fill(-1);
  {
    const openParens = [];
    for (let k = 0; k < n; k++) {
      const t = tokens[k];
      if (t.type === 'punct' && t.value === '(') openParens.push(k);
      else if (t.type === 'punct' && t.value === ')' && openParens.length > 0) {
        matchParenEnd[openParens.pop()] = k;
      }
    }
  }

  const allIdents = new Set();
  const declared = new Set();
  const blacklisted = new Set(RESERVED_GLOBALS);
  const varPositions = new Uint8Array(n); // 1 = var/decl position, 2 = shorthand { name } position
  const refCounts = new Map();
  const shorthandCounts = new Map();
  const usedVarIdents = new Set();
  let inClassHeader = false;
  let lastClosedParenKind = null;

  function currentBraceDepth() {
    let d = 0;
    for (let s = 1; s < delimStack.length; s++) {
      const k = delimStack[s].kind;
      if (k === 'block' || k === 'obj' || k === 'class') d += 1;
    }
    return d;
  }

  for (let k = 0; k < n; k++) {
    const tok = tokens[k];
    const prev = k > 0 ? tokens[k - 1] : null;
    const prev2 = k > 1 ? tokens[k - 2] : null;
    const next = k + 1 < n ? tokens[k + 1] : null;
    const top = delimStack[delimStack.length - 1];

    if (tok.type === 'tpl_head') {
      delimStack.push({ kind: 'tpl', ternaryDepth: 0 });
      lastClosedParenKind = null;
      continue;
    }
    if (tok.type === 'tpl_mid') {
      if (delimStack.length > 1) delimStack.pop();
      delimStack.push({ kind: 'tpl', ternaryDepth: 0 });
      lastClosedParenKind = null;
      continue;
    }
    if (tok.type === 'tpl_tail') {
      if (delimStack.length > 1) delimStack.pop();
      lastClosedParenKind = null;
      continue;
    }

    if (tok.type === 'punct') {
      const v = tok.value;
      if (v === '(') {
        let pKind = 'expr';
        if (prev && prev.type === 'ident' && CONTROL_PAREN_KEYWORDS.has(prev.value)) {
          pKind = 'control';
        } else if (
          (prev && prev.type === 'ident' && prev.value === 'function') ||
          (prev && prev.type === 'ident' && prev2 && prev2.type === 'ident' && prev2.value === 'function')
        ) {
          pKind = 'funcParams';
        } else if (
          prev &&
          prev.type === 'ident' &&
          (top.kind === 'obj' || top.kind === 'class') &&
          (!prev2 ||
            (prev2.type === 'punct' && (prev2.value === '{' || prev2.value === ',' || prev2.value === ';' || prev2.value === '}')) ||
            (prev2.type === 'ident' && (prev2.value === 'async' || prev2.value === 'static' || prev2.value === 'get' || prev2.value === 'set')))
        ) {
          pKind = 'funcParams';
        } else {
          const closeIdx = matchParenEnd[k];
          if (closeIdx !== -1 && closeIdx + 1 < n && tokens[closeIdx + 1].type === 'punct' && tokens[closeIdx + 1].value === '=>') {
            pKind = 'arrowParams';
          }
        }
        delimStack.push({ kind: 'paren', pKind, ternaryDepth: 0, inDefault: false });
        lastClosedParenKind = null;
      } else if (v === ')') {
        const popped = delimStack.length > 1 ? delimStack.pop() : null;
        lastClosedParenKind = popped && popped.kind === 'paren' ? popped.pKind : null;
      } else if (v === '[') {
        delimStack.push({ kind: 'bracket', ternaryDepth: 0 });
        lastClosedParenKind = null;
      } else if (v === ']') {
        if (delimStack.length > 1) delimStack.pop();
        lastClosedParenKind = null;
      } else if (v === '{') {
        let bKind = 'block';
        if (inClassHeader) {
          bKind = 'class';
          inClassHeader = false;
        } else if (!prev) {
          bKind = 'block';
        } else if (prev.type === 'punct') {
          if (prev.value === ';' || prev.value === '}' || prev.value === '=>') {
            bKind = 'block';
          } else if (prev.value === '{') {
            bKind = 'block';
          } else if (prev.value === ')') {
            bKind = lastClosedParenKind === 'control' || lastClosedParenKind === 'funcParams' ? 'block' : 'block';
          } else if (OBJ_PREFIX_PUNCTS.has(prev.value)) {
            bKind = 'obj';
          }
        } else if (prev.type === 'ident') {
          if (BLOCK_PREFIX_KEYWORDS.has(prev.value)) bKind = 'block';
          else if (OBJ_PREFIX_KEYWORDS.has(prev.value)) bKind = 'obj';
          else bKind = 'block';
        } else if (prev.type === 'tpl_head' || prev.type === 'tpl_mid') {
          bKind = 'obj';
        }
        delimStack.push({ kind: bKind, ternaryDepth: 0 });
        lastClosedParenKind = null;
      } else if (v === '}') {
        if (delimStack.length > 1) delimStack.pop();
        lastClosedParenKind = null;
      } else if (v === '?') {
        top.ternaryDepth += 1;
        lastClosedParenKind = null;
      } else if (v === ':') {
        if (top.ternaryDepth > 0) top.ternaryDepth -= 1;
        lastClosedParenKind = null;
      } else {
        if (top.kind === 'paren' && (top.pKind === 'funcParams' || top.pKind === 'arrowParams')) {
          if (v === '=') top.inDefault = true;
          else if (v === ',') top.inDefault = false;
        }
        lastClosedParenKind = null;
      }
      continue;
    }

    lastClosedParenKind = null;
    if (tok.type !== 'ident') continue;

    const name = tok.value;
    allIdents.add(name);
    if (name === 'class') {
      inClassHeader = true;
      continue;
    }
    if (JS_KEYWORDS.has(name)) continue;

    // 1. Property access: obj.name / obj?.name
    if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) {
      continue;
    }

    // 2. Labels: break/continue label or label: in block
    if (prev && prev.type === 'ident' && (prev.value === 'break' || prev.value === 'continue')) {
      blacklisted.add(name);
      usedVarIdents.add(name);
      continue;
    }
    if (next && next.type === 'punct' && next.value === ':' && top.ternaryDepth === 0) {
      if (top.kind === 'block') {
        blacklisted.add(name);
        usedVarIdents.add(name);
      }
      // In 'obj', `name:` is an object literal property key -> do not rename
      continue;
    }

    // 3. Object/class shorthand methods and class fields
    if (
      (top.kind === 'obj' || top.kind === 'class') &&
      next &&
      next.type === 'punct' &&
      next.value === '(' &&
      (!prev ||
        (prev.type === 'punct' && (prev.value === '{' || prev.value === ',' || prev.value === ';' || prev.value === '}')) ||
        (prev.type === 'ident' && (prev.value === 'async' || prev.value === 'static' || prev.value === 'get' || prev.value === 'set')))
    ) {
      continue;
    }
    if (
      top.kind === 'class' &&
      next &&
      next.type === 'punct' &&
      (next.value === '=' || next.value === ';') &&
      (!prev ||
        (prev.type === 'punct' && (prev.value === '{' || prev.value === ';' || prev.value === '}')) ||
        (prev.type === 'ident' && prev.value === 'static'))
    ) {
      continue;
    }

    usedVarIdents.add(name);

    // 4. Shorthand object property OR object destructuring key: { name } / { name, ... } / { name = ... }
    if (
      top.kind === 'obj' &&
      prev &&
      prev.type === 'punct' &&
      (prev.value === '{' || prev.value === ',') &&
      next &&
      next.type === 'punct' &&
      (next.value === ',' || next.value === '}' || next.value === '=')
    ) {
      varPositions[k] = 2;
      shorthandCounts.set(name, (shorthandCounts.get(name) || 0) + 1);
      continue;
    }

    // 5. This token IS a variable or declaration reference!
    varPositions[k] = 1;
    refCounts.set(name, (refCounts.get(name) || 0) + 1);

    // Collect unambiguous lexical declarations inside the IIFE (depth >= 1)
    if (currentBraceDepth() >= 1) {
      if (
        prev &&
        prev.type === 'ident' &&
        (prev.value === 'function' ||
          prev.value === 'const' ||
          prev.value === 'let' ||
          prev.value === 'var' ||
          prev.value === 'class')
      ) {
        declared.add(name);
      } else if (
        top.kind === 'paren' &&
        (top.pKind === 'funcParams' || top.pKind === 'arrowParams') &&
        !top.inDefault &&
        prev &&
        prev.type === 'punct' &&
        (prev.value === '(' || prev.value === ',' || prev.value === '...')
      ) {
        declared.add(name);
      } else if (
        top.kind === 'paren' &&
        top.pKind === 'control' &&
        prev &&
        prev.type === 'punct' &&
        prev.value === '(' &&
        k >= 2 &&
        tokens[k - 2].type === 'ident' &&
        tokens[k - 2].value === 'catch'
      ) {
        declared.add(name);
      } else if (next && next.type === 'punct' && next.value === '=>') {
        declared.add(name);
      }
    }
  }

  // Rank eligible declared names by net bytes saved (accounting for shorthand expansion cost)
  const candidates = [];
  for (const name of declared) {
    if (name.length <= 2 || blacklisted.has(name) || RESERVED_GLOBALS.has(name)) continue;
    const count = refCounts.get(name) || 0;
    const shCount = shorthandCounts.get(name) || 0;
    const estSaved = (name.length - 2) * count - 3 * shCount;
    if (count === 0 || estSaved <= 0) continue;
    candidates.push({ name, count, shCount, saved: estSaved });
  }
  candidates.sort((a, b) => b.saved - a.saved);

  const reserved = new Set([...RESERVED_GLOBALS, ...usedVarIdents]);
  const nextShort = createNameGenerator(reserved);
  const renameMap = new Map();
  for (let c = 0; c < candidates.length; c++) {
    const { name: orig, count, shCount } = candidates[c];
    const short = nextShort();
    const netSaved = (orig.length - short.length) * count - (short.length + 1) * shCount;
    if (short.length < orig.length && netSaved > 0) {
      renameMap.set(orig, short);
    }
  }

  for (let k = 0; k < n; k++) {
    const pos = varPositions[k];
    if (pos === 1) {
      const mapped = renameMap.get(tokens[k].value);
      if (mapped) tokens[k].value = mapped;
    } else if (pos === 2) {
      const mapped = renameMap.get(tokens[k].value);
      if (mapped) tokens[k].value = `${tokens[k].value}:${mapped}`;
    }
  }
  return tokens;
}

function emitMinifiedTokens(tokens) {
  const out = [];
  let lastTok = null;
  let lastChar = '';

  for (let k = 0; k < tokens.length; k++) {
    const tok = tokens[k];
    const next = k + 1 < tokens.length ? tokens[k + 1] : null;
    // Drop redundant `;` immediately before `}`
    if (tok.type === 'punct' && tok.value === ';' && next && next.type === 'punct' && next.value === '}') {
      continue;
    }
    // Drop trailing `,` before `}`, `]`, `)` (preserving array holes like `[1,,]`)
    if (
      tok.type === 'punct' &&
      tok.value === ',' &&
      next &&
      next.type === 'punct' &&
      (next.value === '}' || next.value === ']' || next.value === ')') &&
      lastTok &&
      !(lastTok.type === 'punct' && (lastTok.value === ',' || lastTok.value === '['))
    ) {
      continue;
    }
    let val = tok.value;
    // Fold boolean literals `true` -> `!0`, `false` -> `!1` in value positions
    if (
      tok.type === 'ident' &&
      (val === 'true' || val === 'false') &&
      !(lastTok && lastTok.type === 'punct' && (lastTok.value === '.' || lastTok.value === '?.')) &&
      !(next && next.type === 'punct' && (next.value === ':' || next.value === '.' || next.value === '?.' || next.value === '[' || next.value === '**'))
    ) {
      val = val === 'true' ? '!0' : '!1';
    }
    const firstChar = val[0];

    if (out.length > 0 && lastTok) {
      if (tok.nlBefore) {
        const dropNl =
          (lastTok.type === 'punct' && SAFE_NEWLINE_AFTER_TOK.has(lastTok.value)) ||
          (tok.type === 'punct' && SAFE_NEWLINE_BEFORE_TOK.has(tok.value)) ||
          (lastTok.type === 'punct' && lastTok.value === '}' && tok.type === 'ident' && NO_NEWLINE_BEFORE_WORDS.has(val));
        if (dropNl) {
          if (needsSpaceBetween(lastChar, firstChar)) {
            out.push(' ');
            lastChar = ' ';
          }
        } else {
          out.push('\n');
          lastChar = '\n';
        }
      } else if (tok.spBefore) {
        if (needsSpaceBetween(lastChar, firstChar)) {
          out.push(' ');
          lastChar = ' ';
        }
      } else if (needsSpaceBetween(lastChar, firstChar)) {
        out.push(' ');
        lastChar = ' ';
      }
    }

    out.push(val);
    lastChar = val[val.length - 1];
    lastTok = tok;
  }

  return `${out.join('')}\n`;
}

function minifyJs(source, { mangle = true } = {}) {
  const tokens = tokenizeJs(source);
  if (mangle) mangleIifeTokens(tokens);
  return emitMinifiedTokens(tokens);
}

function minifyCss(source) {
  const len = source.length;
  const out = [];
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let pendingSpace = false;
  let lastChar = '';

  function emit(str) {
    if (!str) return;
    out.push(str);
    lastChar = str[str.length - 1];
  }

  while (i < len) {
    const ch = source[i];

    // Comments
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len) {
        if (source[i] === '*' && source[i + 1] === '/') {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }

    // Strings
    if (ch === "'" || ch === '"') {
      if (
        pendingSpace &&
        out.length > 0 &&
        lastChar !== '{' &&
        lastChar !== '}' &&
        lastChar !== ';' &&
        lastChar !== ',' &&
        !(lastChar === ':' && braceDepth > 0)
      ) {
        emit(' ');
      }
      pendingSpace = false;
      const quote = ch;
      const start = i;
      i += 1;
      while (i < len) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      emit(source.slice(start, i));
      continue;
    }

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') {
      pendingSpace = true;
      i += 1;
      continue;
    }

    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;

    if (
      ch === '{' ||
      ch === '}' ||
      ch === ';' ||
      ch === ',' ||
      (ch === '!' && braceDepth > 0) ||
      (ch === ':' && braceDepth > 0) ||
      (braceDepth === 0 && parenDepth === 0 && (ch === '>' || ch === '+' || ch === '~'))
    ) {
      pendingSpace = false;
      if (ch === '}' && out.length > 0 && lastChar === ';') {
        out.pop();
        lastChar = out.length > 0 ? out[out.length - 1].slice(-1) : '';
      }
      if (ch === '{') braceDepth += 1;
      else if (ch === '}' && braceDepth > 0) braceDepth -= 1;
      emit(ch);
      i += 1;
      continue;
    }

    if (pendingSpace) {
      if (
        out.length > 0 &&
        lastChar !== '{' &&
        lastChar !== '}' &&
        lastChar !== ';' &&
        lastChar !== ',' &&
        !(lastChar === ':' && braceDepth > 0) &&
        !(braceDepth === 0 && parenDepth === 0 && (lastChar === '>' || lastChar === '+' || lastChar === '~'))
      ) {
        emit(' ');
      }
      pendingSpace = false;
    }

    emit(ch);
    i += 1;
  }

  return `${out.join('')}\n`;
}

function writeExtensionTarget(
  targetDir,
  manifest,
  coreBody,
  configSharedBody,
  contentCssBody,
  popupCssBody,
  dnrJsonBody,
  minifiedExtScripts
) {
  fs.rmSync(targetDir, { recursive: true, force: true });
  copyDir(EXT_SRC, targetDir);
  const corePath = path.join(targetDir, 'core.js');
  const configSharedPath = path.join(targetDir, 'config-shared.js');
  const contentCssPath = path.join(targetDir, 'content.css');
  const popupCssPath = path.join(targetDir, 'popup.css');
  const dnrOutPath = path.join(targetDir, 'dnr-telemetry.json');
  fs.writeFileSync(corePath, coreBody, 'utf8');
  fs.writeFileSync(configSharedPath, configSharedBody, 'utf8');
  fs.writeFileSync(contentCssPath, contentCssBody, 'utf8');
  fs.writeFileSync(popupCssPath, popupCssBody, 'utf8');
  fs.writeFileSync(dnrOutPath, dnrJsonBody, 'utf8');
  for (const [name, body] of Object.entries(minifiedExtScripts)) {
    fs.writeFileSync(path.join(targetDir, name), body, 'utf8');
  }
  fs.writeFileSync(
    path.join(targetDir, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8'
  );
  return { corePath, configSharedPath, contentCssPath, popupCssPath, dnrOutPath };
}

fs.mkdirSync(DIST, { recursive: true });

const extCoreBody = minifyJs(buildIife(CORE_FILES, '  bootHyperOpt(globalThis);'));
const configSharedBody = minifyJs(
  buildIife(
    ['src/core/config.js'],
    '  globalThis.__YTHO_CONFIG__ = Object.freeze({ CURRENT_CONFIG_VERSION, DEFAULT_CONFIG, sanitizeConfig, migrateConfig });'
  )
);
const contentCssBody = minifyCss(fs.readFileSync(path.join(EXT_SRC, 'content.css'), 'utf8'));
const popupCssBody = minifyCss(readPopupCssSource(ROOT));
const dnrJsonBody = `${JSON.stringify(dnrRules)}\n`;
const minifiedExtScripts = {};
for (const name of ['bridge.js', 'telemetry-store.js', 'background.js', 'live-chat.js']) {
  const raw = stripBuildBlocks(fs.readFileSync(path.join(EXT_SRC, name), 'utf8'));
  minifiedExtScripts[name] = minifyJs(raw);
}
minifiedExtScripts['popup.js'] = minifyJs(`(() => {\n${stripBuildBlocks(readPopupSource(ROOT))}\n})();\n`);

// 1. Firefox MV3 Extension
const firefoxManifest = {
  ...manifestPkg,
  background: { scripts: ['config-shared.js', 'telemetry-store.js', 'background.js'] },
};
const { corePath: ffCorePath, configSharedPath: ffConfigSharedPath, contentCssPath: ffCssPath } = writeExtensionTarget(
  FIREFOX_DIST,
  firefoxManifest,
  extCoreBody,
  configSharedBody,
  contentCssBody,
  popupCssBody,
  dnrJsonBody,
  minifiedExtScripts
);

// 2. Chromium MV3 Extension (Brave, Helium, Chrome)
const { browser_specific_settings: _ignored, ...chromiumBase } = manifestPkg;
const chromiumManifest = {
  ...chromiumBase,
  minimum_chrome_version: '111',
  background: { service_worker: 'background.js' },
};
const { corePath: crCorePath } = writeExtensionTarget(
  CHROMIUM_DIST,
  chromiumManifest,
  extCoreBody,
  configSharedBody,
  contentCssBody,
  popupCssBody,
  dnrJsonBody,
  minifiedExtScripts
);

// Syntax check all generated JS files
for (const dir of [FIREFOX_DIST, CHROMIUM_DIST]) {
  for (const name of ['core.js', 'config-shared.js', 'telemetry-store.js', 'bridge.js', 'background.js', 'live-chat.js', 'popup.js']) {
    execFileSync(process.execPath, ['--check', path.join(dir, name)], { stdio: 'inherit' });
  }
}

// 3. Package Firefox .xpi and Chromium .zip
const xpiPath = path.join(DIST, 'yt-hyperopt-firefox.xpi');
const chromiumZipPath = path.join(DIST, 'yt-hyperopt-chromium.zip');
zipDirectory(FIREFOX_DIST, xpiPath);
zipDirectory(CHROMIUM_DIST, chromiumZipPath);

for (const out of [ffCorePath, crCorePath, ffConfigSharedPath, ffCssPath, xpiPath, chromiumZipPath]) {
  const kb = (fs.statSync(out).size / 1024).toFixed(1);
  console.log(`Built ${path.relative(ROOT, out)} (${kb} KB)`);
}
