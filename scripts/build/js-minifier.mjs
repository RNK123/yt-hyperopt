/**
 * Zero-dependency JS minifier with scope-aware identifier mangling,
 * dead top-level IIFE stripping, adjacent const/let merging,
 * boolean/undefined constant folding, and statement-block newline elision.
 */
import { tokenizeJs } from './js-tokenizer.mjs';

const RESERVED_WORDS = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false',
  'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'let',
  'new', 'null', 'return', 'static', 'super', 'switch', 'this', 'throw',
  'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
  'implements', 'interface', 'package', 'private', 'protected', 'public',
  'arguments', 'eval', 'undefined', 'NaN', 'Infinity', 'async', 'of', 'get', 'set',
]);

const FIRST_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_$';
const REST_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$';

function indexToShortName(n) {
  const fLen = FIRST_CHARS.length;
  const rLen = REST_CHARS.length;
  if (n < fLen) return FIRST_CHARS[n];
  let rem = n - fLen;
  let name = '';
  let digits = 2;
  let cap = fLen * rLen;
  while (rem >= cap) {
    rem -= cap;
    digits += 1;
    cap *= rLen;
  }
  const firstIdx = Math.floor(rem / (cap / fLen));
  rem %= cap / fLen;
  name = FIRST_CHARS[firstIdx];
  for (let d = digits - 2; d >= 0; d -= 1) {
    const step = rLen ** d;
    name += REST_CHARS[Math.floor(rem / step)];
    rem %= step;
  }
  return name;
}

const RESTRICTED_LINE_KW = new Set(['return', 'throw', 'break', 'continue', 'yield']);
const BINARY_CONTINUATION_PUNCT = new Set([
  '.', '?.', ',', ':', '?', '=', '+=', '-=', '*=', '/=', '%=', '**=',
  '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=',
  '==', '!=', '===', '!==', '<', '<=', '>', '>=', '<<', '>>', '>>>',
  '*', '/', '%', '**', '&', '|', '^', '&&', '||', '??', '=>',
]);
const BINARY_CONTINUATION_KW = new Set(['in', 'instanceof']);
const NON_EXPR_END_KW = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'yield', 'await',
  'in', 'instanceof', 'new', 'else', 'do', 'const', 'let', 'var', 'function',
  'class', 'if', 'while', 'for', 'with', 'switch', 'try', 'catch', 'finally',
]);

function isWordLike(tok) {
  return tok.type === 'ident' || tok.type === 'num';
}

function canEndExprToken(tok) {
  if (!tok) return false;
  if (tok.type === 'ident') {
    return !NON_EXPR_END_KW.has(tok.value);
  }
  if (tok.type === 'num' || tok.type === 'str' || tok.type === 'regex') return true;
  if (tok.type === 'tpl') return tok.value.endsWith('`');
  if (tok.type === 'punct') {
    return tok.value === ')' || tok.value === ']' || tok.value === '}' || tok.value === '++' || tok.value === '--';
  }
  return false;
}

function isAsiBoundary(tokens, i) {
  if (i <= 0 || i >= tokens.length) return false;
  const curr = tokens[i];
  if (!curr.nlBefore) return false;
  const prev = tokens[i - 1];
  if (!canEndExprToken(prev)) return false;
  if (curr.type === 'punct') {
    if (BINARY_CONTINUATION_PUNCT.has(curr.value)) return false;
    if (curr.value === '(' || curr.value === '[' || curr.value === '+' || curr.value === '-') {
      // Technically JS continues across newline for `(`, `[`, `+`, `-`, `/` unless statement started
      return false;
    }
    return curr.value === '{' || curr.value === '}' || curr.value === ';' || curr.value === '!' || curr.value === '~' || curr.value === '++' || curr.value === '--';
  }
  if (curr.type === 'ident' && BINARY_CONTINUATION_KW.has(curr.value)) return false;
  return true;
}

