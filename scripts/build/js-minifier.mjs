// Scope-aware JS minifier for yt-hyperopt extension bundles:
// - Fixed-point dead top-level IIFE function & pure-const elimination
// - Scope-aware identifier mangling (with 1-char reuse across sibling scopes, braceless loops, destructuring)
// - Safe boolean (true->!0, false->!1) and standalone undefined (void 0) constant folding
// - Adjacent const/let statement merging
// - Statement-block newline stripping while preserving ASI & restricted-production newlines

import { tokenizeJs } from './js-tokenizer.mjs';

const KEYWORDS = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false',
  'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'let',
  'new', 'null', 'return', 'static', 'super', 'switch', 'this', 'throw',
  'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
  'arguments', 'eval', 'async', 'of', 'as', 'from', 'get', 'set',
]);

const RESERVED_SHORT = new Set([
  'do', 'if', 'in', 'of', 'for', 'let', 'new', 'try', 'var',
]);

const RESTRICTED_PREV = new Set(['return', 'throw', 'break', 'continue', 'yield']);
const NO_MERGE_ASI_PREV = new Set(['return', 'throw', 'break', 'continue', 'yield', '++', '--']);

const MANGLE_ALPHA = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_$';
const MANGLE_PART = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$';

function mangleNameForIndex(idx) {
  if (idx < MANGLE_ALPHA.length) return MANGLE_ALPHA[idx];
  let n = idx - MANGLE_ALPHA.length;
  let out = MANGLE_ALPHA[n % MANGLE_ALPHA.length];
  n = Math.floor(n / MANGLE_ALPHA.length);
  while (true) {
    out += MANGLE_PART[n % MANGLE_PART.length];
    if (n < MANGLE_PART.length) break;
    n = Math.floor(n / MANGLE_PART.length) - 1;
  }
  return out;
}

function isIdentOrNum(t) {
  return t && (t.type === 'ident' || t.type === 'num');
}

