import { tokenizeJs } from './js-tokenizer.mjs';

const KEYWORDS = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete',
  'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import',
  'in', 'instanceof', 'let', 'new', 'null', 'return', 'static', 'super', 'switch', 'this', 'throw',
  'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield', 'async', 'of', 'get', 'set',
  'undefined', 'arguments', 'eval', 'NaN', 'Infinity',
]);

const RESERVED_MANGLE = new Set([
  'do', 'if', 'in', 'of', 'for', 'let', 'new', 'try', 'var', 'case', 'else', 'enum', 'eval',
  'null', 'this', 'true', 'void', 'with', 'await', 'break', 'catch', 'class', 'const', 'false',
  'super', 'throw', 'while', 'yield', 'delete', 'export', 'import', 'public', 'return', 'static',
  'switch', 'typeof', 'default', 'extends', 'finally', 'package', 'private', 'continue', 'debugger',
  'function', 'arguments', 'interface', 'protected', 'implements', 'instanceof',
]);

const MANGLE_HEAD = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_$';
const MANGLE_TAIL = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$';

function indexToMangleName(idx) {
  let n = idx;
  let name = MANGLE_HEAD[n % MANGLE_HEAD.length];
  n = Math.floor(n / MANGLE_HEAD.length);
  while (n > 0) {
    n -= 1;
    name += MANGLE_TAIL[n % MANGLE_TAIL.length];
    n = Math.floor(n / MANGLE_TAIL.length);
  }
  return name;
}

const UNARY_OR_BIN_PREV = new Set([
  '(', '[', '{', ',', ';', ':', '?', '=', '+=', '-=', '*=', '/=', '%=',
  '&=', '|=', '^=', '<<=', '>>=', '>>>=', '**=', '&&=', '||=', '??=',
  '!', '~', '+', '-', '*', '/', '%', '**', '&', '|', '^', '&&', '||', '??',
  '==', '!=', '===', '!==', '<', '<=', '>', '>=', '<<', '>>', '>>>', '=>', '...',
]);

const EXPR_PREV_KW = new Set([
  'return', 'throw', 'case', 'in', 'instanceof', 'typeof', 'void', 'delete',
  'new', 'yield', 'await', 'of', 'else', 'do',
]);

const OBJ_PREV_KW = new Set([
  'return', 'throw', 'in', 'instanceof', 'typeof', 'void', 'delete',
  'new', 'yield', 'await', 'of',
]);

const NO_ASI_BEFORE_NEXT = new Set([
  ',', ';', ':', ')', ']', '}', '.', '?.', '&&', '||', '??', '==', '!=', '===', '!==',
  '<', '<=', '>', '>=', '<<', '>>', '>>>', '*', '/', '%', '**', '&', '|', '^',
  '=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=', '>>>=', '**=', '&&=', '||=', '??=',
  '?', '=>',
]);

const CONTINUES_STMT_KW = new Set(['else', 'catch', 'finally', 'while', 'in', 'instanceof', 'of']);

function isWordLike(t) {
  return t.type === 'ident' || t.type === 'num';
}

function findMatchingClose(tokens, openIdx) {
  const openVal = tokens[openIdx].value;
  const closeVal = openVal === '(' ? ')' : openVal === '[' ? ']' : '}';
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

function isPropertyNamePos(tokens, i) {
  const prev = i > 0 ? tokens[i - 1] : null;
  if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) return true;
  const next = i + 1 < tokens.length ? tokens[i + 1] : null;
  if (next && next.type === 'punct' && next.value === ':') {
    if (prev && prev.type === 'punct' && (prev.value === '{' || prev.value === ',')) {
      return true;
    }
  }
  return false;
}

function findTopIifeBody(tokens) {
  // Matches `(() => { ... })();` or `(function() { ... })();`
  if (tokens.length < 10) return null;
  if (tokens[0].value !== '(') return null;
  let openBrace = -1;
  if (
    tokens[1].value === '(' &&
    tokens[2].value === ')' &&
    tokens[3].value === '=>' &&
    tokens[4].value === '{'
  ) {
    openBrace = 4;
  } else if (
    tokens[1].type === 'ident' &&
    tokens[1].value === 'function' &&
    tokens[2].value === '(' &&
    tokens[3].value === ')' &&
    tokens[4].value === '{'
  ) {
    openBrace = 4;
  }
  if (openBrace === -1) return null;
  const closeBrace = findMatchingClose(tokens, openBrace);
  if (closeBrace === -1) return null;
  if (tokens[closeBrace + 1]?.value !== ')') return null;
  return { openBrace, closeBrace };
}

function isPureInitializer(tokens, start, end) {
  // Conservative purity check: literals, regex, arrow/function exprs, arrays, objects,
  // `new Set([...])`, `new Map([...])`, `new RegExp(...)`, `Object.freeze(...)`, `Object.create(null)`, `Symbol.for(...)`
  if (start > end) return false;
  let i = start;
  const t = tokens[i];
  if (t.type === 'num' || t.type === 'str' || t.type === 'regex' || t.type === 'tpl') {
    return i === end;
  }
  if (t.type === 'ident' && (t.value === 'true' || t.value === 'false' || t.value === 'null' || t.value === 'undefined')) {
    return i === end;
  }
  // Arrow function: `(...) => ...` or `async (...) => ...` or `x => ...`
  let fnStart = i;
  if (tokens[fnStart]?.type === 'ident' && tokens[fnStart].value === 'async') fnStart++;
  if (tokens[fnStart]?.value === '(') {
    const closeP = findMatchingClose(tokens, fnStart);
    if (closeP !== -1 && closeP < end && tokens[closeP + 1]?.value === '=>') return true;
  } else if (tokens[fnStart]?.type === 'ident' && fnStart + 1 <= end && tokens[fnStart + 1]?.value === '=>') {
    return true;
  }
  if (tokens[fnStart]?.type === 'ident' && tokens[fnStart].value === 'function') {
    return true;
  }
  // Array literal `[...]` with no calls or assignments
  if (t.value === '[' && findMatchingClose(tokens, i) === end) {
    for (let k = i + 1; k < end; k++) {
      if (tokens[k].value === '(' || tokens[k].value === '=' || tokens[k].value === '++' || tokens[k].value === '--') {
        return false;
      }
    }
    return true;
  }
  // `new Set(...)` / `new Map(...)` / `new RegExp(...)` / `new WeakMap()` / `new WeakSet()`
  if (t.type === 'ident' && t.value === 'new' && tokens[i + 1]?.type === 'ident') {
    const ctor = tokens[i + 1].value;
    if ((ctor === 'Set' || ctor === 'Map' || ctor === 'RegExp' || ctor === 'WeakMap' || ctor === 'WeakSet' || ctor === 'Uint8Array' || ctor === 'Uint32Array') && tokens[i + 2]?.value === '(' && findMatchingClose(tokens, i + 2) === end) {
      for (let k = i + 3; k < end; k++) {
        if (tokens[k].value === '(' || tokens[k].value === '=' || tokens[k].value === '++' || tokens[k].value === '--') {
          return false;
        }
      }
      return true;
    }
  }
  // `Object.freeze(...)` / `Object.create(null)` / `Symbol.for(...)`
  if (
    t.type === 'ident' &&
    (t.value === 'Object' || t.value === 'Symbol') &&
    tokens[i + 1]?.value === '.' &&
    tokens[i + 2]?.type === 'ident' &&
    (tokens[i + 2].value === 'freeze' || tokens[i + 2].value === 'create' || tokens[i + 2].value === 'for') &&
    tokens[i + 3]?.value === '(' &&
    findMatchingClose(tokens, i + 3) === end
  ) {
    for (let k = i + 4; k < end; k++) {
      if (tokens[k].value === '(' || tokens[k].value === '=' || tokens[k].value === '++' || tokens[k].value === '--') {
        return false;
      }
    }
    return true;
  }
  return false;
}

