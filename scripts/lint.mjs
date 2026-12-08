#!/usr/bin/env node
/**
 * Zero-dependency static analyzer for yt-hyperopt.
 * Checks JS/MJS syntax, JSON validity, local relative ESM imports,
 * MV3-unsafe/buggy patterns, and module size budgets.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SCAN_DIRS = ['src', 'extension', 'scripts', 'tests'];
const SKIP_DIRS = new Set(['dist', 'node_modules', '.git', 'icons']);
const SOURCE_ROOTS = new Set(['src', 'extension']);

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'yield', 'await',
  'in', 'instanceof', 'of', 'new', 'else', 'do',
]);
const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with', 'catch', 'switch']);

function walk(dir, out = []) {
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full)) return out;
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(rel, out);
    else out.push(rel);
  }
  return out;
}

function stripJs(src, { stripStrings = true } = {}) {
  const len = src.length;
  let out = '';
  let i = 0;
  let canStartRegex = true;
  let lastWord = '';
  let prevWasDot = false;
  const parenStack = [];
  const tplBraceStack = [];

  const emitBlank = (slice) => slice.replace(/[^\n]/g, ' ');

  function scanTemplateRest(isHead) {
    if (isHead) {
      out += stripStrings ? ' ' : '`';
      i += 1;
    } else {
      out += stripStrings ? ' ' : '}';
      i += 1;
    }
    while (i < len) {
      const ch = src[i];
      if (ch === '\\') {
        const next = src[i + 1] ?? '';
        out += stripStrings ? (next === '\n' ? ' \n' : '  ') : ch + next;
        i += 2;
        continue;
      }
      if (ch === '`') {
        out += stripStrings ? ' ' : '`';
        i += 1;
        lastWord = '';
        prevWasDot = false;
        canStartRegex = false;
        return;
      }
      if (ch === '$' && src[i + 1] === '{') {
        out += stripStrings ? '  ' : '${';
        i += 2;
        tplBraceStack.push(0);
        lastWord = '';
        prevWasDot = false;
        canStartRegex = true;
        return;
      }
      out += stripStrings ? (ch === '\n' ? '\n' : ' ') : ch;
      i += 1;
    }
  }

  while (i < len) {
    const ch = src[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') {
      out += ch;
      i += 1;
      continue;
    }

    // Comments or regex or division
    if (ch === '/') {
      const next = src[i + 1];
      if (next === '/') {
        const start = i;
        i += 2;
        while (i < len && src[i] !== '\n') i += 1;
        out += emitBlank(src.slice(start, i));
        continue;
      }
      if (next === '*') {
        const start = i;
        i += 2;
        while (i < len) {
          if (src[i] === '*' && src[i + 1] === '/') {
            i += 2;
            break;
          }
          i += 1;
        }
        out += emitBlank(src.slice(start, i));
        continue;
      }
      if (canStartRegex) {
        const start = i;
        i += 1;
        let inClass = false;
        while (i < len && src[i] !== '\n') {
          const rc = src[i];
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
        while (i < len && /[a-zA-Z]/.test(src[i])) i += 1;
        out += stripStrings ? emitBlank(src.slice(start, i)) : src.slice(start, i);
        lastWord = '';
        prevWasDot = false;
        canStartRegex = false;
        continue;
      }
      out += '/';
      i += 1;
      lastWord = '';
      prevWasDot = false;
      canStartRegex = true;
      continue;
    }

    // Single / double quoted strings
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < len) {
        const sc = src[i];
        if (sc === '\\') {
          i += 2;
          continue;
        }
        if (sc === quote || sc === '\n') {
          if (sc === quote) i += 1;
          break;
        }
        i += 1;
      }
      const rawStr = src.slice(start, i);
      out += stripStrings ? (rawStr.length >= 2 ? `${quote}${emitBlank(rawStr.slice(1, -1))}${quote}` : emitBlank(rawStr)) : rawStr;
      lastWord = '';
      prevWasDot = false;
      canStartRegex = false;
      continue;
    }

    // Template literal
    if (ch === '`') {
      scanTemplateRest(true);
      continue;
    }

    // Identifiers / keywords
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_' || ch === '$') {
      const start = i;
      i += 1;
      while (
        i < len &&
        ((src[i] >= 'A' && src[i] <= 'Z') ||
          (src[i] >= 'a' && src[i] <= 'z') ||
          (src[i] >= '0' && src[i] <= '9') ||
          src[i] === '_' ||
          src[i] === '$')
      ) {
        i += 1;
      }
      const word = src.slice(start, i);
      out += word;
      if (prevWasDot) {
        lastWord = '';
        canStartRegex = false;
      } else {
        lastWord = word;
        canStartRegex = REGEX_PREFIX_KEYWORDS.has(word);
      }
      prevWasDot = false;
      continue;
    }

    // Numbers
    if (ch >= '0' && ch <= '9') {
      const start = i;
      i += 1;
      while (i < len && /[0-9a-fA-FxXoObBn_.]/.test(src[i])) i += 1;
      out += src.slice(start, i);
      lastWord = '';
      prevWasDot = false;
      canStartRegex = false;
      continue;
    }

    if (ch === '(') {
      parenStack.push(CONTROL_PAREN_KEYWORDS.has(lastWord));
      out += ch;
      i += 1;
      lastWord = '';
      prevWasDot = false;
      canStartRegex = true;
      continue;
    }
    if (ch === ')') {
      const isControl = parenStack.length > 0 ? parenStack.pop() : false;
      out += ch;
      i += 1;
      lastWord = '';
      prevWasDot = false;
      canStartRegex = isControl;
      continue;
    }
    if (ch === '{') {
      if (tplBraceStack.length > 0) tplBraceStack[tplBraceStack.length - 1] += 1;
      out += ch;
      i += 1;
      lastWord = '';
      prevWasDot = false;
      canStartRegex = true;
      continue;
    }
    if (ch === '}') {
      if (tplBraceStack.length > 0) {
        if (tplBraceStack[tplBraceStack.length - 1] === 0) {
          tplBraceStack.pop();
          scanTemplateRest(false);
          continue;
        }
        tplBraceStack[tplBraceStack.length - 1] -= 1;
      }
      out += ch;
      i += 1;
      lastWord = '';
      prevWasDot = false;
      canStartRegex = true;
      continue;
    }
    if (ch === ']') {
      out += ch;
      i += 1;
      lastWord = '';
      prevWasDot = false;
      canStartRegex = false;
      continue;
    }
    if (ch === '?' && src[i + 1] === '.' && !(src[i + 2] >= '0' && src[i + 2] <= '9')) {
      out += '?.';
      i += 2;
      lastWord = '';
      prevWasDot = true;
      canStartRegex = false;
      continue;
    }
    if (ch === '.') {
      out += '.';
      i += 1;
      lastWord = '';
      prevWasDot = true;
      canStartRegex = false;
      continue;
    }
    if ((ch === '+' && src[i + 1] === '+') || (ch === '-' && src[i + 1] === '-')) {
      out += ch + ch;
      i += 2;
      lastWord = '';
      prevWasDot = false;
      canStartRegex = false;
      continue;
    }

    out += ch;
    i += 1;
    lastWord = '';
    prevWasDot = false;
    canStartRegex = true;
  }

  return out;
}

function stripCommentsAndStrings(src) {
  return stripJs(src, { stripStrings: true });
}

const errors = [];
const warnings = [];
const files = SCAN_DIRS.flatMap((d) => walk(d));
for (const rootJson of ['package.json', 'jsconfig.json']) {
  if (fs.existsSync(path.join(ROOT, rootJson))) files.push(rootJson);
}

let jsCount = 0;
let jsonCount = 0;

for (const rel of files) {
  const full = path.join(ROOT, rel);
  if (rel.endsWith('.json')) {
    jsonCount++;
    try {
      JSON.parse(fs.readFileSync(full, 'utf8'));
    } catch (err) {
      errors.push(`${rel}: invalid JSON — ${err.message}`);
    }
    continue;
  }

  if (!rel.endsWith('.js') && !rel.endsWith('.mjs')) continue;
  jsCount++;

  // 1. Node syntax check
  try {
    execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
  } catch (err) {
    const msg = (err.stderr?.toString() || err.message).trim().split('\n').slice(0, 4).join('\n  ');
    errors.push(`${rel}: syntax error\n  ${msg}`);
    continue;
  }

  const raw = fs.readFileSync(full, 'utf8');
  const lines = raw.split('\n');
  const isSource = SOURCE_ROOTS.has(rel.split(path.sep)[0]);

  // 2. Resolve relative ESM imports/exports (on comment-stripped source)
  const noComments = stripJs(raw, { stripStrings: false });
  const importRe =
    /(?:^|\n)\s*(?:import|export)\s+(?:(?:\*(?:\s+as\s+[$\w]+)?|\{[^}]*\}|[$\w]+(?:\s*,\s*(?:\*\s+as\s+[$\w]+|\{[^}]*\}))?)\s+from\s+)?['"](\.[^'"]+)['"]/g;
  for (const m of noComments.matchAll(importRe)) {
    const spec = m[1];
    const target = path.resolve(path.dirname(full), spec);
    if (!fs.existsSync(target)) {
      errors.push(`${rel}: broken relative import "${spec}"`);
    }
  }

  // 3. Bug-pattern checks in source files
  if (isSource) {
    const clean = stripCommentsAndStrings(raw);
    const cleanLines = clean.split('\n');
    for (let i = 0; i < cleanLines.length; i++) {
      const line = cleanLines[i];
      const ln = i + 1;
      if (/\bdebugger\s*;?/.test(line)) {
        errors.push(`${rel}:${ln}: leftover debugger statement`);
      }
      if (/[!=]==?\s*NaN\b|\bNaN\s*[!=]==?/.test(line)) {
        errors.push(`${rel}:${ln}: direct NaN comparison (use Number.isNaN)`);
      }
      if (/\beval\s*\(|\bnew\s+Function\s*\(/.test(line)) {
        errors.push(`${rel}:${ln}: MV3-unsafe dynamic code execution (eval / new Function)`);
      }
      if (/\bdocument\.write\s*\(/.test(line)) {
        errors.push(`${rel}:${ln}: unsafe document.write()`);
      }
    }
    if (lines.length > 900) {
      warnings.push(`${rel}: ${lines.length} lines (> 900 line modularity budget)`);
    }
  }
}

for (const w of warnings) console.warn(`WARN  ${w}`);
for (const e of errors) console.error(`ERROR ${e}`);

console.log(`yt-hyperopt lint: checked ${jsCount} JS/MJS and ${jsonCount} JSON files — ${errors.length} error(s), ${warnings.length} warning(s).`);
if (errors.length > 0) process.exit(1);