function findMatchingClose(tokens, openIdx, openCh, closeCh) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === 'punct' && t.value === openCh) depth += 1;
    else if (t.type === 'punct' && t.value === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

/**
 * Find the outer IIFE block `{ ... }` if the script is `(() => { ... })()` or `(function(){ ... })()`.
 * Returns `{ bodyOpen, bodyClose }` or `null`.
 */
function findOuterIifeBody(tokens) {
  if (tokens.length < 6) return null;
  let i = 0;
  if (tokens[i]?.type === 'punct' && tokens[i].value === ';') i += 1;
  if (tokens[i]?.type === 'punct' && (tokens[i].value === '!' || tokens[i].value === '+' || tokens[i].value === '-')) {
    i += 1;
  }
  if (tokens[i]?.type !== 'punct' || tokens[i].value !== '(') return null;
  const outerClose = findMatchingClose(tokens, i, '(', ')');
  let j = i + 1;
  if (tokens[j]?.type === 'ident' && tokens[j].value === 'async') j += 1;
  if (tokens[j]?.type === 'ident' && tokens[j].value === 'function') {
    j += 1;
    if (tokens[j]?.type === 'punct' && tokens[j].value === '*') j += 1;
    if (tokens[j]?.type === 'ident') j += 1;
    if (tokens[j]?.type !== 'punct' || tokens[j].value !== '(') return null;
    j = findMatchingClose(tokens, j, '(', ')') + 1;
  } else if (tokens[j]?.type === 'punct' && tokens[j].value === '(') {
    j = findMatchingClose(tokens, j, '(', ')') + 1;
    if (tokens[j]?.type !== 'punct' || tokens[j].value !== '=>') return null;
    j += 1;
  } else {
    return null;
  }
  if (tokens[j]?.type !== 'punct' || tokens[j].value !== '{') return null;
  const bodyClose = findMatchingClose(tokens, j, '{', '}');
  if (bodyClose !== outerClose - 1) return null;
  // Must be immediately invoked `()`
  if (tokens[outerClose + 1]?.type !== 'punct' || tokens[outerClose + 1].value !== '(') return null;
  return { bodyOpen: j, bodyClose };
}

/**
 * Check if a token slice `[start, end)` is a pure (side-effect-free) initializer expression.
 */
const IMPURE_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=', '++', '--']);
const IMPURE_KWS = new Set(['await', 'yield', 'delete', 'throw']);
const SAFE_CTORS = new Set(['Set', 'Map', 'RegExp', 'WeakSet', 'WeakMap', 'Uint8Array', 'Uint16Array', 'Uint32Array', 'Int32Array', 'Float64Array']);

function isPureInitializer(tokens, start, end) {
  if (start >= end) return false;
  let i = start;

  while (i < end) {
    const t = tokens[i];
    // Skip arrow / function bodies — defining a function has no side effects until called
    if (t.type === 'ident' && t.value === 'function') {
      let j = i + 1;
      if (tokens[j]?.type === 'punct' && tokens[j].value === '*') j += 1;
      if (tokens[j]?.type === 'ident') j += 1;
      if (tokens[j]?.type === 'punct' && tokens[j].value === '(') {
        j = findMatchingClose(tokens, j, '(', ')') + 1;
        if (tokens[j]?.type === 'punct' && tokens[j].value === '{') {
          i = findMatchingClose(tokens, j, '{', '}') + 1;
          continue;
        }
      }
      return false;
    }
    if (t.type === 'punct' && t.value === '=>') {
      // Arrow body starts at i+1: if `{ ... }`, skip whole block; else rest of initializer is the arrow body!
      if (tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '{') {
        i = findMatchingClose(tokens, i + 1, '{', '}') + 1;
        continue;
      }
      let j = i + 1;
      let pDepth = 0;
      let bDepth = 0;
      let cDepth = 0;
      while (j < end) {
        const tk = tokens[j];
        if (tk.type === 'punct') {
          if (pDepth === 0 && bDepth === 0 && cDepth === 0 && (tk.value === ',' || tk.value === ';' || tk.value === ')' || tk.value === ']' || tk.value === '}')) break;
          if (tk.value === '(') pDepth += 1;
          else if (tk.value === ')') pDepth = Math.max(0, pDepth - 1);
          else if (tk.value === '[') bDepth += 1;
          else if (tk.value === ']') bDepth = Math.max(0, bDepth - 1);
          else if (tk.value === '{') cDepth += 1;
          else if (tk.value === '}') cDepth = Math.max(0, cDepth - 1);
        }
        j += 1;
      }
      i = j;
      continue;
    }
    if (t.type === 'punct' && IMPURE_OPS.has(t.value)) return false;
    if (t.type === 'ident' && IMPURE_KWS.has(t.value)) return false;

    // Allow `new Set(...)`, `new Map(...)`, `new RegExp(...)`
    if (t.type === 'ident' && t.value === 'new') {
      const ctor = tokens[i + 1];
      if (!ctor || ctor.type !== 'ident' || !SAFE_CTORS.has(ctor.value)) return false;
      if (tokens[i + 2]?.type === 'punct' && tokens[i + 2].value === '(') {
        const closeP = findMatchingClose(tokens, i + 2, '(', ')');
        if (!isPureInitializer(tokens, i + 3, closeP)) return false;
        i = closeP + 1;
        continue;
      }
      i += 2;
      continue;
    }

    // Allow `Object.freeze(...)` and `Symbol(...)` / `Symbol.for(...)`
    if (t.type === 'ident' && t.value === 'Object' && tokens[i + 1]?.value === '.' && tokens[i + 2]?.value === 'freeze' && tokens[i + 3]?.value === '(') {
      const closeP = findMatchingClose(tokens, i + 3, '(', ')');
      if (!isPureInitializer(tokens, i + 4, closeP)) return false;
      i = closeP + 1;
      continue;
    }
    if (t.type === 'ident' && t.value === 'Symbol') {
      if (tokens[i + 1]?.value === '(') {
        const closeP = findMatchingClose(tokens, i + 1, '(', ')');
        if (!isPureInitializer(tokens, i + 2, closeP)) return false;
        i = closeP + 1;
        continue;
      }
      if (tokens[i + 1]?.value === '.' && tokens[i + 2]?.value === 'for' && tokens[i + 3]?.value === '(') {
        const closeP = findMatchingClose(tokens, i + 3, '(', ')');
        if (!isPureInitializer(tokens, i + 4, closeP)) return false;
        i = closeP + 1;
        continue;
      }
    }

    // Any other function call `(...)` could have side effects (except arrow param lists `(...) =>`)
    if (t.type === 'punct' && t.value === '(') {
      const prev = i > start ? tokens[i - 1] : null;
      const closeP = findMatchingClose(tokens, i, '(', ')');
      if (tokens[closeP + 1]?.type === 'punct' && tokens[closeP + 1].value === '=>') {
        i = closeP + 1;
        continue;
      }
      const isCall = prev && (prev.type === 'ident' || prev.value === ')' || prev.value === ']');
      if (isCall) return false;
    }

    i += 1;
  }
  return true;
}

/**
 * Scan the end of a `const`/`let`/`var` declaration starting at `start` (pointing to keyword).
 * Stops at `;` or ASI boundary at depth 0. Returns index of the token AFTER the declaration (including `;` if present),
 * plus `{ endExclusive, hasSemi }`.
 */
function scanVarDeclEnd(tokens, start, limit) {
  let i = start + 1;
  let pDepth = 0;
  let bDepth = 0;
  let cDepth = 0;
  let inArrowExpr = false;

  while (i < limit) {
    const t = tokens[i];
    if (pDepth === 0 && bDepth === 0 && cDepth === 0) {
      if (t.type === 'punct' && t.value === ';') {
        return { endExclusive: i + 1, contentEnd: i, hasSemi: true };
      }
      if (t.type === 'punct' && t.value === '}') {
        return { endExclusive: i, contentEnd: i, hasSemi: false };
      }
      if (i > start + 1 && t.nlBefore) {
        const prev = tokens[i - 1];
        // Did previous token finish an initializer or binding?
        const prevEnded =
          canEndExprToken(prev) ||
          (prev.type === 'punct' && prev.value === '}');
        // Could curr continue the expression?
        const currContinues =
          (t.type === 'punct' && (BINARY_CONTINUATION_PUNCT.has(t.value) || t.value === '(' || t.value === '[')) ||
          (t.type === 'ident' && BINARY_CONTINUATION_KW.has(t.value));
        // Special case: `let longB\n[someExternalGlobal] = [2]` -> `[` after bare binding without `=` is a NEW statement!
        const prevIsBareIdentWithoutInit =
          prev.type === 'ident' &&
          (tokens[i - 2]?.value === 'let' || tokens[i - 2]?.value === 'var' || tokens[i - 2]?.value === ',');
        if (prevEnded && (!currContinues || (prevIsBareIdentWithoutInit && (t.value === '[' || t.value === '(')))) {
          return { endExclusive: i, contentEnd: i, hasSemi: false };
        }
      }
      if (t.type === 'punct' && t.value === '=>') inArrowExpr = true;
    }

    if (t.type === 'punct') {
      if (t.value === '(') pDepth += 1;
      else if (t.value === ')') pDepth = Math.max(0, pDepth - 1);
      else if (t.value === '[') bDepth += 1;
      else if (t.value === ']') bDepth = Math.max(0, bDepth - 1);
      else if (t.value === '{') {
        cDepth += 1;
        if (inArrowExpr && pDepth === 0 && bDepth === 0 && cDepth === 1) {
          // Arrow block body `{ ... }`: once it closes, check if next token is `;`, `,`, or ASI
          const closeC = findMatchingClose(tokens, i, '{', '}');
          i = closeC + 1;
          cDepth = 0;
          inArrowExpr = false;
          continue;
        }
      } else if (t.value === '}') {
        cDepth = Math.max(0, cDepth - 1);
      }
    }
    i += 1;
  }
  return { endExclusive: limit, contentEnd: limit, hasSemi: false };
}

/**
 * Pass: Fixed-point dead-code stripping of unreferenced top-level IIFE `function` and pure `const`.
 */
function stripDeadTopLevelIifeDecls(tokens) {
  const iife = findOuterIifeBody(tokens);
  if (!iife) return tokens;

  let current = tokens;
  const bodyOpen = iife.bodyOpen;
  let bodyClose = iife.bodyClose;
  let changed = true;
  while (changed) {
    changed = false;

    // Collect top-level candidate declarations in [bodyOpen + 1, bodyClose)
    const candidates = [];
    let i = bodyOpen + 1;
    while (i < bodyClose) {
      const t = current[i];
      if (t.type === 'punct' && t.value === ';') {
        i += 1;
        continue;
      }
      // `function name(...) { ... }` or `async function name(...) { ... }` or `function* name(...) { ... }`
      let fnStart = i;
      let j = i;
      if (current[j]?.type === 'ident' && current[j].value === 'async' && current[j + 1]?.type === 'ident' && current[j + 1].value === 'function' && !current[j + 1].nlBefore) {
        j += 1;
      }
      if (current[j]?.type === 'ident' && current[j].value === 'function') {
        j += 1;
        if (current[j]?.type === 'punct' && current[j].value === '*') j += 1;
        if (current[j]?.type === 'ident' && current[j + 1]?.type === 'punct' && current[j + 1].value === '(') {
          const name = current[j].value;
          const closeP = findMatchingClose(current, j + 1, '(', ')');
          if (current[closeP + 1]?.type === 'punct' && current[closeP + 1].value === '{') {
            const closeB = findMatchingClose(current, closeP + 1, '{', '}');
            let end = closeB + 1;
            if (current[end]?.type === 'punct' && current[end].value === ';') end += 1;
            candidates.push({ name, start: fnStart, end });
            i = end;
            continue;
          }
        }
      }

      // Single-declarator `const name = <pure>;`
      if (t.type === 'ident' && t.value === 'const') {
        const scanned = scanVarDeclEnd(current, i, bodyClose);
        // Check it's a simple `const ident = expr` (single declarator, no top-level comma)
        if (
          current[i + 1]?.type === 'ident' &&
          current[i + 2]?.type === 'punct' &&
          current[i + 2].value === '='
        ) {
          let hasTopComma = false;
          let pd = 0;
          let bd = 0;
          let cd = 0;
          for (let k = i + 3; k < scanned.contentEnd; k += 1) {
            const tk = current[k];
            if (tk.type === 'punct') {
              if (tk.value === '(') pd += 1;
              else if (tk.value === ')') pd -= 1;
              else if (tk.value === '[') bd += 1;
              else if (tk.value === ']') bd -= 1;
              else if (tk.value === '{') cd += 1;
              else if (tk.value === '}') cd -= 1;
              else if (tk.value === ',' && pd === 0 && bd === 0 && cd === 0) {
                hasTopComma = true;
                break;
              }
            }
          }
          if (!hasTopComma && isPureInitializer(current, i + 3, scanned.contentEnd)) {
            candidates.push({ name: current[i + 1].value, start: i, end: scanned.endExclusive });
          }
        }
        i = scanned.endExclusive;
        continue;
      }

      // Skip any other top-level statement cleanly
      if (t.type === 'punct' && (t.value === '{' || t.value === '(' || t.value === '[')) {
        const closeMap = { '{': '}', '(': ')', '[': ']' };
        i = findMatchingClose(current, i, t.value, closeMap[t.value]) + 1;
      } else {
        i += 1;
      }
    }

    if (candidates.length === 0) break;

    // Count references to each candidate name outside its own [start, end)
    const candMap = new Map();
    for (const c of candidates) {
      if (!candMap.has(c.name)) candMap.set(c.name, []);
      candMap.get(c.name).push(c);
    }
    const refCounts = new Map();
    for (const name of candMap.keys()) refCounts.set(name, 0);

    // Map each token index to whether it lies inside a candidate's own range
    const ownerAt = new Array(current.length).fill(null);
    for (const c of candidates) {
      for (let k = c.start; k < c.end; k += 1) ownerAt[k] = c;
    }

    for (let k = bodyOpen + 1; k < bodyClose; k += 1) {
      const tk = current[k];
      if (tk.type !== 'ident' || !candMap.has(tk.value)) continue;
      const prev = k > 0 ? current[k - 1] : null;
      const next = k + 1 < current.length ? current[k + 1] : null;
      // Skip member access `.name` / `?.name`
      if (prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.')) continue;
      // Skip non-shorthand object key `{ name: ... }` (but NOT ternary `cond ? name : ...`)
      if (next?.type === 'punct' && next.value === ':' && prev?.type === 'punct' && (prev.value === '{' || prev.value === ',')) {
        continue;
      }
      // If inside its own declaration range, skip self-reference
      const own = ownerAt[k];
      if (own && own.name === tk.value) continue;
      refCounts.set(tk.value, (refCounts.get(tk.value) || 0) + 1);
    }

    const toRemove = candidates.filter((c) => candMap.get(c.name).length === 1 && refCounts.get(c.name) === 0);
    if (toRemove.length === 0) break;

    const removeMask = new Uint8Array(current.length);
    let removedCount = 0;
    for (const c of toRemove) {
      for (let k = c.start; k < c.end; k += 1) {
        if (!removeMask[k]) {
          removeMask[k] = 1;
          removedCount += 1;
        }
      }
    }
    const nextTokens = [];
    for (let k = 0; k < current.length; k += 1) {
      if (removeMask[k]) continue;
      let tok = current[k];
      if (k > 0 && removeMask[k - 1] && current[k - 1] && !tok.nlBefore) {
        // Preserve newline if removed chunk had a leading newline
        let r = k - 1;
        while (r >= 0 && removeMask[r]) {
          if (current[r].nlBefore) {
            tok = { ...tok, nlBefore: true };
            break;
          }
          r -= 1;
        }
      }
      nextTokens.push(tok);
    }
    current = nextTokens;
    bodyClose -= removedCount;
    changed = true;
  }

  return current;
}

/**
 * Pass: Merge adjacent `const ...; const ...;` and `let ...; let ...;` declarations
 * while respecting `for(...)` headers and ASI boundaries.
 */
function mergeAdjacentDeclarations(tokens) {
  const out = [];
  let i = 0;
  const len = tokens.length;

  // Track `for (...)` paren ranges so we never merge inside a `for` header
  const forHeaderMask = new Uint8Array(len);
  for (let k = 0; k < len; k += 1) {
    if (tokens[k].type === 'ident' && tokens[k].value === 'for') {
      let p = k + 1;
      if (tokens[p]?.type === 'ident' && tokens[p].value === 'await') p += 1;
      if (tokens[p]?.type === 'punct' && tokens[p].value === '(') {
        const closeP = findMatchingClose(tokens, p, '(', ')');
        for (let m = p; m <= closeP; m += 1) forHeaderMask[m] = 1;
      }
    }
  }

  while (i < len) {
    const t = tokens[i];
    const prev = out.length > 0 ? out[out.length - 1] : null;
    const isStmtStart =
      !prev ||
      prev.type === 'punct' && (prev.value === ';' || prev.value === '{' || prev.value === '}') ||
      t.nlBefore;

    if (
      !forHeaderMask[i] &&
      isStmtStart &&
      t.type === 'ident' &&
      (t.value === 'const' || t.value === 'let') &&
      !(prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.'))
    ) {
      const kw = t.value;
      // Scan first declaration
      let scanned = scanVarDeclEnd(tokens, i, len);
      // Push first declaration tokens (without trailing `;` yet)
      for (let k = i; k < scanned.contentEnd; k += 1) out.push(tokens[k]);
      let nextIdx = scanned.endExclusive;
      let lastHadSemi = scanned.hasSemi;

      // Keep merging while separated by `;` and immediately followed by the exact same keyword `const`/`let`
      while (
        lastHadSemi &&
        nextIdx < len &&
        !forHeaderMask[nextIdx] &&
        tokens[nextIdx].type === 'ident' &&
        tokens[nextIdx].value === kw
      ) {
        out.push({ type: 'punct', value: ',', line: tokens[nextIdx].line, nlBefore: false });
        const nextScanned = scanVarDeclEnd(tokens, nextIdx, len);
        for (let k = nextIdx + 1; k < nextScanned.contentEnd; k += 1) {
          out.push(k === nextIdx + 1 ? { ...tokens[k], nlBefore: false } : tokens[k]);
        }
        nextIdx = nextScanned.endExclusive;
        lastHadSemi = nextScanned.hasSemi;
      }

      if (lastHadSemi) {
        out.push({ type: 'punct', value: ';', line: tokens[nextIdx - 1].line, nlBefore: false });
      }
      i = nextIdx;
      continue;
    }

    out.push(t);
    i += 1;
  }

  return out;
}

/**
 * Scope-aware AST-light analyzer & mangler + constant folder (undefined -> void 0, true/false -> !0/!1).
 */
function createScope(parent, isFunction) {
  return {
    parent,
    isFunction,
    children: [],
    bindings: new Map(), // name -> { name, scope, refs: [tokenIdx...], declTokens: [tokenIdx...], shorthandTokens: [tokenIdx...], mangled: null }
    freeNames: new Set(), // unresolved global names referenced here or in children
    capturedFromOuter: new Set(), // outer binding objects referenced inside this scope or its descendants
    noMangle: false,
  };
}

function getFunctionScope(scope) {
  let s = scope;
  while (s && !s.isFunction) s = s.parent;
  return s || scope;
}

function declareBinding(scope, name, tokIdx, kind) {
  if (!name || RESERVED_WORDS.has(name) && name !== 'undefined') return null;
  const targetScope = kind === 'var' ? getFunctionScope(scope) : scope;
  let info = targetScope.bindings.get(name);
  if (!info) {
    info = {
      name,
      scope: targetScope,
      refs: [],
      declTokens: [],
      shorthandDecls: [], // `{ longProp }` in destructuring
      shorthandObjProps: [], // `{ longName }` in object literal
      mangled: null,
      unmangleable: name === 'undefined',
      descendantBoundNames: new Set(),
    };
    targetScope.bindings.set(name, info);
  }
  info.declTokens.push(tokIdx);
  return info;
}

/**
 * Analyze tokens inside the script:
 * - Builds lexical scopes (functions, arrows, blocks, switch, catch, for/for-of/for-await including braceless!)
 * - Distinguishes object literals `{}` from statement blocks `{}` (sets `tok._isStmtBlockClose = true` on statement `}`)
 * - Classifies every identifier as declaration, reference, property key/name, label, or keyword
 * - Safely folds standalone `undefined` -> `void 0` and `true`/`false` -> `!0`/`!1`
 */
function analyzeAndTransform(tokens) {
  const len = tokens.length;
  const rootScope = createScope(null, true);
  // Only mangle inside IIFE (or inside any function scope); top-level non-IIFE scripts keep globals intact.
  const hasIife = findOuterIifeBody(tokens) !== null;
  if (!hasIife) rootScope.noMangle = true;

  // Token annotations
  const refs = []; // { idx, name, scope, isShorthandObjProp }
  const foldCandidates = []; // { idx, kind: 'undefined'|'true'|'false', scope }
  const stmtBlockCloseSet = new Set();

  let pos = 0;

  function peek(offset = 0) {
    return pos + offset < len ? tokens[pos + offset] : null;
  }

  function isPunct(tok, val) {
    return tok?.type === 'punct' && tok.value === val;
  }

  function isIdent(tok, val) {
    return tok?.type === 'ident' && (val === undefined || tok.value === val);
  }

  function enterScope(parent, isFunction) {
    const s = createScope(parent, isFunction);
    parent.children.push(s);
    return s;
  }

  function parseBindingPattern(scope, kind) {
    const t = peek();
    if (!t) return;
    if (isPunct(t, '...')) {
      pos += 1;
      parseBindingPattern(scope, kind);
      return;
    }
    if (t.type === 'ident') {
      declareBinding(scope, t.value, pos, kind);
      pos += 1;
      if (isPunct(peek(), '=')) {
        pos += 1;
        parseAssignmentExpr(scope);
      }
      return;
    }
    if (isPunct(t, '[')) {
      pos += 1;
      while (pos < len && !isPunct(peek(), ']')) {
        if (isPunct(peek(), ',')) {
          pos += 1;
          continue;
        }
        parseBindingPattern(scope, kind);
        if (isPunct(peek(), ',')) pos += 1;
      }
      if (isPunct(peek(), ']')) pos += 1;
      if (isPunct(peek(), '=')) {
        pos += 1;
        parseAssignmentExpr(scope);
      }
      return;
    }
    if (isPunct(t, '{')) {
      pos += 1;
      while (pos < len && !isPunct(peek(), '}')) {
        if (isPunct(peek(), ',')) {
          pos += 1;
          continue;
        }
        if (isPunct(peek(), '...')) {
          pos += 1;
          parseBindingPattern(scope, kind);
          if (isPunct(peek(), ',')) pos += 1;
          continue;
        }
        // Computed property key `{ [expr]: pattern }`
        if (isPunct(peek(), '[')) {
          pos += 1;
          parseExpr(scope);
          if (isPunct(peek(), ']')) pos += 1;
          if (isPunct(peek(), ':')) {
            pos += 1;
            parseBindingPattern(scope, kind);
          }
          if (isPunct(peek(), ',')) pos += 1;
          continue;
        }
        // Property key: ident | str | num
        const keyTok = peek();
        if (keyTok && (keyTok.type === 'ident' || keyTok.type === 'str' || keyTok.type === 'num')) {
          const keyIdx = pos;
          pos += 1;
          if (isPunct(peek(), ':')) {
            // `{ key: pattern }` -> key is NOT a binding
            pos += 1;
            parseBindingPattern(scope, kind);
          } else if (keyTok.type === 'ident') {
            // Shorthand destructuring `{ longProp }` or `{ longProp = defaultVal }`
            const info = declareBinding(scope, keyTok.value, keyIdx, kind);
            if (info) info.shorthandDecls.push(keyIdx);
            if (isPunct(peek(), '=')) {
              pos += 1;
              parseAssignmentExpr(scope);
            }
          }
        } else {
          pos += 1;
        }
        if (isPunct(peek(), ',')) pos += 1;
      }
      if (isPunct(peek(), '}')) pos += 1;
      if (isPunct(peek(), '=')) {
        pos += 1;
        parseAssignmentExpr(scope);
      }
    }
  }

  function parseParamList(fnScope) {
    if (!isPunct(peek(), '(')) return;
    pos += 1;
    while (pos < len && !isPunct(peek(), ')')) {
      if (isPunct(peek(), ',')) {
        pos += 1;
        continue;
      }
      parseBindingPattern(fnScope, 'let');
      if (isPunct(peek(), ',')) pos += 1;
    }
    if (isPunct(peek(), ')')) pos += 1;
  }

  function parseBlock(scope, isStmtBlock = true) {
    if (!isPunct(peek(), '{')) return;
    pos += 1;
    while (pos < len && !isPunct(peek(), '}')) {
      parseStatement(scope);
    }
    if (isPunct(peek(), '}')) {
      if (isStmtBlock) stmtBlockCloseSet.add(pos);
      pos += 1;
    }
  }

  function parseClassBody(scope) {
    if (!isPunct(peek(), '{')) return;
    pos += 1;
    while (pos < len && !isPunct(peek(), '}')) {
      if (isPunct(peek(), ';')) {
        pos += 1;
        continue;
      }
      // `static { ... }` static init block
      if (isIdent(peek(), 'static') && isPunct(peek(1), '{')) {
        pos += 1;
        const sb = enterScope(scope, true);
        parseBlock(sb, true);
        continue;
      }
      // Optional `static`, `async`, `get`, `set`, `*` modifiers
      while (
        (isIdent(peek(), 'static') || isIdent(peek(), 'async') || isIdent(peek(), 'get') || isIdent(peek(), 'set')) &&
        !isPunct(peek(1), '(') &&
        !isPunct(peek(1), '=') &&
        !isPunct(peek(1), ';') &&
        !isPunct(peek(1), '}')
      ) {
        pos += 1;
      }
      if (isPunct(peek(), '*')) pos += 1;

      // Member name: computed `[expr]`, ident, str, num
      if (isPunct(peek(), '[')) {
        pos += 1;
        parseExpr(scope);
        if (isPunct(peek(), ']')) pos += 1;
      } else if (peek() && (peek().type === 'ident' || peek().type === 'str' || peek().type === 'num')) {
        // Property/method name — NEVER fold `true`/`false`/`undefined` and NEVER mangle!
        pos += 1;
      } else {
        pos += 1;
        continue;
      }

      if (isPunct(peek(), '(')) {
        // Method
        const mScope = enterScope(scope, true);
        parseParamList(mScope);
        parseBlock(mScope, false);
      } else if (isPunct(peek(), '=')) {
        // Class field initializer
        pos += 1;
        parseAssignmentExpr(scope);
        if (isPunct(peek(), ';')) pos += 1;
      } else if (isPunct(peek(), ';')) {
        pos += 1;
      }
    }
    if (isPunct(peek(), '}')) {
      pos += 1;
    }
  }

  function parseClass(scope, isDecl) {
    pos += 1; // skip `class`
    let clsScope = scope;
    if (peek()?.type === 'ident' && peek().value !== 'extends') {
      if (isDecl) {
        declareBinding(scope, peek().value, pos, 'let');
      } else {
        clsScope = enterScope(scope, false);
        declareBinding(clsScope, peek().value, pos, 'let');
      }
      pos += 1;
    }
    if (isIdent(peek(), 'extends')) {
      pos += 1;
      parsePrimaryAndPostfix(clsScope, false);
    }
    const closeIdxBefore = pos;
    parseClassBody(clsScope);
    if (isDecl && pos > closeIdxBefore && isPunct(tokens[pos - 1], '}')) {
      stmtBlockCloseSet.add(pos - 1);
    }
  }

  function parseFunction(scope, isDecl) {
    if (isIdent(peek(), 'async')) pos += 1;
    pos += 1; // skip `function`
    if (isPunct(peek(), '*')) pos += 1;

    const fnScope = enterScope(scope, true);
    if (peek()?.type === 'ident') {
      if (isDecl) {
        declareBinding(scope, peek().value, pos, 'var');
      } else {
        declareBinding(fnScope, peek().value, pos, 'let');
      }
      pos += 1;
    }
    parseParamList(fnScope);
    // Function declaration `}` is a statement block (can drop newline);
    // Function expression `}` is NOT a statement block (must keep ASI newline!)
    parseBlock(fnScope, isDecl);
  }

  function isArrowAhead() {
    let j = pos;
    if (isIdent(tokens[j], 'async') && !tokens[j + 1]?.nlBefore) j += 1;
    if (tokens[j]?.type === 'ident' && isPunct(tokens[j + 1], '=>') && !tokens[j + 1].nlBefore) {
      return true;
    }
    if (isPunct(tokens[j], '(')) {
      const closeP = findMatchingClose(tokens, j, '(', ')');
      if (isPunct(tokens[closeP + 1], '=>') && !tokens[closeP + 1].nlBefore) {
        return true;
      }
    }
    return false;
  }

  function parseArrowFunction(scope) {
    if (isIdent(peek(), 'async')) pos += 1;
    const fnScope = enterScope(scope, true);
    if (peek()?.type === 'ident') {
      declareBinding(fnScope, peek().value, pos, 'let');
      pos += 1;
    } else if (isPunct(peek(), '(')) {
      parseParamList(fnScope);
    }
    if (isPunct(peek(), '=>')) pos += 1;
    if (isPunct(peek(), '{')) {
      parseBlock(fnScope, false); // arrow block is an expression, preserve ASI newline!
    } else {
      parseAssignmentExpr(fnScope);
    }
  }

  function parseObjectLiteral(scope) {
    pos += 1; // skip `{`
    while (pos < len && !isPunct(peek(), '}')) {
      if (isPunct(peek(), ',')) {
        pos += 1;
        continue;
      }
      if (isPunct(peek(), '...')) {
        pos += 1;
        parseAssignmentExpr(scope);
        if (isPunct(peek(), ',')) pos += 1;
        continue;
      }

      // Method modifiers: `async`, `get`, `set`, `*`
      let hasMethodMod = false;
      if (
        (isIdent(peek(), 'async') || isIdent(peek(), 'get') || isIdent(peek(), 'set')) &&
        !isPunct(peek(1), ':') &&
        !isPunct(peek(1), ',') &&
        !isPunct(peek(1), '}') &&
        !isPunct(peek(1), '(')
      ) {
        hasMethodMod = true;
        pos += 1;
      }
      if (isPunct(peek(), '*')) {
        hasMethodMod = true;
        pos += 1;
      }

      // Computed key `[expr]`
      if (isPunct(peek(), '[')) {
        pos += 1;
        parseAssignmentExpr(scope);
        if (isPunct(peek(), ']')) pos += 1;
        if (isPunct(peek(), '(')) {
          const mScope = enterScope(scope, true);
          parseParamList(mScope);
          parseBlock(mScope, false);
        } else if (isPunct(peek(), ':')) {
          pos += 1;
          parseAssignmentExpr(scope);
        }
        if (isPunct(peek(), ',')) pos += 1;
        continue;
      }

      const keyTok = peek();
      const keyIdx = pos;
      if (keyTok && (keyTok.type === 'ident' || keyTok.type === 'str' || keyTok.type === 'num')) {
        pos += 1;
        if (isPunct(peek(), '(')) {
          // Method shorthand `{ foo() {} }` or `{ true() {} }` or `{ *gen() {} }`
          const mScope = enterScope(scope, true);
          parseParamList(mScope);
          parseBlock(mScope, false);
        } else if (isPunct(peek(), ':')) {
          // `{ key: value }` -> key is property name, NOT ref, NOT folded
          pos += 1;
          parseAssignmentExpr(scope);
        } else if (!hasMethodMod && keyTok.type === 'ident') {
          // Shorthand property `{ longName }` or `{ undefined }`
          // NEVER fold `{ undefined }`!
          if (keyTok.value !== 'undefined' && !RESERVED_WORDS.has(keyTok.value)) {
            refs.push({ idx: keyIdx, name: keyTok.value, scope, isShorthandObjProp: true });
          }
          // Possible destructuring assignment default `{ a = 1 } = obj`
          if (isPunct(peek(), '=')) {
            pos += 1;
            parseAssignmentExpr(scope);
          }
        }
      } else {
        pos += 1;
      }
      if (isPunct(peek(), ',')) pos += 1;
    }
    if (isPunct(peek(), '}')) pos += 1;
  }

  function parseTemplateLiteral(scope) {
    while (pos < len && tokens[pos].type === 'tpl') {
      const val = tokens[pos].value;
      pos += 1;
      if (val.endsWith('${')) {
        parseExpr(scope);
      } else {
        break;
      }
    }
  }

  function parsePrimaryAndPostfix(scope, allowCall = true) {
    const startPos = pos;
    const t = peek();
    if (!t) return;

    // Prefix unary operators
    if (
      (t.type === 'punct' && (t.value === '!' || t.value === '~' || t.value === '+' || t.value === '-' || t.value === '++' || t.value === '--' || t.value === '...')) ||
      (t.type === 'ident' && (t.value === 'typeof' || t.value === 'void' || t.value === 'delete' || t.value === 'await' || t.value === 'yield'))
    ) {
      if (t.value === 'yield' && isPunct(peek(1), '*')) pos += 1;
      pos += 1;
      // Bare `yield` before `;` / `}` / `)` / `]` / `,` / newline
      if (t.value === 'yield' && (!peek() || peek().nlBefore || isPunct(peek(), ';') || isPunct(peek(), '}') || isPunct(peek(), ')') || isPunct(peek(), ']') || isPunct(peek(), ','))) {
        return;
      }
      parsePrimaryAndPostfix(scope, allowCall);
      return;
    }

    if (isIdent(t, 'new')) {
      pos += 1;
      if (isPunct(peek(), '.')) {
        // `new.target`
        pos += 2;
      } else {
        parsePrimaryAndPostfix(scope, true);
      }
      return;
    }

    // Arrow function
    if (isArrowAhead()) {
      parseArrowFunction(scope);
      return;
    }

    // Function expression
    if (isIdent(t, 'function') || (isIdent(t, 'async') && isIdent(peek(1), 'function') && !peek(1).nlBefore)) {
      parseFunction(scope, false);
    } else if (isIdent(t, 'class')) {
      parseClass(scope, false);
    } else if (isPunct(t, '{')) {
      parseObjectLiteral(scope);
    } else if (isPunct(t, '[')) {
      pos += 1;
      while (pos < len && !isPunct(peek(), ']')) {
        if (isPunct(peek(), ',')) {
          pos += 1;
          continue;
        }
        parseAssignmentExpr(scope);
        if (isPunct(peek(), ',')) pos += 1;
      }
      if (isPunct(peek(), ']')) pos += 1;
    } else if (isPunct(t, '(')) {
      pos += 1;
      parseExpr(scope);
      if (isPunct(peek(), ')')) pos += 1;
    } else if (t.type === 'tpl') {
      parseTemplateLiteral(scope);
    } else if (t.type === 'num' || t.type === 'str' || t.type === 'regex') {
      pos += 1;
    } else if (t.type === 'ident') {
      const idx = pos;
      pos += 1;
      if (t.value === 'eval' && isPunct(peek(), '(')) {
        let s = scope;
        while (s) {
          s.noMangle = true;
          s = s.parent;
        }
      }
      if (t.value === 'undefined') {
        const next = peek();
        const blocked =
          isPunct(next, '.') || isPunct(next, '?.') || isPunct(next, '[') ||
          isPunct(next, '(') || isPunct(next, '**') || next?.type === 'tpl';
        if (!blocked) {
          foldCandidates.push({ idx, kind: 'undefined', scope });
        }
        refs.push({ idx, name: 'undefined', scope, isShorthandObjProp: false });
      } else if (t.value === 'true' || t.value === 'false') {
        const next = peek();
        const blocked =
          isPunct(next, '.') || isPunct(next, '?.') || isPunct(next, '[') ||
          isPunct(next, '(') || isPunct(next, '**') || next?.type === 'tpl';
        if (!blocked) {
          foldCandidates.push({ idx, kind: t.value, scope });
        }
      } else if (!RESERVED_WORDS.has(t.value) && !t.value.startsWith('#')) {
        refs.push({ idx, name: t.value, scope, isShorthandObjProp: false });
      }
    } else {
      return;
    }

    // Postfix loop: `.prop`, `?.prop`, `[expr]`, `(args)`, `` `tpl` ``, `++`, `--`
    while (pos < len) {
      const nt = peek();
      if (!nt) break;
      if (isPunct(nt, '.') || isPunct(nt, '?.')) {
        pos += 1;
        if (isPunct(peek(), '(') || isPunct(peek(), '[')) {
          continue;
        }
        // Property name: skip (do NOT record as ref or fold)
        if (peek()?.type === 'ident') pos += 1;
        continue;
      }
      if (isPunct(nt, '[')) {
        if (nt.nlBefore && pos > startPos) {
          // Could still be computed member access across newline, parse inside
        }
        pos += 1;
        parseExpr(scope);
        if (isPunct(peek(), ']')) pos += 1;
        continue;
      }
      if (allowCall && isPunct(nt, '(')) {
        pos += 1;
        while (pos < len && !isPunct(peek(), ')')) {
          parseAssignmentExpr(scope);
          if (isPunct(peek(), ',')) pos += 1;
        }
        if (isPunct(peek(), ')')) pos += 1;
        continue;
      }
      if (nt.type === 'tpl') {
        parseTemplateLiteral(scope);
        continue;
      }
      if ((isPunct(nt, '++') || isPunct(nt, '--')) && !nt.nlBefore) {
        pos += 1;
        continue;
      }
      break;
    }
  }

  const BINARY_OPS = new Set([
    '*', '/', '%', '**', '+', '-', '<<', '>>', '>>>', '<', '<=', '>', '>=',
    '==', '!=', '===', '!==', '&', '^', '|', '&&', '||', '??',
    '=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=',
    '&=', '|=', '^=', '&&=', '||=', '??=',
  ]);

  function parseAssignmentExpr(scope, allowIn = true) {
    if (isArrowAhead()) {
      parseArrowFunction(scope);
      return;
    }
    parsePrimaryAndPostfix(scope, true);
    while (pos < len) {
      const nt = peek();
      if (!nt) break;
      if (isPunct(nt, '?')) {
        pos += 1;
        parseAssignmentExpr(scope, true);
        if (isPunct(peek(), ':')) {
          pos += 1;
          parseAssignmentExpr(scope, allowIn);
        }
        break;
      }
      if (
        (nt.type === 'punct' && BINARY_OPS.has(nt.value)) ||
        (nt.type === 'ident' && (nt.value === 'instanceof' || (allowIn && nt.value === 'in')))
      ) {
        pos += 1;
        if (isArrowAhead()) {
          parseArrowFunction(scope);
        } else {
          parsePrimaryAndPostfix(scope, true);
        }
        continue;
      }
      break;
    }
  }

  function parseExpr(scope, allowIn = true) {
    parseAssignmentExpr(scope, allowIn);
    while (isPunct(peek(), ',')) {
      pos += 1;
      parseAssignmentExpr(scope, allowIn);
    }
  }

  function parseVarDecl(scope, kind, allowIn = true) {
    pos += 1; // skip `const`/`let`/`var`
    while (pos < len) {
      parseBindingPattern(scope, kind);
      // Note: parseBindingPattern already handles `= expr`, EXCEPT if allowIn is false in `for (const x in ...)`
      if (isPunct(peek(), ',')) {
        pos += 1;
        continue;
      }
      break;
    }
    // Consume optional `;` if not in `for` header
    if (allowIn && isPunct(peek(), ';')) pos += 1;
  }

  function parseStatement(scope) {
    const t = peek();
    if (!t) return;

    if (isPunct(t, ';')) {
      pos += 1;
      return;
    }

    // Labeled statement `lbl: <stmt>`
    if (t.type === 'ident' && !RESERVED_WORDS.has(t.value) && isPunct(peek(1), ':')) {
      pos += 2;
      parseStatement(scope);
      return;
    }

    // Block statement `{ ... }`
    if (isPunct(t, '{')) {
      const bScope = enterScope(scope, false);
      parseBlock(bScope, true);
      return;
    }

    // Variable declarations `const`/`let`/`var`
    if (isIdent(t, 'const') || isIdent(t, 'let') || isIdent(t, 'var')) {
      parseVarDecl(scope, t.value, true);
      return;
    }

    // Function declaration
    if (isIdent(t, 'function') || (isIdent(t, 'async') && isIdent(peek(1), 'function') && !peek(1).nlBefore)) {
      parseFunction(scope, true);
      return;
    }

    // Class declaration
    if (isIdent(t, 'class')) {
      parseClass(scope, true);
      return;
    }

    // `if (...) <stmt> [else <stmt>]`
    if (isIdent(t, 'if')) {
      pos += 1;
      if (isPunct(peek(), '(')) {
        pos += 1;
        parseExpr(scope);
        if (isPunct(peek(), ')')) pos += 1;
      }
      parseStatement(scope);
      if (isIdent(peek(), 'else')) {
        pos += 1;
        parseStatement(scope);
      }
      return;
    }

    // `for [await] (...) <stmt>` — creates dedicated block scope even for braceless single-statement body!
    if (isIdent(t, 'for')) {
      pos += 1;
      if (isIdent(peek(), 'await')) pos += 1;
      const loopScope = enterScope(scope, false);
      if (isPunct(peek(), '(')) {
        pos += 1;
        if (isIdent(peek(), 'const') || isIdent(peek(), 'let') || isIdent(peek(), 'var')) {
          const kind = peek().value;
          pos += 1;
          parseBindingPattern(loopScope, kind);
          if (isIdent(peek(), 'in') || isIdent(peek(), 'of')) {
            pos += 1;
            parseExpr(loopScope);
          } else {
            while (isPunct(peek(), ',')) {
              pos += 1;
              parseBindingPattern(loopScope, kind);
            }
            if (isPunct(peek(), ';')) pos += 1;
            if (!isPunct(peek(), ';') && !isPunct(peek(), ')')) parseExpr(loopScope);
            if (isPunct(peek(), ';')) pos += 1;
            if (!isPunct(peek(), ')')) parseExpr(loopScope);
          }
        } else {
          if (!isPunct(peek(), ';') && !isPunct(peek(), ')')) {
            parseExpr(loopScope, false);
            if (isIdent(peek(), 'in') || isIdent(peek(), 'of')) {
              pos += 1;
              parseExpr(loopScope);
            }
          }
          if (isPunct(peek(), ';')) {
            pos += 1;
            if (!isPunct(peek(), ';') && !isPunct(peek(), ')')) parseExpr(loopScope);
            if (isPunct(peek(), ';')) pos += 1;
            if (!isPunct(peek(), ')')) parseExpr(loopScope);
          }
        }
        if (isPunct(peek(), ')')) pos += 1;
      }
      parseStatement(loopScope);
      return;
    }

    // `while (...) <stmt>`
    if (isIdent(t, 'while')) {
      pos += 1;
      if (isPunct(peek(), '(')) {
        pos += 1;
        parseExpr(scope);
        if (isPunct(peek(), ')')) pos += 1;
      }
      parseStatement(scope);
      return;
    }

    // `do <stmt> while (...)`
    if (isIdent(t, 'do')) {
      pos += 1;
      parseStatement(scope);
      if (isIdent(peek(), 'while')) {
        pos += 1;
        if (isPunct(peek(), '(')) {
          pos += 1;
          parseExpr(scope);
          if (isPunct(peek(), ')')) pos += 1;
        }
      }
      if (isPunct(peek(), ';')) pos += 1;
      return;
    }

    // `switch (...) { case ...: default: }`
    if (isIdent(t, 'switch')) {
      pos += 1;
      if (isPunct(peek(), '(')) {
        pos += 1;
        parseExpr(scope);
        if (isPunct(peek(), ')')) pos += 1;
      }
      const swScope = enterScope(scope, false);
      if (isPunct(peek(), '{')) {
        pos += 1;
        while (pos < len && !isPunct(peek(), '}')) {
          if (isIdent(peek(), 'case')) {
            pos += 1;
            parseExpr(swScope);
            if (isPunct(peek(), ':')) pos += 1;
          } else if (isIdent(peek(), 'default')) {
            pos += 1;
            if (isPunct(peek(), ':')) pos += 1;
          } else {
            parseStatement(swScope);
          }
        }
        if (isPunct(peek(), '}')) {
          stmtBlockCloseSet.add(pos);
          pos += 1;
        }
      }
      return;
    }

    // `try { ... } [catch [(e)] { ... }] [finally { ... }]`
    if (isIdent(t, 'try')) {
      pos += 1;
      const tryScope = enterScope(scope, false);
      parseBlock(tryScope, true);
      if (isIdent(peek(), 'catch')) {
        pos += 1;
        const catchScope = enterScope(scope, false);
        if (isPunct(peek(), '(')) {
          pos += 1;
          parseBindingPattern(catchScope, 'let');
          if (isPunct(peek(), ')')) pos += 1;
        }
        parseBlock(catchScope, true);
      }
      if (isIdent(peek(), 'finally')) {
        pos += 1;
        const finScope = enterScope(scope, false);
        parseBlock(finScope, true);
      }
      return;
    }

    // `with (...) <stmt>` -> disable mangling for enclosing scopes
    if (isIdent(t, 'with')) {
      let s = scope;
      while (s) {
        s.noMangle = true;
        s = s.parent;
      }
      pos += 1;
      if (isPunct(peek(), '(')) {
        pos += 1;
        parseExpr(scope);
        if (isPunct(peek(), ')')) pos += 1;
      }
      parseStatement(scope);
      return;
    }

    // `return` / `throw`
    if (isIdent(t, 'return') || isIdent(t, 'throw')) {
      pos += 1;
      if (peek() && !peek().nlBefore && !isPunct(peek(), ';') && !isPunct(peek(), '}')) {
        parseExpr(scope);
      }
      if (isPunct(peek(), ';')) pos += 1;
      return;
    }

    // `break` / `continue` (optional label — NOT a variable ref!)
    if (isIdent(t, 'break') || isIdent(t, 'continue')) {
      pos += 1;
      if (peek()?.type === 'ident' && !peek().nlBefore) pos += 1;
      if (isPunct(peek(), ';')) pos += 1;
      return;
    }

    if (isIdent(t, 'debugger')) {
      pos += 1;
      if (isPunct(peek(), ';')) pos += 1;
      return;
    }

    // Expression statement
    const before = pos;
    parseExpr(scope);
    if (isPunct(peek(), ';')) pos += 1;
    // Safety forward-progress guard on unexpected syntax
    if (pos === before) pos += 1;
  }

  while (pos < len) {
    parseStatement(rootScope);
  }

  // --- Resolve all identifier references to their declaring scope ---
  const resolvedRefAt = new Map(); // tokIdx -> { binding, isShorthandObjProp }
  const undefinedShadowedScopes = new Set();

  // Mark any scope that binds `undefined` (and its descendants) so we never fold `undefined` there
  function markUndefinedShadows(scope, shadowed) {
    const nowShadowed = shadowed || scope.bindings.has('undefined');
    if (nowShadowed) undefinedShadowedScopes.add(scope);
    for (const c of scope.children) markUndefinedShadows(c, nowShadowed);
  }
  markUndefinedShadows(rootScope, false);

  for (const r of refs) {
    let s = r.scope;
    let found = null;
    const traversed = [];
    while (s) {
      if (s.bindings.has(r.name)) {
        found = s.bindings.get(r.name);
        break;
      }
      traversed.push(s);
      s = s.parent;
    }
    if (found) {
      found.refs.push(r.idx);
      if (r.isShorthandObjProp) found.shorthandObjProps.push(r.idx);
      resolvedRefAt.set(r.idx, { binding: found, isShorthandObjProp: r.isShorthandObjProp });
      // Every intermediate scope captures this outer binding AND its own bindings cannot collide with it
      for (const inter of traversed) {
        inter.capturedFromOuter.add(found);
        for (const bName of inter.bindings.keys()) {
          found.descendantBoundNames.add(bName);
        }
      }
    } else {
      // Unresolved global name: reserve in this scope and all ancestors so no local shadows it
      let cur = r.scope;
      while (cur) {
        cur.freeNames.add(r.name);
        cur = cur.parent;
      }
    }
  }

  // Propagate `freeNames` down into child scopes? No — child scopes CAN shadow globals if they aren't used inside the child.
  // We already propagated `freeNames` UP to all ancestors, so an ancestor won't shadow a global used in a child!

  // Propagate `descendantBoundNames` (any binding name in any descendant that references an outer binding
  // will later be mangled AFTER the outer binding, so inner scopes check `capturedFromOuter`!).
  // However, if a descendant has an UNMANGLED binding (e.g. a 1-char name or `noMangle` scope),
  // we must reserve that original name on the outer binding right now!
  function collectUnmangledReserved(scope) {
    const set = new Set();
    for (const [bName, bInfo] of scope.bindings) {
      if (scope.noMangle || bInfo.unmangleable) {
        set.add(bName);
      }
    }
    for (const c of scope.children) {
      for (const n of collectUnmangledReserved(c)) set.add(n);
    }
    scope._descUnmangled = set;
    return set;
  }
  collectUnmangledReserved(rootScope);

  // Also collect all original binding names of descendant scopes that have a binding used alongside a captured outer var
  function assignNames(scope) {
    if (!scope.noMangle && scope.bindings.size > 0) {
      const forbidden = new Set(RESERVED_WORDS);
      for (const fn of scope.freeNames) forbidden.add(fn);
      // Reserve already-assigned names of outer bindings captured by this scope or its descendants
      for (const cap of scope.capturedFromOuter) {
        if (cap.mangled) forbidden.add(cap.mangled);
        else forbidden.add(cap.name);
      }
      // Reserve any unmangled binding in this scope or descendants
      for (const unm of scope._descUnmangled) forbidden.add(unm);
      // Reserve any outer scope's unmangled binding if captured
      // Sort bindings in this scope by usage frequency (descending) so hot vars get 1-char names
      const list = [...scope.bindings.values()]
        .filter((b) => !b.unmangleable)
        .sort((a, b) => (b.refs.length + b.declTokens.length) - (a.refs.length + a.declTokens.length));

      let idx = 0;
      for (const b of list) {
        // Also avoid original names of unmangled bindings in descendants that reference `b`
        let candidate;
        do {
          candidate = indexToShortName(idx);
          idx += 1;
        } while (forbidden.has(candidate));
        b.mangled = candidate;
        forbidden.add(candidate);
      }
    }
    for (const c of scope.children) {
      assignNames(c);
    }
  }
  assignNames(rootScope);

  // --- Build transformed token list ---
  const replaceMap = new Map(); // tokIdx -> Array<token>

  // 1. Apply mangled names to declarations, shorthand destructuring, references, and shorthand object properties
  function collectMangleEdits(scope) {
    for (const b of scope.bindings.values()) {
      if (!b.mangled || b.mangled === b.name) continue;
      const shorthandDeclSet = new Set(b.shorthandDecls);
      const shorthandPropSet = new Set(b.shorthandObjProps);

      for (const idx of b.declTokens) {
        const orig = tokens[idx];
        if (shorthandDeclSet.has(idx)) {
          // `{ longProp }` -> `{ longProp: a }`
          replaceMap.set(idx, [
            orig,
            { type: 'punct', value: ':', line: orig.line, nlBefore: false },
            { type: 'ident', value: b.mangled, line: orig.line, nlBefore: false },
          ]);
        } else {
          replaceMap.set(idx, [{ ...orig, value: b.mangled }]);
        }
      }
      for (const idx of b.refs) {
        const orig = tokens[idx];
        if (shorthandPropSet.has(idx)) {
          // `{ longName }` -> `{ longName: a }`
          replaceMap.set(idx, [
            orig,
            { type: 'punct', value: ':', line: orig.line, nlBefore: false },
            { type: 'ident', value: b.mangled, line: orig.line, nlBefore: false },
          ]);
        } else {
          replaceMap.set(idx, [{ ...orig, value: b.mangled }]);
        }
      }
    }
    for (const c of scope.children) collectMangleEdits(c);
  }
  collectMangleEdits(rootScope);

  // 2. Apply constant folding (`undefined` -> `void 0`, `true` -> `!0`, `false` -> `!1`)
  for (const fc of foldCandidates) {
    if (replaceMap.has(fc.idx)) continue;
    const orig = tokens[fc.idx];
    if (fc.kind === 'undefined') {
      if (undefinedShadowedScopes.has(fc.scope)) continue;
      replaceMap.set(fc.idx, [
        { type: 'ident', value: 'void', line: orig.line, nlBefore: orig.nlBefore },
        { type: 'num', value: '0', line: orig.line, nlBefore: false },
      ]);
    } else if (fc.kind === 'true') {
      replaceMap.set(fc.idx, [
        { type: 'punct', value: '!', line: orig.line, nlBefore: orig.nlBefore },
        { type: 'num', value: '0', line: orig.line, nlBefore: false },
      ]);
    } else if (fc.kind === 'false') {
      replaceMap.set(fc.idx, [
        { type: 'punct', value: '!', line: orig.line, nlBefore: orig.nlBefore },
        { type: 'num', value: '1', line: orig.line, nlBefore: false },
      ]);
    }
  }

  const outTokens = [];
  for (let i = 0; i < len; i += 1) {
    const repl = replaceMap.get(i);
    if (repl) {
      for (const rt of repl) outTokens.push(rt);
    } else {
      const tok = tokens[i];
      if (stmtBlockCloseSet.has(i)) {
        outTokens.push({ ...tok, _isStmtBlockClose: true });
      } else {
        outTokens.push(tok);
      }
    }
  }
  return outTokens;
}

/**
 * Emit compact JS string from transformed tokens while preserving ASI safety,
 * dropping newlines after statement blocks, and keeping numeric/operator separation.
 */
function emitTokens(tokens) {
  let out = '';
  let prev = null;

  for (let i = 0; i < tokens.length; i += 1) {
    const curr = tokens[i];
    if (!prev) {
      out += curr.value;
      prev = curr;
      continue;
    }

    let needNl = false;
    let needSpace = false;

    if (curr.nlBefore) {
      // Restricted productions: `return\n.5`, `throw\nx`, `break\nlbl`, `continue\nlbl`, `yield\nx`, `a\n++b`, `a\n--b`
      if (
        (prev.type === 'ident' && RESTRICTED_LINE_KW.has(prev.value)) ||
        (curr.type === 'punct' && (curr.value === '++' || curr.value === '--')) ||
        (prev.type === 'punct' && (prev.value === '++' || prev.value === '--') && canEndExprToken(curr))
      ) {
        needNl = true;
      } else if (prev.type === 'punct' && prev.value === '}') {
        // Drop newline after statement block `}`, KEEP ASI newline after expression `}`
        if (!prev._isStmtBlockClose) {
          const nextStartsClean =
            curr.type === 'punct' &&
            (curr.value === ';' || curr.value === ',' || curr.value === ')' || curr.value === ']' || curr.value === '}' || curr.value === ':' || curr.value === '.' || curr.value === '?.');
          if (!nextStartsClean) needNl = true;
        }
      } else if (prev.type === 'punct' && (prev.value === ';' || prev.value === '{' || prev.value === ',' || prev.value === '(' || prev.value === '[')) {
        needNl = false;
      } else if (curr.type === 'punct' && (curr.value === '}' || curr.value === ')' || curr.value === ']' || curr.value === ';')) {
        needNl = false;
      } else if (
        canEndExprToken(prev) &&
        !(curr.type === 'punct' && BINARY_CONTINUATION_PUNCT.has(curr.value)) &&
        !(curr.type === 'ident' && BINARY_CONTINUATION_KW.has(curr.value))
      ) {
        // Preserve ASI newline between statements without explicit `;`
        // (e.g. `const a = 1\nconst b = 2`, `x = bar\nbar() {}`, `const obj = { a: 1 }\nconst next = ...`)
        const prevEndsExpr =
          prev.type === 'ident' || prev.type === 'num' || prev.type === 'str' || prev.type === 'regex' ||
          (prev.type === 'tpl' && prev.value.endsWith('`')) ||
          (prev.type === 'punct' && (prev.value === ')' || prev.value === ']' || prev.value === '++' || prev.value === '--'));
        const currStartsStmt =
          curr.type === 'ident' || curr.type === 'num' || curr.type === 'str' || curr.type === 'regex' || curr.type === 'tpl' ||
          (curr.type === 'punct' && (curr.value === '[' || curr.value === '(' || curr.value === '{' || curr.value === '!' || curr.value === '~' || curr.value === '+' || curr.value === '-' || curr.value === '++' || curr.value === '--'));
        if (prevEndsExpr && currStartsStmt) {
          // Exception: `if (x)\nstmt` or `while (x)\nstmt` or `for (...)\nstmt` — `)` is condition close, NOT expression end!
          if (!(prev.type === 'punct' && prev.value === ')' && prev._condClose)) {
            needNl = true;
          }
        }
      }
    }

    if (!needNl) {
      // Check if a single space is required between `prev` and `curr`
      if (isWordLike(prev) && isWordLike(curr)) {
        needSpace = true;
      } else if (prev.type === 'num' && curr.type === 'punct' && curr.value === '.' && !/[.eExXbBoOn]/.test(prev.value)) {
        // `1 .toString()` must preserve space before `.`!
        needSpace = true;
      } else if (prev.type === 'ident' && curr.type === 'regex') {
        needSpace = true;
      } else if (prev.type === 'punct' && curr.type === 'punct') {
        const pv = prev.value;
        const cv = curr.value;
        if ((pv === '+' || pv === '++') && (cv === '+' || cv === '++')) needSpace = true;
        else if ((pv === '-' || pv === '--') && (cv === '-' || cv === '--')) needSpace = true;
        else if (pv === '/' && (cv === '/' || cv === '*')) needSpace = true;
      } else if (prev.type === 'punct' && prev.value === '/' && curr.type === 'regex') {
        needSpace = true;
      }
    }

    if (needNl) out += '\n';
    else if (needSpace) out += ' ';
    out += curr.value;
    prev = curr;
  }

  return out;
}

function stripTrailingCommas(tokens) {
  const out = [];
  const len = tokens.length;
  for (let i = 0; i < len; i += 1) {
    const tok = tokens[i];
    if (tok.type === 'punct' && tok.value === ',' && i + 1 < len && out.length > 0) {
      const next = tokens[i + 1];
      const prev = out[out.length - 1];
      if (next.type === 'punct') {
        if (next.value === '}' && !(prev.type === 'punct' && (prev.value === ',' || prev.value === '{'))) {
          continue;
        }
        if ((next.value === ']' || next.value === ')') && canEndExprToken(prev)) {
          continue;
        }
      }
    }
    out.push(tok);
  }
  return out;
}

export function minifyJs(source) {
  if (typeof source !== 'string' || !source) return '';
  let tokens = tokenizeJs(source);
  tokens = stripDeadTopLevelIifeDecls(tokens);
  tokens = mergeAdjacentDeclarations(tokens);
  tokens = analyzeAndTransform(tokens);
  tokens = stripTrailingCommas(tokens);
  return emitTokens(tokens);
}