function findConstStmtEnd(tokens, start, limit) {
  let depthP = 0;
  let depthB = 0;
  let depthC = 0;
  for (let i = start; i < limit; i++) {
    const t = tokens[i];
    if (i > start && depthP === 0 && depthB === 0 && depthC === 0 && t.nlBefore) {
      const prev = tokens[i - 1];
      const prevContinues =
        (prev.type === 'punct' && (UNARY_OR_BIN_PREV.has(prev.value) && prev.value !== ')' && prev.value !== ']' && prev.value !== '}')) ||
        (prev.type === 'ident' && EXPR_PREV_KW.has(prev.value));
      const nextContinues =
        (t.type === 'punct' && NO_ASI_BEFORE_NEXT.has(t.value)) ||
        (t.type === 'ident' && CONTINUES_STMT_KW.has(t.value));
      if (!prevContinues && !nextContinues) {
        return { end: i - 1, hasSemi: false };
      }
    }
    if (t.type === 'punct') {
      if (t.value === '(') depthP++;
      else if (t.value === ')') depthP--;
      else if (t.value === '[') depthB++;
      else if (t.value === ']') depthB--;
      else if (t.value === '{') depthC++;
      else if (t.value === '}') depthC--;
      else if (t.value === ';' && depthP === 0 && depthB === 0 && depthC === 0) {
        return { end: i, hasSemi: true };
      }
    }
  }
  return { end: limit - 1, hasSemi: false };
}

function findSingleStmtEnd(tokens, startIdx, limit) {
  if (startIdx >= limit) return limit - 1;
  const t = tokens[startIdx];
  // Block statement `{ ... }`
  if (t.type === 'punct' && t.value === '{') {
    const closeB = findMatchingClose(tokens, startIdx);
    return closeB !== -1 && closeB < limit ? closeB : limit - 1;
  }
  // Empty statement `;`
  if (t.type === 'punct' && t.value === ';') return startIdx;

  // Labeled statement `ident: <stmt>`
  if (t.type === 'ident' && startIdx + 1 < limit && tokens[startIdx + 1].value === ':') {
    return findSingleStmtEnd(tokens, startIdx + 2, limit);
  }

  if (t.type === 'ident') {
    // `for [await] (...) <stmt>`
    if (t.value === 'for') {
      let p = startIdx + 1;
      if (p < limit && tokens[p].type === 'ident' && tokens[p].value === 'await') p++;
      if (p < limit && tokens[p].value === '(') {
        const closeP = findMatchingClose(tokens, p);
        if (closeP !== -1 && closeP + 1 < limit) {
          return findSingleStmtEnd(tokens, closeP + 1, limit);
        }
      }
    }
    // `while (...) <stmt>` or `with (...) <stmt>`
    if (t.value === 'while' || t.value === 'with') {
      if (startIdx + 1 < limit && tokens[startIdx + 1].value === '(') {
        const closeP = findMatchingClose(tokens, startIdx + 1);
        if (closeP !== -1 && closeP + 1 < limit) {
          return findSingleStmtEnd(tokens, closeP + 1, limit);
        }
      }
    }
    // `if (...) <stmt> [else <stmt>]`
    if (t.value === 'if' && startIdx + 1 < limit && tokens[startIdx + 1].value === '(') {
      const closeP = findMatchingClose(tokens, startIdx + 1);
      if (closeP !== -1 && closeP + 1 < limit) {
        let end = findSingleStmtEnd(tokens, closeP + 1, limit);
        if (end + 1 < limit && tokens[end + 1].type === 'ident' && tokens[end + 1].value === 'else') {
          end = findSingleStmtEnd(tokens, end + 2, limit);
        }
        return end;
      }
    }
    // `do <stmt> while (...) [;]`
    if (t.value === 'do') {
      const bodyEnd = findSingleStmtEnd(tokens, startIdx + 1, limit);
      let p = bodyEnd + 1;
      if (p < limit && tokens[p].type === 'ident' && tokens[p].value === 'while' && tokens[p + 1]?.value === '(') {
        const closeP = findMatchingClose(tokens, p + 1);
        if (closeP !== -1 && closeP < limit) {
          return tokens[closeP + 1]?.value === ';' ? closeP + 1 : closeP;
        }
      }
      return bodyEnd;
    }
    // `switch (...) { ... }`
    if (t.value === 'switch' && startIdx + 1 < limit && tokens[startIdx + 1].value === '(') {
      const closeP = findMatchingClose(tokens, startIdx + 1);
      if (closeP !== -1 && closeP + 1 < limit && tokens[closeP + 1].value === '{') {
        const closeB = findMatchingClose(tokens, closeP + 1);
        if (closeB !== -1 && closeB < limit) return closeB;
      }
    }
    // `try { ... } [catch (...) { ... }] [finally { ... }]`
    if (t.value === 'try' && startIdx + 1 < limit && tokens[startIdx + 1].value === '{') {
      let end = findMatchingClose(tokens, startIdx + 1);
      if (end === -1 || end >= limit) return limit - 1;
      if (end + 1 < limit && tokens[end + 1].type === 'ident' && tokens[end + 1].value === 'catch') {
        let p = end + 2;
        if (p < limit && tokens[p].value === '(') {
          const cp = findMatchingClose(tokens, p);
          if (cp !== -1) p = cp + 1;
        }
        if (p < limit && tokens[p].value === '{') {
          const cb = findMatchingClose(tokens, p);
          if (cb !== -1 && cb < limit) end = cb;
        }
      }
      if (end + 1 < limit && tokens[end + 1].type === 'ident' && tokens[end + 1].value === 'finally' && tokens[end + 2]?.value === '{') {
        const fb = findMatchingClose(tokens, end + 2);
        if (fb !== -1 && fb < limit) end = fb;
      }
      return end;
    }
  }

  return findConstStmtEnd(tokens, startIdx, limit).end;
}

function stripDeadTopLevelInIife(tokens) {
  const iife = findTopIifeBody(tokens);
  if (!iife) return tokens;

  let cur = tokens;
  for (let pass = 0; pass < 8; pass++) {
    const body = findTopIifeBody(cur);
    if (!body) break;
    const { openBrace, closeBrace } = body;

    // Collect top-level statements inside the IIFE
    const candidates = []; // { name, start, end }
    let i = openBrace + 1;
    let depthP = 0;
    let depthB = 0;
    let depthC = 0;

    while (i < closeBrace) {
      const t = cur[i];
      if (depthP === 0 && depthB === 0 && depthC === 0) {
        // Function declaration: `[async] function [*] name(...) { ... }`
        let fnIdx = i;
        if (t.type === 'ident' && t.value === 'async' && cur[i + 1]?.type === 'ident' && cur[i + 1].value === 'function') {
          fnIdx = i + 1;
        }
        if (cur[fnIdx]?.type === 'ident' && cur[fnIdx].value === 'function') {
          let nameIdx = fnIdx + 1;
          if (cur[nameIdx]?.value === '*') nameIdx++;
          if (cur[nameIdx]?.type === 'ident' && cur[nameIdx + 1]?.value === '(') {
            const closeP = findMatchingClose(cur, nameIdx + 1);
            if (closeP !== -1 && cur[closeP + 1]?.value === '{') {
              const closeF = findMatchingClose(cur, closeP + 1);
              if (closeF !== -1 && closeF < closeBrace) {
                let end = closeF;
                if (cur[end + 1]?.value === ';') end++;
                candidates.push({ name: cur[nameIdx].value, declIdx: nameIdx, start: i, end });
                i = end + 1;
                continue;
              }
            }
          }
        }
        // Single pure `const name = <pure>;`
        if (t.type === 'ident' && t.value === 'const' && cur[i + 1]?.type === 'ident' && cur[i + 2]?.value === '=') {
          const { end, hasSemi } = findConstStmtEnd(cur, i + 3, closeBrace);
          const exprEnd = hasSemi ? end - 1 : end;
          // Ensure no comma-separated second declarator at depth 0
          let hasTopComma = false;
          let p = 0;
          let b = 0;
          let c = 0;
          for (let k = i + 3; k <= exprEnd; k++) {
            const v = cur[k].value;
            if (v === '(') p++;
            else if (v === ')') p--;
            else if (v === '[') b++;
            else if (v === ']') b--;
            else if (v === '{') c++;
            else if (v === '}') c--;
            else if (v === ',' && p === 0 && b === 0 && c === 0) {
              hasTopComma = true;
              break;
            }
          }
          if (!hasTopComma && isPureInitializer(cur, i + 3, exprEnd)) {
            candidates.push({ name: cur[i + 1].value, declIdx: i + 1, start: i, end });
          }
          i = end + 1;
          continue;
        }
      }
      if (t.type === 'punct') {
        if (t.value === '(') depthP++;
        else if (t.value === ')') depthP--;
        else if (t.value === '[') depthB++;
        else if (t.value === ']') depthB--;
        else if (t.value === '{') depthC++;
        else if (t.value === '}') depthC--;
      }
      i++;
    }

    if (candidates.length === 0) break;

    // Count references to each candidate name across all tokens outside its own declaration identifier
    const candMap = new Map();
    for (const c of candidates) {
      if (candMap.has(c.name)) {
        candMap.set(c.name, null); // duplicate name -> do not strip
      } else {
        candMap.set(c.name, c);
      }
    }

    const refCounts = new Map();
    for (let k = 0; k < cur.length; k++) {
      const tk = cur[k];
      if (tk.type !== 'ident') continue;
      if (!candMap.has(tk.value)) continue;
      const prev = k > 0 ? cur[k - 1] : null;
      if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) continue;
      // Ignore object literal property key `name:` (but NOT shorthand `{ name }`)
      const next = k + 1 < cur.length ? cur[k + 1] : null;
      if (next && next.value === ':' && prev && (prev.value === '{' || prev.value === ',')) continue;
      refCounts.set(tk.value, (refCounts.get(tk.value) || 0) + 1);
    }

    const removeMask = new Uint8Array(cur.length);
    let removedAny = false;
    for (const [name, c] of candMap.entries()) {
      if (!c) continue;
      // Only referenced at its own declaration (count === 1)
      if ((refCounts.get(name) || 0) <= 1) {
        for (let k = c.start; k <= c.end; k++) removeMask[k] = 1;
        removedAny = true;
      }
    }

    if (!removedAny) break;
    const nextTokens = [];
    for (let k = 0; k < cur.length; k++) {
      if (!removeMask[k]) nextTokens.push(cur[k]);
    }
    cur = nextTokens;
  }

  return cur;
}