function isMemberKey(tokens, i) {
  const prev = i > 0 ? tokens[i - 1] : null;
  return Boolean(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'));
}

function findMatching(tokens, openIdx, openVal, closeVal) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'punct') {
      if (t.value === openVal) depth++;
      else if (t.value === closeVal) {
        depth--;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

// Detect if the file is a single top-level IIFE `(() => { ... })()` or `(function(){ ... })()`
function findTopIifeBody(tokens) {
  if (tokens.length < 6) return null;
  if (!(tokens[0].type === 'punct' && tokens[0].value === '(')) return null;
  let openBrace = -1;
  if (
    tokens[1].type === 'punct' && tokens[1].value === '(' &&
    tokens[2].type === 'punct' && tokens[2].value === ')' &&
    tokens[3].type === 'punct' && tokens[3].value === '=>' &&
    tokens[4].type === 'punct' && tokens[4].value === '{'
  ) {
    openBrace = 4;
  } else if (tokens[1].type === 'ident' && tokens[1].value === 'async' && tokens[2].type === 'punct' && tokens[2].value === '(') {
    const closeP = findMatching(tokens, 2, '(', ')');
    if (closeP !== -1 && tokens[closeP + 1]?.value === '=>' && tokens[closeP + 2]?.value === '{') {
      openBrace = closeP + 2;
    }
  } else if (tokens[1].type === 'ident' && tokens[1].value === 'function') {
    let p = 2;
    if (tokens[p]?.type === 'ident') p++;
    if (tokens[p]?.value === '(') {
      const closeP = findMatching(tokens, p, '(', ')');
      if (closeP !== -1 && tokens[closeP + 1]?.value === '{') openBrace = closeP + 1;
    }
  }
  if (openBrace === -1) return null;
  const closeBrace = findMatching(tokens, openBrace, '{', '}');
  if (closeBrace === -1) return null;
  return { start: openBrace + 1, end: closeBrace };
}

// Find end index (exclusive) of a top-level `const x = <expr>` statement inside IIFE, respecting ASI
function findConstStmtEnd(tokens, startIdx, limit) {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let i = startIdx + 1;
  let sawEq = false;
  while (i < limit) {
    const t = tokens[i];
    if (paren === 0 && bracket === 0 && brace === 0) {
      if (t.type === 'punct' && t.value === ';') return i + 1;
      if (t.type === 'punct' && t.value === '=') sawEq = true;
      if (t.nlBefore && sawEq && i > startIdx + 2) {
        const prev = tokens[i - 1];
        const prevCanEndExpr =
          prev.type === 'ident' || prev.type === 'num' || prev.type === 'str' ||
          prev.type === 'tpl' || prev.type === 'tpl_tail' || prev.type === 'regex' ||
          (prev.type === 'punct' && (prev.value === ')' || prev.value === ']' || prev.value === '}' || prev.value === '++' || prev.value === '--'));
        const currContinues =
          (t.type === 'punct' && (
            t.value === '.' || t.value === '?.' || t.value === '?' || t.value === ':' ||
            t.value === '&&' || t.value === '||' || t.value === '??' || t.value === ',' ||
            t.value === '+' || t.value === '-' || t.value === '*' || t.value === '/' ||
            t.value === '===' || t.value === '!==' || t.value === '==' || t.value === '!='
          ));
        if (prevCanEndExpr && !currContinues) return i;
      }
    }
    if (t.type === 'punct') {
      if (t.value === '(') paren++;
      else if (t.value === ')') paren = Math.max(0, paren - 1);
      else if (t.value === '[') bracket++;
      else if (t.value === ']') bracket = Math.max(0, bracket - 1);
      else if (t.value === '{') brace++;
      else if (t.value === '}') brace = Math.max(0, brace - 1);
    }
    i++;
  }
  return i;
}

const PURE_CTORS = new Set(['Set', 'Map', 'RegExp', 'WeakSet', 'WeakMap', 'Uint8Array', 'Uint16Array', 'Uint32Array', 'Int32Array', 'Float64Array']);
const SIDE_EFFECT_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=', '++', '--']);

function isPureConstInit(tokens, initStart, initEnd) {
  if (initStart >= initEnd) return false;
  const first = tokens[initStart];
  // Arrow function or function expression is pure at definition time
  if (first.type === 'ident' && (first.value === 'function' || first.value === 'async')) {
    return true;
  }
  if (first.type === 'punct' && first.value === '(') {
    const closeP = findMatching(tokens, initStart, '(', ')');
    if (closeP !== -1 && closeP < initEnd && tokens[closeP + 1]?.type === 'punct' && tokens[closeP + 1].value === '=>') {
      return true;
    }
  }
  if (first.type === 'ident' && initStart + 1 < initEnd && tokens[initStart + 1].type === 'punct' && tokens[initStart + 1].value === '=>') {
    return true;
  }

  // Scan initializer tokens for side effects
  for (let i = initStart; i < initEnd; i++) {
    const t = tokens[i];
    if (t.type === 'punct' && SIDE_EFFECT_OPS.has(t.value)) return false;
    if (t.type === 'ident' && (t.value === 'delete' || t.value === 'await' || t.value === 'yield')) return false;
    if (t.type === 'punct' && t.value === '(') {
      const prev = i > initStart ? tokens[i - 1] : null;
      const prev2 = i > initStart + 1 ? tokens[i - 2] : null;
      const prev3 = i > initStart + 2 ? tokens[i - 3] : null;
      // Allow `new Set(...)`, `new Map(...)`, `new RegExp(...)`
      if (prev?.type === 'ident' && PURE_CTORS.has(prev.value) && prev2?.type === 'ident' && prev2.value === 'new') {
        continue;
      }
      // Allow `Object.freeze(...)`, `Object.create(null)`, `Symbol(...)`, `Symbol.for(...)`
      if (
        prev?.type === 'ident' &&
        (prev.value === 'freeze' || prev.value === 'create' || prev.value === 'for') &&
        prev2?.type === 'punct' && prev2.value === '.' &&
        prev3?.type === 'ident' && (prev3.value === 'Object' || prev3.value === 'Symbol')
      ) {
        continue;
      }
      if (prev?.type === 'ident' && prev.value === 'Symbol') continue;
      // Grouping paren `(a + b)` is fine if prev is not ident/)/]
      if (!prev || (prev.type === 'punct' && prev.value !== ')' && prev.value !== ']')) {
        continue;
      }
      return false;
    }
  }
  return true;
}

// Fixed-point dead top-level IIFE function & pure const removal
function stripDeadIifeDecls(tokens) {
  let cur = tokens;
  for (let pass = 0; pass < 12; pass++) {
    const body = findTopIifeBody(cur);
    if (!body) break;

    // Collect top-level candidate declarations (depth === 0 inside IIFE)
    const decls = [];
    let brace = 0;
    let paren = 0;
    let bracket = 0;
    for (let i = body.start; i < body.end; i++) {
      const t = cur[i];
      if (brace === 0 && paren === 0 && bracket === 0) {
        const prev = i > body.start ? cur[i - 1] : null;
        const atStmt = !prev || t.nlBefore || (prev.type === 'punct' && (prev.value === ';' || prev.value === '}'));
        if (atStmt && t.type === 'ident') {
          // `function foo(...) { ... }` or `async function foo(...) { ... }`
          let fnIdx = i;
          if (t.value === 'async' && cur[i + 1]?.type === 'ident' && cur[i + 1].value === 'function') {
            fnIdx = i + 1;
          }
          if (cur[fnIdx].value === 'function') {
            let nameIdx = fnIdx + 1;
            if (cur[nameIdx]?.type === 'punct' && cur[nameIdx].value === '*') nameIdx++;
            if (cur[nameIdx]?.type === 'ident' && cur[nameIdx + 1]?.type === 'punct' && cur[nameIdx + 1].value === '(') {
              const closeP = findMatching(cur, nameIdx + 1, '(', ')');
              if (closeP !== -1 && cur[closeP + 1]?.type === 'punct' && cur[closeP + 1].value === '{') {
                const closeB = findMatching(cur, closeP + 1, '{', '}');
                if (closeB !== -1 && closeB < body.end) {
                  decls.push({ name: cur[nameIdx].value, nameIdx, start: i, end: closeB + 1 });
                  i = closeB;
                  continue;
                }
              }
            }
          }
          // `const FOO = <pure>;` (single declarator only)
          if (t.value === 'const' && cur[i + 1]?.type === 'ident' && cur[i + 2]?.type === 'punct' && cur[i + 2].value === '=') {
            const stmtEnd = findConstStmtEnd(cur, i, body.end);
            // Make sure it's a single declarator (no top-level comma)
            let hasTopComma = false;
            let p2 = 0, b2 = 0, c2 = 0;
            for (let k = i + 3; k < stmtEnd; k++) {
              const tk = cur[k];
              if (tk.type === 'punct') {
                if (tk.value === '(') p2++;
                else if (tk.value === ')') p2--;
                else if (tk.value === '[') b2++;
                else if (tk.value === ']') b2--;
                else if (tk.value === '{') c2++;
                else if (tk.value === '}') c2--;
                else if (tk.value === ',' && p2 === 0 && b2 === 0 && c2 === 0) {
                  hasTopComma = true;
                  break;
                }
              }
            }
            const initEnd = cur[stmtEnd - 1]?.type === 'punct' && cur[stmtEnd - 1].value === ';' ? stmtEnd - 1 : stmtEnd;
            if (!hasTopComma && isPureConstInit(cur, i + 3, initEnd)) {
              decls.push({ name: cur[i + 1].value, nameIdx: i + 1, start: i, end: stmtEnd });
              i = stmtEnd - 1;
              continue;
            }
          }
        }
      }
      if (t.type === 'punct') {
        if (t.value === '{') brace++;
        else if (t.value === '}') brace = Math.max(0, brace - 1);
        else if (t.value === '(') paren++;
        else if (t.value === ')') paren = Math.max(0, paren - 1);
        else if (t.value === '[') bracket++;
        else if (t.value === ']') bracket = Math.max(0, bracket - 1);
      }
    }

    if (decls.length === 0) break;

    // Count references to candidate names across entire token stream (excluding their own declaration ranges)
    const candNames = new Set(decls.map((d) => d.name));
    const refCounts = new Map();
    for (const name of candNames) refCounts.set(name, 0);

    // Map each token index to its owning decl if any
    const ownerOf = new Int32Array(cur.length).fill(-1);
    for (let d = 0; d < decls.length; d++) {
      for (let k = decls[d].start; k < decls[d].end; k++) ownerOf[k] = d;
    }

    for (let i = 0; i < cur.length; i++) {
      const t = cur[i];
      if (t.type !== 'ident' || !candNames.has(t.value)) continue;
      if (isMemberKey(cur, i)) continue;
      const own = ownerOf[i];
      if (own !== -1 && decls[own].name === t.value) continue;
      refCounts.set(t.value, refCounts.get(t.value) + 1);
    }

    const deadRanges = decls.filter((d) => refCounts.get(d.name) === 0);
    if (deadRanges.length === 0) break;

    const skip = new Uint8Array(cur.length);
    for (const d of deadRanges) {
      for (let k = d.start; k < d.end; k++) skip[k] = 1;
    }
    const next = [];
    for (let i = 0; i < cur.length; i++) {
      if (!skip[i]) next.push(cur[i]);
    }
    cur = next;
  }
  return cur;
}

// =============================================================================
// Scope-Aware AST-Lite Analyzer & Mangler
// =============================================================================

function createScope(parent, kind) {
  return {
    parent,
    kind, // 'global' | 'fn' | 'block'
    bindings: new Map(), // name -> { name, mangled, count, isParam, noMangle }
    refs: [],            // { index, name, isShorthandObjKey, isShorthandDestruct }
    freeRefs: new Set(), // names referenced here or in children that aren't declared locally
    children: [],
    hasEvalOrWith: false,
  };
}

function getVarScope(scope) {
  let s = scope;
  while (s && s.kind === 'block') s = s.parent;
  return s || scope;
}

function declareBinding(scope, name, isVar = false, opts = null) {
  if (!name || KEYWORDS.has(name)) return;
  const target = isVar ? getVarScope(scope) : scope;
  if (target.kind === 'global') return;
  let info = target.bindings.get(name);
  if (!info) {
    info = { name, mangled: null, count: 0, isParam: Boolean(opts?.isParam), noMangle: Boolean(opts?.noMangle) };
    target.bindings.set(name, info);
  }
  if (opts?.noMangle) info.noMangle = true;
}

// Check if `(` at idx starts an arrow function parameter list `( ... ) =>`
function isArrowParen(tokens, openIdx) {
  const closeIdx = findMatching(tokens, openIdx, '(', ')');
  if (closeIdx === -1) return -1;
  if (tokens[closeIdx + 1]?.type === 'punct' && tokens[closeIdx + 1].value === '=>') {
    return closeIdx;
  }
  return -1;
}

// Check if a `{` at idx is an object literal vs a statement/function/class block
function isObjectLiteralBrace(tokens, i, braceMeta) {
  if (i === 0) return false;
  const prev = tokens[i - 1];
  if (prev.type === 'ident') {
    if (prev.value === 'return' || prev.value === 'throw' || prev.value === 'yield' || prev.value === 'await' || prev.value === 'typeof' || prev.value === 'void' || prev.value === 'delete' || prev.value === 'in' || prev.value === 'of' || prev.value === 'instanceof' || prev.value === 'case') {
      return true;
    }
    return false;
  }
  if (prev.type === 'punct') {
    if (prev.value === ')' || prev.value === '}') {
      return false;
    }
    if (prev.value === ':') {
      // `case 1: { ... }` or `default: { ... }` or `lbl: { ... }` -> block!
      // Inside object literal `{ a: { ... } }` or ternary `c ? a : { ... }` -> object literal!
      const parentKind = braceMeta.length > 0 ? braceMeta[braceMeta.length - 1].kind : 'block';
      if (parentKind === 'obj') return true;
      // Check if this colon is part of ternary `? ... :` vs switch/label
      const prev2 = i >= 2 ? tokens[i - 2] : null;
      if (prev2 && prev2.type === 'ident' && prev2.value === 'default') return false;
      // Look backward within statement for `?` or `case`
      let p = 0, b = 0, c = 0;
      for (let k = i - 2; k >= 0; k--) {
        const tk = tokens[k];
        if (tk.type === 'punct') {
          if (tk.value === ')') p++;
          else if (tk.value === '(') { if (p === 0) return true; p--; }
          else if (tk.value === ']') b++;
          else if (tk.value === '[') { if (b === 0) return true; b--; }
          else if (tk.value === '}') c++;
          else if (tk.value === '{') { if (c === 0) break; c--; }
          else if (p === 0 && b === 0 && c === 0) {
            if (tk.value === '?') return true;
            if (tk.value === ';') break;
          }
        } else if (p === 0 && b === 0 && c === 0 && tk.type === 'ident' && tk.value === 'case') {
          return false;
        }
      }
      // Label at statement start: `lbl: {`
      if (prev2 && prev2.type === 'ident') {
        const prev3 = i >= 3 ? tokens[i - 3] : null;
        const atStmt = !prev3 || prev2.nlBefore || (prev3.type === 'punct' && (prev3.value === ';' || prev3.value === '{' || prev3.value === '}'));
        if (atStmt) return false;
      }
      return true;
    }
    if (prev.value === ';') return false;
    if (prev.value === '{') return false;
    if (prev.value === '=>') return false; // arrow block body
    // After `=`, `(`, `[`, `,`, `...`, `?`, operators -> object literal!
    return true;
  }
  return false;
}

// Parse a binding pattern (identifier, [a, b], { k: v, short = def, [comp]: v })
// Returns index after the pattern, recording bindings and default/computed expressions!
function parseBindingPattern(tokens, idx, scope, isVar, opts, ctx, allowDefault = true) {
  const t = tokens[idx];
  if (!t) return idx;

  if (t.type === 'punct' && t.value === '...') {
    return parseBindingPattern(tokens, idx + 1, scope, isVar, opts, ctx, allowDefault);
  }

  if (t.type === 'ident') {
    const noMangle = t.value === 'undefined' || t.value.length === 1;
    declareBinding(scope, t.value, isVar, { ...opts, noMangle });
    scope.refs.push({ index: idx, name: t.value, isDecl: true });
    idx++;
    if (allowDefault && tokens[idx]?.type === 'punct' && tokens[idx].value === '=') {
      idx = parseExprUntil(tokens, idx + 1, scope, ctx, new Set([',', ')', ']', '}']));
    }
    return idx;
  }

  if (t.type === 'punct' && t.value === '[') {
    let i = idx + 1;
    while (i < tokens.length && !(tokens[i].type === 'punct' && tokens[i].value === ']')) {
      if (tokens[i].type === 'punct' && tokens[i].value === ',') { i++; continue; }
      const nextI = parseBindingPattern(tokens, i, scope, isVar, opts, ctx, true);
      if (nextI === i) i++;
      else i = nextI;
      if (tokens[i]?.type === 'punct' && tokens[i].value === ',') i++;
    }
    if (tokens[i]?.type === 'punct' && tokens[i].value === ']') i++;
    if (allowDefault && tokens[i]?.type === 'punct' && tokens[i].value === '=') {
      i = parseExprUntil(tokens, i + 1, scope, ctx, new Set([',', ')', ']', '}']));
    }
    return i;
  }

  if (t.type === 'punct' && t.value === '{') {
    let i = idx + 1;
    while (i < tokens.length && !(tokens[i].type === 'punct' && tokens[i].value === '}')) {
      if (tokens[i].type === 'punct' && tokens[i].value === ',') { i++; continue; }
      if (tokens[i].type === 'punct' && tokens[i].value === '...') {
        i = parseBindingPattern(tokens, i + 1, scope, isVar, opts, ctx);
        if (tokens[i]?.type === 'punct' && tokens[i].value === ',') i++;
        continue;
      }
      // Computed property key: `{ [expr]: binding }`
      if (tokens[i].type === 'punct' && tokens[i].value === '[') {
        const closeB = findMatching(tokens, i, '[', ']');
        if (closeB !== -1) {
          scanRange(tokens, i + 1, closeB, scope, ctx);
          i = closeB + 1;
          if (tokens[i]?.type === 'punct' && tokens[i].value === ':') {
            i = parseBindingPattern(tokens, i + 1, scope, isVar, opts, ctx);
          }
        } else {
          i++;
        }
      } else if (tokens[i].type === 'ident' || tokens[i].type === 'str' || tokens[i].type === 'num') {
        if (tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === ':') {
          // `{ origKey: alias }` -> origKey is a property key (do NOT mangle), alias is binding
          ctx.propKeyIndices.add(i);
          i = parseBindingPattern(tokens, i + 2, scope, isVar, opts, ctx);
        } else if (tokens[i].type === 'ident') {
          // Shorthand destructuring `{ longProp }` or `{ longProp = def }`
          const name = tokens[i].value;
          const noMangle = name === 'undefined' || name.length === 1;
          declareBinding(scope, name, isVar, { ...opts, noMangle });
          scope.refs.push({ index: i, name, isDecl: true, isShorthandDestruct: true });
          i++;
          if (tokens[i]?.type === 'punct' && tokens[i].value === '=') {
            i = parseExprUntil(tokens, i + 1, scope, ctx, new Set([',', '}']));
          }
        } else {
          i++;
        }
      } else {
        i++;
      }
      if (tokens[i]?.type === 'punct' && tokens[i].value === ',') i++;
    }
    if (tokens[i]?.type === 'punct' && tokens[i].value === '}') i++;
    if (allowDefault && tokens[i]?.type === 'punct' && tokens[i].value === '=') {
      i = parseExprUntil(tokens, i + 1, scope, ctx, new Set([',', ')', ']', '}']));
    }
    return i;
  }

  return idx;
}

function parseExprUntil(tokens, startIdx, scope, ctx, stopPuncts) {
  let p = 0, b = 0, c = 0;
  let i = startIdx;
  while (i < tokens.length) {
    const t = tokens[i];
    if (p === 0 && b === 0 && c === 0 && t.type === 'punct' && stopPuncts.has(t.value)) {
      break;
    }
    if (t.type === 'punct') {
      if (t.value === '(') p++;
      else if (t.value === ')') p--;
      else if (t.value === '[') b++;
      else if (t.value === ']') b--;
      else if (t.value === '{') c++;
      else if (t.value === '}') c--;
    }
    i++;
  }
  scanRange(tokens, startIdx, i, scope, ctx);
  return i;
}

// Find end of a single statement (handling braceless `for`, `if`/`else`, `while`, `do`, blocks, ASI)
function findSingleStmtEnd(tokens, startIdx, limit) {
  if (startIdx >= limit) return startIdx;
  const first = tokens[startIdx];

  // Empty statement `;`
  if (first.type === 'punct' && first.value === ';') return startIdx + 1;

  // Block statement `{ ... }`
  if (first.type === 'punct' && first.value === '{') {
    const closeB = findMatching(tokens, startIdx, '{', '}');
    return closeB !== -1 && closeB < limit ? closeB + 1 : limit;
  }

  // `for (...) stmt` or `for await (...) stmt`
  if (first.type === 'ident' && (first.value === 'for' || first.value === 'while' || first.value === 'with')) {
    let p = startIdx + 1;
    if (first.value === 'for' && tokens[p]?.type === 'ident' && tokens[p].value === 'await') p++;
    if (tokens[p]?.type === 'punct' && tokens[p].value === '(') {
      const closeP = findMatching(tokens, p, '(', ')');
      if (closeP !== -1 && closeP < limit) {
        return findSingleStmtEnd(tokens, closeP + 1, limit);
      }
    }
  }

  // `if (...) stmt [else stmt]`
  if (first.type === 'ident' && first.value === 'if' && tokens[startIdx + 1]?.value === '(') {
    const closeP = findMatching(tokens, startIdx + 1, '(', ')');
    if (closeP !== -1 && closeP < limit) {
      let end = findSingleStmtEnd(tokens, closeP + 1, limit);
      if (end < limit && tokens[end].type === 'ident' && tokens[end].value === 'else') {
        end = findSingleStmtEnd(tokens, end + 1, limit);
      }
      return end;
    }
  }

  // Expression / declaration statement ending at `;` or ASI newline
  let p = 0, b = 0, c = 0;
  let i = startIdx;
  while (i < limit) {
    const t = tokens[i];
    if (p === 0 && b === 0 && c === 0) {
      if (t.type === 'punct' && t.value === ';') return i + 1;
      if (i > startIdx && t.nlBefore) {
        const prev = tokens[i - 1];
        const prevCanEnd =
          prev.type === 'ident' || prev.type === 'num' || prev.type === 'str' ||
          prev.type === 'tpl' || prev.type === 'tpl_tail' || prev.type === 'regex' ||
          (prev.type === 'punct' && (prev.value === ')' || prev.value === ']' || prev.value === '}' || prev.value === '++' || prev.value === '--'));
        const prevIsNoEndKw =
          prev.type === 'ident' && (prev.value === 'const' || prev.value === 'let' || prev.value === 'var' || prev.value === 'typeof' || prev.value === 'void' || prev.value === 'delete' || prev.value === 'new' || prev.value === 'in' || prev.value === 'of' || prev.value === 'instanceof' || prev.value === 'else' || prev.value === 'await');
        const currCont =
          t.type === 'punct' && (
            t.value === '.' || t.value === '?.' || t.value === '?' || t.value === ':' ||
            t.value === '&&' || t.value === '||' || t.value === '??' || t.value === ',' ||
            t.value === '+' || t.value === '-' || t.value === '*' || t.value === '/' ||
            t.value === '===' || t.value === '!==' || t.value === '==' || t.value === '!='
          );
        if (prevCanEnd && !prevIsNoEndKw && !currCont) return i;
      }
    }
    if (t.type === 'punct') {
      if (t.value === '(') p++;
      else if (t.value === ')') p = Math.max(0, p - 1);
      else if (t.value === '[') b++;
      else if (t.value === ']') b = Math.max(0, b - 1);
      else if (t.value === '{') c++;
      else if (t.value === '}') c = Math.max(0, c - 1);
    }
    i++;
  }
  return i;
}

// Find end of an arrow expression body `x => <AssignmentExpression>`
function findArrowExprEnd(tokens, startIdx, limit) {
  let p = 0, b = 0, c = 0;
  let i = startIdx;
  let ternaryDepth = 0;
  while (i < limit) {
    const t = tokens[i];
    if (p === 0 && b === 0 && c === 0) {
      if (t.type === 'punct') {
        if (t.value === '?' ) ternaryDepth++;
        else if (t.value === ':') {
          if (ternaryDepth > 0) ternaryDepth--;
          else return i;
        } else if (t.value === ',' || t.value === ';' || t.value === ')' || t.value === ']' || t.value === '}') {
          return i;
        }
      }
      if (i > startIdx && t.nlBefore) {
        const prev = tokens[i - 1];
        const prevCanEnd =
          prev.type === 'ident' || prev.type === 'num' || prev.type === 'str' ||
          prev.type === 'tpl' || prev.type === 'tpl_tail' || prev.type === 'regex' ||
          (prev.type === 'punct' && (prev.value === ')' || prev.value === ']' || prev.value === '}' || prev.value === '++' || prev.value === '--'));
        const currCont =
          t.type === 'punct' && (
            t.value === '.' || t.value === '?.' || t.value === '?' || t.value === ':' ||
            t.value === '&&' || t.value === '||' || t.value === '??' ||
            t.value === '+' || t.value === '-' || t.value === '*' || t.value === '/' ||
            t.value === '===' || t.value === '!==' || t.value === '==' || t.value === '!='
          );
        if (prevCanEnd && !currCont) return i;
      }
    }
    if (t.type === 'punct') {
      if (t.value === '(') p++;
      else if (t.value === ')') p = Math.max(0, p - 1);
      else if (t.value === '[') b++;
      else if (t.value === ']') b = Math.max(0, b - 1);
      else if (t.value === '{') c++;
      else if (t.value === '}') c = Math.max(0, c - 1);
    }
    i++;
  }
  return i;
}

// Parse class body `{ field = expr; method(a) { ... } }`
function scanClassBody(tokens, openBrace, closeBrace, scope, ctx) {
  let i = openBrace + 1;
  while (i < closeBrace) {
    const t = tokens[i];
    if (t.type === 'punct' && t.value === ';') { i++; continue; }
    // `static { ... }` static initialization block
    if (t.type === 'ident' && t.value === 'static' && tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '{') {
      const cb = findMatching(tokens, i + 1, '{', '}');
      if (cb !== -1 && cb < closeBrace) {
        const blockScope = createScope(scope, 'block');
        scope.children.push(blockScope);
        scanRange(tokens, i + 2, cb, blockScope, ctx);
        i = cb + 1;
        continue;
      }
    }
    // Skip modifiers: static, async, get, set, *
    while (
      i < closeBrace &&
      ((tokens[i].type === 'ident' &&
        (tokens[i].value === 'static' || tokens[i].value === 'async' || tokens[i].value === 'get' || tokens[i].value === 'set') &&
        tokens[i + 1] &&
        !(tokens[i + 1].type === 'punct' && (tokens[i + 1].value === '(' || tokens[i + 1].value === '=' || tokens[i + 1].value === ';'))) ||
        (tokens[i].type === 'punct' && tokens[i].value === '*'))
    ) {
      i++;
    }
    if (i >= closeBrace) break;

    // Property/method name
    if (tokens[i].type === 'punct' && tokens[i].value === '[') {
      const closeB = findMatching(tokens, i, '[', ']');
      if (closeB !== -1 && closeB < closeBrace) {
        scanRange(tokens, i + 1, closeB, scope, ctx);
        i = closeB + 1;
      } else {
        i++;
      }
    } else if (tokens[i].type === 'punct' && tokens[i].value === '#' && tokens[i + 1]?.type === 'ident') {
      ctx.propKeyIndices.add(i + 1);
      i += 2;
    } else if (tokens[i].type === 'ident' || tokens[i].type === 'str' || tokens[i].type === 'num') {
      ctx.propKeyIndices.add(i);
      i++;
    } else {
      i++;
      continue;
    }

    if (i >= closeBrace) break;
    // Method: `(params) { body }`
    if (tokens[i].type === 'punct' && tokens[i].value === '(') {
      const closeP = findMatching(tokens, i, '(', ')');
      if (closeP !== -1 && closeP < closeBrace && tokens[closeP + 1]?.type === 'punct' && tokens[closeP + 1].value === '{') {
        const bodyClose = findMatching(tokens, closeP + 1, '{', '}');
        if (bodyClose !== -1 && bodyClose < closeBrace) {
          const fnScope = createScope(scope, 'fn');
          scope.children.push(fnScope);
          parseParamList(tokens, i + 1, closeP, fnScope, ctx);
          scanRange(tokens, closeP + 2, bodyClose, fnScope, ctx);
          i = bodyClose + 1;
          continue;
        }
      }
    }
    // Class field initializer: `= expr` (ends at `;` or newline!)
    if (tokens[i].type === 'punct' && tokens[i].value === '=') {
      const endField = findSingleStmtEnd(tokens, i + 1, closeBrace);
      scanRange(tokens, i + 1, endField, scope, ctx);
      i = endField;
      continue;
    }
    if (tokens[i]?.type === 'punct' && tokens[i].value === ';') i++;
  }
}

function parseParamList(tokens, startIdx, endIdx, fnScope, ctx) {
  let i = startIdx;
  while (i < endIdx) {
    if (tokens[i].type === 'punct' && tokens[i].value === ',') { i++; continue; }
    const nextI = parseBindingPattern(tokens, i, fnScope, false, { isParam: true }, ctx);
    if (nextI === i) i++;
    else i = nextI;
    if (tokens[i]?.type === 'punct' && tokens[i].value === ',') i++;
  }
}

// Parse object literal `{ k: v, short, method(a){}, *gen(){}, [comp]: v, ...spread }`
function scanObjectLiteral(tokens, openBrace, closeBrace, scope, ctx) {
  let i = openBrace + 1;
  while (i < closeBrace) {
    const t = tokens[i];
    if (t.type === 'punct' && t.value === ',') { i++; continue; }

    // Spread `...expr`
    if (t.type === 'punct' && t.value === '...') {
      i = parseExprUntil(tokens, i + 1, scope, ctx, new Set([',', '}']));
      continue;
    }

    // Method prefixes: `async`, `get`, `set`, `*`
    let hasMethodPrefix = false;
    if (
      (t.type === 'punct' && t.value === '*') ||
      (t.type === 'ident' &&
        (t.value === 'async' || t.value === 'get' || t.value === 'set') &&
        tokens[i + 1] &&
        !(tokens[i + 1].type === 'punct' && (tokens[i + 1].value === ':' || tokens[i + 1].value === ',' || tokens[i + 1].value === '}' || tokens[i + 1].value === '(')))
    ) {
      hasMethodPrefix = true;
      i++;
      if (tokens[i]?.type === 'punct' && tokens[i].value === '*') i++;
    }

    if (i >= closeBrace) break;

    // Computed key `[expr]`
    if (tokens[i].type === 'punct' && tokens[i].value === '[') {
      const closeB = findMatching(tokens, i, '[', ']');
      if (closeB !== -1 && closeB < closeBrace) {
        scanRange(tokens, i + 1, closeB, scope, ctx);
        i = closeB + 1;
      } else {
        i++;
      }
    } else if (tokens[i].type === 'ident' || tokens[i].type === 'str' || tokens[i].type === 'num') {
      const next = tokens[i + 1];
      if (!hasMethodPrefix && tokens[i].type === 'ident' && next && next.type === 'punct' && (next.value === ',' || next.value === '}')) {
        // Shorthand property `{ longName }` or `{ undefined }`
        const name = tokens[i].value;
        ctx.shorthandObjIndices.add(i);
        scope.refs.push({ index: i, name, isShorthandObjKey: true });
        i++;
        continue;
      }
      // Property key or method name -> NEVER mangle or fold!
      ctx.propKeyIndices.add(i);
      i++;
    } else {
      i++;
      continue;
    }

    if (i >= closeBrace) break;
    if (tokens[i].type === 'punct' && tokens[i].value === ':') {
      i = parseExprUntil(tokens, i + 1, scope, ctx, new Set([',', '}']));
    } else if (tokens[i].type === 'punct' && tokens[i].value === '(') {
      const closeP = findMatching(tokens, i, '(', ')');
      if (closeP !== -1 && closeP < closeBrace && tokens[closeP + 1]?.type === 'punct' && tokens[closeP + 1].value === '{') {
        const bodyClose = findMatching(tokens, closeP + 1, '{', '}');
        if (bodyClose !== -1 && bodyClose < closeBrace) {
          const fnScope = createScope(scope, 'fn');
          scope.children.push(fnScope);
          parseParamList(tokens, i + 1, closeP, fnScope, ctx);
          scanRange(tokens, closeP + 2, bodyClose, fnScope, ctx);
          i = bodyClose + 1;
        }
      }
    }
  }
}

// Parse `const` / `let` / `var` declaration list (single or multi-declarator, stopping at ASI / `;` / `in` / `of`)
function scanVarDecl(tokens, startIdx, limit, scope, isVar, ctx) {
  let i = startIdx + 1;
  while (i < limit) {
    const nextI = parseBindingPattern(tokens, i, scope, isVar, { isParam: false }, ctx, false);
    if (nextI === i) break;
    i = nextI;

    // `for (const x of arr)` / `for (let k in obj)`
    if (i < limit && tokens[i].type === 'ident' && (tokens[i].value === 'of' || tokens[i].value === 'in')) {
      return i;
    }

    // `= initializer`
    if (i < limit && tokens[i].type === 'punct' && tokens[i].value === '=') {
      let p = 0, b = 0, c = 0;
      let j = i + 1;
      while (j < limit) {
        const t = tokens[j];
        if (p === 0 && b === 0 && c === 0) {
          if (t.type === 'punct' && (t.value === ',' || t.value === ';')) break;
          if (j > i + 1 && t.nlBefore) {
            const prev = tokens[j - 1];
            const prevCanEnd =
              prev.type === 'ident' || prev.type === 'num' || prev.type === 'str' ||
              prev.type === 'tpl' || prev.type === 'tpl_tail' || prev.type === 'regex' ||
              (prev.type === 'punct' && (prev.value === ')' || prev.value === ']' || prev.value === '}' || prev.value === '++' || prev.value === '--'));
            const currCont =
              t.type === 'punct' && (
                t.value === '.' || t.value === '?.' || t.value === '?' || t.value === ':' ||
                t.value === '&&' || t.value === '||' || t.value === '??' ||
                t.value === '+' || t.value === '-' || t.value === '*' || t.value === '/' ||
                t.value === '===' || t.value === '!==' || t.value === '==' || t.value === '!='
              );
            if (prevCanEnd && !currCont) break;
          }
        }
        if (t.type === 'punct') {
          if (t.value === '(') p++;
          else if (t.value === ')') p = Math.max(0, p - 1);
          else if (t.value === '[') b++;
          else if (t.value === ']') b = Math.max(0, b - 1);
          else if (t.value === '{') c++;
          else if (t.value === '}') c = Math.max(0, c - 1);
        }
        j++;
      }
      scanRange(tokens, i + 1, j, scope, ctx);
      i = j;
    }

    if (i < limit && tokens[i].type === 'punct' && tokens[i].value === ',') {
      i++;
      continue;
    }
    break;
  }
  return i;
}

function scanRange(tokens, start, end, scope, ctx) {
  let i = start;
  while (i < end) {
    const t = tokens[i];

    // Skip member property names (`obj.foo`, `obj?.bar`)
    if (t.type === 'ident' && isMemberKey(tokens, i)) {
      ctx.propKeyIndices.add(i);
      i++;
      continue;
    }

    // Track eval/with to disable mangling in unsafe scopes
    if (t.type === 'ident' && (t.value === 'eval' || t.value === 'with')) {
      scope.hasEvalOrWith = true;
      i++;
      continue;
    }

    // `for` / `for await` loop scope (handles both braced and braceless loops!)
    if (t.type === 'ident' && t.value === 'for') {
      let p = i + 1;
      if (tokens[p]?.type === 'ident' && tokens[p].value === 'await') p++;
      if (tokens[p]?.type === 'punct' && tokens[p].value === '(') {
        const closeP = findMatching(tokens, p, '(', ')');
        if (closeP !== -1 && closeP < end) {
          const loopScope = createScope(scope, 'block');
          scope.children.push(loopScope);
          scanRange(tokens, p + 1, closeP, loopScope, ctx);
          const bodyStart = closeP + 1;
          if (bodyStart < end && tokens[bodyStart].type === 'punct' && tokens[bodyStart].value === '{') {
            const closeB = findMatching(tokens, bodyStart, '{', '}');
            if (closeB !== -1 && closeB < end) {
              ctx.stmtCloseBraces.add(closeB);
              scanRange(tokens, bodyStart + 1, closeB, loopScope, ctx);
              i = closeB + 1;
              continue;
            }
          } else {
            const stmtEnd = findSingleStmtEnd(tokens, bodyStart, end);
            scanRange(tokens, bodyStart, stmtEnd, loopScope, ctx);
            i = stmtEnd;
            continue;
          }
        }
      }
      i++;
      continue;
    }

    // `if` / `while` / `with` / `switch` statement blocks (mark closing braces as statement blocks!)
    if (t.type === 'ident' && (t.value === 'if' || t.value === 'while' || t.value === 'switch')) {
      if (tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '(') {
        const closeP = findMatching(tokens, i + 1, '(', ')');
        if (closeP !== -1 && closeP < end) {
          scanRange(tokens, i + 2, closeP, scope, ctx);
          const nextIdx = closeP + 1;
          if (nextIdx < end && tokens[nextIdx].type === 'punct' && tokens[nextIdx].value === '{') {
            const closeB = findMatching(tokens, nextIdx, '{', '}');
            if (closeB !== -1 && closeB < end) {
              ctx.stmtCloseBraces.add(closeB);
              const blockScope = createScope(scope, 'block');
              scope.children.push(blockScope);
              scanRange(tokens, nextIdx + 1, closeB, blockScope, ctx);
              i = closeB + 1;
              continue;
            }
          }
          i = nextIdx;
          continue;
        }
      }
      i++;
      continue;
    }

    // `else` / `try` / `finally` / `do` block
    if (t.type === 'ident' && (t.value === 'else' || t.value === 'try' || t.value === 'finally' || t.value === 'do')) {
      if (tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '{') {
        const closeB = findMatching(tokens, i + 1, '{', '}');
        if (closeB !== -1 && closeB < end) {
          if (t.value !== 'do') ctx.stmtCloseBraces.add(closeB);
          const blockScope = createScope(scope, 'block');
          scope.children.push(blockScope);
          scanRange(tokens, i + 2, closeB, blockScope, ctx);
          i = closeB + 1;
          continue;
        }
      }
      i++;
      continue;
    }

    // `catch (err) { ... }` or `catch { ... }` (note: `.catch(...)` already skipped above via isMemberKey!)
    if (t.type === 'ident' && t.value === 'catch') {
      let nextIdx = i + 1;
      const catchScope = createScope(scope, 'block');
      scope.children.push(catchScope);
      if (tokens[nextIdx]?.type === 'punct' && tokens[nextIdx].value === '(') {
        const closeP = findMatching(tokens, nextIdx, '(', ')');
        if (closeP !== -1 && closeP < end) {
          parseParamList(tokens, nextIdx + 1, closeP, catchScope, ctx);
          nextIdx = closeP + 1;
        }
      }
      if (tokens[nextIdx]?.type === 'punct' && tokens[nextIdx].value === '{') {
        const closeB = findMatching(tokens, nextIdx, '{', '}');
        if (closeB !== -1 && closeB < end) {
          ctx.stmtCloseBraces.add(closeB);
          scanRange(tokens, nextIdx + 1, closeB, catchScope, ctx);
          i = closeB + 1;
          continue;
        }
      }
      i++;
      continue;
    }

    // `function` declaration or expression (including `async function`, `function*`)
    if (
      t.type === 'ident' &&
      (t.value === 'function' || (t.value === 'async' && tokens[i + 1]?.type === 'ident' && tokens[i + 1].value === 'function'))
    ) {
      const prev = i > 0 ? tokens[i - 1] : null;
      const isDecl =
        !prev ||
        (prev.type === 'punct' && (prev.value === ';' || prev.value === '{' || prev.value === '}' || prev.value === ':')) ||
        (prev.type === 'ident' && (prev.value === 'export' || prev.value === 'default' || prev.value === 'else')) ||
        (t.nlBefore && prev.type !== 'punct');
      let fnKw = t.value === 'async' ? i + 1 : i;
      let p = fnKw + 1;
      if (tokens[p]?.type === 'punct' && tokens[p].value === '*') p++;
      let fnNameIdx = -1;
      if (tokens[p]?.type === 'ident') {
        fnNameIdx = p;
        p++;
      }
      if (tokens[p]?.type === 'punct' && tokens[p].value === '(') {
        const closeP = findMatching(tokens, p, '(', ')');
        if (closeP !== -1 && closeP < end && tokens[closeP + 1]?.type === 'punct' && tokens[closeP + 1].value === '{') {
          const closeB = findMatching(tokens, closeP + 1, '{', '}');
          if (closeB !== -1 && closeB < end) {
            if (isDecl) ctx.stmtCloseBraces.add(closeB);
            const fnScope = createScope(scope, 'fn');
            scope.children.push(fnScope);
            if (fnNameIdx !== -1) {
              const name = tokens[fnNameIdx].value;
              if (isDecl) {
                declareBinding(scope, name, false);
                scope.refs.push({ index: fnNameIdx, name, isDecl: true });
              } else {
                declareBinding(fnScope, name, false);
                fnScope.refs.push({ index: fnNameIdx, name, isDecl: true });
              }
            }
            parseParamList(tokens, p + 1, closeP, fnScope, ctx);
            scanRange(tokens, closeP + 2, closeB, fnScope, ctx);
            i = closeB + 1;
            continue;
          }
        }
      }
      i++;
      continue;
    }

    // `class Name [extends Expr] { ... }`
    if (t.type === 'ident' && t.value === 'class') {
      const prev = i > 0 ? tokens[i - 1] : null;
      const isDecl =
        !prev ||
        (prev.type === 'punct' && (prev.value === ';' || prev.value === '{' || prev.value === '}')) ||
        (t.nlBefore && prev.type !== 'punct');
      let p = i + 1;
      let clsNameIdx = -1;
      if (tokens[p]?.type === 'ident' && tokens[p].value !== 'extends') {
        clsNameIdx = p;
        p++;
      }
      let bodyOpen = p;
      if (tokens[p]?.type === 'ident' && tokens[p].value === 'extends') {
        // Scan extends expression until `{` at depth 0
        let ep = 0, eb = 0, ec = 0;
        let k = p + 1;
        while (k < end) {
          const tk = tokens[k];
          if (ep === 0 && eb === 0 && ec === 0 && tk.type === 'punct' && tk.value === '{') break;
          if (tk.type === 'punct') {
            if (tk.value === '(') ep++;
            else if (tk.value === ')') ep--;
            else if (tk.value === '[') eb++;
            else if (tk.value === ']') eb--;
            else if (tk.value === '{') ec++;
            else if (tk.value === '}') ec--;
          }
          k++;
        }
        scanRange(tokens, p + 1, k, scope, ctx);
        bodyOpen = k;
      }
      if (bodyOpen < end && tokens[bodyOpen]?.type === 'punct' && tokens[bodyOpen].value === '{') {
        const bodyClose = findMatching(tokens, bodyOpen, '{', '}');
        if (bodyClose !== -1 && bodyClose < end) {
          if (isDecl) ctx.stmtCloseBraces.add(bodyClose);
          const clsScope = createScope(scope, 'block');
          scope.children.push(clsScope);
          if (clsNameIdx !== -1) {
            const name = tokens[clsNameIdx].value;
            if (isDecl) {
              declareBinding(scope, name, false);
              scope.refs.push({ index: clsNameIdx, name, isDecl: true });
            } else {
              declareBinding(clsScope, name, false);
              clsScope.refs.push({ index: clsNameIdx, name, isDecl: true });
            }
          }
          scanClassBody(tokens, bodyOpen, bodyClose, clsScope, ctx);
          i = bodyClose + 1;
          continue;
        }
      }
      i++;
      continue;
    }

    // `const` / `let` / `var` declarations
    if (t.type === 'ident' && (t.value === 'const' || t.value === 'let' || t.value === 'var')) {
      const nextI = scanVarDecl(tokens, i, end, scope, t.value === 'var', ctx);
      i = nextI;
      continue;
    }

    // Arrow function with paren params: `(a, b) => ...` or `async (a, b) => ...`
    if (
      (t.type === 'punct' && t.value === '(') ||
      (t.type === 'ident' && t.value === 'async' && tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '(')
    ) {
      const openP = t.type === 'ident' ? i + 1 : i;
      const closeP = isArrowParen(tokens, openP);
      if (closeP !== -1 && closeP < end) {
        const fnScope = createScope(scope, 'fn');
        scope.children.push(fnScope);
        parseParamList(tokens, openP + 1, closeP, fnScope, ctx);
        const bodyStart = closeP + 2; // after `=>`
        if (bodyStart < end && tokens[bodyStart].type === 'punct' && tokens[bodyStart].value === '{') {
          const closeB = findMatching(tokens, bodyStart, '{', '}');
          if (closeB !== -1 && closeB < end) {
            scanRange(tokens, bodyStart + 1, closeB, fnScope, ctx);
            i = closeB + 1;
            continue;
          }
        } else {
          const exprEnd = findArrowExprEnd(tokens, bodyStart, end);
          scanRange(tokens, bodyStart, exprEnd, fnScope, ctx);
          i = exprEnd;
          continue;
        }
      }
    }

    // Arrow function with single unparenthesized param: `x => ...` or `async x => ...`
    if (
      (t.type === 'ident' && !KEYWORDS.has(t.value) && tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '=>') ||
      (t.type === 'ident' && t.value === 'async' && tokens[i + 1]?.type === 'ident' && !KEYWORDS.has(tokens[i + 1].value) && tokens[i + 2]?.type === 'punct' && tokens[i + 2].value === '=>')
    ) {
      const paramIdx = t.value === 'async' ? i + 1 : i;
      const arrowIdx = paramIdx + 1;
      const fnScope = createScope(scope, 'fn');
      scope.children.push(fnScope);
      const paramName = tokens[paramIdx].value;
      declareBinding(fnScope, paramName, false, { isParam: true, noMangle: paramName === 'undefined' || paramName.length === 1 });
      fnScope.refs.push({ index: paramIdx, name: paramName, isDecl: true });
      const bodyStart = arrowIdx + 1;
      if (bodyStart < end && tokens[bodyStart].type === 'punct' && tokens[bodyStart].value === '{') {
        const closeB = findMatching(tokens, bodyStart, '{', '}');
        if (closeB !== -1 && closeB < end) {
          scanRange(tokens, bodyStart + 1, closeB, fnScope, ctx);
          i = closeB + 1;
          continue;
        }
      } else {
        const exprEnd = findArrowExprEnd(tokens, bodyStart, end);
        scanRange(tokens, bodyStart, exprEnd, fnScope, ctx);
        i = exprEnd;
        continue;
      }
    }

    // `{ ... }` either object literal or standalone block scope
    if (t.type === 'punct' && t.value === '{') {
      const closeB = findMatching(tokens, i, '{', '}');
      if (closeB !== -1 && closeB < end) {
        if (isObjectLiteralBrace(tokens, i, ctx.braceMeta)) {
          ctx.braceMeta.push({ kind: 'obj' });
          scanObjectLiteral(tokens, i, closeB, scope, ctx);
          ctx.braceMeta.pop();
        } else {
          ctx.stmtCloseBraces.add(closeB);
          ctx.braceMeta.push({ kind: 'block' });
          const blockScope = createScope(scope, 'block');
          scope.children.push(blockScope);
          scanRange(tokens, i + 1, closeB, blockScope, ctx);
          ctx.braceMeta.pop();
        }
        i = closeB + 1;
        continue;
      }
    }

    // Labeled statement `lbl: ...` or `break lbl` / `continue lbl` -> never mangle label name
    if (t.type === 'ident') {
      const prev = i > 0 ? tokens[i - 1] : null;
      const next = i + 1 < end ? tokens[i + 1] : null;
      if (prev && prev.type === 'ident' && (prev.value === 'break' || prev.value === 'continue') && !t.nlBefore) {
        ctx.labelIndices.add(i);
        i++;
        continue;
      }
      if (next && next.type === 'punct' && next.value === ':') {
        const atStmt = !prev || t.nlBefore || (prev.type === 'punct' && (prev.value === ';' || prev.value === '{' || prev.value === '}'));
        if (atStmt) {
          ctx.labelIndices.add(i);
          i += 2;
          continue;
        }
      }
      // Regular identifier reference
      if (!KEYWORDS.has(t.value)) {
        scope.refs.push({ index: i, name: t.value });
      }
    }

    i++;
  }
}

function resolveBinding(scope, name) {
  let s = scope;
  while (s) {
    if (s.bindings.has(name)) return { scope: s, info: s.bindings.get(name) };
    s = s.parent;
  }
  return null;
}

// Compute freeRefs bottom-up and propagate eval/with flags
function finalizeScopes(scope) {
  for (const child of scope.children) {
    finalizeScopes(child);
    if (child.hasEvalOrWith) scope.hasEvalOrWith = true;
  }
  for (const ref of scope.refs) {
    if (scope.bindings.has(ref.name)) {
      scope.bindings.get(ref.name).count += 1;
    } else {
      scope.freeRefs.add(ref.name);
    }
  }
  for (const child of scope.children) {
    for (const name of child.freeRefs) {
      if (scope.bindings.has(name)) {
        scope.bindings.get(name).count += 1;
      } else {
        scope.freeRefs.add(name);
      }
    }
  }
}

// Assign short mangled names top-down, reusing 1-char names across sibling scopes
// while never colliding with:
// - any ancestor's mangled/unmangled names that are captured in this scope or descendants
// - any free/global identifier referenced in this scope or descendants
// - any unmangled binding (e.g. 1-char param `a`) in this scope or descendants!
function collectDescendantForbidden(scope, out) {
  for (const name of scope.freeRefs) out.add(name);
  for (const [name, info] of scope.bindings) {
    if (info.noMangle) out.add(name);
  }
  for (const child of scope.children) collectDescendantForbidden(child, out);
}

function assignMangledNames(scope, ancestorReserved) {
  if (scope.hasEvalOrWith) return;

  // Determine which names are forbidden for bindings declared in THIS scope
  const forbidden = new Set(ancestorReserved);
  collectDescendantForbidden(scope, forbidden);

  // Sort bindings by usage frequency (most frequent get 1-char names first)
  const list = [...scope.bindings.values()].sort((a, b) => b.count - a.count);
  let nextIdx = 0;

  for (const info of list) {
    if (info.noMangle) {
      info.mangled = info.name;
      forbidden.add(info.name);
      continue;
    }
    let cand;
    while (true) {
      cand = mangleNameForIndex(nextIdx++);
      if (!KEYWORDS.has(cand) && !RESERVED_SHORT.has(cand) && !forbidden.has(cand)) break;
    }
    info.mangled = cand;
    forbidden.add(cand);
  }

  for (const child of scope.children) {
    // Only ancestor bindings that `child` (or its descendants) actually reference as freeRefs
    // need to remain reserved inside `child`! Sibling scopes can freely reuse 1-char names!
    const childReserved = new Set();
    for (const freeName of child.freeRefs) {
      const res = resolveBinding(scope, freeName);
      if (res && res.info.mangled) {
        childReserved.add(res.info.mangled);
      } else {
        childReserved.add(freeName);
      }
    }
    assignMangledNames(child, childReserved);
  }
}

function applyScopeMangling(tokens, rootScope, ctx) {
  const replacements = new Map(); // tokenIndex -> { text, prefix? }

  function walk(scope) {
    for (const ref of scope.refs) {
      const res = resolveBinding(scope, ref.name);
      if (!res || !res.info.mangled) continue;
      if (res.info.mangled === ref.name) continue;
      if (ref.isShorthandObjKey || ref.isShorthandDestruct) {
        replacements.set(ref.index, `${ref.name}:${res.info.mangled}`);
      } else {
        replacements.set(ref.index, res.info.mangled);
      }
    }
    for (const child of scope.children) walk(child);
  }
  walk(rootScope);

  // Apply replacements & record which `undefined` occurrences are shadowed by a local binding
  const shadowedUndefined = new Set();
  function markShadowed(scope) {
    for (const ref of scope.refs) {
      if (ref.name === 'undefined' && resolveBinding(scope, 'undefined')) {
        shadowedUndefined.add(ref.index);
      }
    }
    for (const child of scope.children) markShadowed(child);
  }
  markShadowed(rootScope);

  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (replacements.has(i)) {
      const rep = replacements.get(i);
      const colonIdx = rep.indexOf(':');
      if (colonIdx !== -1) {
        out.push({ type: 'ident', value: rep.slice(0, colonIdx), nlBefore: t.nlBefore, line: t.line });
        out.push({ type: 'punct', value: ':', nlBefore: false, line: t.line });
        out.push({ type: 'ident', value: rep.slice(colonIdx + 1), nlBefore: false, line: t.line });
      } else {
        out.push({ ...t, value: rep });
      }
      continue;
    }

    // Fold standalone `true` -> `!0`, `false` -> `!1`, `undefined` -> `void 0`
    if (
      t.type === 'ident' &&
      (t.value === 'true' || t.value === 'false' || t.value === 'undefined') &&
      !ctx.propKeyIndices.has(i) &&
      !ctx.shorthandObjIndices.has(i) &&
      !ctx.labelIndices.has(i) &&
      !isMemberKey(tokens, i)
    ) {
      const next = i + 1 < tokens.length ? tokens[i + 1] : null;
      const isFollowedByMember = next && next.type === 'punct' && (next.value === '.' || next.value === '?.' || next.value === '[');
      const isFollowedByColon = next && next.type === 'punct' && next.value === ':';
      const isMethodOrField = next && next.type === 'punct' && (next.value === '(' || next.value === '=');

      if (t.value === 'true' || t.value === 'false') {
        // Ternary `cond ? true : false` -> `:` after `true` is ternary separator (NOT object key, since object keys are in propKeyIndices!)
        if (!isFollowedByMember && !isMethodOrField) {
          out.push({ type: 'punct', value: '!', nlBefore: t.nlBefore, line: t.line });
          out.push({ type: 'num', value: t.value === 'true' ? '0' : '1', nlBefore: false, line: t.line });
          continue;
        }
      } else if (t.value === 'undefined') {
        if (!shadowedUndefined.has(i) && !isFollowedByMember && !isMethodOrField && !(isFollowedByColon && ctx.propKeyIndices.has(i))) {
          // Verify previous token isn't `typeof`? Actually `typeof void 0 === 'undefined'` is valid & true!
          out.push({ type: 'ident', value: 'void', nlBefore: t.nlBefore, line: t.line });
          out.push({ type: 'num', value: '0', nlBefore: false, line: t.line });
          continue;
        }
      }
    }

    // Preserve stmtCloseBrace marker on token object
    if (ctx.stmtCloseBraces.has(i)) {
      out.push({ ...t, _stmtClose: true });
    } else {
      out.push(t);
    }
  }
  return out;
}

// Merge adjacent `;`-separated `const ...;const ...` and `let ...;let ...` statements
function mergeAdjacentDecls(tokens) {
  const out = [];
  let i = 0;
  let localParen = 0;
  const parenStack = [];

  while (i < tokens.length) {
    const t = tokens[i];
    if (t.type === 'punct') {
      if (t.value === '(') localParen++;
      else if (t.value === ')') localParen = Math.max(0, localParen - 1);
      else if (t.value === '{') { parenStack.push(localParen); localParen = 0; }
      else if (t.value === '}') { localParen = parenStack.length > 0 ? parenStack.pop() : 0; }
    }

    // Only merge at statement boundaries outside parens in the current block (never inside `for (let a=0; ...)`)
    const prev = out.length > 0 ? out[out.length - 1] : null;
    const atStmt = !prev || t.nlBefore || (prev.type === 'punct' && (prev.value === ';' || prev.value === '{' || prev.value === '}'));
    if (localParen === 0 && atStmt && t.type === 'ident' && (t.value === 'const' || t.value === 'let')) {
      const kw = t.value;
      const endIdx = findDeclEnd(tokens, i);
      for (let k = i; k < endIdx; k++) out.push(tokens[k]);
      i = endIdx;

      while (
        out.length > 0 &&
        out[out.length - 1].type === 'punct' &&
        out[out.length - 1].value === ';' &&
        i < tokens.length &&
        tokens[i].type === 'ident' &&
        tokens[i].value === kw
      ) {
        const nextEnd = findDeclEnd(tokens, i);
        out[out.length - 1] = { type: 'punct', value: ',', nlBefore: false, line: tokens[i].line };
        for (let k = i + 1; k < nextEnd; k++) out.push(tokens[k]);
        i = nextEnd;
      }
      continue;
    }

    out.push(t);
    i++;
  }
  return out;
}

function findDeclEnd(tokens, startIdx) {
  let p = 0, b = 0, c = 0;
  let i = startIdx + 1;
  while (i < tokens.length) {
    const t = tokens[i];
    if (p === 0 && b === 0 && c === 0) {
      if (t.type === 'punct' && t.value === ';') return i + 1;
      if (t.type === 'punct' && t.value === '}') return i;
      if (i > startIdx + 1 && t.nlBefore) {
        const prev = tokens[i - 1];
        const prevCanEnd =
          prev.type === 'ident' || prev.type === 'num' || prev.type === 'str' ||
          prev.type === 'tpl' || prev.type === 'tpl_tail' || prev.type === 'regex' ||
          (prev.type === 'punct' && (prev.value === ')' || prev.value === ']' || prev.value === '}' || prev.value === '++' || prev.value === '--'));
        const prevIsDeclKw = prev.type === 'ident' && (prev.value === 'const' || prev.value === 'let' || prev.value === 'void' || prev.value === 'typeof' || prev.value === 'new');
        const currCont =
          t.type === 'punct' && (
            t.value === '.' || t.value === '?.' || t.value === '?' || t.value === ':' ||
            t.value === '&&' || t.value === '||' || t.value === '??' || t.value === ',' ||
            t.value === '+' || t.value === '-' || t.value === '*' || t.value === '/' ||
            t.value === '===' || t.value === '!==' || t.value === '==' || t.value === '!='
          );
        if (prevCanEnd && !prevIsDeclKw && !currCont) return i;
      }
    }
    if (t.type === 'punct') {
      if (t.value === '(') p++;
      else if (t.value === ')') p = Math.max(0, p - 1);
      else if (t.value === '[') b++;
      else if (t.value === ']') b = Math.max(0, b - 1);
      else if (t.value === '{') c++;
      else if (t.value === '}') c = Math.max(0, c - 1);
    }
    i++;
  }
  return i;
}

// Determine whether a newline before `curr` (following `prev`) MUST be preserved for ASI / restricted productions
function mustKeepNewline(prev, curr) {
  if (!prev || !curr.nlBefore) return false;
  // After explicit `;`, `,`, `{`, `(`, `[`, operators -> no ASI newline needed
  if (prev.type === 'punct') {
    if (prev.value === ';') return false;
    if (prev.value === '{' || prev.value === '(' || prev.value === '[' || prev.value === ',') return false;
    if (prev.value === '}') {
      // Statement block closing brace (`if(){}`, `for(){}`, `function f(){}`, `try{}catch{}finally{}`) needs NO newline!
      if (prev._stmtClose) return false;
      // Before `)` `]` `}` `;` `,` `.` `?.` -> no newline needed
      if (curr.type === 'punct' && (curr.value === ')' || curr.value === ']' || curr.value === '}' || curr.value === ';' || curr.value === ',' || curr.value === '.' || curr.value === '?.')) {
        return false;
      }
      // Expression closing brace (`const o = { a: 1 }\nconst b = 2`, `const fn = function(){}\nconst ...`) MUST keep newline!
      return true;
    }
    if (prev.value === '++' || prev.value === '--') return true;
    if (prev.value === ')' || prev.value === ']') {
      // `return (x)\nfoo()` or `a[0]\nbar()`
      if (curr.type === 'punct' && (curr.value === ';' || curr.value === ',' || curr.value === ')' || curr.value === ']' || curr.value === '}' || curr.value === '.' || curr.value === '?.' || curr.value === '{' || curr.value === '?' || curr.value === ':' || curr.value === '&&' || curr.value === '||' || curr.value === '??')) {
        return false;
      }
      return true;
    }
    // Most binary/unary operators don't terminate a statement
    return false;
  }

  // Restricted productions: `return\n.5`, `throw\nx`, `break\nlbl`, `continue\nlbl`, `yield\nx`
  if (prev.type === 'ident' && RESTRICTED_PREV.has(prev.value)) {
    return true;
  }

  // Any value token (`ident`, `num`, `str`, `tpl`, `tpl_tail`, `regex`) followed by a new statement without `;`
  if (curr.type === 'punct' && (curr.value === ';' || curr.value === ',' || curr.value === ')' || curr.value === ']' || curr.value === '}' || curr.value === ':' || curr.value === '?')) {
    return false;
  }
  if (curr.type === 'punct' && (curr.value === '++' || curr.value === '--')) {
    return true; // restricted production: `a\n++b`
  }
  if (curr.type === 'punct' && (curr.value === '.' || curr.value === '?.' || curr.value === '&&' || curr.value === '||' || curr.value === '??' || curr.value === '===' || curr.value === '!==' || curr.value === '==' || curr.value === '!=' || curr.value === '<' || curr.value === '>' || curr.value === '<=' || curr.value === '>=' || curr.value === '*' || curr.value === '%' || curr.value === '**')) {
    return false;
  }
  // Safe conservative ASI preservation for ident/num/str/tpl/regex at line break
  if (
    prev.type === 'ident' &&
    (prev.value === 'const' || prev.value === 'let' || prev.value === 'var' || prev.value === 'typeof' || prev.value === 'void' || prev.value === 'delete' || prev.value === 'new' || prev.value === 'case' || prev.value === 'else' || prev.value === 'in' || prev.value === 'of' || prev.value === 'instanceof' || prev.value === 'async' || prev.value === 'await' || prev.value === 'function' || prev.value === 'class' || prev.value === 'extends' || prev.value === 'import' || prev.value === 'export')
  ) {
    return false;
  }
  return true;
}

function needsSpaceBetween(prev, curr) {
  if (!prev) return false;
  // Identifier / number adjacency
  if (isIdentOrNum(prev) && isIdentOrNum(curr)) return true;
  // Integer literal followed by `.` (e.g. `1 .toString()` must NOT become `1.toString()`)
  if (prev.type === 'num' && !prev.value.includes('.') && !/[eExXbBoOn]/.test(prev.value) && curr.type === 'punct' && curr.value === '.') {
    return true;
  }
  // `+` / `++` or `-` / `--` adjacency
  if (prev.type === 'punct' && curr.type === 'punct') {
    if ((prev.value === '+' || prev.value === '++') && (curr.value === '+' || curr.value === '++')) return true;
    if ((prev.value === '-' || prev.value === '--') && (curr.value === '-' || curr.value === '--')) return true;
    if (prev.value === '/' && (curr.value === '/' || curr.value === '*')) return true;
    if (prev.value === '!' && curr.value === '=') return true;
    if (prev.value === '<' && curr.value === '!') return true;
  }
  // Keyword/ident followed by regex literal (e.g. `return /foo/`)
  if (prev.type === 'ident' && curr.type === 'regex') return true;
  // Division followed by regex or vice versa
  if (prev.type === 'punct' && prev.value === '/' && curr.type === 'regex') return true;
  return false;
}

function emitTokens(tokens) {
  let out = '';
  let prev = null;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    // Drop redundant `;` directly before `}` (except empty loop body `while (c);` which is NOT followed by `}`? Wait: `if (true) { while (--count > 0); }` HAS `;` before `}` and NEEDS that `;`!)
    if (t.type === 'punct' && t.value === ';' && tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '}') {
      const prevIsCtrlClose = prev && prev.type === 'punct' && prev.value === ')' && prev._isCtrlParenClose;
      const prevIsEmptyBody = prev && prev.type === 'ident' && (prev.value === 'else' || prev.value === 'do');
      if (!prevIsCtrlClose && !prevIsEmptyBody) {
        continue;
      }
    }
    if (prev) {
      if (mustKeepNewline(prev, t)) {
        out += '\n';
      } else if (needsSpaceBetween(prev, t)) {
        out += ' ';
      }
    }
    out += t.value;
    prev = t;
  }
  return out;
}

export function minifyJs(source) {
  if (!source) return '';
  let tokens = tokenizeJs(source);
  if (tokens.length === 0) return '';

  // 1. Fixed-point dead top-level IIFE function & pure-const stripping
  tokens = stripDeadIifeDecls(tokens);

  // 2. Scope analysis & mangling + boolean/undefined constant folding
  const globalScope = createScope(null, 'global');
  const ctx = {
    propKeyIndices: new Set(),
    shorthandObjIndices: new Set(),
    labelIndices: new Set(),
    stmtCloseBraces: new Set(),
    braceMeta: [],
  };
  scanRange(tokens, 0, tokens.length, globalScope, ctx);
  finalizeScopes(globalScope);
  assignMangledNames(globalScope, new Set());
  tokens = applyScopeMangling(tokens, globalScope, ctx);

  // 3. Merge adjacent const/let declarations
  tokens = mergeAdjacentDecls(tokens);

  // 4. Emit compact JS preserving ASI & syntax safety
  return emitTokens(tokens);
}
