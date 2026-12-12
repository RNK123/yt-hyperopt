/**
 * Zero-dependency scope-aware JavaScript minifier for yt-hyperopt bundles.
 * Features:
 *  - Fixed-point dead top-level IIFE function & pure const stripping (ASI-safe)
 *  - Adjacent semicolon-terminated const/let merging
 *  - Lexical scope-aware identifier mangling with sibling 1-char reuse & var hoisting
 *  - Safe constant folding (undefined -> void 0, true -> !0, false -> !1)
 *  - Statement-block newline elision with ASI and numeric-dot preservation
 */
import { tokenizeJs } from './js-tokenizer.mjs';

const KEYWORDS = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false',
  'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'let',
  'new', 'null', 'return', 'static', 'super', 'switch', 'this', 'throw',
  'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
  'arguments', 'eval', 'undefined', 'NaN', 'Infinity', 'as', 'of', 'from',
  'get', 'set', 'async',
]);

const RESERVED_SHORT = new Set([
  'do', 'if', 'in', 'of', 'as', 'for', 'let', 'new', 'try', 'var', 'get', 'set',
]);

const ALPHABET_START = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_$';
const ALPHABET_PART = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$';

function* shortNameGenerator(forbidden) {
  for (let i = 0; i < ALPHABET_START.length; i += 1) {
    const c = ALPHABET_START[i];
    if (!forbidden.has(c)) yield c;
  }
  for (let i = 0; i < ALPHABET_START.length; i += 1) {
    for (let j = 0; j < ALPHABET_PART.length; j += 1) {
      const name = ALPHABET_START[i] + ALPHABET_PART[j];
      if (!RESERVED_SHORT.has(name) && !forbidden.has(name)) yield name;
    }
  }
  for (let n = 0; ; n += 1) {
    const name = `_$${n.toString(36)}`;
    if (!forbidden.has(name)) yield name;
  }
}

function findMatching(tokens, startIdx, openVal, closeVal) {
  let depth = 0;
  for (let i = startIdx; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === 'punct') {
      if (t.value === openVal) depth += 1;
      else if (t.value === closeVal) {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

const VALUE_END_KEYWORDS = new Set(['this', 'true', 'false', 'null', 'super']);
const EXPR_PREFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'of', 'instanceof', 'typeof', 'void',
  'delete', 'new', 'yield', 'await', 'else', 'do', 'export', 'default', 'extends',
]);
const BINARY_OR_OPEN_PUNCT = new Set([
  '(', '[', ',', '=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=',
  '&=', '|=', '^=', '&&=', '||=', '??=', '&&', '||', '??', '?', ':', '=>',
  '!', '~', '+', '-', '*', '/', '%', '**', '&', '|', '^', '<', '>', '<=', '>=',
  '==', '!=', '===', '!==', '<<', '>>', '>>>', '...',
]);

/**
 * Determines whether a `{` token at index `idx` starts an object literal (expression)
 * rather than a statement / function / class / switch block.
 */
function classifyBraces(tokens) {
  // Returns Map<openIdx, { kind: 'stmt' | 'fn' | 'fnExpr' | 'class' | 'switch' | 'obj' | 'destruct', closeIdx }>
  const braceInfo = new Map();
  const stack = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type !== 'punct') continue;

    if (t.value === '{') {
      const prev = i > 0 ? tokens[i - 1] : null;
      let kind = 'stmt';

      // Check parent context
      const parent = stack.length > 0 ? stack[stack.length - 1] : null;
      if (prev && prev.type === 'punct' && prev.value === '=>') {
        kind = 'fnExpr';
      } else if (prev && prev.type === 'punct' && prev.value === ')') {
        // Find matching '('
        let depth = 1;
        let pIdx = i - 2;
        while (pIdx >= 0 && depth > 0) {
          if (tokens[pIdx].type === 'punct') {
            if (tokens[pIdx].value === ')') depth += 1;
            else if (tokens[pIdx].value === '(') depth -= 1;
          }
          pIdx -= 1;
        }
        const openParen = pIdx + 1;
        const beforeParen = openParen > 0 ? tokens[openParen - 1] : null;
        if (beforeParen && beforeParen.type === 'ident') {
          if (beforeParen.value === 'switch') {
            kind = 'switch';
          } else if (
            beforeParen.value === 'if' ||
            beforeParen.value === 'while' ||
            beforeParen.value === 'for' ||
            beforeParen.value === 'with' ||
            beforeParen.value === 'catch'
          ) {
            kind = 'stmt';
          } else if (beforeParen.value === 'await' && openParen >= 2 && tokens[openParen - 2]?.value === 'for') {
            kind = 'stmt';
          } else if (beforeParen.value === 'function') {
            kind = isFunctionDecl(tokens, openParen - 1) ? 'fn' : 'fnExpr';
          } else {
            // Named function `function foo() {}` or class/object method `foo() {}`
            const beforeName = openParen >= 2 ? tokens[openParen - 2] : null;
            if (beforeName && beforeName.type === 'ident' && beforeName.value === 'function') {
              kind = isFunctionDecl(tokens, openParen - 2) ? 'fn' : 'fnExpr';
            } else if (
              beforeName &&
              beforeName.type === 'punct' &&
              beforeName.value === '*' &&
              openParen >= 3 &&
              tokens[openParen - 3]?.value === 'function'
            ) {
              kind = isFunctionDecl(tokens, openParen - 3) ? 'fn' : 'fnExpr';
            } else if (parent && (parent.kind === 'class' || parent.kind === 'obj')) {
              kind = 'fnExpr';
            } else {
              kind = 'fn';
            }
          }
        } else if (beforeParen && beforeParen.type === 'punct' && beforeParen.value === '*') {
          // `function*() {}`
          const kw = openParen >= 2 ? tokens[openParen - 2] : null;
          if (kw && kw.type === 'ident' && kw.value === 'function') {
            kind = isFunctionDecl(tokens, openParen - 2) ? 'fn' : 'fnExpr';
          } else {
            kind = 'fnExpr';
          }
        } else {
          // Computed method `[expr]() {}` in class/object
          kind = 'fnExpr';
        }
      } else if (isClassOpenBrace(tokens, i)) {
        kind = 'class';
      } else if (prev && prev.type === 'ident' && (prev.value === 'try' || prev.value === 'finally' || prev.value === 'else' || prev.value === 'do' || prev.value === 'catch')) {
        kind = 'stmt';
      } else if (prev && prev.type === 'ident' && prev.value === 'static' && parent?.kind === 'class') {
        kind = 'stmt';
      } else if (prev && prev.type === 'punct' && prev.value === ':') {
        // Distinguish label `lbl: { ... }` / `case 1: { ... }` / `default: { ... }` from object property `{ a: { ... } }` or ternary `c ? { ... } : { ... }`
        const beforeColon = i >= 2 ? tokens[i - 2] : null;
        if (parent && parent.kind === 'switch') {
          kind = 'stmt';
        } else if (parent && parent.kind === 'obj') {
          kind = 'obj';
        } else if (beforeColon && beforeColon.type === 'ident' && isLabelBeforeColon(tokens, i - 2)) {
          kind = 'stmt';
        } else {
          kind = 'obj';
        }
      } else if (prev && prev.type === 'ident' && (prev.value === 'const' || prev.value === 'let' || prev.value === 'var')) {
        kind = 'destruct';
      } else if (prev && ((prev.type === 'punct' && BINARY_OR_OPEN_PUNCT.has(prev.value)) || (prev.type === 'ident' && EXPR_PREFIX_KEYWORDS.has(prev.value)))) {
        kind = 'obj';
      } else if (parent && (parent.kind === 'obj' || parent.kind === 'destruct')) {
        kind = parent.kind;
      } else {
        kind = 'stmt';
      }

      const info = { kind, openIdx: i, closeIdx: -1 };
      braceInfo.set(i, info);
      stack.push(info);
    } else if (t.value === '}') {
      if (stack.length > 0) {
        const top = stack.pop();
        top.closeIdx = i;
        braceInfo.set(i, top);
      }
    }
  }

  return braceInfo;
}