function mergeAdjacentDecls(tokens) {
  // Merges adjacent `;`-terminated `const a=1; const b=2;` or `let a=1; let b=2;` at same block level
  const out = [];
  let i = 0;
  let lastDeclKind = null; // 'const' | 'let' | null
  let lastDeclSemiOutIdx = -1;
  let inForParen = 0;

  while (i < tokens.length) {
    const t = tokens[i];

    // Track `for (...)` header so we never merge inside `for (let i = 0; ...)`
    if (t.type === 'ident' && t.value === 'for' && tokens[i + 1]?.value === '(') {
      lastDeclKind = null;
      inForParen = findMatchingClose(tokens, i + 1);
      out.push(t);
      i++;
      continue;
    }

    if (i <= inForParen) {
      out.push(t);
      i++;
      continue;
    }

    if (t.type === 'ident' && (t.value === 'const' || t.value === 'let')) {
      const prevOut = out.length > 0 ? out[out.length - 1] : null;
      const atStmtStart =
        !prevOut ||
        (prevOut.type === 'punct' && (prevOut.value === ';' || prevOut.value === '{' || prevOut.value === '}' || prevOut.value === ':'));

      if (atStmtStart) {
        const { end, hasSemi } = findConstStmtEnd(tokens, i + 1, tokens.length);
        // Never merge `for (const x of ...)` or `const` inside non-block or if not `;`-terminated
        if (lastDeclKind === t.value && lastDeclSemiOutIdx !== -1 && prevOut && prevOut.value === ';') {
          // Replace previous ';' with ',' and omit repeated `const`/`let`
          out[lastDeclSemiOutIdx] = { ...out[lastDeclSemiOutIdx], value: ',', nlBefore: false };
          for (let k = i + 1; k <= end; k++) out.push(tokens[k]);
          if (hasSemi) {
            lastDeclSemiOutIdx = out.length - 1;
          } else {
            lastDeclKind = null;
            lastDeclSemiOutIdx = -1;
          }
          i = end + 1;
          continue;
        }

        for (let k = i; k <= end; k++) out.push(tokens[k]);
        if (hasSemi) {
          lastDeclKind = t.value;
          lastDeclSemiOutIdx = out.length - 1;
        } else {
          lastDeclKind = null;
          lastDeclSemiOutIdx = -1;
        }
        i = end + 1;
        continue;
      }
    }

    lastDeclKind = null;
    lastDeclSemiOutIdx = -1;
    out.push(t);
    i++;
  }

  return out;
}

