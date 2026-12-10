import {
  CONTROL_PAREN_KEYWORDS,
  JS_KEYWORDS,
  OBJ_PREFIX_KEYWORDS,
  OBJ_PREFIX_PUNCTS,
  RESERVED_GLOBALS,
  needsSpaceBetween,
  tokenizeJs,
} from './js-tokenizer.mjs';

const SAFE_NEWLINE_AFTER_TOK = new Set([
  ';', '{', ',', '(', '[', ':', '?', '=', '=>', '.', '?.', '&&', '||', '??',
  '&', '|', '^', '*', '%', '**', '<', '>', '<=', '>=', '==', '!=', '===', '!==',
  '+', '-', '!', '~', '+=', '-=', '*=', '/=', '%=', '&&=', '||=', '??=',
]);
const SAFE_NEWLINE_BEFORE_TOK = new Set(['}', ')', ']', '.', '?.', '&&', '||', '??', ':', ',']);
const NO_NEWLINE_BEFORE_WORDS = new Set(['else', 'catch', 'finally']);
const STMT_BLOCK_KEYWORDS = new Set(['else', 'try', 'finally', 'do', 'catch']);
const DECL_KEYWORDS = new Set(['const', 'let', 'var']);
const NON_ASI_PREV_KEYWORDS = new Set(['new', 'typeof', 'void', 'delete', 'instanceof']);
const UNSAFE_BOOL_NEXT = new Set(['=', '.', '?.', '[', '**', '(']);
const UNSAFE_UNDEF_NEXT = new Set(['=', ':', '.', '?.', '[', '**', '(']);
const METHOD_PREFIX_PUNCTS = new Set(['{', ',', ';', '}', '*']);
const METHOD_PREFIX_WORDS = new Set(['async', 'static', 'get', 'set']);
const PURE_IDENT_LITERALS = new Set(['true', 'false', 'null', 'undefined', 'NaN', 'Infinity']);
const PURE_UNARY_OPS = new Set(['+', '-', '!', '~']);
const PURE_NEW_CTORS = new Set(['Set', 'Map', 'RegExp']);