function isFunctionDecl(tokens, fnKwIdx) {
  let start = fnKwIdx;
  if (start > 0 && tokens[start - 1].type === 'ident' && tokens[start - 1].value === 'async' && !tokens[start].nlBefore) {
    start -= 1;
  }
  if (start === 0) return true;
  const prev = tokens[start - 1];
  if (prev.type === 'punct' && (prev.value === ';' || prev.value === '{' || prev.value === '}')) {
    return true;
  }
  if (prev.type === 'punct' && prev.value === ':') {
    return isLabelBeforeColon(tokens, start - 2);
  }
  if (prev.type === 'ident' && (prev.value === 'export' || prev.value === 'default' || prev.value === 'else')) {
    return true;
  }
  if (tokens[start].nlBefore && prev.type !== 'punct') return true;
  return false;
}

function isClassOpenBrace(tokens, braceIdx) {
  // Scan backward up to expression tokens for `class` keyword at same paren/bracket depth
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let j = braceIdx - 1; j >= 0; j -= 1) {
    const tk = tokens[j];
    if (tk.type === 'punct') {
      if (tk.value === ')') parenDepth += 1;
      else if (tk.value === '(') {
        if (parenDepth === 0) return false;
        parenDepth -= 1;
      } else if (tk.value === ']') bracketDepth += 1;
      else if (tk.value === '[') {
        if (bracketDepth === 0) return false;
        bracketDepth -= 1;
      } else if (parenDepth === 0 && bracketDepth === 0) {
        if (tk.value === ';' || tk.value === '{' || tk.value === '}' || tk.value === '=' || tk.value === ',' || tk.value === ':') {
          return false;
        }
      }
    } else if (parenDepth === 0 && bracketDepth === 0 && tk.type === 'ident') {
      if (tk.value === 'class') {
        const before = j > 0 ? tokens[j - 1] : null;
        if (before && before.type === 'punct' && (before.value === '.' || before.value === '?.')) return false;
        return true;
      }
      if (tk.value === 'function' || tk.value === 'return' || tk.value === 'const' || tk.value === 'let' || tk.value === 'var') {
        return false;
      }
    }
  }
  return false;
}

function isLabelBeforeColon(tokens, identIdx) {
  if (identIdx < 0) return false;
  const t = tokens[identIdx];
  if (t.type !== 'ident' || KEYWORDS.has(t.value)) return false;
  if (identIdx === 0) return true;
  const prev = tokens[identIdx - 1];
  if (prev.type === 'punct' && (prev.value === ';' || prev.value === '{' || prev.value === '}')) return true;
  if (t.nlBefore && prev.type === 'punct' && prev.value === ')') return true;
  if (t.nlBefore && (prev.type === 'ident' || prev.type === 'num' || prev.type === 'str')) return true;
  return false;
}

// --- Pass 1: Fixed-point dead top-level IIFE function & pure const stripping ---

function isPureExpression(tokens, start, end) {
  if (start >= end) return false;
  const PURE_CONSTRUCTORS = new Set(['Set', 'Map', 'RegExp', 'Uint8Array', 'Uint16Array', 'Uint32Array', 'Int32Array', 'Float64Array']);
  let i = start;
  while (i < end) {
    const t = tokens[i];
    if (t.type === 'num' || t.type === 'str' || t.type === 'regex' || t.type === 'tpl') {
      i += 1;
      continue;
    }
    if (t.type === 'ident') {
      if (t.value === 'true' || t.value === 'false' || t.value === 'null' || t.value === 'undefined' || t.value === 'void' || t.value === 'typeof') {
        i += 1;
        continue;
      }
      if (t.value === 'new') {
        const ctor = tokens[i + 1];
        if (!ctor || ctor.type !== 'ident' || !PURE_CONSTRUCTORS.has(ctor.value)) return false;
        const openP = i + 2;
        if (openP >= end || tokens[openP].type !== 'punct' || tokens[openP].value !== '(') return false;
        const closeP = findMatching(tokens, openP, '(', ')');
        if (closeP < 0 || closeP >= end) return false;
        if (closeP > openP + 1 && !isPureExpression(tokens, openP + 1, closeP)) return false;
        i = closeP + 1;
        continue;
      }
      if (t.value === 'function' || (t.value === 'async' && (tokens[i + 1]?.value === 'function' || tokens[i + 1]?.value === '(' || tokens[i + 1]?.type === 'ident'))) {
        // Function or arrow expression value is pure to define
        return true;
      }
      if (t.value === 'Object' && tokens[i + 1]?.value === '.' && tokens[i + 2]?.value === 'freeze' && tokens[i + 3]?.value === '(') {
        const closeP = findMatching(tokens, i + 3, '(', ')');
        if (closeP < 0 || closeP >= end) return false;
        if (!isPureExpression(tokens, i + 4, closeP)) return false;
        i = closeP + 1;
        continue;
      }
      // Arrow function with single param: `x => ...`
      if (tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '=>') {
        return true;
      }
      // Object literal key `key: val`
      if (tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === ':') {
        i += 2;
        continue;
      }
      return false;
    }
    if (t.type === 'punct') {
      if (t.value === '(') {
        const closeP = findMatching(tokens, i, '(', ')');
        if (closeP < 0 || closeP >= end) return false;
        if (tokens[closeP + 1]?.type === 'punct' && tokens[closeP + 1].value === '=>') {
          return true;
        }
        if (!isPureExpression(tokens, i + 1, closeP)) return false;
        i = closeP + 1;
        continue;
      }
      if (t.value === '[') {
        const closeB = findMatching(tokens, i, '[', ']');
        if (closeB < 0 || closeB >= end) return false;
        if (closeB > i + 1 && !isPureExpression(tokens, i + 1, closeB)) return false;
        i = closeB + 1;
        continue;
      }
      if (t.value === '{') {
        const closeC = findMatching(tokens, i, '{', '}');
        if (closeC < 0 || closeC >= end) return false;
        if (closeC > i + 1 && !isPureExpression(tokens, i + 1, closeC)) return false;
        i = closeC + 1;
        continue;
      }
      if (t.value === ',' || t.value === ':' || t.value === '+' || t.value === '-' || t.value === '*' || t.value === '/' || t.value === '%' || t.value === '!' || t.value === '~' || t.value === '|' || t.value === '&' || t.value === '^' || t.value === '<<' || t.value === '>>' || t.value === '>>>') {
        i += 1;
        continue;
      }
      return false;
    }
    return false;
  }
  return true;
}

function findConstStmtEnd(tokens, declStart, bodyEnd) {
  // Scan from `const name = ...` respecting brackets/parens/braces and ASI boundaries
  let depthP = 0;
  let depthB = 0;
  let depthC = 0;
  let i = declStart;
  while (i < bodyEnd) {
    const t = tokens[i];
    if (depthP === 0 && depthB === 0 && depthC === 0) {
      if (t.type === 'punct' && t.value === ';') return i + 1;
      if (i > declStart && t.nlBefore) {
        const prev = tokens[i - 1];
        const prevContinues =
          (prev.type === 'punct' && BINARY_OR_OPEN_PUNCT.has(prev.value) && prev.value !== '++' && prev.value !== '--') ||
          (prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) ||
          (prev.type === 'ident' && EXPR_PREFIX_KEYWORDS.has(prev.value));
        const currContinues =
          t.type === 'punct' &&
          (t.value === '.' || t.value === '?.' || t.value === '?' || t.value === ':' || t.value === '&&' || t.value === '||' || t.value === '??' || t.value === ',' || t.value === ')' || t.value === ']' || t.value === '}');
        if (!prevContinues && !currContinues) return i;
      }
    }
    if (t.type === 'punct') {
      if (t.value === '(') depthP += 1;
      else if (t.value === ')') depthP -= 1;
      else if (t.value === '[') depthB += 1;
      else if (t.value === ']') depthB -= 1;
      else if (t.value === '{') depthC += 1;
      else if (t.value === '}') depthC -= 1;
    }
    i += 1;
  }
  return bodyEnd;
}