// --- Scope-aware mangler ---
function mangleScopedIdentifiers(tokens) {
  // Only mangle inside an IIFE or module body where bindings are lexically scoped.
  // Walk tokens to build a lexical scope tree, collect declarations and references,
  // and assign shortest safe 1-char/2-char names reusing across sibling scopes.
  const n = tokens.length;
  const rootScope = {
    id: 0,
    kind: 'root', // 'root' | 'fn' | 'block'
    parent: null,
    children: [],
    start: 0,
    end: n - 1,
    decls: new Map(), // name -> { kind, indices: [], isShorthand?: Map<idx, origName> }
    refs: [], // { idx, name, isShorthandProp: boolean }
    usedUnmangled: new Set(),
    hasWithOrEval: false,
  };

  let nextScopeId = 1;
  function makeScope(kind, parent, start) {
    const s = {
      id: nextScopeId++,
      kind,
      parent,
      children: [],
      start,
      end: n - 1,
      decls: new Map(),
      refs: [],
      usedUnmangled: new Set(),
      hasWithOrEval: false,
    };
    parent.children.push(s);
    return s;
  }

  function enclosingFnScope(scope) {
    let cur = scope;
    while (cur && cur.kind !== 'fn' && cur.kind !== 'root') cur = cur.parent;
    return cur || rootScope;
  }

  function addDecl(scope, name, kind, idx, isShorthandDestruct = false) {
    if (!name || KEYWORDS.has(name) || name.startsWith('#')) return;
    const target = kind === 'var' ? enclosingFnScope(scope) : scope;
    if (target.kind === 'root') return; // Never mangle top-level globals outside IIFE
    let entry = target.decls.get(name);
    if (!entry) {
      entry = { name, kind, indices: [], shorthandIdxs: new Set() };
      target.decls.set(name, entry);
    }
    entry.indices.push(idx);
    if (isShorthandDestruct) entry.shorthandIdxs.add(idx);
  }

  function isObjectLiteralBrace(idx, startIdx, isExpr) {
    if (isExpr && idx === startIdx) return true;
    if (idx === 0) return false;
    const prev = tokens[idx - 1];
    if (prev.type === 'punct') {
      if (prev.value === '=>' || prev.value === ')' || prev.value === ';' || prev.value === '}' || prev.value === '{') {
        return false;
      }
      if (prev.value === ':') {
        // Distinguish ternary `a ? b : { ... }` / object property value from `case x: { ... }`, `default: { ... }`, `label: { ... }`
        let dp = 0;
        let db = 0;
        let dc = 0;
        for (let k = idx - 2; k >= 0; k--) {
          const tk = tokens[k];
          if (tk.type === 'punct') {
            if (tk.value === ')') dp++;
            else if (tk.value === '(') { if (dp === 0) return true; dp--; }
            else if (tk.value === ']') db++;
            else if (tk.value === '[') { if (db === 0) return true; db--; }
            else if (tk.value === '}') dc++;
            else if (tk.value === '{') { if (dc === 0) return false; dc--; }
            else if (dp === 0 && db === 0 && dc === 0) {
              if (tk.value === '?') return true;
              if (tk.value === ';' || tk.value === ':') return false;
            }
          } else if (dp === 0 && db === 0 && dc === 0 && tk.type === 'ident') {
            if (tk.value === 'case' || tk.value === 'default') return false;
          }
        }
        return false;
      }
      if (UNARY_OR_BIN_PREV.has(prev.value)) return true;
    }
    if (prev.type === 'ident') {
      if (OBJ_PREV_KW.has(prev.value)) return true;
    }
    return false;
  }

  function parseBindingPattern(scope, kind, startIdx, endIdx) {
    // Walks a binding pattern (identifier, `[a, b = expr]`, `{ k: v, short = expr }`)
    // Returns index after pattern. Adds decls for binding targets and refs for default exprs & computed keys.
    let i = startIdx;
    while (i <= endIdx) {
      const t = tokens[i];
      if (t.type === 'punct' && t.value === '...') {
        i++;
        continue;
      }
      if (t.type === 'ident') {
        addDecl(scope, t.value, kind, i, false);
        i++;
        if (i <= endIdx && tokens[i].value === '=') {
          i = skipDefaultExpr(scope, i + 1, endIdx);
        }
        return i;
      }
      if (t.type === 'punct' && t.value === '[') {
        const closeB = findMatchingClose(tokens, i);
        if (closeB === -1 || closeB > endIdx) return endIdx + 1;
        let p = i + 1;
        while (p < closeB) {
          if (tokens[p].value === ',') {
            p++;
            continue;
          }
          p = parseBindingPattern(scope, kind, p, closeB - 1);
          if (p < closeB && tokens[p].value === ',') p++;
          else if (p < closeB) p++;
        }
        i = closeB + 1;
        if (i <= endIdx && tokens[i].value === '=') {
          i = skipDefaultExpr(scope, i + 1, endIdx);
        }
        return i;
      }
      if (t.type === 'punct' && t.value === '{') {
        const closeC = findMatchingClose(tokens, i);
        if (closeC === -1 || closeC > endIdx) return endIdx + 1;
        let p = i + 1;
        while (p < closeC) {
          if (tokens[p].value === ',') {
            p++;
            continue;
          }
          if (tokens[p].value === '...') {
            p++;
            if (p < closeC && tokens[p].type === 'ident') {
              addDecl(scope, tokens[p].value, kind, p, false);
              p++;
            }
            continue;
          }
          // Computed property key `{ [expr]: target }`
          if (tokens[p].value === '[') {
            const closeK = findMatchingClose(tokens, p);
            if (closeK !== -1 && closeK < closeC) {
              scanRange(scope, p + 1, closeK - 1);
              p = closeK + 1;
              if (p < closeC && tokens[p].value === ':') {
                p = parseBindingPattern(scope, kind, p + 1, closeC - 1);
              }
              continue;
            }
          }
          // Property key `key: target` vs shorthand `key` / `key = default`
          const next = tokens[p + 1];
          if (next && next.value === ':') {
            // Property key is NOT a binding or reference
            p = parseBindingPattern(scope, kind, p + 2, closeC - 1);
            continue;
          }
          if (tokens[p].type === 'ident') {
            addDecl(scope, tokens[p].value, kind, p, true);
            p++;
            if (p < closeC && tokens[p].value === '=') {
              p = skipDefaultExpr(scope, p + 1, closeC - 1);
            }
            continue;
          }
          p++;
        }
        i = closeC + 1;
        if (i <= endIdx && tokens[i].value === '=') {
          i = skipDefaultExpr(scope, i + 1, endIdx);
        }
        return i;
      }
      return i + 1;
    }
    return i;
  }

  function skipDefaultExpr(scope, startIdx, endIdx) {
    let depthP = 0;
    let depthB = 0;
    let depthC = 0;
    let i = startIdx;
    while (i <= endIdx) {
      const v = tokens[i].value;
      if (tokens[i].type === 'punct') {
        if (v === '(') depthP++;
        else if (v === ')') { if (depthP === 0) break; depthP--; }
        else if (v === '[') depthB++;
        else if (v === ']') { if (depthB === 0) break; depthB--; }
        else if (v === '{') depthC++;
        else if (v === '}') { if (depthC === 0) break; depthC--; }
        else if (v === ',' && depthP === 0 && depthB === 0 && depthC === 0) break;
      }
      i++;
    }
    if (i > startIdx) scanRange(scope, startIdx, i - 1);
    return i;
  }

  function parseParamList(fnScope, openParen, closeParen) {
    let p = openParen + 1;
    while (p < closeParen) {
      if (tokens[p].value === ',') {
        p++;
        continue;
      }
      p = parseBindingPattern(fnScope, 'param', p, closeParen - 1);
      if (p < closeParen && tokens[p].value === ',') p++;
      else if (p < closeParen) p++;
    }
  }

  function findArrowExprEnd(startIdx, limitIdx) {
    let depthP = 0;
    let depthB = 0;
    let depthC = 0;
    let i = startIdx;
    while (i <= limitIdx) {
      const t = tokens[i];
      if (i > startIdx && depthP === 0 && depthB === 0 && depthC === 0 && t.nlBefore) {
        const prev = tokens[i - 1];
        const prevCont =
          (prev.type === 'punct' && UNARY_OR_BIN_PREV.has(prev.value) && prev.value !== ')' && prev.value !== ']' && prev.value !== '}') ||
          (prev.type === 'ident' && EXPR_PREV_KW.has(prev.value));
        const nextCont =
          (t.type === 'punct' && NO_ASI_BEFORE_NEXT.has(t.value)) ||
          (t.type === 'ident' && CONTINUES_STMT_KW.has(t.value));
        if (!prevCont && !nextCont) break;
      }
      if (t.type === 'punct') {
        const v = t.value;
        if (v === '(') depthP++;
        else if (v === ')') { if (depthP === 0) break; depthP--; }
        else if (v === '[') depthB++;
        else if (v === ']') { if (depthB === 0) break; depthB--; }
        else if (v === '{') depthC++;
        else if (v === '}') { if (depthC === 0) break; depthC--; }
        else if ((v === ',' || v === ';' || v === ':') && depthP === 0 && depthB === 0 && depthC === 0) {
          break;
        }
      }
      i++;
    }
    return i - 1;
  }

  // Track object-literal brace positions using a stack during scanRange
  function scanRange(scope, startIdx, endIdx, isExpr = false) {
    let i = startIdx;
    while (i <= endIdx) {
      const t = tokens[i];

      if (t.type === 'ident' && (t.value === 'eval' || t.value === 'with')) {
        let s = scope;
        while (s) { s.hasWithOrEval = true; s = s.parent; }
      }

      // 1. `function [*] [name](...) { ... }`
      if (t.type === 'ident' && t.value === 'function') {
        const prev = i > 0 ? tokens[i - 1] : null;
        const isFnExpr = Boolean(
          prev &&
          ((prev.type === 'punct' && UNARY_OR_BIN_PREV.has(prev.value) && prev.value !== ';' && prev.value !== '{' && prev.value !== '}') ||
            (prev.type === 'ident' && EXPR_PREV_KW.has(prev.value)))
        );
        let p = i + 1;
        if (p <= endIdx && tokens[p].value === '*') p++;
        let nameIdx = -1;
        if (p <= endIdx && tokens[p].type === 'ident') {
          nameIdx = p;
          p++;
        }
        if (p <= endIdx && tokens[p].value === '(') {
          const closeP = findMatchingClose(tokens, p);
          if (closeP !== -1 && closeP < endIdx && tokens[closeP + 1]?.value === '{') {
            const closeB = findMatchingClose(tokens, closeP + 1);
            if (closeB !== -1 && closeB <= endIdx) {
              const fnScope = makeScope('fn', scope, p);
              fnScope.end = closeB;
              if (nameIdx !== -1) {
                addDecl(isFnExpr ? fnScope : scope, tokens[nameIdx].value, 'fn', nameIdx, false);
              }
              parseParamList(fnScope, p, closeP);
              scanRange(fnScope, closeP + 2, closeB - 1, false);
              i = closeB + 1;
              continue;
            }
          }
        }
      }

      // 2. Arrow function: `(...) => ...`
      if (t.type === 'punct' && t.value === '(') {
        const closeP = findMatchingClose(tokens, i);
        if (closeP !== -1 && closeP < endIdx && tokens[closeP + 1]?.value === '=>') {
          const fnScope = makeScope('fn', scope, i);
          parseParamList(fnScope, i, closeP);
          const bodyStart = closeP + 2;
          if (bodyStart <= endIdx && tokens[bodyStart].value === '{') {
            const closeB = findMatchingClose(tokens, bodyStart);
            if (closeB !== -1 && closeB <= endIdx) {
              fnScope.end = closeB;
              scanRange(fnScope, bodyStart + 1, closeB - 1, false);
              i = closeB + 1;
              continue;
            }
          } else if (bodyStart <= endIdx) {
            const exprEnd = findArrowExprEnd(bodyStart, endIdx);
            fnScope.end = exprEnd;
            scanRange(fnScope, bodyStart, exprEnd, false);
            i = exprEnd + 1;
            continue;
          }
        }
      }

      // 3. Single-param arrow function: `ident => ...`
      if (t.type === 'ident' && i + 1 <= endIdx && tokens[i + 1].value === '=>') {
        const fnScope = makeScope('fn', scope, i);
        addDecl(fnScope, t.value, 'param', i, false);
        const bodyStart = i + 2;
        if (bodyStart <= endIdx && tokens[bodyStart].value === '{') {
          const closeB = findMatchingClose(tokens, bodyStart);
          if (closeB !== -1 && closeB <= endIdx) {
            fnScope.end = closeB;
            scanRange(fnScope, bodyStart + 1, closeB - 1, false);
            i = closeB + 1;
            continue;
          }
        } else if (bodyStart <= endIdx) {
          const exprEnd = findArrowExprEnd(bodyStart, endIdx);
          fnScope.end = exprEnd;
          scanRange(fnScope, bodyStart, exprEnd, false);
          i = exprEnd + 1;
          continue;
        }
      }

      // 4. `class [Name] [extends Expr] { ... }`
      if (t.type === 'ident' && t.value === 'class') {
        let p = i + 1;
        if (p <= endIdx && tokens[p].type === 'ident' && tokens[p].value !== 'extends') {
          addDecl(scope, tokens[p].value, 'let', p, false);
          p++;
        }
        if (p <= endIdx && tokens[p].type === 'ident' && tokens[p].value === 'extends') {
          p++;
          const extStart = p;
          let dp = 0, db = 0, dc = 0;
          while (p <= endIdx) {
            const v = tokens[p].value;
            if (tokens[p].type === 'punct') {
              if (v === '{' && dp === 0 && db === 0 && dc === 0) break;
              if (v === '(') dp++;
              else if (v === ')') dp--;
              else if (v === '[') db++;
              else if (v === ']') db--;
              else if (v === '{') dc++;
              else if (v === '}') dc--;
            }
            p++;
          }
          if (p > extStart) scanRange(scope, extStart, p - 1, true);
        }
        if (p <= endIdx && tokens[p].value === '{') {
          const closeC = findMatchingClose(tokens, p);
          if (closeC !== -1 && closeC <= endIdx) {
            // Scan class body: methods have params + body, fields have `= init`
            let m = p + 1;
            while (m < closeC) {
              if (tokens[m].value === '(') {
                const cp = findMatchingClose(tokens, m);
                if (cp !== -1 && cp < closeC && tokens[cp + 1]?.value === '{') {
                  const cb = findMatchingClose(tokens, cp + 1);
                  if (cb !== -1 && cb < closeC) {
                    const mScope = makeScope('fn', scope, m);
                    mScope.end = cb;
                    parseParamList(mScope, m, cp);
                    scanRange(mScope, cp + 2, cb - 1, false);
                    m = cb + 1;
                    continue;
                  }
                }
              }
              if (tokens[m].value === '=') {
                const { end } = findConstStmtEnd(tokens, m + 1, closeC);
                scanRange(scope, m + 1, end, false);
                m = end + 1;
                continue;
              }
              m++;
            }
            i = closeC + 1;
            continue;
          }
        }
      }

      // 5. `for (let/const/var ...; ...; ...) { ... }` -> wrap in block scope
      if (t.type === 'ident' && t.value === 'for') {
        let p = i + 1;
        if (p <= endIdx && tokens[p].type === 'ident' && tokens[p].value === 'await') p++;
        if (p <= endIdx && tokens[p].value === '(') {
          const closeP = findMatchingClose(tokens, p);
          if (closeP !== -1 && closeP <= endIdx) {
            const forScope = makeScope('block', scope, i);
            scanRange(forScope, p + 1, closeP - 1, false);
            const bodyStart = closeP + 1;
            if (bodyStart <= endIdx && tokens[bodyStart].value === '{') {
              const closeB = findMatchingClose(tokens, bodyStart);
              if (closeB !== -1 && closeB <= endIdx) {
                forScope.end = closeB;
                scanRange(forScope, bodyStart + 1, closeB - 1, false);
                i = closeB + 1;
                continue;
              }
            } else if (bodyStart <= endIdx) {
              const end = findSingleStmtEnd(tokens, bodyStart, endIdx + 1);
              forScope.end = end;
              scanRange(forScope, bodyStart, end, false);
              i = end + 1;
              continue;
            }
          }
        }
      }

      // 6. `catch (err) { ... }`
      if (t.type === 'ident' && t.value === 'catch') {
        let p = i + 1;
        let paramOpen = -1;
        let paramClose = -1;
        if (p <= endIdx && tokens[p].value === '(') {
          paramOpen = p;
          paramClose = findMatchingClose(tokens, p);
          if (paramClose !== -1) p = paramClose + 1;
        }
        if (p <= endIdx && tokens[p].value === '{') {
          const closeB = findMatchingClose(tokens, p);
          if (closeB !== -1 && closeB <= endIdx) {
            const catchScope = makeScope('block', scope, i);
            catchScope.end = closeB;
            if (paramOpen !== -1) parseParamList(catchScope, paramOpen, paramClose);
            scanRange(catchScope, p + 1, closeB - 1, false);
            i = closeB + 1;
            continue;
          }
        }
      }

      // 7. Variable declarations: `const` / `let` / `var`
      if (
        t.type === 'ident' &&
        (t.value === 'const' || t.value === 'let' || t.value === 'var') &&
        !(i > 0 && tokens[i - 1].type === 'punct' && (tokens[i - 1].value === '.' || tokens[i - 1].value === '?.'))
      ) {
        const kind = t.value;
        const { end } = findConstStmtEnd(tokens, i + 1, endIdx + 1);
        let p = i + 1;
        while (p <= end) {
          if (tokens[p].value === ';' || tokens[p].value === ',') {
            p++;
            continue;
          }
          p = parseBindingPattern(scope, kind, p, end);
          if (p <= end && tokens[p].type === 'ident' && (tokens[p].value === 'in' || tokens[p].value === 'of')) {
            scanRange(scope, p + 1, end, true);
            break;
          }
          if (p <= end && tokens[p].value === ',') {
            p++;
          } else {
            break;
          }
        }
        i = end + 1;
        continue;
      }

      // 8. Braces `{ ... }`: distinguish object literal vs block scope
      if (t.type === 'punct' && t.value === '{') {
        const closeB = findMatchingClose(tokens, i);
        if (closeB !== -1 && closeB <= endIdx) {
          if (isObjectLiteralBrace(i, startIdx, isExpr)) {
            // Object literal body: handle properties, methods, spread, shorthand `{ longName }`
            scanObjectLiteral(scope, i + 1, closeB - 1);
          } else {
            const blkScope = makeScope('block', scope, i);
            blkScope.end = closeB;
            scanRange(blkScope, i + 1, closeB - 1, false);
          }
          i = closeB + 1;
          continue;
        }
      }

      // 9. Identifier reference
      if (t.type === 'ident') {
        const prev = i > 0 ? tokens[i - 1] : null;
        const next = i + 1 < n ? tokens[i + 1] : null;
        const isMember = prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.');
        const isLabel = next && next.value === ':' && prev && (prev.value === ';' || prev.value === '{' || prev.value === '}');
        if (!isMember && !isLabel && !KEYWORDS.has(t.value) && !t.value.startsWith('#')) {
          scope.refs.push({ idx: i, name: t.value, isShorthandProp: false });
        }
      }

      i++;
    }
  }

  function scanObjectLiteral(scope, startIdx, endIdx) {
    let i = startIdx;
    while (i <= endIdx) {
      const t = tokens[i];
      if (t.value === ',') {
        i++;
        continue;
      }
      // Spread `{ ...expr }`
      if (t.value === '...') {
        const exprStart = i + 1;
        const exprEnd = findObjPropEnd(exprStart, endIdx);
        scanRange(scope, exprStart, exprEnd, false);
        i = exprEnd + 1;
        continue;
      }
      // Optional `async` / `get` / `set` / `*` before method
      let p = i;
      if (
        tokens[p]?.type === 'ident' &&
        (tokens[p].value === 'async' || tokens[p].value === 'get' || tokens[p].value === 'set') &&
        p + 1 <= endIdx &&
        tokens[p + 1].value !== ':' &&
        tokens[p + 1].value !== ',' &&
        tokens[p + 1].value !== '('
      ) {
        p++;
      }
      if (p <= endIdx && tokens[p].value === '*') p++;

      // Computed key `{ [expr]: val }` or `{ [expr]() {} }`
      if (p <= endIdx && tokens[p].value === '[') {
        const closeK = findMatchingClose(tokens, p);
        if (closeK !== -1 && closeK <= endIdx) {
          scanRange(scope, p + 1, closeK - 1, false);
          p = closeK + 1;
        }
      } else if (p <= endIdx && (tokens[p].type === 'ident' || tokens[p].type === 'str' || tokens[p].type === 'num')) {
        const next = tokens[p + 1];
        // Shorthand property `{ longName }` or `{ longName, ... }`
        if (p === i && tokens[p].type === 'ident' && (!next || next.value === ',' || p === endIdx)) {
          if (!KEYWORDS.has(tokens[p].value)) {
            scope.refs.push({ idx: p, name: tokens[p].value, isShorthandProp: true });
          }
          i = p + 1;
          continue;
        }
        p++;
      }

      // Method shorthand `foo(...) { ... }`
      if (p <= endIdx && tokens[p].value === '(') {
        const closeP = findMatchingClose(tokens, p);
        if (closeP !== -1 && closeP < endIdx && tokens[closeP + 1]?.value === '{') {
          const closeB = findMatchingClose(tokens, closeP + 1);
          if (closeB !== -1 && closeB <= endIdx) {
            const mScope = makeScope('fn', scope, p);
            mScope.end = closeB;
            parseParamList(mScope, p, closeP);
            scanRange(mScope, closeP + 2, closeB - 1, false);
            i = closeB + 1;
            continue;
          }
        }
      }

      // Standard `key: value`
      if (p <= endIdx && tokens[p].value === ':') {
        const valStart = p + 1;
        const valEnd = findObjPropEnd(valStart, endIdx);
        scanRange(scope, valStart, valEnd, true);
        i = valEnd + 1;
        continue;
      }

      i++;
    }
  }

  function findObjPropEnd(startIdx, endIdx) {
    let depthP = 0;
    let depthB = 0;
    let depthC = 0;
    let i = startIdx;
    while (i <= endIdx) {
      const v = tokens[i].value;
      if (tokens[i].type === 'punct') {
        if (v === '(') depthP++;
        else if (v === ')') depthP--;
        else if (v === '[') depthB++;
        else if (v === ']') depthB--;
        else if (v === '{') depthC++;
        else if (v === '}') depthC--;
        else if (v === ',' && depthP === 0 && depthB === 0 && depthC === 0) break;
      }
      i++;
    }
    return i - 1;
  }

  scanRange(rootScope, 0, n - 1, false);

  // Resolve references to their declaring scope and mark forbidden names per scope
  // A name N assigned to a declaration in scope S must NOT collide with:
  // 1) Any unmangled identifier (external global or unmangled decl) referenced in S or any descendant of S
  // 2) Any outer mangled name that is referenced inside S or any descendant of S
  // 3) Any other mangled name in S
  const resolvedRefs = new Map(); // declEntry -> [{ idx, isShorthandProp }]
  const scopeCapturedOuterDecls = new Map(); // scope -> Set<declEntry>
  const scopeFreeNames = new Map(); // scope -> Set<string>

  function getSet(map, key) {
    let s = map.get(key);
    if (!s) { s = new Set(); map.set(key, s); }
    return s;
  }

  function resolveWalk(scope) {
    for (const ref of scope.refs) {
      let cur = scope;
      let foundScope = null;
      let foundDecl = null;
      while (cur) {
        if (cur.decls.has(ref.name)) {
          foundScope = cur;
          foundDecl = cur.decls.get(ref.name);
          break;
        }
        cur = cur.parent;
      }
      if (foundDecl && !foundScope.hasWithOrEval) {
        let list = resolvedRefs.get(foundDecl);
        if (!list) { list = []; resolvedRefs.set(foundDecl, list); }
        list.push(ref);
        // Mark every intermediate scope between ref's scope and foundScope as capturing foundDecl
        let walk = scope;
        while (walk && walk !== foundScope) {
          getSet(scopeCapturedOuterDecls, walk).add(foundDecl);
          walk = walk.parent;
        }
      } else {
        // Free/external name: forbid this name in this scope and all ancestors up to root
        let walk = scope;
        while (walk) {
          getSet(scopeFreeNames, walk).add(ref.name);
          walk = walk.parent;
        }
      }
    }
    // Also record every unmangled decl (1-char names or in with/eval scopes) as reserved in ancestor scopes
    for (const [name, decl] of scope.decls.entries()) {
      if (scope.hasWithOrEval || name.length <= 1) {
        let walk = scope;
        while (walk) {
          getSet(scopeFreeNames, walk).add(name);
          walk = walk.parent;
        }
        decl.unmangled = true;
      }
    }
    for (const ch of scope.children) resolveWalk(ch);
  }
  resolveWalk(rootScope);

  // Propagate child free names and child captured outer names upward so parent scopes never pick a name
  // that shadows an inner unmangled local (e.g. `{ a = outerDefault }`).
  const subtreeReservedNames = new Map();
  function collectSubtreeReserved(scope) {
    const res = new Set(scopeFreeNames.get(scope) || []);
    for (const [name, decl] of scope.decls.entries()) {
      if (decl.unmangled) res.add(name);
    }
    for (const ch of scope.children) {
      const childRes = collectSubtreeReserved(ch);
      for (const name of childRes) res.add(name);
    }
    subtreeReservedNames.set(scope, res);
    return res;
  }
  collectSubtreeReserved(rootScope);

  // Assign mangled names top-down
  const declAssigned = new Map(); // declEntry -> newName
  const tokenReplacements = new Map(); // tokenIdx -> { newName, expandShorthand: boolean }

  function assignWalk(scope, ancestorAssigned) {
    const forbidden = new Set(subtreeReservedNames.get(scope) || []);
    // Any outer decl captured inside this scope or its descendants cannot be shadowed
    const captured = scopeCapturedOuterDecls.get(scope);
    if (captured) {
      for (const d of captured) {
        forbidden.add(declAssigned.get(d) || d.name);
      }
    }
    // Also avoid colliding with already-assigned or unmangled outer names captured by children
    for (const ch of scope.children) {
      const chCap = scopeCapturedOuterDecls.get(ch);
      if (chCap) {
        for (const d of chCap) {
          forbidden.add(declAssigned.get(d) || d.name);
        }
      }
    }
    // Also avoid names already assigned in ancestor scopes if this scope itself is a block inside same function
    if (scope.kind === 'block') {
      for (const name of ancestorAssigned) forbidden.add(name);
    }

    // Sort decls in this scope by frequency (most references get 1-char names first)
    const declList = [];
    const localAssigned = new Set(scope.kind === 'block' ? ancestorAssigned : []);
    for (const decl of scope.decls.values()) {
      if (decl.unmangled || scope.hasWithOrEval) {
        localAssigned.add(decl.name);
        continue;
      }
      const refs = resolvedRefs.get(decl) || [];
      declList.push({ decl, score: decl.indices.length + refs.length });
    }
    declList.sort((a, b) => b.score - a.score);

    let candIdx = 0;

    for (const { decl } of declList) {
      let shortName;
      while (true) {
        shortName = indexToMangleName(candIdx++);
        if (RESERVED_MANGLE.has(shortName) || forbidden.has(shortName) || localAssigned.has(shortName)) {
          continue;
        }
        break;
      }
      // Only mangle if strictly shorter (or equal length avoided)
      if (shortName.length >= decl.name.length) {
        decl.unmangled = true;
        localAssigned.add(decl.name);
        continue;
      }
      declAssigned.set(decl, shortName);
      localAssigned.add(shortName);

      for (const idx of decl.indices) {
        tokenReplacements.set(idx, {
          newName: shortName,
          origName: decl.name,
          expandShorthand: decl.shorthandIdxs.has(idx),
        });
      }
      const refs = resolvedRefs.get(decl) || [];
      for (const ref of refs) {
        tokenReplacements.set(ref.idx, {
          newName: shortName,
          origName: decl.name,
          expandShorthand: ref.isShorthandProp,
        });
      }
    }

    for (const ch of scope.children) {
      assignWalk(ch, localAssigned);
    }
  }
  assignWalk(rootScope, new Set());

  if (tokenReplacements.size === 0) return tokens;

  const out = [];
  for (let i = 0; i < n; i++) {
    const rep = tokenReplacements.get(i);
    if (!rep) {
      out.push(tokens[i]);
    } else if (rep.expandShorthand) {
      out.push({ ...tokens[i], value: rep.origName });
      out.push({ type: 'punct', value: ':', line: tokens[i].line, nlBefore: false });
      out.push({ ...tokens[i], value: rep.newName, nlBefore: false });
    } else {
      out.push({ ...tokens[i], value: rep.newName });
    }
  }
  return out;
}

