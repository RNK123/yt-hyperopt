#!/usr/bin/env node
/**
 * Zero-dependency static analyzer for yt-hyperopt.
 * Checks JS/MJS syntax, JSON validity, local relative ESM imports,
 * MV3-unsafe/buggy patterns, and module size budgets.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tokenizeJs } from './build.mjs';

const execFileAsync = promisify(execFile);

const ROOT = path.resolve(import.meta.dirname, '..');
const SCAN_DIRS = ['src', 'extension', 'scripts', 'tests'];
const SKIP_DIRS = new Set(['dist', 'node_modules', '.git', 'icons']);
const SOURCE_ROOTS = new Set(['src', 'extension']);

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

const errors = [];
const warnings = [];
const files = SCAN_DIRS.flatMap((d) => walk(d));
for (const rootJson of ['package.json', 'jsconfig.json']) {
  if (fs.existsSync(path.join(ROOT, rootJson))) files.push(rootJson);
}

let jsCount = 0;
let jsonCount = 0;
const CMP_OPS = new Set(['==', '===', '!=', '!==']);

const importGraph = new Map();

function checkImport(spec, full, rel) {
  if (!spec.startsWith('.')) return;
  const base = path.resolve(path.dirname(full), spec);
  const candidates = path.extname(spec)
    ? [base]
    : [base, `${base}.js`, `${base}.mjs`, `${base}.json`, path.join(base, 'index.js'), path.join(base, 'index.mjs')];
  const resolved = candidates.find((candidate) => fs.existsSync(candidate));
  if (!resolved) {
    errors.push(`${rel}: broken relative import "${spec}"`);
    return;
  }
  const targetRel = path.relative(ROOT, resolved);
  let edges = importGraph.get(rel);
  if (!edges) {
    edges = [];
    importGraph.set(rel, edges);
  }
  edges.push(targetRel);
}

function checkDuplicateObjectKeys(tokens, rel) {
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type !== 'punct' || tokens[i].value !== '{') continue;
    const prev = tokens[i - 1];
    const isObject =
      prev?.type === 'ident' && ['return', 'yield', 'throw'].includes(prev.value)
      || prev?.type === 'punct' && ['=', '(', '[', ',', '?', ':'].includes(prev.value);
    if (!isObject) continue;

    const keys = new Set();
    let braceDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    let expectKey = true;
    for (let j = i + 1; j < tokens.length; j += 1) {
      const t = tokens[j];
      if (t.type === 'punct') {
        if (t.value === '{') { braceDepth += 1; expectKey = false; continue; }
        if (t.value === '}') {
          if (braceDepth === 0) break;
          braceDepth -= 1;
          continue;
        }
        if (t.value === '(') { parenDepth += 1; expectKey = false; continue; }
        if (t.value === ')') { if (parenDepth > 0) parenDepth -= 1; continue; }
        if (t.value === '[') { bracketDepth += 1; expectKey = false; continue; }
        if (t.value === ']') { if (bracketDepth > 0) bracketDepth -= 1; continue; }
        if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && t.value === ',') {
          expectKey = true;
          continue;
        }
      }
      if (!expectKey || braceDepth !== 0 || parenDepth !== 0 || bracketDepth !== 0) continue;
      if (t.type === 'punct' && t.value === '...') {
        expectKey = false;
        continue;
      }
      if (!['ident', 'str', 'num'].includes(t.type)) {
        expectKey = false;
        continue;
      }
      const colon = tokens[j + 1];
      if (colon?.type !== 'punct' || colon.value !== ':') {
        expectKey = false;
        continue;
      }
      const key = t.type === 'str' ? t.value.slice(1, -1) : t.value;
      if (keys.has(key)) warnings.push(`${rel}:${t.line}: duplicate object key "${key}"`);
      keys.add(key);
      expectKey = false;
    }
  }
}

function detectImportCycles() {
  const state = new Map(); // 0/undef=unvisited, 1=visiting, 2=done
  const stack = [];
  const reported = new Set();

  function dfs(node) {
    state.set(node, 1);
    stack.push(node);
    const deps = importGraph.get(node);
    if (deps) {
      for (const dep of deps) {
        const s = state.get(dep) || 0;
        if (s === 1) {
          const idx = stack.indexOf(dep);
          const cycle = stack.slice(idx).concat(dep);
          const key = cycle.slice(0, -1).sort().join('|');
          if (!reported.has(key)) {
            reported.add(key);
            warnings.push(`${node}: circular ESM import (${cycle.join(' -> ')})`);
          }
        } else if (s === 0) {
          dfs(dep);
        }
      }
    }
    stack.pop();
    state.set(node, 2);
  }

  for (const node of importGraph.keys()) {
    if (!state.get(node)) dfs(node);
  }
}

const syntaxErrorsMap = new Map();
{
  const jsFiles = files.filter((rel) => rel.endsWith('.js') || rel.endsWith('.mjs'));
  let nextIdx = 0;
  const CONCURRENCY = 4;
  async function syntaxWorker() {
    while (nextIdx < jsFiles.length) {
      const rel = jsFiles[nextIdx++];
      const full = path.join(ROOT, rel);
      try {
        await execFileAsync(process.execPath, ['--check', full]);
      } catch (err) {
        const msg = (err.stderr?.toString() || err.message).trim().split('\n').slice(0, 4).join('\n  ');
        syntaxErrorsMap.set(rel, msg);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jsFiles.length) }, () => syntaxWorker()));
}

for (const rel of files) {
  const full = path.join(ROOT, rel);
  if (rel.endsWith('.json')) {
    jsonCount++;
    try {
      const data = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (rel.replace(/\\/g, '/') === 'extension/dnr-telemetry.json') {
        const ids = new Set();
        if (!Array.isArray(data)) {
          errors.push(`${rel}: DNR rules must be an array`);
        } else {
          for (const [index, rule] of data.entries()) {
            if (!Number.isInteger(rule?.id) || rule.id <= 0) {
              errors.push(`${rel}: rule ${index + 1} has a non-positive integer id`);
            } else if (ids.has(rule.id)) {
              errors.push(`${rel}: duplicate DNR rule id ${rule.id}`);
            } else {
              ids.add(rule.id);
            }
          }
        }
      }
    } catch (err) {
      errors.push(`${rel}: invalid JSON — ${err.message}`);
    }
    continue;
  }

  if (!rel.endsWith('.js') && !rel.endsWith('.mjs')) continue;
  jsCount++;

  if (syntaxErrorsMap.has(rel)) {
    errors.push(`${rel}: syntax error\n  ${syntaxErrorsMap.get(rel)}`);
    continue;
  }

  const raw = fs.readFileSync(full, 'utf8');
  const tokens = tokenizeJs(raw);
  try {
    checkDuplicateObjectKeys(tokens, rel);
  } catch {
    // conservative: skip if scan fails
  }
  const isSource = SOURCE_ROOTS.has(rel.split(path.sep)[0]);

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    const next = i + 1 < tokens.length ? tokens[i + 1] : null;

    // 1. Resolve relative ESM imports/exports
    const atStmtStart = !prev || prev.nlBefore || (prev.type === 'punct' && (prev.value === ';' || prev.value === '}'));
    if (t.type === 'ident' && (t.value === 'import' || t.value === 'export') && (t.nlBefore || atStmtStart)) {
      let j = i + 1;
      if (t.value === 'import' && tokens[j]?.type === 'str') {
        checkImport(tokens[j].value.slice(1, -1), full, rel);
      } else {
        // Track `{ ... }` depth so multi-line `import {\n a,\n b\n} from '...'` is still resolved.
        let depth = 0;
        while (j < tokens.length && !(tokens[j].type === 'punct' && tokens[j].value === ';')) {
          const tj = tokens[j];
          if (tj.nlBefore && depth === 0 && j > i + 1) {
            const pj = tokens[j - 1];
            const continues = (pj.type === 'punct' && (pj.value === '}' || pj.value === ',')) || (tj.type === 'ident' && tj.value === 'from');
            if (!continues) break;
          }
          if (tj.type === 'punct' && tj.value === '{') depth += 1;
          else if (tj.type === 'punct' && tj.value === '}') depth = Math.max(0, depth - 1);
          if (depth === 0 && tj.type === 'ident' && tj.value === 'from' && tokens[j + 1]?.type === 'str') {
            checkImport(tokens[j + 1].value.slice(1, -1), full, rel);
            break;
          }
          j++;
        }
      }
    }

    if (!isSource) continue;

    // 2. Bug-pattern checks in source files
    const isMember = prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.');
    if (t.type === 'ident' && !isMember) {
      if (t.value === 'debugger') {
        errors.push(`${rel}:${t.line}: leftover debugger statement`);
      } else if (t.value === 'NaN' && ((prev?.type === 'punct' && CMP_OPS.has(prev.value)) || (next?.type === 'punct' && CMP_OPS.has(next.value)))) {
        errors.push(`${rel}:${t.line}: direct NaN comparison (use Number.isNaN)`);
      } else if (t.value === 'eval' && next?.type === 'punct' && next.value === '(') {
        errors.push(`${rel}:${t.line}: MV3-unsafe dynamic code execution (eval / new Function)`);
      } else if (t.value === 'new' && next?.type === 'ident' && next.value === 'Function' && tokens[i + 2]?.type === 'punct' && tokens[i + 2].value === '(') {
        errors.push(`${rel}:${t.line}: MV3-unsafe dynamic code execution (eval / new Function)`);
      } else if (t.value === 'document' && next?.type === 'punct' && next.value === '.' && tokens[i + 2]?.type === 'ident' && tokens[i + 2].value === 'write' && tokens[i + 3]?.type === 'punct' && tokens[i + 3].value === '(') {
        errors.push(`${rel}:${t.line}: unsafe document.write()`);
      } else if (
        rel.replace(/\\/g, '/').startsWith('src/core/') &&
        (t.value === 'win' || t.value === 'window' || t.value === 'globalThis') &&
        next?.type === 'punct' && (next.value === '.' || next.value === '?.') &&
        tokens[i + 2]?.type === 'ident' && tokens[i + 2].value === 'chrome'
      ) {
        errors.push(`${rel}:${t.line}: Chromium-only chrome global check in src/core/ (breaks Firefox parity)`);
      }
    }
  }

  if (isSource) {
    const lineCount = raw.split('\n').length;
    if (lineCount > 800) {
      warnings.push(`${rel}: ${lineCount} lines (> 800 line modularity budget)`);
    }
  }
}

detectImportCycles();

for (const w of warnings) console.warn(`WARN  ${w}`);
for (const e of errors) console.error(`ERROR ${e}`);

console.log(`yt-hyperopt lint: checked ${jsCount} JS/MJS and ${jsonCount} JSON files — ${errors.length} error(s), ${warnings.length} warning(s).`);
if (errors.length > 0) process.exit(1);