function stripDeadIifeDecls(tokens) {
  // Detect outer IIFE: `(() => { ... })()` or `(function() { ... })()`
  if (tokens.length < 10) return tokens;
  let bodyStart = -1;
  if (
    tokens[0].value === '(' &&
    tokens[1].value === '(' &&
    tokens[2].value === ')' &&
    tokens[3].value === '=>' &&
    tokens[4].value === '{'
  ) {
    bodyStart = 4;
  } else if (
    tokens[0].value === '(' &&
    tokens[1].value === 'function' &&
    tokens[2].value === '(' &&
    tokens[3].value === ')' &&
    tokens[4].value === '{'
  ) {
    bodyStart = 4;
  }
  if (bodyStart < 0) return tokens;

  let cur = tokens;
  for (let pass = 0; pass < 8; pass += 1) {
    const bodyEnd = findMatching(cur, bodyStart, '{', '}');
    if (bodyEnd < 0) break;

    // Collect top-level candidate declarations inside [bodyStart + 1, bodyEnd)
    const candidates = [];
    let i = bodyStart + 1;
    while (i < bodyEnd) {
      const t = cur[i];
      if (t.type === 'punct' && t.value === ';') {
        i += 1;
        continue;
      }
      // `function name(...) { ... }` / `async function name(...) { ... }` / `function* name(...) { ... }`
      let fnIdx = i;
      if (t.type === 'ident' && t.value === 'async' && cur[i + 1]?.type === 'ident' && cur[i + 1].value === 'function' && !cur[i + 1].nlBefore) {
        fnIdx = i + 1;
      }
      if (cur[fnIdx]?.type === 'ident' && cur[fnIdx].value === 'function') {
        let nameIdx = fnIdx + 1;
        if (cur[nameIdx]?.type === 'punct' && cur[nameIdx].value === '*') nameIdx += 1;
        if (cur[nameIdx]?.type === 'ident' && cur[nameIdx + 1]?.type === 'punct' && cur[nameIdx + 1].value === '(') {
          const closeP = findMatching(cur, nameIdx + 1, '(', ')');
          if (closeP > 0 && cur[closeP + 1]?.type === 'punct' && cur[closeP + 1].value === '{') {
            const closeB = findMatching(cur, closeP + 1, '{', '}');
            if (closeB > 0 && closeB < bodyEnd) {
              candidates.push({ kind: 'fn', name: cur[nameIdx].value, start: i, end: closeB + 1 });
              i = closeB + 1;
              continue;
            }
          }
        }
      }
      // Single-declarator `const NAME = <pure>;`
      if (t.type === 'ident' && t.value === 'const' && cur[i + 1]?.type === 'ident' && cur[i + 2]?.type === 'punct' && cur[i + 2].value === '=') {
        const end = findConstStmtEnd(cur, i, bodyEnd);
        const exprEnd = cur[end - 1]?.type === 'punct' && cur[end - 1].value === ';' ? end - 1 : end;
        // Check no top-level comma (multi-declarator) in [i + 3, exprEnd)
        let hasTopComma = false;
        let dp = 0;
        let db = 0;
        let dc = 0;
        for (let k = i + 3; k < exprEnd; k += 1) {
          const tk = cur[k];
          if (tk.type === 'punct') {
            if (tk.value === '(') dp += 1;
            else if (tk.value === ')') dp -= 1;
            else if (tk.value === '[') db += 1;
            else if (tk.value === ']') db -= 1;
            else if (tk.value === '{') dc += 1;
            else if (tk.value === '}') dc -= 1;
            else if (tk.value === ',' && dp === 0 && db === 0 && dc === 0) {
              hasTopComma = true;
              break;
            }
          }
        }
        if (!hasTopComma && isPureExpression(cur, i + 3, exprEnd)) {
          candidates.push({ kind: 'const', name: cur[i + 1].value, start: i, end });
        }
        i = end;
        continue;
      }
      // Skip statement to next top-level point
      if (t.type === 'punct' && t.value === '{') {
        const c = findMatching(cur, i, '{', '}');
        i = c > 0 ? c + 1 : i + 1;
      } else if (t.type === 'punct' && t.value === '(') {
        const c = findMatching(cur, i, '(', ')');
        i = c > 0 ? c + 1 : i + 1;
      } else if (t.type === 'punct' && t.value === '[') {
        const c = findMatching(cur, i, '[', ']');
        i = c > 0 ? c + 1 : i + 1;
      } else {
        i += 1;
      }
    }

    if (candidates.length === 0) break;

    // Count identifier occurrences outside each candidate's own span
    const candNames = new Set(candidates.map((c) => c.name));
    const totalRefs = new Map();
    for (let k = 0; k < cur.length; k += 1) {
      const tk = cur[k];
      if (tk.type !== 'ident' || !candNames.has(tk.value)) continue;
      const prev = k > 0 ? cur[k - 1] : null;
      if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) continue;
      const next = k + 1 < cur.length ? cur[k + 1] : null;
      if (next && next.type === 'punct' && next.value === ':' && prev && (prev.value === '{' || prev.value === ',')) continue;
      totalRefs.set(tk.value, (totalRefs.get(tk.value) || 0) + 1);
    }

    const toRemove = [];
    for (const cand of candidates) {
      let ownRefs = 0;
      for (let k = cand.start; k < cand.end; k += 1) {
        const tk = cur[k];
        if (tk.type !== 'ident' || tk.value !== cand.name) continue;
        const prev = k > 0 ? cur[k - 1] : null;
        if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) continue;
        const next = k + 1 < cur.length ? cur[k + 1] : null;
        if (next && next.type === 'punct' && next.value === ':' && prev && (prev.value === '{' || prev.value === ',')) continue;
        ownRefs += 1;
      }
      if ((totalRefs.get(cand.name) || 0) <= ownRefs) {
        toRemove.push(cand);
      }
    }

    if (toRemove.length === 0) break;
    const nextTokens = [];
    let rIdx = 0;
    for (let k = 0; k < cur.length; k += 1) {
      while (rIdx < toRemove.length && k >= toRemove[rIdx].end) rIdx += 1;
      if (rIdx < toRemove.length && k >= toRemove[rIdx].start) continue;
      nextTokens.push(cur[k]);
    }
    cur = nextTokens;
  }

  return cur;
}

// --- Pass 2: Merge adjacent semicolon-terminated const / let declarations ---

function mergeAdjacentDecls(tokens) {
  const out = [];
  const len = tokens.length;
  let i = 0;
  const delimStack = [];
  let activeDeclKind = null;
  let activeDeclDepth = -1;

  while (i < len) {
    const t = tokens[i];
    const prevOut = out.length > 0 ? out[out.length - 1] : null;
    const topDelim = delimStack.length > 0 ? delimStack[delimStack.length - 1] : null;
    const inStmtContainer = topDelim === null || topDelim === '{';

    // Detect start of statement-level `const` or `let` (never inside `for(...)` parens)
    if (
      activeDeclKind === null &&
      inStmtContainer &&
      t.type === 'ident' &&
      (t.value === 'const' || t.value === 'let') &&
      (!prevOut ||
        (prevOut.type === 'punct' && (prevOut.value === ';' || prevOut.value === '{' || prevOut.value === '}')) ||
        t.nlBefore)
    ) {
      activeDeclKind = t.value;
      activeDeclDepth = delimStack.length;
      out.push(t);
      i += 1;
      continue;
    }

    if (activeDeclKind !== null && delimStack.length === activeDeclDepth) {
      if (t.type === 'punct' && t.value === ';') {
        const next = i + 1 < len ? tokens[i + 1] : null;
        if (next && next.type === 'ident' && next.value === activeDeclKind) {
          // Merge `; const` or `; let` into `,`
          out.push({ type: 'punct', value: ',', line: t.line, nlBefore: false });
          i += 2;
          continue;
        }
        activeDeclKind = null;
        activeDeclDepth = -1;
      } else if (t.nlBefore && prevOut) {
        // ASI boundary ends activeDeclKind so we never mis-merge following statements
        const prevContinues =
          (prevOut.type === 'punct' && BINARY_OR_OPEN_PUNCT.has(prevOut.value) && prevOut.value !== '++' && prevOut.value !== '--') ||
          (prevOut.type === 'punct' && (prevOut.value === '.' || prevOut.value === '?.')) ||
          (prevOut.type === 'ident' && EXPR_PREFIX_KEYWORDS.has(prevOut.value));
        const currContinues =
          t.type === 'punct' &&
          (t.value === '.' || t.value === '?.' || t.value === '?' || t.value === ':' || t.value === '&&' || t.value === '||' || t.value === '??' || t.value === ',');
        if (!prevContinues && !currContinues) {
          activeDeclKind = null;
          activeDeclDepth = -1;
        }
      }
    }

    if (t.type === 'tpl') {
      if (t.kind === 'tpl_head') delimStack.push('tpl');
      else if (t.kind === 'tpl_tail' && delimStack[delimStack.length - 1] === 'tpl') delimStack.pop();
    } else if (t.type === 'punct') {
      if (t.value === '(' || t.value === '[' || t.value === '{') delimStack.push(t.value);
      else if (t.value === ')' || t.value === ']' || t.value === '}') {
        if (delimStack.length > 0) delimStack.pop();
        if (activeDeclKind !== null && delimStack.length < activeDeclDepth) {
          activeDeclKind = null;
          activeDeclDepth = -1;
        }
      }
    }
    out.push(t);
    i += 1;
  }

  return out;
}