// --- Constant folding: `undefined` -> `void 0`, `true` -> `!0`, `false` -> `!1` ---
function collectShadowedUndefinedRanges(tokens) {
  const ranges = [];
  const n = tokens.length;
  function paramHasUndefined(openP, closeP) {
    for (let k = openP + 1; k < closeP; k++) {
      if (tokens[k].type === 'ident' && tokens[k].value === 'undefined') {
        const prev = tokens[k - 1];
        if (!prev || (prev.value !== '.' && prev.value !== '?.')) return true;
      }
    }
    return false;
  }
  for (let i = 0; i < n; i++) {
    const t = tokens[i];
    // `undefined => ...`
    if (t.type === 'ident' && t.value === 'undefined' && tokens[i + 1]?.value === '=>') {
      const bodyStart = i + 2;
      if (tokens[bodyStart]?.value === '{') {
        const cb = findMatchingClose(tokens, bodyStart);
        if (cb !== -1) ranges.push([i, cb]);
      } else if (bodyStart < n) {
        const end = findConstStmtEnd(tokens, bodyStart, n).end;
        ranges.push([i, end]);
      }
    }
    // `(... undefined ...) => ...` or `function ...(... undefined ...) { ... }` or `catch (undefined) { ... }`
    if (t.type === 'punct' && t.value === '(') {
      const cp = findMatchingClose(tokens, i);
      if (cp !== -1 && paramHasUndefined(i, cp)) {
        if (tokens[cp + 1]?.value === '=>') {
          const bodyStart = cp + 2;
          if (tokens[bodyStart]?.value === '{') {
            const cb = findMatchingClose(tokens, bodyStart);
            if (cb !== -1) ranges.push([i, cb]);
          } else if (bodyStart < n) {
            // Arrow expression body ends at unmatched `)`, `]`, `}`, `,`, `;`
            let dp = 0, db = 0, dc = 0, k = bodyStart;
            while (k < n) {
              const v = tokens[k].value;
              if (tokens[k].type === 'punct') {
                if (v === '(') dp++;
                else if (v === ')') { if (dp === 0) break; dp--; }
                else if (v === '[') db++;
                else if (v === ']') { if (db === 0) break; db--; }
                else if (v === '{') dc++;
                else if (v === '}') { if (dc === 0) break; dc--; }
                else if ((v === ',' || v === ';') && dp === 0 && db === 0 && dc === 0) break;
              }
              k++;
            }
            ranges.push([i, k - 1]);
          }
        } else if (tokens[cp + 1]?.value === '{') {
          const cb = findMatchingClose(tokens, cp + 1);
          if (cb !== -1) ranges.push([i, cb]);
        }
      }
    }
    // `const/let/var undefined = ...`
    if (t.type === 'ident' && (t.value === 'const' || t.value === 'let' || t.value === 'var') && tokens[i + 1]?.type === 'ident' && tokens[i + 1].value === 'undefined') {
      ranges.push([i, n - 1]);
    }
  }
  return ranges;
}

