import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { readPopupCssSource, readPopupSource } from '../src/popup/files.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIST = path.join(ROOT, 'dist');
const EXT_SRC = path.join(ROOT, 'extension');
const FIREFOX_DIST = path.join(DIST, 'firefox-extension');
const CHROMIUM_DIST = path.join(DIST, 'chromium-extension');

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
  'src/core/watch-turbo/split-watch.js',
  'src/core/watch-turbo/shorts-turbo.js',
  'src/core/watch-turbo/prefetch.js',
  'src/core/watch-turbo/sidebar-prefetch.js',
  'src/core/watch-turbo/autoplay-prefetch.js',
  'src/core/watch-turbo/fetch-handlers.js',
  'src/core/watch-turbo/interactions.js',
  'src/core/watch-turbo.js',
  'src/core/page-load-accelerator/menu-heights.js',
  'src/core/page-load-accelerator/cold-preload.js',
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

export function stripModuleSyntax(source) {
  // Mask comments so import/export patterns never match across or inside block/line comments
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

function buildIife(files, footer) {
  const chunks = files.map((rel) => {
    const abs = path.join(ROOT, rel);
    const raw = stripBuildBlocks(fs.readFileSync(abs, 'utf8'));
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
  'importScripts', 'innerWidth', 'innerHeight', 'outerWidth', 'outerHeight', 'devicePixelRatio',
  'scrollX', 'scrollY', 'pageXOffset', 'pageYOffset', 'scrollTo', 'scrollBy',
  'origin', 'status', 'name', 'caches', 'customElements', 'ShadowRoot', 'NodeFilter',
  'Range', 'Selection', 'TreeWalker', 'MessageChannel', 'MessagePort', 'BroadcastChannel',
  'Worker', 'SharedWorker', 'Notification', 'Permissions', 'Clipboard', 'scheduler', 'navigation',
  'addEventListener', 'removeEventListener', 'dispatchEvent', 'postMessage', 'reportError',
  'Node', 'Element', 'HTMLElement', 'HTMLMediaElement', 'HTMLVideoElement', 'HTMLAnchorElement',
  'HTMLIFrameElement', 'HTMLScriptElement', 'HTMLImageElement', 'HTMLInputElement', 'HTMLButtonElement',
  'HTMLStyleElement', 'HTMLLinkElement', 'SVGElement',
  'MediaSource', 'SourceBuffer', 'XMLHttpRequest', 'MutationObserver',
  'IntersectionObserver', 'ResizeObserver', 'PerformanceObserver', 'CustomEvent', 'Event',
  'MouseEvent', 'PointerEvent', 'KeyboardEvent', 'MessageEvent', 'FocusEvent', 'InputEvent',
  'TouchEvent', 'WheelEvent', 'UIEvent',
  'EventTarget', 'Document', 'Window', 'DocumentFragment', 'DOMException', 'DOMParser',
  'AbortController', 'AbortSignal', 'DecompressionStream', 'CompressionStream',
  'Response', 'Request', 'Headers', 'TextEncoder', 'TextDecoder', 'URL', 'URLSearchParams',
  'ReadableStream', 'WritableStream', 'TransformStream', 'Blob', 'File', 'FormData', 'CSS',
  'Image', 'Audio', 'Video', 'crypto', 'SubtleCrypto', 'atob', 'btoa', 'structuredClone',
  'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback',
  'getComputedStyle', 'matchMedia', 'queueMicrotask', 'fetch', 'console',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'yt', 'ytplayer', 'ytcsi', 'ytcfg', 'ytInitialData', 'ytInitialPlayerResponse', 'ytInitialGuideData',
  'Polymer', 'trustedTypes',
]);

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'yield', 'await',
  'in', 'instanceof', 'new', 'else', 'do',
]);
const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with', 'catch', 'switch']);
const BLOCK_PREFIX_KEYWORDS = new Set(['else', 'try', 'catch', 'finally', 'do']);
const OBJ_PREFIX_KEYWORDS = new Set(['return', 'throw', 'yield', 'await', 'case', 'of', 'in', 'const', 'let', 'var']);
const OBJ_PREFIX_PUNCTS = new Set([
  '=', '(', '[', ',', '?', '&&', '||', '??', '!', '~', '+', '-', '*', '/', '%', '**',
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

const isIdentStart = (ch) => /[A-Za-z_$]/.test(ch);
const isIdentPart = (ch) => /[A-Za-z0-9_$]/.test(ch);
const isDigit = (ch) => ch >= '0' && ch <= '9';
const isHexDigit = (ch) => /[0-9A-Fa-f]/.test(ch);

function needsSpaceBetween(prev, next) {
  if (!prev || !next) return false;
  if (isIdentPart(prev) && isIdentPart(next)) return true;
  if ((prev === '+' && next === '+') || (prev === '-' && next === '-')) return true;
  if (prev === '/' && (next === '/' || next === '*')) return true;
  if (isDigit(prev) && next === '.') return true;
  return (prev === '<' && next === '!') || (prev === '-' && next === '>');
}

export function tokenizeJs(source) {
  const len = source.length;
  const tokens = [];
  const parenStack = [];
  const braceStack = [];
  const templateBraceStack = [];
  let i = 0;
  let line = 1;
  let lastWord = '';
  let prevWasDot = false;
  let canStartRegex = true;
  let pendingNewline = false;
  let pendingSpace = false;

  function pushTok(type, value, tokLine = line) {
    tokens.push({ type, value, line: tokLine, nlBefore: pendingNewline, spBefore: pendingSpace });
    pendingNewline = false;
    pendingSpace = false;
  }

  function scanTemplateRest(isHead) {
    const start = isHead ? i : i - 1; // include opening ` or closing }
    const startLine = line;
    if (isHead) i += 1;
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        if (source[i + 1] === '\n') line += 1;
        i += 2;
        continue;
      }
      if (ch === '\n') line += 1;
      if (ch === '`') {
        i += 1;
        pushTok(isHead ? 'tpl' : 'tpl_tail', source.slice(start, i), startLine);
        lastWord = '';
        prevWasDot = false;
        canStartRegex = false;
        return;
      }
      if (ch === '$' && source[i + 1] === '{') {
        i += 2;
        pushTok(isHead ? 'tpl_head' : 'tpl_mid', source.slice(start, i), startLine);
        templateBraceStack.push(0);
        lastWord = '';
        prevWasDot = false;
        canStartRegex = true;
        return;
      }
      i += 1;
    }
    pushTok(isHead ? 'tpl' : 'tpl_tail', source.slice(start, i), startLine);
  }

  while (i < len) {
    const ch = source[i];

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') {
      if (ch === '\n') {
        line += 1;
        pendingNewline = true;
      } else if (ch === '\r') {
        pendingNewline = true;
      } else {
        pendingSpace = true;
      }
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
          if (source[i] === '\n') {
            line += 1;
            hadNl = true;
          } else if (source[i] === '\r') {
            hadNl = true;
          }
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
        prevWasDot = false;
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
      prevWasDot = false;
      canStartRegex = true;
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      const startLine = line;
      i += 1;
      while (i < len) {
        const sc = source[i];
        if (sc === '\\') {
          if (source[i + 1] === '\n') line += 1;
          i += 2;
          continue;
        }
        if (sc === '\n') line += 1;
        if (sc === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      pushTok('str', source.slice(start, i), startLine);
      lastWord = '';
      prevWasDot = false;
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
      if (prevWasDot) {
        lastWord = '';
        canStartRegex = false;
      } else {
        lastWord = word;
        const inFor = parenStack.length > 0 && parenStack[parenStack.length - 1].isFor;
        canStartRegex = REGEX_PREFIX_KEYWORDS.has(word) || (word === 'of' && inFor);
      }
      prevWasDot = false;
      continue;
    }

    if (isDigit(ch)) {
      const start = i;
      if (ch === '0' && i + 1 < len && (source[i + 1] === 'x' || source[i + 1] === 'X')) {
        i += 2;
        while (i < len && (isHexDigit(source[i]) || source[i] === '_')) i += 1;
        if (i < len && source[i] === 'n') i += 1;
      } else if (ch === '0' && i + 1 < len && (source[i + 1] === 'b' || source[i + 1] === 'B')) {
        i += 2;
        while (i < len && (source[i] === '0' || source[i] === '1' || source[i] === '_')) i += 1;
        if (i < len && source[i] === 'n') i += 1;
      } else if (ch === '0' && i + 1 < len && (source[i + 1] === 'o' || source[i + 1] === 'O')) {
        i += 2;
        while (i < len && ((source[i] >= '0' && source[i] <= '7') || source[i] === '_')) i += 1;
        if (i < len && source[i] === 'n') i += 1;
      } else {
        i += 1;
        while (i < len && (isDigit(source[i]) || source[i] === '_')) i += 1;
        let hasDot = false;
        if (i < len && source[i] === '.' && source[i + 1] !== '.') {
          // Consume decimal point only if followed by digit or non-ident (e.g. `1.` or `1.5`, not `1.5.prop`)
          if (i + 1 >= len || !isIdentStart(source[i + 1])) {
            hasDot = true;
            i += 1;
            while (i < len && (isDigit(source[i]) || source[i] === '_')) i += 1;
          }
        }
        let hasExp = false;
        if (i < len && (source[i] === 'e' || source[i] === 'E')) {
          let ePos = i + 1;
          if (ePos < len && (source[ePos] === '+' || source[ePos] === '-')) ePos += 1;
          if (ePos < len && isDigit(source[ePos])) {
            hasExp = true;
            i = ePos + 1;
            while (i < len && (isDigit(source[i]) || source[i] === '_')) i += 1;
          }
        }
        if (!hasDot && !hasExp && i < len && source[i] === 'n') {
          i += 1;
        }
      }
      // Strip numeric separators (e.g. 300_000 -> 300000)
      const numRaw = source.slice(start, i);
      pushTok('num', numRaw.includes('_') ? numRaw.replace(/_/g, '') : numRaw);
      lastWord = '';
      prevWasDot = false;
      canStartRegex = false;
      continue;
    }

    if (ch === '(') {
      parenStack.push({ isControl: CONTROL_PAREN_KEYWORDS.has(lastWord), isFor: lastWord === 'for' });
      pushTok('punct', '(');
      i += 1;
      lastWord = '';
      prevWasDot = false;
      canStartRegex = true;
      continue;
    }
    if (ch === ')') {
      const popped = parenStack.length > 0 ? parenStack.pop() : null;
      pushTok('punct', ')');
      i += 1;
      lastWord = '';
      prevWasDot = false;
      canStartRegex = popped ? popped.isControl : false;
      continue;
    }
    if (ch === '{') {
      if (templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1] += 1;
      }
      const prevTok = tokens.length > 0 ? tokens[tokens.length - 1] : null;
      const isExprBrace =
        prevTok !== null &&
        ((prevTok.type === 'punct' && OBJ_PREFIX_PUNCTS.has(prevTok.value)) ||
          (prevTok.type === 'ident' && OBJ_PREFIX_KEYWORDS.has(prevTok.value)) ||
          prevTok.type === 'tpl_head' ||
          prevTok.type === 'tpl_mid');
      braceStack.push(isExprBrace ? 'expr' : 'stmt');
      pushTok('punct', '{');
      i += 1;
      lastWord = '';
      prevWasDot = false;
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
      const poppedBrace = braceStack.length > 0 ? braceStack.pop() : 'stmt';
      pushTok('punct', '}');
      i += 1;
      lastWord = '';
      prevWasDot = false;
      canStartRegex = poppedBrace !== 'expr';
      continue;
    }
    if (ch === ']') {
      pushTok('punct', ']');
      i += 1;
      lastWord = '';
      prevWasDot = false;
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
    prevWasDot = punct === '.' || punct === '?.';
    canStartRegex = punct !== '++' && punct !== '--' && punct !== '.' && punct !== '?.';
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

  const declared = new Set();
  const blacklisted = new Set(RESERVED_GLOBALS);
  const varPositions = new Uint8Array(n); // 1 = var/decl position, 2 = shorthand { name } position
  const refCounts = new Map();
  const shorthandCounts = new Map();
  const usedVarIdents = new Set();
  let classHeaderDepth = -1;
  let lastColonWasExpr = false;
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
      const colonWasExpr = lastColonWasExpr;
      lastColonWasExpr = false;
      if (v === '(') {
        let pKind = 'expr';
        const prevNotMember = !(prev2 && prev2.type === 'punct' && (prev2.value === '.' || prev2.value === '?.'));
        if (prev && prev.type === 'ident' && prevNotMember && CONTROL_PAREN_KEYWORDS.has(prev.value)) {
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
            (top.kind === 'class' && prev.nlBefore) ||
            (prev2.type === 'punct' && (prev2.value === '{' || prev2.value === ',' || prev2.value === ';' || prev2.value === '}' || prev2.value === '*')) ||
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
        if (lastClosedParenKind === 'control') tok.isControlClose = true;
      } else if (v === '[') {
        delimStack.push({ kind: 'bracket', ternaryDepth: 0 });
        lastClosedParenKind = null;
      } else if (v === ']') {
        if (delimStack.length > 1) delimStack.pop();
        lastClosedParenKind = null;
      } else if (v === '{') {
        let bKind = 'block';
        if (classHeaderDepth === delimStack.length) {
          bKind = 'class';
          classHeaderDepth = -1;
        } else if (prev) {
          if (prev.type === 'punct') {
            if (prev.value === ':') {
              bKind = colonWasExpr ? 'obj' : 'block';
            } else if (
              prev.value !== ';' &&
              prev.value !== '}' &&
              prev.value !== '=>' &&
              prev.value !== '{' &&
              prev.value !== ')' &&
              OBJ_PREFIX_PUNCTS.has(prev.value)
            ) {
              bKind = 'obj';
            }
          } else if (prev.type === 'ident') {
            if (!BLOCK_PREFIX_KEYWORDS.has(prev.value) && OBJ_PREFIX_KEYWORDS.has(prev.value)) {
              bKind = 'obj';
            }
          } else if (prev.type === 'tpl_head' || prev.type === 'tpl_mid') {
            bKind = 'obj';
          }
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
        if (top.ternaryDepth > 0) {
          top.ternaryDepth -= 1;
          lastColonWasExpr = true;
        } else if (top.kind === 'obj') {
          lastColonWasExpr = true;
        }
        lastClosedParenKind = null;
      } else {
        if (v === ';' && classHeaderDepth === delimStack.length) {
          classHeaderDepth = -1;
        }
        if (top.kind === 'paren' && (top.pKind === 'funcParams' || top.pKind === 'arrowParams')) {
          if (v === '=') top.inDefault = true;
          else if (v === ',') top.inDefault = false;
        }
        lastClosedParenKind = null;
      }
      continue;
    }

    lastColonWasExpr = false;
    lastClosedParenKind = null;
    if (tok.type !== 'ident') continue;

    const name = tok.value;

    // 1. Property access: obj.name / obj?.name (must precede `class` keyword check!)
    if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) {
      continue;
    }

    // 2. Object literal property key (`{ class: ... }`, `{ name: ... }`) & labels
    if (next && next.type === 'punct' && next.value === ':' && top.ternaryDepth === 0) {
      if (top.kind === 'block' && !JS_KEYWORDS.has(name)) {
        blacklisted.add(name);
        usedVarIdents.add(name);
      }
      // In 'obj', `name:` is an object literal property key -> do not rename
      continue;
    }

    if (name === 'class') {
      classHeaderDepth = delimStack.length;
      continue;
    }
    if (JS_KEYWORDS.has(name)) continue;

    // 2b. Labels: break/continue label
    if (prev && prev.type === 'ident' && (prev.value === 'break' || prev.value === 'continue')) {
      blacklisted.add(name);
      usedVarIdents.add(name);
      continue;
    }

    // 3. Object/class shorthand methods and class fields
    if (
      (top.kind === 'obj' || top.kind === 'class') &&
      next &&
      next.type === 'punct' &&
      next.value === '(' &&
      (!prev ||
        (top.kind === 'class' && tok.nlBefore) ||
        (prev.type === 'punct' && (prev.value === '{' || prev.value === ',' || prev.value === ';' || prev.value === '}' || prev.value === '*')) ||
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
        tok.nlBefore ||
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
        tokens[k - 2].value === 'catch' &&
        !(k >= 3 && tokens[k - 3].type === 'punct' && (tokens[k - 3].value === '.' || tokens[k - 3].value === '?.'))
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
    if (name.length <= 1 || blacklisted.has(name) || RESERVED_GLOBALS.has(name)) continue;
    const count = refCounts.get(name) || 0;
    const shCount = shorthandCounts.get(name) || 0;
    const estSaved = (name.length - 1) * count - 2 * shCount;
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
    // Drop redundant `;` immediately before `}` (keep empty statement bodies for if/while/for/else/do/label)
    if (
      tok.type === 'punct' &&
      tok.value === ';' &&
      next &&
      next.type === 'punct' &&
      next.value === '}' &&
      !(
        lastTok &&
        (lastTok.isControlClose ||
          (lastTok.type === 'ident' && (lastTok.value === 'else' || lastTok.value === 'do')) ||
          (lastTok.type === 'punct' && lastTok.value === ':'))
      )
    ) {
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
    const isClassFieldBool =
      next &&
      next.type === 'punct' &&
      (next.value === '=' || next.value === ';') &&
      lastTok &&
      ((lastTok.type === 'punct' && (lastTok.value === '{' || lastTok.value === ';' || lastTok.value === '}')) ||
        (lastTok.type === 'ident' && (lastTok.value === 'static' || lastTok.value === 'get' || lastTok.value === 'set' || lastTok.value === 'async')));
    if (
      tok.type === 'ident' &&
      (val === 'true' || val === 'false') &&
      !isClassFieldBool &&
      !(lastTok && lastTok.type === 'punct' && (lastTok.value === '.' || lastTok.value === '?.')) &&
      !(
        next &&
        next.type === 'punct' &&
        (next.value === ':' || next.value === '.' || next.value === '?.' || next.value === '[' || next.value === '**' || next.value === '(')
      )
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

export function minifyJs(source, { mangle = true } = {}) {
  const tokens = tokenizeJs(source);
  if (mangle) mangleIifeTokens(tokens);
  return emitMinifiedTokens(tokens);
}

const CSS_NESTED_ATRULE_RE = /^@(?:media|supports|container|layer|document|scope|starting-style)\b/i;

export function minifyCss(source) {
  const len = source.length;
  const out = [];
  const braceStack = [];
  let i = 0;
  let parenDepth = 0;
  let pendingSpace = false;
  let lastChar = '';
  let rulePrelude = '';

  function emit(str) {
    if (!str) return;
    out.push(str);
    lastChar = str[str.length - 1];
  }

  while (i < len) {
    const ch = source[i];
    const inDecl = braceStack.length > 0 && braceStack[braceStack.length - 1] === 'decl';
    const inSelector = !inDecl;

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
        !(lastChar === ':' && inDecl)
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
      (ch === '!' && inDecl) ||
      (ch === ':' && inDecl) ||
      (inSelector && parenDepth === 0 && (ch === '>' || ch === '+' || ch === '~'))
    ) {
      pendingSpace = false;
      if (ch === '}' && out.length > 0 && lastChar === ';') {
        out.pop();
        lastChar = out.length > 0 ? out[out.length - 1].slice(-1) : '';
      }
      if (ch === '{') {
        braceStack.push(CSS_NESTED_ATRULE_RE.test(rulePrelude) ? 'atrule' : 'decl');
        rulePrelude = '';
      } else if (ch === '}') {
        if (braceStack.length > 0) braceStack.pop();
        rulePrelude = '';
      } else if (ch === ';') {
        rulePrelude = '';
      }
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
        !(lastChar === ':' && inDecl) &&
        !(inSelector && parenDepth === 0 && (lastChar === '>' || lastChar === '+' || lastChar === '~'))
      ) {
        emit(' ');
      }
      pendingSpace = false;
    }

    if (rulePrelude.length < 32) {
      rulePrelude += ch;
    }
    emit(ch);
    i += 1;
  }

  return `${out.join('')}\n`.replace(/#([0-9a-fA-F])\1([0-9a-fA-F])\2([0-9a-fA-F])\3(?=[;,}\s!])/g, '#$1$2$3').replace(/([:\s,(])0+(\.\d+)/g, '$1$2');
}

function minifyHtml(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/>\s+</g, '><')
    .replace(/<([a-zA-Z0-9-]+)\s+([^>]*?)>/g, (_, tag, attrs) => `<${tag} ${attrs.replace(/\s+/g, ' ').trim()}>`)
    .trim() + '\n';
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
  fs.writeFileSync(path.join(targetDir, 'manifest.json'), JSON.stringify(manifest), 'utf8');
  fs.writeFileSync(
    path.join(targetDir, 'popup.html'),
    minifyHtml(fs.readFileSync(path.join(EXT_SRC, 'popup.html'), 'utf8')),
    'utf8'
  );
  return { corePath, configSharedPath, contentCssPath, popupCssPath, dnrOutPath };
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
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runBuild();
}