// --- Pass 3: Scope-aware identifier mangling ---

function createScope(parent, isFn, canMangle = true) {
  const scope = {
    parent,
    isFn,
    canMangle,
    children: [],
    decls: new Map(), // origName -> { orig, kind, mangleable, mangled }
    refs: new Set(),  // all identifier names referenced in this scope
    tainted: false,
  };
  if (parent) parent.children.push(scope);
  return scope;
}

function nearestFnScope(scope) {
  let s = scope;
  while (s && !s.isFn) s = s.parent;
  return s || scope;
}

function addDecl(scope, name, kind) {
  if (!name) return;
  const target = kind === 'var' ? nearestFnScope(scope) : scope;
  if (name === 'undefined') {
    target.hasUndefinedBinding = true;
    return;
  }
  if (KEYWORDS.has(name)) return;
  if (!target.canMangle) return;
  if (!target.decls.has(name)) {
    target.decls.set(name, {
      orig: name,
      kind,
      mangleable: name.length > 1,
      mangled: null,
    });
  }
}

function hasUndefinedInChain(scope) {
  let s = scope;
  while (s) {
    if (s.hasUndefinedBinding) return true;
    s = s.parent;
  }
  return false;
}

function resolveBinding(scope, name) {
  let s = scope;
  while (s) {
    const b = s.decls.get(name);
    if (b) return { scope: s, binding: b };
    s = s.parent;
  }
  return null;
}

function collectPatternBindings(tokens, start, end, scope, kind, tokenScopes, tokenRoles) {
  // Recursively collects bindings in `[a, b = expr, ...rest]` or `{ key: alias = expr, short, [comp]: alias }`
  let i = start;
  while (i < end) {
    const t = tokens[i];
    if (t.type === 'punct' && (t.value === ',' || t.value === '...')) {
      i += 1;
      continue;
    }
    if (t.type === 'punct' && t.value === '[') {
      const close = findMatching(tokens, i, '[', ']');
      if (close < 0 || close >= end) break;
      collectPatternBindings(tokens, i + 1, close, scope, kind, tokenScopes, tokenRoles);
      i = close + 1;
      if (i < end && tokens[i].type === 'punct' && tokens[i].value === '=') {
        i = skipDefaultExpr(tokens, i + 1, end, scope, tokenScopes);
      }
      continue;
    }
    if (t.type === 'punct' && t.value === '{') {
      const close = findMatching(tokens, i, '{', '}');
      if (close < 0 || close >= end) break;
      collectObjectPatternBindings(tokens, i + 1, close, scope, kind, tokenScopes, tokenRoles);
      i = close + 1;
      if (i < end && tokens[i].type === 'punct' && tokens[i].value === '=') {
        i = skipDefaultExpr(tokens, i + 1, end, scope, tokenScopes);
      }
      continue;
    }
    if (t.type === 'ident') {
      addDecl(scope, t.value, kind);
      tokenScopes[i] = kind === 'var' ? nearestFnScope(scope) : scope;
      tokenRoles[i] = 'decl';
      i += 1;
      if (i < end && tokens[i].type === 'punct' && tokens[i].value === '=') {
        i = skipDefaultExpr(tokens, i + 1, end, scope, tokenScopes);
      }
      continue;
    }
    i += 1;
  }
}