function foldConstants(tokens) {
  const n = tokens.length;
  const out = [];
  const shadowedUndefinedRanges = collectShadowedUndefinedRanges(tokens);
  const isUndefinedShadowed = (idx) => {
    for (let r = 0; r < shadowedUndefinedRanges.length; r++) {
      if (idx >= shadowedUndefinedRanges[r][0] && idx <= shadowedUndefinedRanges[r][1]) return true;
    }
    return false;
  };
  // Track braces/parens to know when we're inside a class body (avoid folding class field names `true = 11` / `undefined`)
  const braceStack = []; // 'class' | 'obj' | 'block'
  let pendingClassBody = false;

  for (let i = 0; i < n; i++) {
    const t = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    const next = i + 1 < n ? tokens[i + 1] : null;

    if (t.type === 'ident' && t.value === 'class') {
      pendingClassBody = true;
    } else if (t.type === 'punct' && t.value === '{') {
      if (pendingClassBody) {
        braceStack.push('class');
        pendingClassBody = false;
      } else {
        const isObj = Boolean(
          prev &&
          ((prev.type === 'punct' && UNARY_OR_BIN_PREV.has(prev.value) && prev.value !== ';' && prev.value !== '{' && prev.value !== '}' && prev.value !== '=>') ||
            (prev.type === 'ident' && OBJ_PREV_KW.has(prev.value)))
        );
        braceStack.push(isObj ? 'obj' : 'block');
      }
    } else if (t.type === 'punct' && t.value === '}') {
      braceStack.pop();
    }

    const inClassBody = braceStack.length > 0 && braceStack[braceStack.length - 1] === 'class';
    const inObjLiteral = braceStack.length > 0 && braceStack[braceStack.length - 1] === 'obj';

    if (t.type === 'ident' && (t.value === 'true' || t.value === 'false' || t.value === 'undefined')) {
      const isMember = prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.');
      const isObjKey = next && next.type === 'punct' && next.value === ':' && prev && (prev.value === '{' || prev.value === ',');
      const isPostfixTarget = next && next.type === 'punct' && (next.value === '.' || next.value === '?.' || next.value === '[' || next.value === '(');
      const isDeclOrParam =
        t.value === 'undefined' &&
        (isUndefinedShadowed(i) ||
          (prev && prev.type === 'punct' && (prev.value === '(' || prev.value === ',') && next && (next.value === ')' || next.value === ',' || next.value === '=')) ||
          (inObjLiteral && prev && (prev.value === '{' || prev.value === ',') && next && (next.value === '}' || next.value === ',')) ||
          (prev && prev.type === 'ident' && (prev.value === 'const' || prev.value === 'let' || prev.value === 'var' || prev.value === 'function')));
      const isClassFieldName =
        inClassBody &&
        (!prev || prev.nlBefore || prev.value === '{' || prev.value === ';' || (prev.type === 'ident' && prev.value === 'static'));

      if (!isMember && !isObjKey && !isPostfixTarget && !isDeclOrParam && !isClassFieldName) {
        if (t.value === 'undefined') {
          // Ensure `void 0` doesn't get parsed differently if preceded by `typeof` or unary/postfix
          if (!(prev && prev.type === 'ident' && prev.value === 'typeof')) {
            out.push({ type: 'ident', value: 'void', line: t.line, nlBefore: t.nlBefore });
            out.push({ type: 'num', value: '0', line: t.line, nlBefore: false });
            continue;
          }
        } else {
          // Fold `true` -> `!0`, `false` -> `!1` (safe in value positions including ternary `? true : false`)
          const safePrev =
            !prev ||
            (prev.type === 'punct' && UNARY_OR_BIN_PREV.has(prev.value)) ||
            (prev.type === 'ident' && EXPR_PREV_KW.has(prev.value));
          if (safePrev && !(prev && prev.type === 'ident' && prev.value === 'typeof')) {
            out.push({ type: 'punct', value: '!', line: t.line, nlBefore: t.nlBefore });
            out.push({ type: 'num', value: t.value === 'true' ? '0' : '1', line: t.line, nlBefore: false });
            continue;
          }
        }
      }
    }

    out.push(t);
  }
  return out;
}