function isPureExpr(tokens, start, end, matchEnd) {
  let s = start;
  let e = end;
  while (s <= e && tokens[s].type === 'punct' && tokens[s].value === '(' && matchEnd[s] === e) {
    s += 1;
    e -= 1;
  }
  if (s > e) return false;
  const first = tokens[s];
  if (s === e) {
    return (
      first.type === 'num' ||
      first.type === 'str' ||
      first.type === 'regex' ||
      first.type === 'tpl' ||
      (first.type === 'ident' && PURE_IDENT_LITERALS.has(first.value))
    );
  }
  if (first.type === 'punct' && PURE_UNARY_OPS.has(first.value)) {
    return isPureExpr(tokens, s + 1, e, matchEnd);
  }
  // Arrow function: (async)? ident => ... | (async)? (...) => ...
  {
    let p = s;
    if (tokens[p].type === 'ident' && tokens[p].value === 'async' && p + 1 <= e) p += 1;
    if (tokens[p].type === 'ident' && p + 1 <= e && tokens[p + 1].type === 'punct' && tokens[p + 1].value === '=>') {
      return true;
    }
    if (
      tokens[p].type === 'punct' &&
      tokens[p].value === '(' &&
      matchEnd[p] !== -1 &&
      matchEnd[p] < e &&
      tokens[matchEnd[p] + 1].type === 'punct' &&
      tokens[matchEnd[p] + 1].value === '=>'
    ) {
      return true;
    }
    // Function expression: (async)? function (*)? (ident)? (...) { ... }
    if (tokens[p].type === 'ident' && tokens[p].value === 'function') {
      let q = p + 1;
      if (q <= e && tokens[q].type === 'punct' && tokens[q].value === '*') q += 1;
      if (q <= e && tokens[q].type === 'ident') q += 1;
      if (q <= e && tokens[q].type === 'punct' && tokens[q].value === '(') {
        const cp = matchEnd[q];
        if (cp !== -1 && cp + 1 <= e && tokens[cp + 1].type === 'punct' && tokens[cp + 1].value === '{' && matchEnd[cp + 1] === e) {
          return true;
        }
      }
    }
  }
  // Array literal: [ item, ... ]
  if (first.type === 'punct' && first.value === '[' && matchEnd[s] === e) {
    let itemStart = s + 1;
    for (let i = s + 1; i <= e; i++) {
      const t = tokens[i];
      if (i < e && t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{') && matchEnd[i] !== -1) {
        i = matchEnd[i];
        continue;
      }
      if (i === e || (t.type === 'punct' && t.value === ',')) {
        if (itemStart <= i - 1 && !isPureExpr(tokens, itemStart, i - 1, matchEnd)) return false;
        itemStart = i + 1;
      }
    }
    return true;
  }
  // Object literal: { key: val, ... }
  if (first.type === 'punct' && first.value === '{' && matchEnd[s] === e) {
    let i = s + 1;
    while (i < e) {
      const kt = tokens[i];
      if (kt.type !== 'ident' && kt.type !== 'str' && kt.type !== 'num') return false;
      if (i + 1 >= e || tokens[i + 1].type !== 'punct' || tokens[i + 1].value !== ':') return false;
      const valStart = i + 2;
      let valEnd = valStart;
      while (valEnd < e) {
        const vt = tokens[valEnd];
        if (vt.type === 'punct' && vt.value === ',') break;
        if (vt.type === 'punct' && (vt.value === '(' || vt.value === '[' || vt.value === '{') && matchEnd[valEnd] !== -1) {
          valEnd = matchEnd[valEnd] + 1;
          continue;
        }
        valEnd += 1;
      }
      if (!isPureExpr(tokens, valStart, valEnd - 1, matchEnd)) return false;
      i = valEnd < e && tokens[valEnd].value === ',' ? valEnd + 1 : valEnd;
    }
    return true;
  }
  // Object.freeze(pure)
  if (
    s + 4 <= e &&
    first.type === 'ident' && first.value === 'Object' &&
    tokens[s + 1].type === 'punct' && tokens[s + 1].value === '.' &&
    tokens[s + 2].type === 'ident' && tokens[s + 2].value === 'freeze' &&
    tokens[s + 3].type === 'punct' && tokens[s + 3].value === '(' &&
    matchEnd[s + 3] === e
  ) {
    return isPureExpr(tokens, s + 4, e - 1, matchEnd);
  }
  // new Set/Map/RegExp(pureArgs...)
  if (
    s + 3 <= e &&
    first.type === 'ident' && first.value === 'new' &&
    tokens[s + 1].type === 'ident' && PURE_NEW_CTORS.has(tokens[s + 1].value) &&
    tokens[s + 2].type === 'punct' && tokens[s + 2].value === '(' &&
    matchEnd[s + 2] === e
  ) {
    if (s + 3 === e) return true;
    let argStart = s + 3;
    for (let i = s + 3; i <= e; i++) {
      const t = tokens[i];
      if (i < e && t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{') && matchEnd[i] !== -1) {
        i = matchEnd[i];
        continue;
      }
      if (i === e || (t.type === 'punct' && t.value === ',')) {
        if (argStart > i - 1 || !isPureExpr(tokens, argStart, i - 1, matchEnd)) return false;
        argStart = i + 1;
      }
    }
    return true;
  }
  return false;
}

const MANGLE_HEAD = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_$';
const MANGLE_TAIL = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$';

function indexToName(idx) {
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

function createScope(parent, kind) {
  const scope = {
    parent,
    kind,
    children: [],
    bindings: new Map(),
    blockedNames: new Set(),
    capturedOuterBindings: new Set(),
    fixedNames: null,
    unsafe: false,
  };
  if (parent) parent.children.push(scope);
  return scope;
}

function declareBinding(scope, name, isVar) {
  let target = scope;
  if (isVar) {
    while (target.parent && target.kind !== 'fn' && target.kind !== 'root') target = target.parent;
  }
  if (target.kind === 'root') return null;
  let binding = target.bindings.get(name);
  if (!binding) {
    binding = {
      scope: target,
      origName: name,
      refTokens: [],
      shTokens: [],
      skipMangle: false,
      renamed: null,
      forbidden: null,
    };
    target.bindings.set(name, binding);
  }
  return binding;
}

function isAsiBoundary(tok, prev) {
  if (!tok.nlBefore || !prev) return false;
  if (prev.type === 'punct' && (SAFE_NEWLINE_AFTER_TOK.has(prev.value) || prev.value === '=>')) return false;
  if (tok.type === 'punct' && SAFE_NEWLINE_BEFORE_TOK.has(tok.value)) return false;
  return true;
}

function isMemberAccess(prev) {
  return Boolean(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'));
}

function isMethodHead(top, prev, prev2, tok) {
  return (
    (top.kind === 'obj' || top.kind === 'class') &&
    (!prev2 ||
      (top.kind === 'class' && tok.nlBefore) ||
      (prev2.type === 'punct' && METHOD_PREFIX_PUNCTS.has(prev2.value)) ||
      (prev2.type === 'ident' && METHOD_PREFIX_WORDS.has(prev2.value)))
  );
}

function findSingleStmtEnd(tokens, startIdx, matchEnd) {
  const n = tokens.length;
  if (startIdx >= n) return n - 1;
  const first = tokens[startIdx];
  const isP = (idx, val) => idx < n && tokens[idx].type === 'punct' && tokens[idx].value === val;
  const isW = (idx, val) => idx < n && tokens[idx].type === 'ident' && tokens[idx].value === val;
  const delimEnd = (idx, ch) => (isP(idx, ch) ? matchEnd[idx] : -1);

  if (first.type === 'punct') {
    if (first.value === ';') return startIdx;
    if (first.value === '{') return matchEnd[startIdx] !== -1 ? matchEnd[startIdx] : n - 1;
  } else if (first.type === 'ident') {
    if (isP(startIdx + 1, ':')) return findSingleStmtEnd(tokens, startIdx + 2, matchEnd);
    const kw = first.value;
    if (kw === 'if') {
      const closeP = delimEnd(startIdx + 1, '(');
      if (closeP !== -1 && closeP + 1 < n) {
        let end = findSingleStmtEnd(tokens, closeP + 1, matchEnd);
        if (isW(end + 1, 'else')) end = findSingleStmtEnd(tokens, end + 2, matchEnd);
        return end;
      }
    } else if (kw === 'for' || kw === 'while' || kw === 'with') {
      const closeP = delimEnd(kw === 'for' && isW(startIdx + 1, 'await') ? startIdx + 2 : startIdx + 1, '(');
      if (closeP !== -1 && closeP + 1 < n) return findSingleStmtEnd(tokens, closeP + 1, matchEnd);
    } else if (kw === 'switch') {
      const closeP = delimEnd(startIdx + 1, '(');
      const closeB = closeP !== -1 ? delimEnd(closeP + 1, '{') : -1;
      if (closeB !== -1) return closeB;
    } else if (kw === 'do') {
      const bodyEnd = findSingleStmtEnd(tokens, startIdx + 1, matchEnd);
      if (isW(bodyEnd + 1, 'while')) {
        const closeP = delimEnd(bodyEnd + 2, '(');
        if (closeP !== -1) return isP(closeP + 1, ';') ? closeP + 1 : closeP;
      }
      return bodyEnd;
    } else if (kw === 'try' && delimEnd(startIdx + 1, '{') !== -1) {
      let end = matchEnd[startIdx + 1];
      if (isW(end + 1, 'catch')) {
        const b = delimEnd(end + 2, '(') !== -1 ? matchEnd[end + 2] + 1 : end + 2;
        if (delimEnd(b, '{') !== -1) end = matchEnd[b];
      }
      if (isW(end + 1, 'finally') && delimEnd(end + 2, '{') !== -1) end = matchEnd[end + 2];
      return end;
    }
  }

  for (let i = startIdx; i < n; i++) {
    const t = tokens[i];
    if (t.type === 'punct' && t.value === '}') return i - 1;
    if (i > startIdx) {
      const prev = tokens[i - 1];
      if (isAsiBoundary(t, prev) && !(prev.type === 'ident' && (DECL_KEYWORDS.has(prev.value) || NON_ASI_PREV_KEYWORDS.has(prev.value)))) {
        return i - 1;
      }
    }
    if (t.type === 'punct') {
      if (t.value === ';') return i;
      if ((t.value === '(' || t.value === '[' || t.value === '{') && matchEnd[i] !== -1) i = matchEnd[i];
    } else if (t.type === 'tpl_head') {
      for (let depth = 1; i + 1 < n && depth > 0; ) {
        i += 1;
        if (tokens[i].type === 'tpl_head') depth += 1;
        else if (tokens[i].type === 'tpl_tail') depth -= 1;
      }
    }
  }
  return n - 1;
}

function mangleIifeTokens(tokens) {
  const n = tokens.length;
  const delimStack = [{ kind: 'block', ternaryDepth: 0, declActive: false, declInInit: false, declKind: '' }];
  const matchEnd = new Int32Array(n).fill(-1);
  {
    const openP = [], openB = [], openK = [];
    for (let k = 0; k < n; k++) {
      const t = tokens[k];
      if (t.type !== 'punct') continue;
      if (t.value === '(') openP.push(k);
      else if (t.value === ')' && openP.length) matchEnd[openP.pop()] = k;
      else if (t.value === '{') openB.push(k);
      else if (t.value === '}' && openB.length) matchEnd[openB.pop()] = k;
      else if (t.value === '[') openK.push(k);
      else if (t.value === ']' && openK.length) matchEnd[openK.pop()] = k;
    }
  }

  const rootScope = createScope(null, 'root');
  let currentScope = rootScope;
  const refs = [];
  const globalBlocked = new Set();
  const exprArrowStack = [];
  const stmtScopeStack = [];
  let pendingFunc = null;
  let pendingBlockScope = null;
  let pendingArrowScope = null;
  let classHeaderDepth = -1;
  let lastColonWasExpr = false;
  let undefinedShadowed = false;
  const undefinedFoldTokens = [];

  function closeExprArrows(tok, prev, top) {
    while (exprArrowStack.length > 0) {
      const entry = exprArrowStack[exprArrowStack.length - 1];
      if (entry.delimDepth !== delimStack.length) break;
      const v = tok.type === 'punct' ? tok.value : '';
      const endsByPunct =
        v === ')' || v === ']' || v === '}' || v === ';' || v === ',' || (v === ':' && top.ternaryDepth === entry.ternaryDepth);
      if (!endsByPunct && !isAsiBoundary(tok, prev)) break;
      currentScope = exprArrowStack.pop().scope.parent;
    }
  }

  for (let k = 0; k < n; k++) {
    const tok = tokens[k];
    const prev = k > 0 ? tokens[k - 1] : null;
    const prev2 = k > 1 ? tokens[k - 2] : null;
    const next = k + 1 < n ? tokens[k + 1] : null;
    const top = delimStack[delimStack.length - 1];

    closeExprArrows(tok, prev, top);
    while (stmtScopeStack.length > 0 && stmtScopeStack[stmtScopeStack.length - 1].endIdx < k) {
      currentScope = stmtScopeStack.pop().scope.parent;
    }

    const resetDecl = (frame) => { frame.declActive = false; frame.declInInit = false; frame.declKind = ''; };
    const isParamPattern = (frame, prevTok) =>
      frame.kind === 'paren' &&
      (frame.pKind === 'funcParams' || frame.pKind === 'arrowParams') &&
      !frame.inDefault &&
      prevTok && prevTok.type === 'punct' &&
      (prevTok.value === '(' || prevTok.value === ',' || prevTok.value === '...');

    if (
      top.declActive &&
      tok.nlBefore &&
      prev &&
      !(prev.type === 'punct' && SAFE_NEWLINE_AFTER_TOK.has(prev.value)) &&
      !(prev.type === 'ident' && DECL_KEYWORDS.has(prev.value)) &&
      !(tok.type === 'punct' && SAFE_NEWLINE_BEFORE_TOK.has(tok.value))
    ) {
      resetDecl(top);
    }

    if (tok.type === 'tpl_head') {
      delimStack.push({ kind: 'tpl', ternaryDepth: 0 });
      continue;
    }
    if (tok.type === 'tpl_mid') {
      if (delimStack.length > 1) delimStack.pop();
      delimStack.push({ kind: 'tpl', ternaryDepth: 0 });
      continue;
    }
    if (tok.type === 'tpl_tail') {
      if (delimStack.length > 1) delimStack.pop();
      continue;
    }

    if (tok.type === 'punct') {
      const v = tok.value;
      const colonWasExpr = lastColonWasExpr;
      lastColonWasExpr = false;

      if (v === '(') {
        let pKind = 'expr';
        let pScope = null;
        let isFuncDecl = false;
        let bracelessEndIdx = -1;
        const isForAwait =
          prev && prev.type === 'ident' && prev.value === 'await' &&
          prev2 && prev2.type === 'ident' && prev2.value === 'for' &&
          !(k >= 3 && isMemberAccess(tokens[k - 3]));

        if (pendingFunc) {
          pKind = 'funcParams';
          isFuncDecl = pendingFunc.isFuncDecl;
          pScope = pendingFunc.scope || createScope(currentScope, 'fn');
          currentScope = pScope;
          pendingFunc = null;
        } else if (isForAwait || (prev && prev.type === 'ident' && !isMemberAccess(prev2) && CONTROL_PAREN_KEYWORDS.has(prev.value))) {
          pKind = 'control';
          const isForLoop = isForAwait || prev.value === 'for';
          if (isForLoop || prev.value === 'catch') {
            const closeIdx = matchEnd[k];
            if (closeIdx !== -1 && closeIdx + 1 < n) {
              if (tokens[closeIdx + 1].type === 'punct' && tokens[closeIdx + 1].value === '{') {
                pScope = createScope(currentScope, 'block');
                currentScope = pScope;
              } else if (isForLoop) {
                pScope = createScope(currentScope, 'block');
                currentScope = pScope;
                bracelessEndIdx = findSingleStmtEnd(tokens, closeIdx + 1, matchEnd);
              }
            }
          }
        } else if (prev && prev.type === 'ident' && isMethodHead(top, prev, prev2, prev)) {
          pKind = 'funcParams';
          pScope = createScope(currentScope, 'fn');
          currentScope = pScope;
        } else {
          const closeIdx = matchEnd[k];
          if (closeIdx !== -1 && closeIdx + 1 < n && tokens[closeIdx + 1].type === 'punct' && tokens[closeIdx + 1].value === '=>') {
            pKind = 'arrowParams';
            pScope = createScope(currentScope, 'fn');
            currentScope = pScope;
          }
        }
        delimStack.push({
          kind: 'paren', pKind, isFuncDecl, scope: pScope, bracelessEndIdx,
          ternaryDepth: 0, inDefault: false, declActive: false, declInInit: false, declKind: '',
        });
      } else if (v === ')') {
        const popped = delimStack.length > 1 ? delimStack.pop() : null;
        if (popped && popped.kind === 'paren') {
          if (popped.pKind === 'control') {
            tok.isControlClose = true;
            if (popped.scope) {
              if (popped.bracelessEndIdx !== -1) {
                stmtScopeStack.push({ endIdx: popped.bracelessEndIdx, scope: popped.scope });
              } else {
                pendingBlockScope = popped.scope;
              }
            }
          } else if (popped.pKind === 'funcParams') {
            if (popped.isFuncDecl) tok.isFuncDeclClose = true;
            if (popped.scope) pendingBlockScope = popped.scope;
          } else if (popped.pKind === 'arrowParams' && popped.scope) {
            pendingArrowScope = popped.scope;
          }
        }
      } else if (v === '=>') {
        if (pendingArrowScope) {
          if (next && next.type === 'punct' && next.value === '{') {
            pendingBlockScope = pendingArrowScope;
          } else {
            exprArrowStack.push({ scope: pendingArrowScope, delimDepth: delimStack.length, ternaryDepth: top.ternaryDepth });
          }
          pendingArrowScope = null;
        }
      } else if (v === '[') {
        const isDeclPattern = Boolean(
          (top.declActive && !top.declInInit) ||
          isParamPattern(top, prev) ||
          (top.isDeclPattern && !top.inDefault && (top.kind !== 'obj' || (prev && prev.type === 'punct' && prev.value === ':')))
        );
        delimStack.push({ kind: 'bracket', ternaryDepth: 0, isDeclPattern, declKind: isDeclPattern ? top.declKind || '' : '', inDefault: false });
      } else if (v === ']') {
        if (delimStack.length > 1) delimStack.pop();
      } else if (v === '{') {
        let bKind = 'block';
        let isStmtBlock = false;
        let isDeclPattern = false;
        let declKind = '';

        if (classHeaderDepth === delimStack.length) {
          bKind = 'class';
          classHeaderDepth = -1;
        } else if (top.declActive && !top.declInInit && prev && (DECL_KEYWORDS.has(prev.value) || prev.value === ',')) {
          bKind = 'obj';
          isDeclPattern = true;
          declKind = top.declKind || '';
        } else if (isParamPattern(top, prev)) {
          bKind = 'obj';
          isDeclPattern = true;
        } else if (top.isDeclPattern && !top.inDefault && prev && (prev.value === '[' || prev.value === ',' || prev.value === ':')) {
          bKind = 'obj';
          isDeclPattern = true;
          declKind = top.declKind || '';
        } else if (prev) {
          if (prev.type === 'punct') {
            if (prev.value === ':') {
              bKind = colonWasExpr ? 'obj' : 'block';
            } else if (
              prev.value !== ';' && prev.value !== '}' && prev.value !== '=>' && prev.value !== '{' && prev.value !== ')' &&
              OBJ_PREFIX_PUNCTS.has(prev.value)
            ) {
              bKind = 'obj';
            } else if (prev.value === ')' && (prev.isControlClose || prev.isFuncDeclClose)) {
              isStmtBlock = true;
            }
          } else if (prev.type === 'ident') {
            if (OBJ_PREFIX_KEYWORDS.has(prev.value)) bKind = 'obj';
            else if (STMT_BLOCK_KEYWORDS.has(prev.value)) isStmtBlock = true;
          } else if (prev.type === 'tpl_head' || prev.type === 'tpl_mid') {
            bKind = 'obj';
          }
        }

        let bScope = null;
        if (bKind === 'block') {
          if (pendingBlockScope) {
            bScope = pendingBlockScope;
            pendingBlockScope = null;
          } else {
            bScope = createScope(currentScope, 'block');
            currentScope = bScope;
          }
        }
        delimStack.push({
          kind: bKind, scope: bScope, ternaryDepth: 0, isStmtBlock, isDeclPattern, declKind,
          inDefault: false, declActive: false, declInInit: false,
        });
      } else if (v === '}') {
        const popped = delimStack.length > 1 ? delimStack.pop() : null;
        if (popped) {
          if (popped.isStmtBlock) tok.isStmtBlockClose = true;
          if (popped.scope) currentScope = popped.scope.parent;
        }
      } else if (v === '?') {
        top.ternaryDepth += 1;
      } else if (v === ':') {
        if (top.ternaryDepth > 0) {
          top.ternaryDepth -= 1;
          lastColonWasExpr = true;
          tok.wasExprColon = true;
        } else if (top.kind === 'obj') {
          lastColonWasExpr = true;
          tok.wasExprColon = true;
        }
      } else {
        if (v === ';' && classHeaderDepth === delimStack.length) classHeaderDepth = -1;
        if (v !== '*' && pendingFunc) pendingFunc = null;
        if (top.declActive) {
          if (v === ';') {
            if (top.kind === 'block' && (top.declKind === 'const' || top.declKind === 'let')) {
              tok.declEndKind = top.declKind;
            }
            resetDecl(top);
          }
          else if (v === '=') top.declInInit = true;
          else if (v === ',') top.declInInit = false;
        }
        if ((top.kind === 'paren' && (top.pKind === 'funcParams' || top.pKind === 'arrowParams')) || top.isDeclPattern) {
          if (v === '=') top.inDefault = true;
          else if (v === ',') top.inDefault = false;
        }
      }
      continue;
    }

    lastColonWasExpr = false;
    if (tok.type !== 'ident') {
      pendingFunc = null;
      continue;
    }

    const name = tok.value;

    // 1. Property access: obj.name / obj?.name
    if (isMemberAccess(prev)) continue;

    // 2. Object literal property key (`{ class: ... }`, `{ name: ... }`) & labels
    if (next && next.type === 'punct' && next.value === ':' && top.ternaryDepth === 0) {
      if (top.kind === 'block' && !JS_KEYWORDS.has(name)) globalBlocked.add(name);
      continue;
    }

    if (name === 'function') {
      const hasAsyncPrev = prev && prev.type === 'ident' && prev.value === 'async' && !tok.nlBefore && !isMemberAccess(prev2);
      const fnStartIdx = hasAsyncPrev ? k - 1 : k;
      const fnStartTok = tokens[fnStartIdx];
      const beforeFn = fnStartIdx > 0 ? tokens[fnStartIdx - 1] : null;
      const hasName =
        (next && next.type === 'ident') ||
        (next && next.type === 'punct' && next.value === '*' && k + 2 < n && tokens[k + 2].type === 'ident');
      const isStmtBoundary =
        !beforeFn ||
        (beforeFn.type === 'punct' &&
          (beforeFn.value === ';' || beforeFn.value === '{' || beforeFn.value === '}' || (beforeFn.value === ':' && !beforeFn.wasExprColon))) ||
        (beforeFn.type === 'ident' && (beforeFn.value === 'export' || beforeFn.value === 'default')) ||
        (fnStartTok.nlBefore &&
          !(beforeFn.type === 'punct' && SAFE_NEWLINE_AFTER_TOK.has(beforeFn.value)) &&
          !(beforeFn.type === 'ident' && (OBJ_PREFIX_KEYWORDS.has(beforeFn.value) || NON_ASI_PREV_KEYWORDS.has(beforeFn.value))));
      const isFuncDecl = top.kind === 'block' && hasName && isStmtBoundary;
      pendingFunc = {
        isFuncDecl,
        declStartIdx: isFuncDecl ? fnStartIdx : -1,
        scope: isFuncDecl ? null : createScope(currentScope, 'fn'),
      };
      continue;
    }

    if (name === 'class') {
      classHeaderDepth = delimStack.length;
      continue;
    }
    if (DECL_KEYWORDS.has(name) && currentScope.kind !== 'root') {
      top.declActive = true;
      top.declInInit = false;
      top.declKind = name;
      continue;
    }
    if ((name === 'in' || name === 'of') && top.declActive) {
      resetDecl(top);
      continue;
    }
    if (name === 'true' || name === 'false') {
      const isClassField = top.kind === 'class' && next && next.type === 'punct' && (next.value === '=' || next.value === ';');
      if (!isClassField && !(next && next.type === 'punct' && UNSAFE_BOOL_NEXT.has(next.value))) {
        tok.canFoldBool = true;
      }
      continue;
    }
    if (name === 'undefined') {
      const isParamOrDecl =
        (top.kind === 'paren' && (top.pKind === 'funcParams' || top.pKind === 'arrowParams') && !top.inDefault) ||
        (top.isDeclPattern && !top.inDefault) ||
        (top.declActive && !top.declInInit) ||
        (prev && prev.type === 'ident' && (prev.value === 'function' || DECL_KEYWORDS.has(prev.value) || prev.value === 'class')) ||
        (next && next.type === 'punct' && next.value === '=>');
      if (isParamOrDecl) {
        undefinedShadowed = true;
        continue;
      }
      const isShorthandProp =
        top.kind === 'obj' &&
        prev && prev.type === 'punct' && (prev.value === '{' || prev.value === ',') &&
        next && next.type === 'punct' && (next.value === ',' || next.value === '}' || next.value === '=');
      if (!isShorthandProp && top.kind !== 'class' && !(next && next.type === 'punct' && UNSAFE_UNDEF_NEXT.has(next.value))) {
        undefinedFoldTokens.push(tok);
      }
      continue;
    }
    if (name === 'eval' || name === 'with') {
      for (let s = currentScope; s; s = s.parent) s.unsafe = true;
      continue;
    }
    if (JS_KEYWORDS.has(name)) continue;

    // 2b. Labels: break/continue label
    if (prev && prev.type === 'ident' && (prev.value === 'break' || prev.value === 'continue')) {
      globalBlocked.add(name);
      continue;
    }

    // 3. Object/class shorthand methods and class fields
    if (next && next.type === 'punct' && next.value === '(' && isMethodHead(top, tok, prev, tok)) continue;
    if (
      top.kind === 'class' &&
      next && next.type === 'punct' && (next.value === '=' || next.value === ';') &&
      (!prev || tok.nlBefore || (prev.type === 'punct' && (prev.value === '{' || prev.value === ';' || prev.value === '}')) || (prev.type === 'ident' && prev.value === 'static'))
    ) {
      continue;
    }

    // 4. Shorthand object property OR object destructuring key
    if (
      top.kind === 'obj' &&
      prev && prev.type === 'punct' && (prev.value === '{' || prev.value === ',') &&
      next && next.type === 'punct' && (next.value === ',' || next.value === '}' || next.value === '=')
    ) {
      if (top.isDeclPattern && !top.inDefault && currentScope.kind !== 'root') {
        declareBinding(currentScope, name, top.declKind === 'var');
      }
      refs.push({ k, scope: currentScope, pos: 2 });
      continue;
    }

    // 5. Single-param arrow function: `x => ...`
    if (next && next.type === 'punct' && next.value === '=>') {
      const arrowScope = createScope(currentScope, 'fn');
      currentScope = arrowScope;
      pendingArrowScope = arrowScope;
      declareBinding(arrowScope, name, false);
      refs.push({ k, scope: arrowScope, pos: 1 });
      continue;
    }

    // 6. Named function declaration or function expression
    if (
      pendingFunc &&
      ((prev && prev.type === 'ident' && prev.value === 'function') ||
        (prev && prev.type === 'punct' && prev.value === '*' && prev2 && prev2.type === 'ident' && prev2.value === 'function'))
    ) {
      const fnNameScope = pendingFunc.isFuncDecl ? currentScope : pendingFunc.scope;
      const fnBinding = declareBinding(fnNameScope, name, false);
      if (fnBinding && pendingFunc.isFuncDecl && pendingFunc.declStartIdx >= 0 && fnNameScope.parent === rootScope) {
        const openP = k + 1 < n && tokens[k + 1].type === 'punct' && tokens[k + 1].value === '(' ? k + 1 : -1;
        const closeP = openP !== -1 ? matchEnd[openP] : -1;
        const openB = closeP !== -1 && closeP + 1 < n && tokens[closeP + 1].type === 'punct' && tokens[closeP + 1].value === '{' ? closeP + 1 : -1;
        const closeB = openB !== -1 ? matchEnd[openB] : -1;
        if (closeB !== -1) {
          fnBinding.deadFnSpan = fnBinding.deadFnSpan === undefined ? { start: pendingFunc.declStartIdx, end: closeB } : null;
        } else {
          fnBinding.deadFnSpan = null;
        }
      }
      refs.push({ k, scope: fnNameScope, pos: 1 });
      continue;
    }

    // 7. Variable reference or declaration
    refs.push({ k, scope: currentScope, pos: 1 });
    if (currentScope.kind !== 'root') {
      if (prev && prev.type === 'ident' && (DECL_KEYWORDS.has(prev.value) || prev.value === 'class')) {
        const declBinding = declareBinding(currentScope, name, prev.value === 'var');
        if (
          declBinding &&
          prev.value === 'const' &&
          top.kind === 'block' &&
          currentScope.parent === rootScope &&
          next && next.type === 'punct' && next.value === '='
        ) {
          // Check single-declarator `const NAME = <pure>;`
          let semiIdx = -1;
          let multiDecl = false;
          for (let j = k + 2; j < n; j++) {
            const tj = tokens[j];
            // A depth-0 newline after a token that can end a statement is an ASI boundary: the
            // declaration ended there, so never let the dead span swallow the next statement.
            if (j > k + 2 && tj.nlBefore) {
              const pj = tokens[j - 1];
              const prevContinues = pj.type === 'punct' && SAFE_NEWLINE_AFTER_TOK.has(pj.value);
              const nextContinues = tj.type === 'punct' && SAFE_NEWLINE_BEFORE_TOK.has(tj.value) && tj.value !== '}';
              if (!prevContinues && !nextContinues) break;
            }
            if (tj.type === 'punct') {
              if (tj.value === ';') { semiIdx = j; break; }
              if (tj.value === ',') { multiDecl = true; break; }
              if (tj.value === '}') break;
              if ((tj.value === '(' || tj.value === '[' || tj.value === '{') && matchEnd[j] !== -1) {
                j = matchEnd[j];
              }
            } else if (tj.type === 'tpl_head') {
              for (let d = 1; j + 1 < n && d > 0; ) {
                j += 1;
                if (tokens[j].type === 'tpl_head') d += 1;
                else if (tokens[j].type === 'tpl_tail') d -= 1;
              }
            }
          }
          if (!multiDecl && semiIdx > k + 2 && isPureExpr(tokens, k + 2, semiIdx - 1, matchEnd)) {
            declBinding.deadFnSpan = declBinding.deadFnSpan === undefined ? { start: k - 1, end: semiIdx } : null;
          } else {
            declBinding.deadFnSpan = null;
          }
        }
      } else if (
        top.kind === 'paren' &&
        (top.pKind === 'funcParams' || top.pKind === 'arrowParams') &&
        !top.inDefault &&
        prev && prev.type === 'punct' && (prev.value === '(' || prev.value === ',' || prev.value === '...')
      ) {
        declareBinding(currentScope, name, false);
      } else if (
        top.kind === 'paren' &&
        top.pKind === 'control' &&
        prev && prev.type === 'punct' && prev.value === '(' &&
        k >= 2 && tokens[k - 2].type === 'ident' && tokens[k - 2].value === 'catch' &&
        !(k >= 3 && isMemberAccess(tokens[k - 3]))
      ) {
        declareBinding(currentScope, name, false);
      } else if (top.declActive && !top.declInInit && prev && prev.type === 'punct' && prev.value === ',') {
        declareBinding(currentScope, name, top.declKind === 'var');
      } else if (
        top.kind === 'bracket' && top.isDeclPattern && !top.inDefault &&
        prev && prev.type === 'punct' && (prev.value === '[' || prev.value === ',' || prev.value === '...')
      ) {
        declareBinding(currentScope, name, top.declKind === 'var');
      } else if (
        top.kind === 'obj' && top.isDeclPattern && !top.inDefault &&
        prev && prev.type === 'punct' && (prev.value === ':' || prev.value === '...')
      ) {
        declareBinding(currentScope, name, top.declKind === 'var');
      }
    }
  }

  // Pass 2: Resolve every identifier reference to its declaring binding or global
  for (let r = 0; r < refs.length; r++) {
    const { k, scope, pos } = refs[r];
    const name = tokens[k].value;
    let found = null;
    for (let s = scope; s; s = s.parent) {
      const b = s.bindings.get(name);
      if (b) {
        found = b;
        break;
      }
    }
    if (found) {
      if (pos === 1) found.refTokens.push(k);
      else found.shTokens.push(k);
      for (let s = scope; s && s !== found.scope; s = s.parent) s.capturedOuterBindings.add(found);
    } else {
      for (let s = scope; s; s = s.parent) s.blockedNames.add(name);
    }
  }

  // Pass 2.2: Strip unreferenced top-level IIFE function declarations (fixed-point)
  if (rootScope.children.length === 1 && rootScope.children[0].kind === 'fn' && !rootScope.children[0].unsafe) {
    const iifeScope = rootScope.children[0];
    const deadMask = new Uint8Array(n);
    let anyStripped = false;
    let changed = true;
    while (changed) {
      changed = false;
      for (const b of iifeScope.bindings.values()) {
        if (!b.deadFnSpan || b.stripped) continue;
        const { start, end } = b.deadFnSpan;
        let hasExternalRef = false;
        for (let j = 0; j < b.refTokens.length; j++) {
          const idx = b.refTokens[j];
          if (!deadMask[idx] && (idx < start || idx > end)) {
            hasExternalRef = true;
            break;
          }
        }
        if (!hasExternalRef) {
          for (let j = 0; j < b.shTokens.length; j++) {
            const idx = b.shTokens[j];
            if (!deadMask[idx] && (idx < start || idx > end)) {
              hasExternalRef = true;
              break;
            }
          }
        }
        if (!hasExternalRef) {
          b.stripped = true;
          b.skipMangle = true;
          for (let idx = start; idx <= end; idx++) deadMask[idx] = 1;
          anyStripped = true;
          changed = true;
        }
      }
    }
    if (anyStripped) {
      let pendingNl = false;
      for (let idx = 0; idx < n; idx++) {
        if (deadMask[idx]) {
          if (tokens[idx].nlBefore) pendingNl = true;
          tokens[idx].stripped = true;
        } else if (pendingNl) {
          tokens[idx].nlBefore = true;
          pendingNl = false;
        }
      }
    }
  }

  // Pass 2.5: Collect fixed (unmangled) names per scope and propagate to captured outer bindings
  const allScopes = [];
  function collectScopes(scope) {
    allScopes.push(scope);
    const fixed = new Set(scope.blockedNames);
    for (const b of scope.bindings.values()) {
      if (b.stripped) continue;
      const count = b.refTokens.length;
      b.estSaved = (b.origName.length - 1) * count - 2 * b.shTokens.length;
      if (scope.unsafe || b.origName.length <= 1 || RESERVED_GLOBALS.has(b.origName) || globalBlocked.has(b.origName) || count === 0 || b.estSaved <= 0) {
        b.skipMangle = true;
        fixed.add(b.origName);
      }
    }
    scope.fixedNames = fixed;
    for (let i = 0; i < scope.children.length; i++) collectScopes(scope.children[i]);
  }
  collectScopes(rootScope);

  for (let i = 0; i < allScopes.length; i++) {
    const scope = allScopes[i];
    if (scope.capturedOuterBindings.size === 0 || scope.fixedNames.size === 0) continue;
    for (const b of scope.capturedOuterBindings) {
      if (!b.forbidden) b.forbidden = new Set();
      for (const fnName of scope.fixedNames) b.forbidden.add(fnName);
    }
  }

  // Pass 3: Top-down scope-aware name allocation (reuses 1-char names across sibling/non-capturing scopes)
  for (let i = 0; i < allScopes.length; i++) {
    const scope = allScopes[i];
    if (scope.kind === 'root' || scope.unsafe || scope.bindings.size === 0) continue;

    const candidates = [];
    for (const b of scope.bindings.values()) {
      if (!b.skipMangle) candidates.push(b);
    }
    if (candidates.length === 0) continue;
    candidates.sort((a, c) => c.estSaved - a.estSaved);

    const scopeForbidden = new Set(scope.fixedNames);
    for (const outer of scope.capturedOuterBindings) scopeForbidden.add(outer.renamed || outer.origName);

    let nextIdx = 0;
    for (let c = 0; c < candidates.length; c++) {
      const b = candidates[c];
      let probeIdx = nextIdx;
      let short = '';
      while (true) {
        const candName = indexToName(probeIdx++);
        if (RESERVED_GLOBALS.has(candName) || globalBlocked.has(candName) || scopeForbidden.has(candName)) continue;
        if (b.forbidden && b.forbidden.has(candName)) continue;
        short = candName;
        break;
      }
      const netSaved = (b.origName.length - short.length) * b.refTokens.length - (short.length + 1) * b.shTokens.length;
      if ((short.length < b.origName.length && netSaved > 0) || RESERVED_GLOBALS.has(b.origName) || globalBlocked.has(b.origName) || scopeForbidden.has(b.origName)) {
        b.renamed = short;
        scopeForbidden.add(short);
        if (!b.forbidden) nextIdx = probeIdx;
      } else {
        scopeForbidden.add(b.origName);
      }
    }

    for (let c = 0; c < candidates.length; c++) {
      const b = candidates[c];
      if (!b.renamed) continue;
      for (let j = 0; j < b.refTokens.length; j++) tokens[b.refTokens[j]].value = b.renamed;
      for (let j = 0; j < b.shTokens.length; j++) {
        const idx = b.shTokens[j];
        tokens[idx].value = `${b.origName}:${b.renamed}`;
      }
    }
  }

  if (!undefinedShadowed) {
    for (let u = 0; u < undefinedFoldTokens.length; u++) undefinedFoldTokens[u].canFoldUndefined = true;
  }
  return tokens;
}

function isIdentCode(c) {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36 || c > 127;
}

function needsSpaceBetweenCodes(a, b) {
  if (a === 0 || b === 0) return false;
  if (isIdentCode(a) && isIdentCode(b)) return true;
  if ((a === 43 && b === 43) || (a === 45 && b === 45)) return true; // ++ or --
  if (a === 47 && (b === 47 || b === 42)) return true; // // or /*
  return false;
}

const COMMA_TOK = Object.freeze({ type: 'punct', value: ',' });

function emitMinifiedTokens(tokens, mangled) {
  const out = [];
  let lastTok = null;
  let lastCode = 0;
  const len = tokens.length;

  for (let k = 0; k < len; k++) {
    const tok = tokens[k];
    if (tok.stripped) continue;
    let nextIdx = k + 1;
    while (nextIdx < len && tokens[nextIdx].stripped) nextIdx += 1;
    const next = nextIdx < len ? tokens[nextIdx] : null;
    if (
      tok.declEndKind &&
      next && next.type === 'ident' && next.value === tok.declEndKind
    ) {
      out.push(',');
      lastCode = 44;
      lastTok = COMMA_TOK;
      k = nextIdx;
      continue;
    }
    if (
      tok.type === 'punct' && tok.value === ';' &&
      next && next.type === 'punct' && next.value === '}' &&
      !(lastTok && (lastTok.isControlClose || (lastTok.type === 'ident' && (lastTok.value === 'else' || lastTok.value === 'do')) || (lastTok.type === 'punct' && lastTok.value === ':')))
    ) {
      continue;
    }
    if (
      tok.type === 'punct' && tok.value === ',' &&
      next && next.type === 'punct' && (next.value === '}' || next.value === ']' || next.value === ')') &&
      lastTok && !(lastTok.type === 'punct' && (lastTok.value === ',' || lastTok.value === '['))
    ) {
      continue;
    }
    let val = tok.value;
    if (tok.type === 'ident' && (val === 'true' || val === 'false')) {
      const canFold = mangled
        ? Boolean(tok.canFoldBool)
        : !isMemberAccess(lastTok) && !(next && next.type === 'punct' && (next.value === ':' || UNSAFE_BOOL_NEXT.has(next.value)));
      if (canFold) val = val === 'true' ? '!0' : '!1';
    } else if (tok.canFoldUndefined) {
      val = 'void 0';
    }
    const firstCode = val.charCodeAt(0);

    if (out.length > 0 && lastTok) {
      // `1 .toString()`: an integer literal glued to '.' would re-lex as a decimal point.
      const numDotGlue = lastTok.type === 'num' && tok.type === 'punct' && tok.value === '.' && /^\d+$/.test(lastTok.value);
      if (tok.nlBefore) {
        const dropNl =
          (lastTok.type === 'punct' && SAFE_NEWLINE_AFTER_TOK.has(lastTok.value)) ||
          (tok.type === 'punct' && SAFE_NEWLINE_BEFORE_TOK.has(tok.value)) ||
          (lastTok.type === 'punct' && lastTok.value === '}' && tok.type === 'ident' && NO_NEWLINE_BEFORE_WORDS.has(val)) ||
          Boolean(lastTok.isStmtBlockClose);
        if (dropNl) {
          if (numDotGlue || needsSpaceBetweenCodes(lastCode, firstCode)) {
            out.push(' ');
            lastCode = 32;
          }
        } else {
          out.push('\n');
          lastCode = 10;
        }
      } else if (numDotGlue || needsSpaceBetweenCodes(lastCode, firstCode)) {
        out.push(' ');
        lastCode = 32;
      }
    }

    out.push(val);
    lastCode = val.charCodeAt(val.length - 1);
    lastTok = tok;
  }

  return `${out.join('')}\n`;
}

export function minifyJs(source, { mangle = true } = {}) {
  const tokens = tokenizeJs(source);
  if (mangle) mangleIifeTokens(tokens);
  return emitMinifiedTokens(tokens, mangle);
}