function collectObjectPatternBindings(tokens, start, end, scope, kind, tokenScopes, tokenRoles) {
  let i = start;
  while (i < end) {
    const t = tokens[i];
    if (t.type === 'punct' && t.value === ',') {
      i += 1;
      continue;
    }
    if (t.type === 'punct' && t.value === '...') {
      if (i + 1 < end && tokens[i + 1].type === 'ident') {
        addDecl(scope, tokens[i + 1].value, kind);
        tokenScopes[i + 1] = kind === 'var' ? nearestFnScope(scope) : scope;
        tokenRoles[i + 1] = 'decl';
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    // Computed key `[expr]: pattern`
    if (t.type === 'punct' && t.value === '[') {
      const close = findMatching(tokens, i, '[', ']');
      if (close < 0 || close >= end) break;
      i = close + 1;
      if (i < end && tokens[i].type === 'punct' && tokens[i].value === ':') {
        i += 1;
        const valEnd = findCommaOrEnd(tokens, i, end);
        collectPatternBindings(tokens, i, valEnd, scope, kind, tokenScopes, tokenRoles);
        i = valEnd;
      }
      continue;
    }
    // `key: pattern` or shorthand `prop` / `prop = default`
    if (t.type === 'ident' || t.type === 'str' || t.type === 'num') {
      const next = i + 1 < end ? tokens[i + 1] : null;
      if (next && next.type === 'punct' && next.value === ':') {
        tokenRoles[i] = 'propKey';
        i += 2;
        const valEnd = findCommaOrEnd(tokens, i, end);
        collectPatternBindings(tokens, i, valEnd, scope, kind, tokenScopes, tokenRoles);
        i = valEnd;
      } else if (t.type === 'ident') {
        addDecl(scope, t.value, kind);
        tokenScopes[i] = kind === 'var' ? nearestFnScope(scope) : scope;
        tokenRoles[i] = 'destructShorthand';
        i += 1;
        if (i < end && tokens[i].type === 'punct' && tokens[i].value === '=') {
          i = skipDefaultExpr(tokens, i + 1, end);
        }
      } else {
        i += 1;
      }
      continue;
    }
    i += 1;
  }
}

function findCommaOrEnd(tokens, start, end) {
  let dp = 0;
  let db = 0;
  let dc = 0;
  for (let i = start; i < end; i += 1) {
    const t = tokens[i];
    if (t.type === 'punct') {
      if (t.value === '(') dp += 1;
      else if (t.value === ')') dp -= 1;
      else if (t.value === '[') db += 1;
      else if (t.value === ']') db -= 1;
      else if (t.value === '{') dc += 1;
      else if (t.value === '}') dc -= 1;
      else if (t.value === ',' && dp === 0 && db === 0 && dc === 0) return i;
    }
  }
  return end;
}

function skipDefaultExpr(tokens, start, end) {
  return findCommaOrEnd(tokens, start, end);
}

/**
 * Finds the end index (exclusive) of a single JS statement starting at `startIdx`,
 * used to scope braceless `for (let x ...) stmt` and nested `if`/`else`/`for`/`while`.
 */
function findSingleStmtEnd(tokens, startIdx, braceInfo) {
  const len = tokens.length;
  let i = startIdx;
  if (i >= len) return len;

  const t = tokens[i];
  if (t.type === 'punct' && t.value === ';') return i + 1;
  if (t.type === 'punct' && t.value === '{') {
    const info = braceInfo.get(i);
    return info && info.closeIdx >= 0 ? info.closeIdx + 1 : i + 1;
  }

  // `for (...) stmt` / `for await (...) stmt` / `while (...) stmt` / `with (...) stmt`
  if (t.type === 'ident' && (t.value === 'for' || t.value === 'while' || t.value === 'with')) {
    let p = i + 1;
    if (t.value === 'for' && tokens[p]?.type === 'ident' && tokens[p].value === 'await') p += 1;
    if (tokens[p]?.type === 'punct' && tokens[p].value === '(') {
      const closeP = findMatching(tokens, p, '(', ')');
      if (closeP > 0) return findSingleStmtEnd(tokens, closeP + 1, braceInfo);
    }
  }

  // `if (...) stmt [else stmt]`
  if (t.type === 'ident' && t.value === 'if') {
    if (tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '(') {
      const closeP = findMatching(tokens, i + 1, '(', ')');
      if (closeP > 0) {
        let afterThen = findSingleStmtEnd(tokens, closeP + 1, braceInfo);
        if (afterThen < len && tokens[afterThen]?.type === 'ident' && tokens[afterThen].value === 'else') {
          afterThen = findSingleStmtEnd(tokens, afterThen + 1, braceInfo);
        }
        return afterThen;
      }
    }
  }

  // `do stmt while (...);`
  if (t.type === 'ident' && t.value === 'do') {
    const afterBody = findSingleStmtEnd(tokens, i + 1, braceInfo);
    if (tokens[afterBody]?.type === 'ident' && tokens[afterBody].value === 'while' && tokens[afterBody + 1]?.value === '(') {
      const closeP = findMatching(tokens, afterBody + 1, '(', ')');
      if (closeP > 0) return tokens[closeP + 1]?.value === ';' ? closeP + 2 : closeP + 1;
    }
    return afterBody;
  }

  // Simple expression/return/throw/break/continue statement terminated by `;`, `}`, or ASI newline
  let dp = 0;
  let db = 0;
  let dc = 0;
  while (i < len) {
    const tk = tokens[i];
    if (dp === 0 && db === 0 && dc === 0) {
      if (tk.type === 'punct' && tk.value === ';') return i + 1;
      if (tk.type === 'punct' && tk.value === '}') return i;
      if (i > startIdx && tk.nlBefore) {
        const prev = tokens[i - 1];
        const prevContinues =
          (prev.type === 'punct' && BINARY_OR_OPEN_PUNCT.has(prev.value) && prev.value !== '++' && prev.value !== '--') ||
          (prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) ||
          (prev.type === 'ident' && EXPR_PREFIX_KEYWORDS.has(prev.value) && prev.value !== 'return' && prev.value !== 'throw' && prev.value !== 'yield');
        const currContinues =
          tk.type === 'punct' &&
          (tk.value === '.' || tk.value === '?.' || tk.value === '?' || tk.value === ':' || tk.value === '&&' || tk.value === '||' || tk.value === '??');
        if (!prevContinues && !currContinues) return i;
      }
    }
    if (tk.type === 'punct') {
      if (tk.value === '(') dp += 1;
      else if (tk.value === ')') dp -= 1;
      else if (tk.value === '[') db += 1;
      else if (tk.value === ']') db -= 1;
      else if (tk.value === '{') dc += 1;
      else if (tk.value === '}') dc -= 1;
    }
    i += 1;
  }
  return len;
}

/**
 * Finds the end index (exclusive) of an expression-body arrow `(x) => <expr>`.
 */
function findArrowExprEnd(tokens, startIdx) {
  const len = tokens.length;
  let dp = 0;
  let db = 0;
  let dc = 0;
  let ternaryDepth = 0;
  let i = startIdx;
  while (i < len) {
    const t = tokens[i];
    if (dp === 0 && db === 0 && dc === 0) {
      if (t.type === 'punct') {
        if (t.value === ';' || t.value === ',' || t.value === ')' || t.value === ']' || t.value === '}') {
          return i;
        }
        if (t.value === '?') {
          ternaryDepth += 1;
        } else if (t.value === ':') {
          if (ternaryDepth === 0) return i;
          ternaryDepth -= 1;
        }
      }
      if (i > startIdx && t.nlBefore) {
        const prev = tokens[i - 1];
        const prevContinues =
          (prev.type === 'punct' && BINARY_OR_OPEN_PUNCT.has(prev.value) && prev.value !== '++' && prev.value !== '--') ||
          (prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) ||
          (prev.type === 'ident' && EXPR_PREFIX_KEYWORDS.has(prev.value));
        const currContinues =
          t.type === 'punct' &&
          (t.value === '.' || t.value === '?.' || t.value === '?' || t.value === ':' || t.value === '&&' || t.value === '||' || t.value === '??');
        if (!prevContinues && !currContinues) return i;
      }
    }
    if (t.type === 'punct') {
      if (t.value === '(') dp += 1;
      else if (t.value === ')') dp -= 1;
      else if (t.value === '[') db += 1;
      else if (t.value === ']') db -= 1;
      else if (t.value === '{') dc += 1;
      else if (t.value === '}') dc -= 1;
    }
    i += 1;
  }
  return len;
}

function mangleIdentifiers(tokens, braceInfo) {
  const len = tokens.length;
  const rootScope = createScope(null, true, false); // never mangle top-level globals
  const tokenScopes = new Array(len).fill(null);
  const tokenRoles = new Array(len).fill(null); // 'decl' | 'destructShorthand' | 'objShorthand' | 'propKey' | 'noMangle'
  const closeTriggers = new Map(); // tokenIdx -> count of scopes to pop
  const openTriggers = new Map(); // tokenIdx -> scope to enter at tokenIdx
  const delimStack = []; // tracks active `{`, `(`, `[`, template `${`

  const pushCloseTrigger = (endIdx, count = 1) => {
    closeTriggers.set(endIdx, (closeTriggers.get(endIdx) || 0) + count);
  };

  let curScope = rootScope;

  for (let i = 0; i < len; i += 1) {
    const closesHere = closeTriggers.get(i);
    if (closesHere) {
      for (let c = 0; c < closesHere; c += 1) {
        if (curScope.parent) curScope = curScope.parent;
      }
    }
    if (openTriggers.has(i)) {
      curScope = openTriggers.get(i);
      openTriggers.delete(i);
    }

    const t = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    const next = i + 1 < len ? tokens[i + 1] : null;
    const activeDelim = delimStack.length > 0 ? delimStack[delimStack.length - 1] : null;
    const inDirectObj = Boolean(activeDelim && activeDelim.kind === 'brace' && activeDelim.info.kind === 'obj');
    const inDirectClass = Boolean(activeDelim && activeDelim.kind === 'brace' && activeDelim.info.kind === 'class');

    // Track template interpolation delimiters
    if (t.type === 'tpl') {
      if (t.kind === 'tpl_head') {
        delimStack.push({ kind: 'tpl' });
      } else if (t.kind === 'tpl_tail') {
        if (delimStack.length > 0 && delimStack[delimStack.length - 1].kind === 'tpl') delimStack.pop();
      }
      if (!tokenScopes[i]) tokenScopes[i] = curScope;
      continue;
    }

    // Track bracket delimiters
    if (t.type === 'punct' && t.value === '[') {
      delimStack.push({ kind: 'bracket' });
      if (!tokenScopes[i]) tokenScopes[i] = curScope;
      continue;
    }
    if (t.type === 'punct' && t.value === ']') {
      if (delimStack.length > 0 && delimStack[delimStack.length - 1].kind === 'bracket') delimStack.pop();
      if (!tokenScopes[i]) tokenScopes[i] = curScope;
      continue;
    }

    // Track closing paren delimiter
    if (t.type === 'punct' && t.value === ')') {
      if (delimStack.length > 0 && delimStack[delimStack.length - 1].kind === 'paren') delimStack.pop();
      if (!tokenScopes[i]) tokenScopes[i] = curScope;
      continue;
    }

    // Pop/push brace stack & block/function scopes
    if (t.type === 'punct' && t.value === '{') {
      const info = braceInfo.get(i) || { kind: 'stmt', openIdx: i, closeIdx: -1 };
      delimStack.push({ kind: 'brace', info });
      if (info.kind === 'stmt' || info.kind === 'switch') {
        curScope = createScope(curScope, false, curScope !== rootScope);
        if (info.closeIdx >= 0) pushCloseTrigger(info.closeIdx + 1);
      }
      if (!tokenScopes[i]) tokenScopes[i] = curScope;
      continue;
    }
    if (t.type === 'punct' && t.value === '}') {
      if (!tokenScopes[i]) tokenScopes[i] = curScope;
      if (delimStack.length > 0 && delimStack[delimStack.length - 1].kind === 'brace') delimStack.pop();
      continue;
    }

    // Arrow function: `(params) => ...` (must also push paren delimiter!)
    if (t.type === 'punct' && t.value === '(') {
      delimStack.push({ kind: 'paren' });
      const closeP = findMatching(tokens, i, '(', ')');
      if (closeP > 0 && tokens[closeP + 1]?.type === 'punct' && tokens[closeP + 1].value === '=>') {
        const fnScope = createScope(curScope, true, true);
        collectPatternBindings(tokens, i + 1, closeP, fnScope, 'let', tokenScopes, tokenRoles);
        const bodyStart = closeP + 2;
        if (tokens[bodyStart]?.type === 'punct' && tokens[bodyStart].value === '{') {
          const bInfo = braceInfo.get(bodyStart);
          if (bInfo && bInfo.closeIdx >= 0) {
            curScope = fnScope;
            pushCloseTrigger(bInfo.closeIdx + 1);
          }
        } else {
          const exprEnd = findArrowExprEnd(tokens, bodyStart);
          curScope = fnScope;
          pushCloseTrigger(exprEnd);
        }
      }
      if (!tokenScopes[i]) tokenScopes[i] = curScope;
      continue;
    }

    if (!tokenScopes[i]) tokenScopes[i] = curScope;

    // Detect `eval(` or `with (` -> taint current and ancestor scopes
    if (
      t.type === 'ident' &&
      !(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) &&
      ((t.value === 'eval' && next?.value === '(') || (t.value === 'with' && next?.value === '('))
    ) {
      let s = curScope;
      while (s) { s.tainted = true; s = s.parent; }
    }

    // `for (let/const ...)` or `for await (let/const ...)` -> create lexical loop scope
    if (t.type === 'ident' && t.value === 'for' && !(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'))) {
      let p = i + 1;
      if (tokens[p]?.type === 'ident' && tokens[p].value === 'await') p += 1;
      if (tokens[p]?.type === 'punct' && tokens[p].value === '(') {
        const closeP = findMatching(tokens, p, '(', ')');
        if (closeP > 0) {
          const bodyStart = closeP + 1;
          const bodyEnd = findSingleStmtEnd(tokens, bodyStart, braceInfo);
          const loopScope = createScope(curScope, false, curScope !== rootScope);
          curScope = loopScope;
          pushCloseTrigger(bodyEnd);
        }
      }
      continue;
    }

    // `catch (err) { ... }` (skip `.catch(...)` method calls!)
    if (t.type === 'ident' && t.value === 'catch' && !(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'))) {
      if (next && next.type === 'punct' && next.value === '(') {
        const closeP = findMatching(tokens, i + 1, '(', ')');
        if (closeP > 0 && tokens[closeP + 1]?.value === '{') {
          const bInfo = braceInfo.get(closeP + 1);
          if (bInfo && bInfo.closeIdx >= 0) {
            const catchScope = createScope(curScope, false, curScope !== rootScope);
            collectPatternBindings(tokens, i + 2, closeP, catchScope, 'let', tokenScopes, tokenRoles);
            openTriggers.set(i + 1, catchScope);
            pushCloseTrigger(bInfo.closeIdx + 1);
          }
        }
      }
      continue;
    }

    // `function [name](params) { ... }`
    if (t.type === 'ident' && t.value === 'function' && !(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'))) {
      const isDecl = isFunctionDecl(tokens, i);
      let p = i + 1;
      if (tokens[p]?.type === 'punct' && tokens[p].value === '*') p += 1;
      let nameIdx = -1;
      if (tokens[p]?.type === 'ident') {
        nameIdx = p;
        p += 1;
      }
      if (tokens[p]?.type === 'punct' && tokens[p].value === '(') {
        const closeP = findMatching(tokens, p, '(', ')');
        if (closeP > 0 && tokens[closeP + 1]?.value === '{') {
          const bInfo = braceInfo.get(closeP + 1);
          if (bInfo && bInfo.closeIdx >= 0) {
            const fnScope = createScope(curScope, true, true);
            if (nameIdx >= 0) {
              if (isDecl) {
                addDecl(curScope, tokens[nameIdx].value, 'let');
                tokenScopes[nameIdx] = curScope;
                tokenRoles[nameIdx] = 'decl';
              } else {
                addDecl(fnScope, tokens[nameIdx].value, 'let');
                tokenScopes[nameIdx] = fnScope;
                tokenRoles[nameIdx] = 'decl';
              }
            }
            collectPatternBindings(tokens, p + 1, closeP, fnScope, 'let', tokenScopes, tokenRoles);
            openTriggers.set(p, fnScope);
            pushCloseTrigger(bInfo.closeIdx + 1);
          }
        }
      }
      continue;
    }

    // Class / object method: `foo(params) { ... }` or `*gen(params) { ... }` or `async foo(params) { ... }` or `get foo() { ... }`
    if (
      (inDirectClass || inDirectObj) &&
      t.type === 'ident' &&
      next &&
      next.type === 'punct' &&
      next.value === '(' &&
      !(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) &&
      !(prev && prev.type === 'ident' && prev.value === 'function')
    ) {
      const closeP = findMatching(tokens, i + 1, '(', ')');
      if (closeP > 0 && tokens[closeP + 1]?.value === '{') {
        const bInfo = braceInfo.get(closeP + 1);
        if (bInfo && bInfo.closeIdx >= 0) {
          tokenRoles[i] = 'propKey';
          const fnScope = createScope(curScope, true, true);
          collectPatternBindings(tokens, i + 2, closeP, fnScope, 'let', tokenScopes, tokenRoles);
          openTriggers.set(i + 1, fnScope);
          pushCloseTrigger(bInfo.closeIdx + 1);
          continue;
        }
      }
    }

    // Single-param arrow: `ident => ...`
    if (t.type === 'ident' && next && next.type === 'punct' && next.value === '=>' && !tokenRoles[i]) {
      const fnScope = createScope(curScope, true, true);
      addDecl(fnScope, t.value, 'let');
      tokenScopes[i] = fnScope;
      tokenRoles[i] = 'decl';
      const bodyStart = i + 2;
      if (tokens[bodyStart]?.type === 'punct' && tokens[bodyStart].value === '{') {
        const bInfo = braceInfo.get(bodyStart);
        if (bInfo && bInfo.closeIdx >= 0) {
          curScope = fnScope;
          pushCloseTrigger(bInfo.closeIdx + 1);
        }
      } else {
        const exprEnd = findArrowExprEnd(tokens, bodyStart);
        curScope = fnScope;
        pushCloseTrigger(exprEnd);
      }
      continue;
    }

    // Class declaration: `class Name [extends ...] { ... }`
    if (t.type === 'ident' && t.value === 'class' && !(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'))) {
      if (next && next.type === 'ident' && next.value !== 'extends') {
        const isDecl = !prev || (prev.type === 'punct' && (prev.value === ';' || prev.value === '{' || prev.value === '}')) || t.nlBefore;
        if (isDecl) {
          addDecl(curScope, next.value, 'let');
          tokenScopes[i + 1] = curScope;
          tokenRoles[i + 1] = 'decl';
        }
      }
      continue;
    }

    // Class field name inside class body: `foo = expr` or `foo;` or `foo\n`
    if (
      inDirectClass &&
      t.type === 'ident' &&
      !tokenRoles[i] &&
      (!prev || (prev.type === 'punct' && (prev.value === '{' || prev.value === ';')) || t.nlBefore || (prev.type === 'ident' && prev.value === 'static'))
    ) {
      if (next && ((next.type === 'punct' && (next.value === '=' || next.value === ';' || next.value === '}')) || next.nlBefore)) {
        tokenRoles[i] = 'propKey';
        continue;
      }
    }

    // Variable declarations: `const` / `let` / `var`
    if (
      t.type === 'ident' &&
      (t.value === 'const' || t.value === 'let' || t.value === 'var') &&
      !(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'))
    ) {
      const kind = t.value;
      let k = i + 1;
      while (k < len) {
        const tk = tokens[k];
        if (tk.type === 'ident') {
          addDecl(curScope, tk.value, kind);
          tokenScopes[k] = kind === 'var' ? nearestFnScope(curScope) : curScope;
          tokenRoles[k] = 'decl';
          k += 1;
        } else if (tk.type === 'punct' && tk.value === '[') {
          const closeB = findMatching(tokens, k, '[', ']');
          if (closeB < 0) break;
          collectPatternBindings(tokens, k + 1, closeB, curScope, kind, tokenScopes, tokenRoles);
          k = closeB + 1;
        } else if (tk.type === 'punct' && tk.value === '{') {
          const closeC = findMatching(tokens, k, '{', '}');
          if (closeC < 0) break;
          collectObjectPatternBindings(tokens, k + 1, closeC, curScope, kind, tokenScopes, tokenRoles);
          k = closeC + 1;
        } else {
          break;
        }

        if (k < len && tokens[k].type === 'punct' && tokens[k].value === '=') {
          k += 1;
          let dp = 0;
          let db = 0;
          let dc = 0;
          while (k < len) {
            const it = tokens[k];
            if (dp === 0 && db === 0 && dc === 0) {
              if (it.type === 'punct' && (it.value === ',' || it.value === ';' || it.value === ')' || it.value === '}')) break;
              if (it.nlBefore && k > i + 2) {
                const pIt = tokens[k - 1];
                const pCont =
                  (pIt.type === 'punct' && BINARY_OR_OPEN_PUNCT.has(pIt.value) && pIt.value !== '++' && pIt.value !== '--') ||
                  (pIt.type === 'punct' && (pIt.value === '.' || pIt.value === '?.')) ||
                  (pIt.type === 'ident' && EXPR_PREFIX_KEYWORDS.has(pIt.value));
                const cCont =
                  it.type === 'punct' &&
                  (it.value === '.' || it.value === '?.' || it.value === '?' || it.value === ':' || it.value === '&&' || it.value === '||' || it.value === '??');
                if (!pCont && !cCont) break;
              }
            }
            if (it.type === 'punct') {
              if (it.value === '(') dp += 1;
              else if (it.value === ')') dp -= 1;
              else if (it.value === '[') db += 1;
              else if (it.value === ']') db -= 1;
              else if (it.value === '{') dc += 1;
              else if (it.value === '}') dc -= 1;
            }
            k += 1;
          }
        }

        if (k < len && tokens[k].type === 'punct' && tokens[k].value === ',') {
          k += 1;
          continue;
        }
        break;
      }
      continue;
    }

    // Classify remaining identifiers: property access, labels, object literal keys / shorthand
    if (t.type === 'ident' && !tokenRoles[i]) {
      if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) {
        tokenRoles[i] = 'noMangle';
      } else if (prev && prev.type === 'ident' && (prev.value === 'break' || prev.value === 'continue') && !t.nlBefore) {
        tokenRoles[i] = 'noMangle';
      } else if (next && next.type === 'punct' && next.value === ':') {
        if (inDirectObj && prev && prev.type === 'punct' && (prev.value === '{' || prev.value === ',')) {
          tokenRoles[i] = 'propKey';
        } else if (!inDirectObj && isLabelBeforeColon(tokens, i)) {
          tokenRoles[i] = 'noMangle';
        }
      } else if (
        inDirectObj &&
        prev &&
        prev.type === 'punct' &&
        (prev.value === '{' || prev.value === ',') &&
        next &&
        next.type === 'punct' &&
        (next.value === ',' || next.value === '}')
      ) {
        tokenRoles[i] = 'objShorthand';
      }
    }
  }

  // Record all references in their lexical scopes
  const refTargets = new Array(len).fill(null); // resolved { scope, binding } for each ref/decl token
  for (let i = 0; i < len; i += 1) {
    const t = tokens[i];
    if (t.type !== 'ident' || KEYWORDS.has(t.value)) continue;
    const role = tokenRoles[i];
    if (role === 'propKey' || role === 'noMangle') continue;
    const sc = tokenScopes[i] || rootScope;
    const resolved = resolveBinding(sc, t.value);
    if (resolved) {
      refTargets[i] = resolved;
      // Propagate binding usage up from `sc` to `resolved.scope` so intermediate scopes know it's captured!
      let walk = sc;
      while (walk && walk !== resolved.scope) {
        if (!walk.capturedBindings) walk.capturedBindings = new Set();
        walk.capturedBindings.add(resolved.binding);
        walk = walk.parent;
      }
    } else {
      // External / global / unmangled reference -> forbid its name in `sc` and all ancestors!
      let walk = sc;
      while (walk) {
        walk.refs.add(t.value);
        walk = walk.parent;
      }
    }
  }

  // Propagate unmangled 1-char declaration names UP to ancestor scopes so outer bindings never shadow inner unmangled 1-char params/vars!
  function propagateInnerUnmangled(scope) {
    const innerFixed = new Set();
    for (const [name, b] of scope.decls) {
      if (!b.mangleable || scope.tainted || !scope.canMangle) innerFixed.add(name);
    }
    for (const child of scope.children) {
      for (const n of propagateInnerUnmangled(child)) innerFixed.add(n);
    }
    scope.innerFixedNames = innerFixed;
    return innerFixed;
  }
  propagateInnerUnmangled(rootScope);

  // Assign mangled names top-down
  function assignScopeNames(scope) {
    if (scope.canMangle && !scope.tainted && scope.decls.size > 0) {
      const forbidden = new Set();
      for (const r of scope.refs) forbidden.add(r);
      for (const n of scope.innerFixedNames) forbidden.add(n);
      // Any captured binding from an ancestor referenced in this scope or its descendants
      const collectCaptured = (sc) => {
        if (sc.capturedBindings) {
          for (const b of sc.capturedBindings) {
            forbidden.add(b.mangled || b.orig);
          }
        }
        for (const ch of sc.children) collectCaptured(ch);
      };
      collectCaptured(scope);

      const toMangle = [];
      for (const b of scope.decls.values()) {
        if (b.mangleable) toMangle.push(b);
      }
      const gen = shortNameGenerator(forbidden);
      for (const b of toMangle) {
        const nextName = gen.next().value;
        b.mangled = nextName;
        forbidden.add(nextName);
      }
    }
    for (const child of scope.children) {
      assignScopeNames(child);
    }
  }
  assignScopeNames(rootScope);

  // Rewrite tokens with mangled names (expanding object & destructuring shorthands!)
  const out = [];
  for (let i = 0; i < len; i += 1) {
    const t = tokens[i];
    const resolved = refTargets[i];
    if (resolved && resolved.binding.mangled && resolved.binding.mangled !== t.value) {
      const role = tokenRoles[i];
      const mangled = resolved.binding.mangled;
      if (role === 'objShorthand' || role === 'destructShorthand') {
        out.push({ ...t }); // preserve property key verbatim
        out.push({ type: 'punct', value: ':', line: t.line, nlBefore: false });
        out.push({ type: 'ident', value: mangled, line: t.line, nlBefore: false });
      } else {
        out.push({ ...t, value: mangled });
      }
    } else if (t.type === 'ident' && t.value === 'undefined' && hasUndefinedInChain(tokenScopes[i] || rootScope)) {
      out.push({ ...t, keepUndefined: true });
    } else {
      out.push(t);
    }
  }
  return out;
}

// --- Pass 4: Safe constant folding (undefined -> void 0, true -> !0, false -> !1) ---

const BOOL_FOLD_PREV_PUNCT = new Set([
  '(', '[', ',', '=', '===', '!==', '==', '!=', '?', ':', '&&', '||', '??', '!', '=>',
]);
const BOOL_FOLD_PREV_KW = new Set(['return', 'throw', 'case', 'yield', 'await', 'typeof']);
const BOOL_FOLD_FORBID_NEXT = new Set(['.', '?.', '[', '(', '=', '++', '--']);

function foldConstants(tokens, braceInfo) {
  const out = [];
  const delimStack = [];
  const len = tokens.length;

  for (let i = 0; i < len; i += 1) {
    const t = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    const next = i + 1 < len ? tokens[i + 1] : null;

    if (t.type === 'tpl') {
      if (t.kind === 'tpl_head') delimStack.push({ kind: 'tpl' });
      else if (t.kind === 'tpl_tail' && delimStack.length > 0 && delimStack[delimStack.length - 1].kind === 'tpl') delimStack.pop();
      out.push(t);
      continue;
    }
    if (t.type === 'punct') {
      if (t.value === '{') {
        delimStack.push({ kind: 'brace', info: braceInfo.get(i) || { kind: 'stmt' } });
        out.push(t);
        continue;
      }
      if (t.value === '}') {
        if (delimStack.length > 0 && delimStack[delimStack.length - 1].kind === 'brace') delimStack.pop();
        out.push(t);
        continue;
      }
      if (t.value === '(') {
        delimStack.push({ kind: 'paren' });
        out.push(t);
        continue;
      }
      if (t.value === ')') {
        if (delimStack.length > 0 && delimStack[delimStack.length - 1].kind === 'paren') delimStack.pop();
        out.push(t);
        continue;
      }
      if (t.value === '[') {
        delimStack.push({ kind: 'bracket' });
        out.push(t);
        continue;
      }
      if (t.value === ']') {
        if (delimStack.length > 0 && delimStack[delimStack.length - 1].kind === 'bracket') delimStack.pop();
        out.push(t);
        continue;
      }
    }

    const activeDelim = delimStack.length > 0 ? delimStack[delimStack.length - 1] : null;
    const inDirectObj = Boolean(activeDelim && activeDelim.kind === 'brace' && activeDelim.info.kind === 'obj');
    const inDirectClass = Boolean(activeDelim && activeDelim.kind === 'brace' && activeDelim.info.kind === 'class');

    // 1. Fold standalone `undefined` -> `void 0`
    if (t.type === 'ident' && t.value === 'undefined' && !t.keepUndefined) {
      const afterDot = prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.');
      const isObjKey =
        inDirectObj &&
        prev &&
        prev.type === 'punct' &&
        (prev.value === '{' || prev.value === ',') &&
        next &&
        next.type === 'punct' &&
        (next.value === ':' || next.value === ',' || next.value === '}');
      const isClassMember = inDirectClass && (!prev || prev.value === '{' || prev.value === ';' || t.nlBefore);
      const isBinding =
        (prev && prev.type === 'ident' && (prev.value === 'const' || prev.value === 'let' || prev.value === 'var' || prev.value === 'function' || prev.value === 'class')) ||
        (next && next.type === 'punct' && (next.value === '=' || next.value === '=>')) ||
        (prev && prev.type === 'punct' && (prev.value === '(' || prev.value === ',') && isInsideParamList(tokens, i));

      if (!afterDot && !isObjKey && !isClassMember && !isBinding && !(next?.value === '(' && inDirectObj)) {
        out.push({ type: 'ident', value: 'void', line: t.line, nlBefore: t.nlBefore });
        out.push({ type: 'num', value: '0', line: t.line, nlBefore: false });
        continue;
      }
    }

    // 2. Fold `true` -> `!0`, `false` -> `!1`
    if (t.type === 'ident' && (t.value === 'true' || t.value === 'false')) {
      const prevOk =
        prev &&
        ((prev.type === 'punct' && BOOL_FOLD_PREV_PUNCT.has(prev.value)) ||
          (prev.type === 'ident' && BOOL_FOLD_PREV_KW.has(prev.value)));
      const nextBad =
        next &&
        next.type === 'punct' &&
        (BOOL_FOLD_FORBID_NEXT.has(next.value) ||
          (next.value === ':' && prev?.value !== '?'));
      const isClassMember = inDirectClass && (!prev || prev.value === '{' || prev.value === ';' || t.nlBefore);

      if (prevOk && !nextBad && !isClassMember) {
        out.push({ type: 'punct', value: '!', line: t.line, nlBefore: t.nlBefore });
        out.push({ type: 'num', value: t.value === 'true' ? '0' : '1', line: t.line, nlBefore: false });
        continue;
      }
    }

    out.push(t);
  }

  return out;
}

function isInsideParamList(tokens, identIdx) {
  // Check if `identIdx` is inside `(...) =>` or `function ...(...)`
  let depth = 0;
  for (let j = identIdx - 1; j >= 0; j -= 1) {
    const tk = tokens[j];
    if (tk.type === 'punct') {
      if (tk.value === ')') depth += 1;
      else if (tk.value === '(') {
        if (depth === 0) {
          const closeP = findMatching(tokens, j, '(', ')');
          if (closeP > 0 && tokens[closeP + 1]?.value === '=>') return true;
          const before = j > 0 ? tokens[j - 1] : null;
          if (before?.value === 'function' || before?.value === 'catch') return true;
          if (before?.type === 'ident' && j >= 2 && tokens[j - 2]?.value === 'function') return true;
          return false;
        }
        depth -= 1;
      } else if (tk.value === ';' || tk.value === '{' || tk.value === '}') {
        return false;
      }
    }
  }
  return false;
}

// --- Pass 5: Serializer (statement-block newline elision + ASI & numeric-dot safety) ---

function isWordLike(t) {
  return t.type === 'ident' || t.type === 'num' || t.type === 'regex';
}

function needsSpaceBetween(prev, curr) {
  if (!prev) return false;
  if (isWordLike(prev) && isWordLike(curr)) return true;
  // Integer literal followed by `.` (e.g. `1 .toString()`): decimal point would be parsed as float!
  if (prev.type === 'num' && curr.type === 'punct' && curr.value === '.' && !/[.eExXbBoOn]/.test(prev.value)) {
    return true;
  }
  if (prev.type === 'punct' && curr.type === 'punct') {
    const p = prev.value;
    const c = curr.value;
    if ((p === '+' || p === '++') && (c === '+' || c === '++')) return true;
    if ((p === '-' || p === '--') && (c === '-' || c === '--')) return true;
    if (p === '/' && (c === '/' || c === '*')) return true;
  }
  if (prev.type === 'punct' && prev.value === '/' && curr.type === 'regex') return true;
  return false;
}

const NO_ASI_PREV_PUNCT = new Set([
  ';', '{', '(', '[', ',', ':', '?', '=', '+=', '-=', '*=', '/=', '%=', '**=',
  '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=', '&&', '||', '??',
  '!', '~', '+', '-', '*', '/', '%', '**', '&', '|', '^', '<', '>', '<=', '>=',
  '==', '!=', '===', '!==', '<<', '>>', '>>>', '=>', '.', '?.', '...',
]);

const NO_ASI_NEXT_PUNCT = new Set([
  ';', '}', ')', ']', ',', '.', '?.', '?', ':', '&&', '||', '??',
  '==', '!=', '===', '!==', '<', '>', '<=', '>=', '*', '/', '%', '**',
  '&', '|', '^', '<<', '>>', '>>>', '=', '+=', '-=', '*=', '/=', '%=',
]);

const RESTRICTED_NL_KEYWORDS = new Set(['return', 'throw', 'break', 'continue', 'yield', 'async']);

function canDropNewline(prev, curr, prevBraceInfo) {
  if (!prev) return true;
  // Restricted production keywords (`return\n.5`, `return\nx`, `throw\nx`, `break\nlbl`, `async\nfunction`)
  if (prev.type === 'ident' && RESTRICTED_NL_KEYWORDS.has(prev.value)) {
    if (curr.type === 'punct' && (curr.value === ';' || curr.value === '}')) return true;
    return false;
  }
  // Never drop newline before postfix/prefix `++` / `--` unless preceded by `;`/`{`
  if (curr.type === 'punct' && (curr.value === '++' || curr.value === '--')) {
    return prev.type === 'punct' && (prev.value === ';' || prev.value === '{' || prev.value === '(' || prev.value === ',');
  }
  // Statement-closing `}` (`if`, `for`, `while`, `try`/`catch`/`finally`, `switch`, `function` decl, `class` decl)
  if (prev.type === 'punct' && prev.value === '}') {
    if (prevBraceInfo && (prevBraceInfo.kind === 'stmt' || prevBraceInfo.kind === 'fn' || prevBraceInfo.kind === 'switch' || prevBraceInfo.kind === 'class')) {
      return true;
    }
    // Expression-closing `}` (object literal, function expression, arrow block) -> drop ONLY if next token cannot start a new statement
    if (curr.type === 'punct' && NO_ASI_NEXT_PUNCT.has(curr.value)) return true;
    return false;
  }
  // Inside expressions or after punctuation that cannot trigger ASI
  if (prev.type === 'punct' && NO_ASI_PREV_PUNCT.has(prev.value)) return true;
  if (curr.type === 'punct' && NO_ASI_NEXT_PUNCT.has(curr.value)) return true;
  // Leading-dot number after `return` already handled; after `;` handled; otherwise preserve ASI newline
  if (prev.type === 'ident' && EXPR_PREFIX_KEYWORDS.has(prev.value) && !RESTRICTED_NL_KEYWORDS.has(prev.value)) {
    return true;
  }
  return false;
}

function serializeTokens(tokens, braceInfo) {
  let out = '';
  let prev = null;
  let prevIdx = -1;

  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (prev) {
      const prevInfo = prev.type === 'punct' && prev.value === '}' ? braceInfo.get(prevIdx) : null;
      if (t.nlBefore && !canDropNewline(prev, t, prevInfo)) {
        out += '\n';
      } else if (needsSpaceBetween(prev, t)) {
        out += ' ';
      }
    }
    out += t.value;
    prev = t;
    prevIdx = i;
  }

  return out;
}

export function minifyJs(source) {
  if (typeof source !== 'string' || !source) return '';
  let tokens = tokenizeJs(source);
  if (tokens.length === 0) return '';

  tokens = stripDeadIifeDecls(tokens);
  tokens = mergeAdjacentDecls(tokens);
  let braceInfo = classifyBraces(tokens);
  tokens = mangleIdentifiers(tokens, braceInfo);
  braceInfo = classifyBraces(tokens);
  tokens = foldConstants(tokens, braceInfo);
  braceInfo = classifyBraces(tokens);

  return serializeTokens(tokens, braceInfo);
}