// --- Emit compact JS preserving ASI & statement/expression block boundaries ---
function classifyClosingBraces(tokens) {
  // Returns Set of indices of `}` that close statement blocks or function declarations (no ASI needed after them)
  const stmtBlockCloses = new Set();
  const stack = []; // 'stmt' | 'expr'

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== 'punct') continue;
    if (t.value === '{') {
      const prev = i > 0 ? tokens[i - 1] : null;
      let kind = 'stmt';

      if (prev) {
        if (prev.type === 'punct') {
          if (prev.value === '=>') {
            kind = 'expr';
          } else if (prev.value === ')') {
            // Find matching `(` to determine if this is `if/for/while/switch/with/catch` or `function` decl vs expr
            let openP = -1;
            let depth = 0;
            for (let k = i - 1; k >= 0; k--) {
              if (tokens[k].type === 'punct') {
                if (tokens[k].value === ')') depth++;
                else if (tokens[k].value === '(') {
                  depth--;
                  if (depth === 0) { openP = k; break; }
                }
              }
            }
            if (openP > 0) {
              const b1 = tokens[openP - 1];
              if (b1.type === 'ident' && (b1.value === 'if' || b1.value === 'for' || b1.value === 'while' || b1.value === 'switch' || b1.value === 'with' || b1.value === 'catch')) {
                kind = 'stmt';
              } else {
                // Check for `[async] function [*] [name] (...) {`
                let fnKw = -1;
                if (b1.type === 'ident' && b1.value === 'function') fnKw = openP - 1;
                else if (b1.value === '*' && openP >= 2 && tokens[openP - 2].value === 'function') fnKw = openP - 2;
                else if (b1.type === 'ident' && openP >= 2 && tokens[openP - 2].value === 'function') fnKw = openP - 2;
                else if (b1.type === 'ident' && openP >= 3 && tokens[openP - 2].value === '*' && tokens[openP - 3].value === 'function') fnKw = openP - 3;

                if (fnKw !== -1) {
                  let startFn = fnKw;
                  if (startFn > 0 && tokens[startFn - 1].type === 'ident' && tokens[startFn - 1].value === 'async') {
                    startFn -= 1;
                  }
                  const beforeFn = startFn > 0 ? tokens[startFn - 1] : null;
                  const isDecl =
                    !beforeFn ||
                    (beforeFn.type === 'punct' && (beforeFn.value === ';' || beforeFn.value === '{' || beforeFn.value === '}')) ||
                    (beforeFn.type === 'ident' && beforeFn.value === 'export');
                  kind = isDecl ? 'stmt' : 'expr';
                } else {
                  // Object method or class method
                  kind = 'expr';
                }
              }
            }
          } else if (UNARY_OR_BIN_PREV.has(prev.value) && prev.value !== ';' && prev.value !== '{' && prev.value !== '}') {
            kind = 'expr';
          }
        } else if (prev.type === 'ident') {
          if (prev.value === 'else' || prev.value === 'try' || prev.value === 'finally' || prev.value === 'do') {
            kind = 'stmt';
          } else if (EXPR_PREV_KW.has(prev.value)) {
            kind = 'expr';
          }
        }
      }

      stack.push(kind);
    } else if (t.value === '}') {
      const kind = stack.pop();
      if (kind === 'stmt') stmtBlockCloses.add(i);
    }
  }

  return stmtBlockCloses;
}

function needsSpace(prev, curr) {
  if (!prev) return false;
  if (isWordLike(prev) && isWordLike(curr)) return true;
  // Integer member access `1 .toString()`: prevent `1.toString()`
  if (prev.type === 'num' && curr.type === 'punct' && curr.value === '.' && !prev.value.includes('.') && !prev.value.includes('e') && !prev.value.includes('E') && !prev.value.includes('x') && !prev.value.includes('X') && !prev.value.includes('n')) {
    return true;
  }
  // Prevent `+ +` -> `++`, `- -` -> `--`, `/ /` -> `//`, `/ *` -> `/*`
  if (prev.type === 'punct' && curr.type === 'punct') {
    const a = prev.value;
    const b = curr.value;
    if ((a === '+' || a === '++') && (b === '+' || b === '++')) return true;
    if ((a === '-' || a === '--') && (b === '-' || b === '--')) return true;
    if (a === '/' && (b === '/' || b === '*')) return true;
  }
  // `return /re/` or `return .5` doesn't need space unless ident + num (`.5` starts with `.`, so `return.5` is invalid!)
  if (prev.type === 'ident' && curr.type === 'num' && curr.value.startsWith('.')) return true;
  if (prev.type === 'ident' && curr.type === 'regex') return true;
  return false;
}

function needsNewline(prev, curr, prevIdx, stmtBlockCloses) {
  if (!prev || !curr.nlBefore) return false;
  // Never drop newline after `return`, `throw`, `break`, `continue`, `yield` when followed by an expression on next line
  if (prev.type === 'ident' && (prev.value === 'return' || prev.value === 'throw' || prev.value === 'break' || prev.value === 'continue' || prev.value === 'yield')) {
    if (curr.value !== ';' && curr.value !== '}') return true;
  }
  // Never drop newline before `++` or `--` (restricted production)
  if (curr.type === 'punct' && (curr.value === '++' || curr.value === '--')) return true;
  // Drop newline after `;`, `{`, `,`, `:` or after statement block `}`
  if (prev.type === 'punct') {
    if (prev.value === ';' || prev.value === '{' || prev.value === ',' || prev.value === '(' || prev.value === '[') return false;
    if (prev.value === '}' && stmtBlockCloses.has(prevIdx)) return false;
    if (UNARY_OR_BIN_PREV.has(prev.value) && prev.value !== ')' && prev.value !== ']' && prev.value !== '}') return false;
  }
  if (curr.type === 'punct') {
    if (curr.value === ';' || curr.value === '}' || curr.value === ')' || curr.value === ']' || curr.value === ',' || curr.value === ':') return false;
    if (NO_ASI_BEFORE_NEXT.has(curr.value)) return false;
  }
  if (curr.type === 'ident' && CONTINUES_STMT_KW.has(curr.value)) return false;
  if (prev.type === 'ident' && EXPR_PREV_KW.has(prev.value)) return false;
  // Otherwise preserve newline for ASI safety
  return true;
}

export function minifyJs(source) {
  if (!source || typeof source !== 'string') return '';
  let tokens = tokenizeJs(source);
  if (tokens.length === 0) return '';

  tokens = stripDeadTopLevelInIife(tokens);
  tokens = mergeAdjacentDecls(tokens);
  tokens = mangleScopedIdentifiers(tokens);
  tokens = foldConstants(tokens);

  const stmtBlockCloses = classifyClosingBraces(tokens);

  const parts = [];
  for (let i = 0; i < tokens.length; i++) {
    const curr = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    // Strip redundant semicolon right before `}` (never strip empty loop/if/else/label body `;`)
    if (curr.type === 'punct' && curr.value === ';' && i + 1 < tokens.length && tokens[i + 1].value === '}') {
      let isEmptyBody = false;
      if (prev) {
        if (prev.type === 'ident' && (prev.value === 'else' || prev.value === 'do')) {
          isEmptyBody = true;
        } else if (prev.type === 'punct' && prev.value === ':') {
          isEmptyBody = true;
        } else if (prev.type === 'punct' && prev.value === ')') {
          let dp = 0;
          let openP = -1;
          for (let k = i - 1; k >= 0; k--) {
            if (tokens[k].type === 'punct') {
              if (tokens[k].value === ')') dp++;
              else if (tokens[k].value === '(') {
                dp--;
                if (dp === 0) { openP = k; break; }
              }
            }
          }
          if (openP > 0) {
            let hdr = openP - 1;
            if (tokens[hdr].type === 'ident' && tokens[hdr].value === 'await' && hdr > 0) hdr--;
            if (
              tokens[hdr].type === 'ident' &&
              (tokens[hdr].value === 'if' || tokens[hdr].value === 'for' || tokens[hdr].value === 'while' || tokens[hdr].value === 'with')
            ) {
              isEmptyBody = true;
            }
          }
        }
      }
      if (!isEmptyBody) continue;
    }
    if (prev) {
      if (needsNewline(prev, curr, i - 1, stmtBlockCloses)) {
        parts.push('\n');
      } else if (needsSpace(prev, curr)) {
        parts.push(' ');
      }
    }
    parts.push(curr.value);
  }
  return parts.join('');
}
