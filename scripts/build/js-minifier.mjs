/**
 * Zero-dependency scope-aware JS minifier for yt-hyperopt.
 *
 * Capabilities:
 *   1. Fixed-point dead top-level IIFE function & pure const elimination (ASI-safe)
 *   2. Lexical & hoisted (`var` / `function`) scope analysis + 1-char name reuse across sibling scopes
 *      (including destructuring, shorthand expansion, class fields/methods, labels, and braceless `for` loops)
 *   3. Safe constant folding (`undefined` -> `void 0`, `true`/`false` -> `!0`/`!1`)
 *   4. Adjacent `const` / `let` declaration merging (explicit `;` only, ASI-safe)
 *   5. Statement-block & function-declaration newline stripping with ASI preservation
 */
import { tokenizeJs } from './js-tokenizer.mjs';

const JS_KEYWORDS = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false',
  'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'let',
  'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try',
  'typeof', 'var', 'void', 'while', 'with', 'yield',
  'implements', 'interface', 'package', 'private', 'protected', 'public', 'static',
  'arguments', 'eval',
]);

const PURE_GLOBAL_CONSTRUCTORS = new Set(['Set', 'Map', 'WeakSet', 'WeakMap', 'RegExp']);
const PURE_OBJECT_METHODS = new Set(['freeze', 'create', 'assign']);

const FIRST_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_$';
const NEXT_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$';

function generateShortName(index) {
  if (index < FIRST_CHARS.length) return FIRST_CHARS[index];
  let out = '';
  let rem = index;
  const firstIdx = rem % FIRST_CHARS.length;
  out = FIRST_CHARS[firstIdx];
  rem = Math.floor(rem / FIRST_CHARS.length) - 1;
  while (rem >= 0) {
    out += NEXT_CHARS[rem % NEXT_CHARS.length];
    rem = Math.floor(rem / NEXT_CHARS.length) - 1;
  }
  return out;
}

function isTok(t, type, value) {
  return Boolean(t && t.type === type && (value === undefined || t.value === value));
}

function isPunct(t, value) {
  return Boolean(t && t.type === 'punct' && (value === undefined || t.value === value));
}

function findMatchingClose(tokens, openIdx, openVal, closeVal) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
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

const NON_CONT_AFTER_NEWLINE_KEYWORDS = new Set([
  'const', 'let', 'var', 'function', 'class', 'return', 'if', 'for', 'while',
  'do', 'switch', 'try', 'throw', 'break', 'continue', 'debugger',
]);

const BINARY_CONT_PUNCTS = new Set([
  '+', '-', '*', '**', '/', '%', '&&', '||', '??', '&', '|', '^',
  '==', '===', '!=', '!==', '<', '<=', '>', '>=', '<<', '>>', '>>>',
  '?', ':', '.', '?.', ',',
]);

/**
 * Finds the end index (inclusive) of an initializer expression starting at `startIdx`,
 * stopping at `;`, top-level `,` (if allowCommaEnd), or an ASI boundary newline.
 */
function findExprEnd(tokens, startIdx, maxIdx, allowCommaEnd = false) {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let tmpl = 0;

  for (let i = startIdx; i <= maxIdx; i++) {
    const t = tokens[i];
    if (t.type === 'tmpl_head') tmpl += 1;
    else if (t.type === 'tmpl_tail' && tmpl > 0) tmpl -= 1;

    if (i > startIdx && paren === 0 && bracket === 0 && brace === 0 && tmpl === 0) {
      if (isPunct(t, ';')) return { endIdx: i - 1, hasSemicolon: true, nextIdx: i + 1 };
      if (allowCommaEnd && isPunct(t, ',')) return { endIdx: i - 1, hasSemicolon: false, stoppedAtComma: true, nextIdx: i };

      if (t.nlBefore) {
        const prev = tokens[i - 1];
        const prevContinues =
          (prev.type === 'punct' && (BINARY_CONT_PUNCTS.has(prev.value) || prev.value === '=' || prev.value === '=>')) ||
          (prev.type === 'ident' && (prev.value === 'in' || prev.value === 'instanceof' || prev.value === 'typeof' || prev.value === 'void' || prev.value === 'delete' || prev.value === 'new' || prev.value === 'await'));
        const curContinues =
          (t.type === 'punct' && BINARY_CONT_PUNCTS.has(t.value)) ||
          (t.type === 'ident' && (t.value === 'in' || t.value === 'instanceof'));
        if (!prevContinues && !curContinues) {
          return { endIdx: i - 1, hasSemicolon: false, asiBreak: true, nextIdx: i };
        }
      }
    }

    if (t.type === 'punct') {
      if (t.value === '(') paren += 1;
      else if (t.value === ')') {
        if (paren === 0) return { endIdx: i - 1, hasSemicolon: false, nextIdx: i };
        paren -= 1;
      } else if (t.value === '[') bracket += 1;
      else if (t.value === ']') {
        if (bracket === 0) return { endIdx: i - 1, hasSemicolon: false, nextIdx: i };
        bracket -= 1;
      } else if (t.value === '{') brace += 1;
      else if (t.value === '}') {
        if (brace === 0) return { endIdx: i - 1, hasSemicolon: false, nextIdx: i };
        brace -= 1;
      }
    }
  }
  return { endIdx: maxIdx, hasSemicolon: false, nextIdx: maxIdx + 1 };
}

function isArrowExpressionAt(tokens, startIdx, endIdx) {
  let i = startIdx;
  if (isTok(tokens[i], 'ident', 'async') && !tokens[i + 1]?.nlBefore) i += 1;
  if (isPunct(tokens[i], '(')) {
    const closeP = findMatchingClose(tokens, i, '(', ')');
    if (closeP > 0 && closeP + 1 <= endIdx && isPunct(tokens[closeP + 1], '=>') && !tokens[closeP + 1].nlBefore) {
      return true;
    }
  } else if (tokens[i]?.type === 'ident' && i + 1 <= endIdx && isPunct(tokens[i + 1], '=>') && !tokens[i + 1].nlBefore) {
    return true;
  }
  return false;
}

function isPureConstInitializer(tokens, startIdx, endIdx) {
  if (startIdx > endIdx) return false;
  if (isArrowExpressionAt(tokens, startIdx, endIdx)) return true;
  if (
    isTok(tokens[startIdx], 'ident', 'function') ||
    (isTok(tokens[startIdx], 'ident', 'async') && isTok(tokens[startIdx + 1], 'ident', 'function'))
  ) {
    return true;
  }

  for (let i = startIdx; i <= endIdx; i++) {
    const t = tokens[i];
    if (t.type === 'num' || t.type === 'str' || t.type === 'regex' || t.type === 'tmpl') continue;
    if (t.type === 'tmpl_head' || t.type === 'tmpl_mid' || t.type === 'tmpl_tail') continue;

    if (t.type === 'ident') {
      const v = t.value;
      if (v === 'true' || v === 'false' || v === 'null' || v === 'undefined' || v === 'void' || v === 'typeof') continue;
      if (v === 'new') {
        const ctor = tokens[i + 1];
        if (ctor?.type === 'ident' && PURE_GLOBAL_CONSTRUCTORS.has(ctor.value) && isPunct(tokens[i + 2], '(')) {
          i += 2;
          continue;
        }
        return false;
      }
      if (
        v === 'Object' &&
        isPunct(tokens[i + 1], '.') &&
        tokens[i + 2]?.type === 'ident' &&
        PURE_OBJECT_METHODS.has(tokens[i + 2].value) &&
        isPunct(tokens[i + 3], '(')
      ) {
        i += 3;
        continue;
      }
      // Property key `{ key: ... }` or member access `.prop`
      const prev = i > startIdx ? tokens[i - 1] : null;
      const next = i < endIdx ? tokens[i + 1] : null;
      if (prev && isPunct(prev, '.')) continue;
      if (next && isPunct(next, ':') && prev && (isPunct(prev, '{') || isPunct(prev, ','))) continue;
      // Reading another identifier (without calling or mutating it) is pure as long as not followed by `(`
      if (next && isPunct(next, '(')) return false;
      continue;
    }

    if (t.type === 'punct') {
      const v = t.value;
      if (
        v === '=' || v === '+=' || v === '-=' || v === '*=' || v === '**=' ||
        v === '/=' || v === '%=' || v === '&=' || v === '|=' || v === '^=' ||
        v === '&&=' || v === '||=' || v === '??=' || v === '<<=' || v === '>>=' || v === '>>>=' ||
        v === '++' || v === '--'
      ) {
        return false;
      }
      if (v === '(') {
        const prev = i > startIdx ? tokens[i - 1] : null;
        if (prev && (prev.type === 'ident' || isPunct(prev, ')') || isPunct(prev, ']'))) {
          return false;
        }
      }
      continue;
    }
  }
  return true;
}

function locateTopLevelIifeBody(tokens) {
  const n = tokens.length;
  if (n < 7) return null;
  let i = 0;
  if (!isPunct(tokens[i], '(')) return null;
  i += 1;
  if (isTok(tokens[i], 'ident', 'async')) i += 1;
  if (isTok(tokens[i], 'ident', 'function')) {
    i += 1;
    if (tokens[i]?.type === 'ident') i += 1;
    if (!isPunct(tokens[i], '(')) return null;
    const closeP = findMatchingClose(tokens, i, '(', ')');
    if (closeP < 0 || !isPunct(tokens[closeP + 1], '{')) return null;
    const openBrace = closeP + 1;
    const closeBrace = findMatchingClose(tokens, openBrace, '{', '}');
    if (closeBrace < 0) return null;
    return { openBrace, closeBrace };
  }
  if (isPunct(tokens[i], '(')) {
    const closeP = findMatchingClose(tokens, i, '(', ')');
    if (closeP < 0 || !isPunct(tokens[closeP + 1], '=>') || !isPunct(tokens[closeP + 2], '{')) return null;
    const openBrace = closeP + 2;
    const closeBrace = findMatchingClose(tokens, openBrace, '{', '}');
    if (closeBrace < 0) return null;
    return { openBrace, closeBrace };
  }
  return null;
}

/**
 * Pass 1: Fixed-point dead top-level IIFE function & pure single-const stripping.
 */
function stripDeadTopLevelIifeDecls(tokens) {
  let current = tokens;
  for (let pass = 0; pass < 12; pass++) {
    const iife = locateTopLevelIifeBody(current);
    if (!iife) break;
    const { openBrace, closeBrace } = iife;

    const identCounts = new Map();
    for (let i = 0; i < current.length; i++) {
      const t = current[i];
      if (t.type === 'ident' && !JS_KEYWORDS.has(t.value)) {
        identCounts.set(t.value, (identCounts.get(t.value) || 0) + 1);
      }
    }

    const removeRanges = [];
    let i = openBrace + 1;
    let braceDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;

    while (i < closeBrace) {
      const t = current[i];
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        // Top-level function / async function / function* declaration
        let fnStart = -1;
        let cursor = i;
        if (isTok(t, 'ident', 'async') && !current[i + 1]?.nlBefore && isTok(current[i + 1], 'ident', 'function')) {
          fnStart = i;
          cursor = i + 2;
        } else if (isTok(t, 'ident', 'function')) {
          fnStart = i;
          cursor = i + 1;
        }
        if (fnStart !== -1) {
          if (isPunct(current[cursor], '*')) cursor += 1;
          const nameTok = current[cursor];
          if (nameTok?.type === 'ident' && isPunct(current[cursor + 1], '(')) {
            const closeP = findMatchingClose(current, cursor + 1, '(', ')');
            if (closeP > 0 && isPunct(current[closeP + 1], '{')) {
              const fnEnd = findMatchingClose(current, closeP + 1, '{', '}');
              if (fnEnd > 0 && fnEnd < closeBrace) {
                if ((identCounts.get(nameTok.value) || 0) === 1) {
                  let endCut = fnEnd;
                  if (isPunct(current[fnEnd + 1], ';')) endCut = fnEnd + 1;
                  removeRanges.push([fnStart, endCut]);
                }
                i = fnEnd + 1;
                continue;
              }
            }
          }
        }

        // Top-level single-binding pure `const NAME = <pure>;` (or ASI-terminated)
        if (isTok(t, 'ident', 'const') && current[i + 1]?.type === 'ident' && isPunct(current[i + 2], '=')) {
          const nameTok = current[i + 1];
          const exprInfo = findExprEnd(current, i + 3, closeBrace - 1, true);
          if (!exprInfo.stoppedAtComma && exprInfo.endIdx >= i + 3) {
            if (
              (identCounts.get(nameTok.value) || 0) === 1 &&
              isPureConstInitializer(current, i + 3, exprInfo.endIdx)
            ) {
              const endCut = exprInfo.hasSemicolon ? exprInfo.endIdx + 1 : exprInfo.endIdx;
              removeRanges.push([i, endCut]);
              i = endCut + 1;
              continue;
            }
          }
        }
      }

      if (t.type === 'punct') {
        if (t.value === '{') braceDepth += 1;
        else if (t.value === '}') braceDepth = Math.max(0, braceDepth - 1);
        else if (t.value === '(') parenDepth += 1;
        else if (t.value === ')') parenDepth = Math.max(0, parenDepth - 1);
        else if (t.value === '[') bracketDepth += 1;
        else if (t.value === ']') bracketDepth = Math.max(0, bracketDepth - 1);
      }
      i += 1;
    }

    if (removeRanges.length === 0) break;
    const nextTokens = [];
    let rIdx = 0;
    let carryNl = false;
    for (let k = 0; k < current.length; k++) {
      if (rIdx < removeRanges.length && k >= removeRanges[rIdx][0] && k <= removeRanges[rIdx][1]) {
        if (current[k].nlBefore) carryNl = true;
        if (k === removeRanges[rIdx][1]) rIdx += 1;
        continue;
      }
      const tok = carryNl && !current[k].nlBefore ? { ...current[k], nlBefore: true } : current[k];
      carryNl = false;
      nextTokens.push(tok);
    }
    current = nextTokens;
  }
  return current;
}

/**
 * Scope-aware AST-lite lexical analyzer & mangler.
 */
function mangleScopes(tokens) {
  const n = tokens.length;
  if (n === 0) return tokens;

  let nextScopeId = 1;
  function createScope(parent, isFnScope) {
    const s = {
      id: nextScopeId++,
      parent,
      isFnScope,
      children: [],
      bindings: new Map(), // origName -> bindingObj
      usedGlobals: new Set(),
      capturedBindings: new Set(),
      forbiddenNames: new Set(),
    };
    if (parent) parent.children.push(s);
    return s;
  }

  function addBinding(scope, tokIdx, kind) {
    const tok = tokens[tokIdx];
    if (!tok || tok.type !== 'ident' || JS_KEYWORDS.has(tok.value)) return null;
    const targetScope = kind === 'var' ? findEnclosingFnScope(scope) : scope;
    let b = targetScope.bindings.get(tok.value);
    if (!b) {
      b = {
        name: tok.value,
        scope: targetScope,
        refs: [],
        shorthandDeclToks: new Set(),
        shorthandRefToks: new Set(),
        mangled: null,
      };
      targetScope.bindings.set(tok.value, b);
    }
    b.refs.push(tokIdx);
    return b;
  }

  function findEnclosingFnScope(scope) {
    let cur = scope;
    while (cur && !cur.isFnScope && cur.parent) cur = cur.parent;
    return cur || scope;
  }

  const rootScope = createScope(null, true);
  // Per-token metadata populated during parse walk:
  // role: 'decl' | 'ref' | 'prop' | 'obj_key' | 'shorthand_decl' | 'shorthand_ref' | 'label' | 'class_member'
  const tokRole = new Array(n).fill(null);
  const tokScope = new Array(n).fill(rootScope);
  const tokDeclBinding = new Array(n).fill(null);
  // Set of '}' indices that close statement blocks or function/class declarations (safe to drop trailing newline)
  const blockCloseBraces = new Set();

  /**
   * Parses a binding pattern (identifier, `[a, b = expr]`, `{ k: alias = expr, short = expr, [comp]: target }`)
   * starting at `idx`, declaring bindings in `declScope` with `kind`, while recording expressions in `exprScope`.
   * Returns next token index after the pattern.
   */
  function parseBindingPattern(idx, declScope, exprScope, kind) {
    if (idx >= n) return idx;
    const t = tokens[idx];

    if (isPunct(t, '...')) {
      return parseBindingPattern(idx + 1, declScope, exprScope, kind);
    }

    if (t.type === 'ident') {
      tokScope[idx] = declScope;
      tokRole[idx] = 'decl';
      tokDeclBinding[idx] = addBinding(declScope, idx, kind);
      return idx + 1;
    }

    if (isPunct(t, '[')) {
      let i = idx + 1;
      while (i < n && !isPunct(tokens[i], ']')) {
        if (isPunct(tokens[i], ',')) {
          i += 1;
          continue;
        }
        i = parseBindingPattern(i, declScope, exprScope, kind);
        if (isPunct(tokens[i], '=')) {
          i = parseExpressionUntil(i + 1, exprScope, new Set([',', ']']));
        }
      }
      return i < n ? i + 1 : i;
    }

    if (isPunct(t, '{')) {
      let i = idx + 1;
      while (i < n && !isPunct(tokens[i], '}')) {
        if (isPunct(tokens[i], ',')) {
          i += 1;
          continue;
        }
        if (isPunct(tokens[i], '...')) {
          i = parseBindingPattern(i + 1, declScope, exprScope, kind);
          continue;
        }
        // Computed property key: `{ [expr]: pattern }`
        if (isPunct(tokens[i], '[')) {
          i = parseExpressionUntil(i + 1, exprScope, new Set([']']));
          if (isPunct(tokens[i], ']')) i += 1;
          if (isPunct(tokens[i], ':')) {
            i = parseBindingPattern(i + 1, declScope, exprScope, kind);
          }
          if (isPunct(tokens[i], '=')) {
            i = parseExpressionUntil(i + 1, exprScope, new Set([',', '}']));
          }
          continue;
        }
        // Key: `{ key: pattern }` or `{ shorthand }` or `{ shorthand = default }`
        const keyTok = tokens[i];
        if (keyTok && (keyTok.type === 'ident' || keyTok.type === 'str' || keyTok.type === 'num')) {
          if (isPunct(tokens[i + 1], ':')) {
            if (keyTok.type === 'ident') {
              tokRole[i] = 'obj_key';
              tokScope[i] = exprScope;
            }
            i = parseBindingPattern(i + 2, declScope, exprScope, kind);
          } else if (keyTok.type === 'ident') {
            tokScope[i] = declScope;
            tokRole[i] = 'shorthand_decl';
            const b = addBinding(declScope, i, kind);
            if (b) b.shorthandDeclToks.add(i);
            tokDeclBinding[i] = b;
            i += 1;
          } else {
            i += 1;
          }
          if (isPunct(tokens[i], '=')) {
            i = parseExpressionUntil(i + 1, exprScope, new Set([',', '}']));
          }
          continue;
        }
        i += 1;
      }
      return i < n ? i + 1 : i;
    }

    return idx + 1;
  }

  function parseParamList(openParenIdx, fnScope) {
    if (!isPunct(tokens[openParenIdx], '(')) return openParenIdx;
    let i = openParenIdx + 1;
    while (i < n && !isPunct(tokens[i], ')')) {
      if (isPunct(tokens[i], ',')) {
        i += 1;
        continue;
      }
      i = parseBindingPattern(i, fnScope, fnScope, 'param');
      if (isPunct(tokens[i], '=')) {
        i = parseExpressionUntil(i + 1, fnScope, new Set([',', ')']));
      }
    }
    return i < n ? i + 1 : i;
  }

  function isArrowAt(idx) {
    let i = idx;
    if (isTok(tokens[i], 'ident', 'async') && !tokens[i + 1]?.nlBefore) {
      i += 1;
    }
    if (tokens[i]?.type === 'ident' && !JS_KEYWORDS.has(tokens[i].value) && isPunct(tokens[i + 1], '=>') && !tokens[i + 1].nlBefore) {
      return { paramStart: i, singleIdent: true, arrowIdx: i + 1 };
    }
    if (isPunct(tokens[i], '(')) {
      const closeP = findMatchingClose(tokens, i, '(', ')');
      if (closeP > 0 && isPunct(tokens[closeP + 1], '=>') && !tokens[closeP + 1].nlBefore) {
        return { paramStart: i, singleIdent: false, closeParen: closeP, arrowIdx: closeP + 1 };
      }
    }
    return null;
  }

  function parseArrowFunction(idx, arrowInfo, outerScope, stopPuncts = null) {
    const fnScope = createScope(outerScope, true);
    if (arrowInfo.singleIdent) {
      parseBindingPattern(arrowInfo.paramStart, fnScope, fnScope, 'param');
    } else {
      parseParamList(arrowInfo.paramStart, fnScope);
    }
    const bodyIdx = arrowInfo.arrowIdx + 1;
    if (isPunct(tokens[bodyIdx], '{')) {
      return parseBlock(bodyIdx, fnScope, false);
    }
    return parseExpressionUntil(bodyIdx, fnScope, stopPuncts || new Set([',', ';', ')', ']', '}']), true);
  }

  function parseFunctionLiteral(idx, outerScope, isDeclaration) {
    let i = idx;
    if (isTok(tokens[i], 'ident', 'async')) i += 1;
    if (!isTok(tokens[i], 'ident', 'function')) return idx + 1;
    i += 1;
    if (isPunct(tokens[i], '*')) i += 1;

    let fnScope;
    if (isDeclaration) {
      if (tokens[i]?.type === 'ident') {
        tokScope[i] = outerScope;
        tokRole[i] = 'decl';
        tokDeclBinding[i] = addBinding(outerScope, i, 'let');
        i += 1;
      }
      fnScope = createScope(outerScope, true);
    } else {
      fnScope = createScope(outerScope, true);
      if (tokens[i]?.type === 'ident') {
        tokScope[i] = fnScope;
        tokRole[i] = 'decl';
        tokDeclBinding[i] = addBinding(fnScope, i, 'let');
        i += 1;
      }
    }

    if (isPunct(tokens[i], '(')) {
      i = parseParamList(i, fnScope);
    }
    if (isPunct(tokens[i], '{')) {
      const closeIdx = findMatchingClose(tokens, i, '{', '}');
      if (isDeclaration && closeIdx > 0) blockCloseBraces.add(closeIdx);
      i = parseBlock(i, fnScope, false);
    }
    return i;
  }

  function parseClassLiteral(idx, outerScope, isDeclaration) {
    let i = idx + 1; // skip 'class'
    let classScope;
    if (isDeclaration) {
      if (tokens[i]?.type === 'ident' && tokens[i].value !== 'extends') {
        tokScope[i] = outerScope;
        tokRole[i] = 'decl';
        tokDeclBinding[i] = addBinding(outerScope, i, 'let');
        i += 1;
      }
      classScope = createScope(outerScope, false);
    } else {
      classScope = createScope(outerScope, false);
      if (tokens[i]?.type === 'ident' && tokens[i].value !== 'extends') {
        tokScope[i] = classScope;
        tokRole[i] = 'decl';
        tokDeclBinding[i] = addBinding(classScope, i, 'let');
        i += 1;
      }
    }

    if (isTok(tokens[i], 'ident', 'extends')) {
      i = parseExpressionUntil(i + 1, classScope, new Set(['{']));
    }
    if (!isPunct(tokens[i], '{')) return i;

    const closeClassBrace = findMatchingClose(tokens, i, '{', '}');
    if (isDeclaration && closeClassBrace > 0) blockCloseBraces.add(closeClassBrace);

    i += 1;
    while (i < n && !isPunct(tokens[i], '}')) {
      if (isPunct(tokens[i], ';')) {
        i += 1;
        continue;
      }
      // Optional modifiers: static, async, *, get, set
      if (isTok(tokens[i], 'ident', 'static') && !isPunct(tokens[i + 1], '(') && !isPunct(tokens[i + 1], '=')) {
        if (isPunct(tokens[i + 1], '{')) {
          const sbScope = createScope(classScope, true);
          i = parseBlock(i + 1, sbScope, true);
          continue;
        }
        i += 1;
      }
      if (isTok(tokens[i], 'ident', 'async') && !tokens[i + 1]?.nlBefore && !isPunct(tokens[i + 1], '(') && !isPunct(tokens[i + 1], '=')) {
        i += 1;
      }
      if (isPunct(tokens[i], '*')) i += 1;
      if (
        (isTok(tokens[i], 'ident', 'get') || isTok(tokens[i], 'ident', 'set')) &&
        !tokens[i + 1]?.nlBefore &&
        !isPunct(tokens[i + 1], '(') &&
        !isPunct(tokens[i + 1], '=')
      ) {
        i += 1;
      }

      // Member name: `[expr]` or ident/str/num
      if (isPunct(tokens[i], '[')) {
        i = parseExpressionUntil(i + 1, classScope, new Set([']']));
        if (isPunct(tokens[i], ']')) i += 1;
      } else if (tokens[i]?.type === 'ident' || tokens[i]?.type === 'str' || tokens[i]?.type === 'num') {
        if (tokens[i].type === 'ident') {
          tokRole[i] = 'class_member';
          tokScope[i] = classScope;
        }
        i += 1;
      } else {
        i += 1;
        continue;
      }

      // Method `(params) { body }`
      if (isPunct(tokens[i], '(')) {
        const methodScope = createScope(classScope, true);
        i = parseParamList(i, methodScope);
        if (isPunct(tokens[i], '{')) {
          i = parseBlock(i, methodScope, false);
        }
        continue;
      }

      // Field `= expr`
      if (isPunct(tokens[i], '=')) {
        i = parseExpressionUntil(i + 1, classScope, new Set([';', '}']), true);
        if (isPunct(tokens[i], ';')) i += 1;
        continue;
      }
    }

    return i < n ? i + 1 : i;
  }

  function parseObjectLiteral(openBraceIdx, scope) {
    let i = openBraceIdx + 1;
    while (i < n && !isPunct(tokens[i], '}')) {
      if (isPunct(tokens[i], ',')) {
        i += 1;
        continue;
      }
      if (isPunct(tokens[i], '...')) {
        i = parseExpressionUntil(i + 1, scope, new Set([',', '}']));
        continue;
      }

      // Modifiers in object methods: async, *, get, set
      if (
        isTok(tokens[i], 'ident', 'async') &&
        !tokens[i + 1]?.nlBefore &&
        !isPunct(tokens[i + 1], ':') &&
        !isPunct(tokens[i + 1], ',') &&
        !isPunct(tokens[i + 1], '}') &&
        !isPunct(tokens[i + 1], '(')
      ) {
        i += 1;
      }
      if (isPunct(tokens[i], '*')) i += 1;
      if (
        (isTok(tokens[i], 'ident', 'get') || isTok(tokens[i], 'ident', 'set')) &&
        !tokens[i + 1]?.nlBefore &&
        !isPunct(tokens[i + 1], ':') &&
        !isPunct(tokens[i + 1], ',') &&
        !isPunct(tokens[i + 1], '}') &&
        !isPunct(tokens[i + 1], '(')
      ) {
        i += 1;
      }

      // Computed key `[expr]: val` or `[expr](params) {}`
      if (isPunct(tokens[i], '[')) {
        i = parseExpressionUntil(i + 1, scope, new Set([']']));
        if (isPunct(tokens[i], ']')) i += 1;
        if (isPunct(tokens[i], ':')) {
          i = parseExpressionUntil(i + 1, scope, new Set([',', '}']));
        } else if (isPunct(tokens[i], '(')) {
          const mScope = createScope(scope, true);
          i = parseParamList(i, mScope);
          if (isPunct(tokens[i], '{')) i = parseBlock(i, mScope, false);
        }
        continue;
      }

      const keyTok = tokens[i];
      if (keyTok && (keyTok.type === 'ident' || keyTok.type === 'str' || keyTok.type === 'num')) {
        if (isPunct(tokens[i + 1], ':')) {
          if (keyTok.type === 'ident') {
            tokRole[i] = 'obj_key';
            tokScope[i] = scope;
          }
          i = parseExpressionUntil(i + 2, scope, new Set([',', '}']));
          continue;
        }
        if (isPunct(tokens[i + 1], '(')) {
          if (keyTok.type === 'ident') {
            tokRole[i] = 'obj_key';
            tokScope[i] = scope;
          }
          const mScope = createScope(scope, true);
          i = parseParamList(i + 1, mScope);
          if (isPunct(tokens[i], '{')) i = parseBlock(i, mScope, false);
          continue;
        }
        // Object property shorthand `{ myVal }` (or `{ myVal = def }` in destructuring assignment)
        if (keyTok.type === 'ident') {
          tokScope[i] = scope;
          tokRole[i] = 'shorthand_ref';
          i += 1;
          if (isPunct(tokens[i], '=')) {
            i = parseExpressionUntil(i + 1, scope, new Set([',', '}']));
          }
          continue;
        }
      }
      i += 1;
    }
    return i < n ? i + 1 : i;
  }

  function parseTemplateTail(startIdx, scope) {
    let i = startIdx;
    while (i < n) {
      i = parseExpressionUntil(i, scope, new Set());
      const t = tokens[i];
      if (t?.type === 'tmpl_mid') {
        i += 1;
        continue;
      }
      if (t?.type === 'tmpl_tail') {
        return i + 1;
      }
      break;
    }
    return i;
  }

  /**
   * Parses an expression in `scope` until a top-level punctuator in `stopPuncts`,
   * template boundary (`tmpl_mid`/`tmpl_tail`), or (if `stopAtAsi` is true) an ASI line break.
   */
  function parseExpressionUntil(startIdx, scope, stopPuncts, stopAtAsi = false) {
    let i = startIdx;
    let paren = 0;
    let bracket = 0;
    let ternaryDepth = 0;

    while (i < n) {
      const t = tokens[i];
      if (paren === 0 && bracket === 0) {
        if (t.type === 'tmpl_mid' || t.type === 'tmpl_tail') return i;
        if (t.type === 'punct') {
          if (t.value === '?' && ternaryDepth >= 0) {
            // Inside ternary `cond ? a : b`, `:` belongs to ternary unless stopPuncts doesn't include ':'
          }
          if (stopPuncts.has(t.value) && !(t.value === ':' && ternaryDepth > 0)) {
            return i;
          }
          if (t.value === ')' || t.value === ']' || t.value === '}') {
            return i;
          }
        }
        if (stopAtAsi && i > startIdx && t.nlBefore) {
          const prev = tokens[i - 1];
          const prevContinues =
            (prev.type === 'punct' && (BINARY_CONT_PUNCTS.has(prev.value) || prev.value === '=' || prev.value === '=>')) ||
            (prev.type === 'ident' && (prev.value === 'in' || prev.value === 'instanceof' || prev.value === 'typeof' || prev.value === 'void' || prev.value === 'delete' || prev.value === 'new' || prev.value === 'await' || prev.value === 'yield'));
          const curContinues =
            (t.type === 'punct' && (BINARY_CONT_PUNCTS.has(t.value) || (t.value === '(' && false))) ||
            (t.type === 'ident' && (t.value === 'in' || t.value === 'instanceof'));
          if (!prevContinues && !curContinues) {
            return i;
          }
        }
      }

      // Arrow function inside expression
      const arrow = isArrowAt(i);
      if (arrow) {
        let arrowStops;
        if (paren > 0) arrowStops = new Set([',', ')']);
        else if (bracket > 0) arrowStops = new Set([',', ']']);
        else {
          arrowStops = new Set(stopPuncts);
          if (ternaryDepth > 0) arrowStops.add(':');
        }
        i = parseArrowFunction(i, arrow, scope, arrowStops);
        continue;
      }

      // Function expression
      if (
        isTok(t, 'ident', 'function') ||
        (isTok(t, 'ident', 'async') && !tokens[i + 1]?.nlBefore && isTok(tokens[i + 1], 'ident', 'function'))
      ) {
        i = parseFunctionLiteral(i, scope, false);
        continue;
      }

      // Class expression
      if (isTok(t, 'ident', 'class')) {
        i = parseClassLiteral(i, scope, false);
        continue;
      }

      // Object literal
      if (isPunct(t, '{')) {
        i = parseObjectLiteral(i, scope);
        continue;
      }

      // Template interpolation
      if (t.type === 'tmpl_head') {
        i = parseTemplateTail(i + 1, scope);
        continue;
      }

      if (t.type === 'punct') {
        if (t.value === '(') paren += 1;
        else if (t.value === ')') paren = Math.max(0, paren - 1);
        else if (t.value === '[') bracket += 1;
        else if (t.value === ']') bracket = Math.max(0, bracket - 1);
        else if (paren === 0 && bracket === 0) {
          if (t.value === '?') ternaryDepth += 1;
          else if (t.value === ':' && ternaryDepth > 0) ternaryDepth -= 1;
        }
        i += 1;
        continue;
      }

      if (t.type === 'ident') {
        tokScope[i] = scope;
        const prev = i > 0 ? tokens[i - 1] : null;
        if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) {
          tokRole[i] = 'prop';
        } else if (!JS_KEYWORDS.has(t.value)) {
          tokRole[i] = 'ref';
        }
      }
      i += 1;
    }
    return i;
  }

  function parseVarDeclaration(startIdx, scope) {
    const kw = tokens[startIdx].value; // 'const' | 'let' | 'var'
    let i = startIdx + 1;
    while (i < n) {
      i = parseBindingPattern(i, scope, scope, kw);
      if (isPunct(tokens[i], '=')) {
        i = parseExpressionUntil(i + 1, scope, new Set([',', ';']), true);
      }
      if (isPunct(tokens[i], ',')) {
        i += 1;
        continue;
      }
      if (isPunct(tokens[i], ';')) {
        i += 1;
      }
      break;
    }
    return i;
  }

  function parseForStatement(startIdx, outerScope) {
    let i = startIdx + 1; // skip 'for'
    if (isTok(tokens[i], 'ident', 'await')) i += 1;
    const forScope = createScope(outerScope, false);

    if (isPunct(tokens[i], '(')) {
      i += 1;
      if (tokens[i]?.type === 'ident' && (tokens[i].value === 'let' || tokens[i].value === 'const' || tokens[i].value === 'var')) {
        const kw = tokens[i].value;
        i += 1;
        while (i < n && !isPunct(tokens[i], ';') && !isPunct(tokens[i], ')')) {
          i = parseBindingPattern(i, forScope, forScope, kw);
          if (isTok(tokens[i], 'ident', 'of') || isTok(tokens[i], 'ident', 'in')) {
            i = parseExpressionUntil(i + 1, forScope, new Set([')']));
            break;
          }
          if (isPunct(tokens[i], '=')) {
            i = parseExpressionUntil(i + 1, forScope, new Set([',', ';', ')']));
          }
          if (isPunct(tokens[i], ',')) {
            i += 1;
            continue;
          }
          break;
        }
      } else {
        i = parseExpressionUntil(i, forScope, new Set([';', ')']));
      }

      // Consume remaining header clauses up to ')'
      while (i < n && !isPunct(tokens[i], ')')) {
        if (isPunct(tokens[i], ';')) {
          i += 1;
          continue;
        }
        i = parseExpressionUntil(i, forScope, new Set([';', ')']));
      }
      if (isPunct(tokens[i], ')')) i += 1;
    }

    return parseStatement(i, forScope);
  }

  function parseBlock(openBraceIdx, blockScope, markStatementBlock) {
    const closeIdx = findMatchingClose(tokens, openBraceIdx, '{', '}');
    if (markStatementBlock && closeIdx > 0) blockCloseBraces.add(closeIdx);
    let i = openBraceIdx + 1;
    while (i < n && !isPunct(tokens[i], '}')) {
      const next = parseStatement(i, blockScope);
      i = next > i ? next : i + 1;
    }
    return i < n ? i + 1 : i;
  }

  function parseStatement(idx, scope) {
    if (idx >= n) return idx;
    const t = tokens[idx];

    if (isPunct(t, ';')) return idx + 1;

    if (isPunct(t, '{')) {
      const childScope = createScope(scope, false);
      return parseBlock(idx, childScope, true);
    }

    if (t.type === 'ident') {
      const v = t.value;

      // Labelled statement: `lbl: stmt`
      if (!JS_KEYWORDS.has(v) && isPunct(tokens[idx + 1], ':')) {
        tokRole[idx] = 'label';
        tokScope[idx] = scope;
        return parseStatement(idx + 2, scope);
      }

      if (v === 'break' || v === 'continue') {
        let i = idx + 1;
        if (tokens[i]?.type === 'ident' && !tokens[i].nlBefore && !JS_KEYWORDS.has(tokens[i].value)) {
          tokRole[i] = 'label';
          tokScope[i] = scope;
          i += 1;
        }
        if (isPunct(tokens[i], ';')) i += 1;
        return i;
      }

      if (v === 'const' || v === 'let' || v === 'var') {
        return parseVarDeclaration(idx, scope);
      }

      if (v === 'function' || (v === 'async' && !tokens[idx + 1]?.nlBefore && isTok(tokens[idx + 1], 'ident', 'function'))) {
        return parseFunctionLiteral(idx, scope, true);
      }

      if (v === 'class') {
        return parseClassLiteral(idx, scope, true);
      }

      if (v === 'for') {
        return parseForStatement(idx, scope);
      }

      if (v === 'if') {
        let i = idx + 1;
        if (isPunct(tokens[i], '(')) {
          i = parseExpressionUntil(i + 1, scope, new Set([')']));
          if (isPunct(tokens[i], ')')) i += 1;
        }
        i = parseStatement(i, scope);
        if (isTok(tokens[i], 'ident', 'else')) {
          i = parseStatement(i + 1, scope);
        }
        return i;
      }

      if (v === 'while' || v === 'with') {
        let i = idx + 1;
        if (isPunct(tokens[i], '(')) {
          i = parseExpressionUntil(i + 1, scope, new Set([')']));
          if (isPunct(tokens[i], ')')) i += 1;
        }
        return parseStatement(i, scope);
      }

      if (v === 'do') {
        let i = parseStatement(idx + 1, scope);
        if (isTok(tokens[i], 'ident', 'while') && isPunct(tokens[i + 1], '(')) {
          i = parseExpressionUntil(i + 2, scope, new Set([')']));
          if (isPunct(tokens[i], ')')) i += 1;
        }
        if (isPunct(tokens[i], ';')) i += 1;
        return i;
      }

      if (v === 'switch') {
        let i = idx + 1;
        if (isPunct(tokens[i], '(')) {
          i = parseExpressionUntil(i + 1, scope, new Set([')']));
          if (isPunct(tokens[i], ')')) i += 1;
        }
        if (isPunct(tokens[i], '{')) {
          const swScope = createScope(scope, false);
          const closeSw = findMatchingClose(tokens, i, '{', '}');
          if (closeSw > 0) blockCloseBraces.add(closeSw);
          i += 1;
          while (i < n && !isPunct(tokens[i], '}')) {
            if (isTok(tokens[i], 'ident', 'case')) {
              i = parseExpressionUntil(i + 1, swScope, new Set([':']));
              if (isPunct(tokens[i], ':')) i += 1;
            } else if (isTok(tokens[i], 'ident', 'default') && isPunct(tokens[i + 1], ':')) {
              i += 2;
            } else {
              const next = parseStatement(i, swScope);
              i = next > i ? next : i + 1;
            }
          }
          if (isPunct(tokens[i], '}')) i += 1;
        }
        return i;
      }

      if (v === 'try') {
        let i = idx + 1;
        if (isPunct(tokens[i], '{')) {
          i = parseBlock(i, createScope(scope, false), true);
        }
        if (isTok(tokens[i], 'ident', 'catch')) {
          i += 1;
          const catchScope = createScope(scope, false);
          if (isPunct(tokens[i], '(')) {
            i = parseParamList(i, catchScope);
          }
          if (isPunct(tokens[i], '{')) {
            i = parseBlock(i, catchScope, true);
          }
        }
        if (isTok(tokens[i], 'ident', 'finally')) {
          i += 1;
          if (isPunct(tokens[i], '{')) {
            i = parseBlock(i, createScope(scope, false), true);
          }
        }
        return i;
      }

      if (v === 'return' || v === 'throw') {
        let i = idx + 1;
        if (i < n && !tokens[i].nlBefore && !isPunct(tokens[i], ';') && !isPunct(tokens[i], '}')) {
          i = parseExpressionUntil(i, scope, new Set([';']), true);
        }
        if (isPunct(tokens[i], ';')) i += 1;
        return i;
      }
    }

    let i = parseExpressionUntil(idx, scope, new Set([';']), true);
    if (isPunct(tokens[i], ';')) i += 1;
    return i;
  }

  let cursor = 0;
  while (cursor < n) {
    const next = parseStatement(cursor, rootScope);
    cursor = next > cursor ? next : cursor + 1;
  }

  // Resolve references to bindings vs globals, and track captured bindings up the ancestor chain
  function resolveBinding(scope, name) {
    let cur = scope;
    while (cur) {
      const b = cur.bindings.get(name);
      if (b) return b;
      cur = cur.parent;
    }
    return null;
  }

  const refBindings = new Array(n).fill(null);

  for (let i = 0; i < n; i++) {
    const role = tokRole[i];
    if (role !== 'ref' && role !== 'shorthand_ref') continue;
    const name = tokens[i].value;
    const scope = tokScope[i];
    const b = resolveBinding(scope, name);
    if (b) {
      b.refs.push(i);
      refBindings[i] = b;
      if (role === 'shorthand_ref') b.shorthandRefToks.add(i);
      // Mark every intermediate scope between `scope` and `b.scope` (inclusive of `scope`, exclusive of `b.scope`)
      let cur = scope;
      while (cur && cur !== b.scope) {
        cur.capturedBindings.add(b);
        cur = cur.parent;
      }
    } else {
      // Unresolved external/global identifier: forbid shadowing along the entire ancestor chain
      let cur = scope;
      while (cur) {
        cur.forbiddenNames.add(name);
        cur = cur.parent;
      }
    }
  }

  // Assign mangled names top-down so outer captured bindings reserve their short names in inner scopes
  function collectUnmangledSubtreeNames(scope) {
    for (const [, b] of scope.bindings) {
      if (b.scope === rootScope || b.name.length <= 1) {
        // Any 1-char local that keeps its own name forbids outer captured vars from colliding if captured,
        // and forbids sibling bindings in the same scope from picking it.
      }
    }
    for (const child of scope.children) collectUnmangledSubtreeNames(child);
  }
  collectUnmangledSubtreeNames(rootScope);

  function isBindingCapturedInSubtreeOfName(binding, targetName) {
    // Check if any scope where `binding` is captured has an unmangled local binding with `targetName`
    // or `forbiddenNames.has(targetName)`.
    function checkSubtree(sc, isUnderBinding) {
      if (isUnderBinding && sc.capturedBindings.has(binding)) {
        if (sc.forbiddenNames.has(targetName)) return true;
        const innerLocal = sc.bindings.get(targetName);
        if (innerLocal && innerLocal.name.length <= 1) return true;
      }
      for (const child of sc.children) {
        if (checkSubtree(child, isUnderBinding || sc === binding.scope)) return true;
      }
      return false;
    }
    return checkSubtree(binding.scope, true);
  }

  function assignScopeNames(scope) {
    // Do not mangle rootScope (file global) declarations; IIFE body is a child scope of rootScope!
    if (scope !== rootScope) {
      const usedInScope = new Set(scope.forbiddenNames);
      for (const cb of scope.capturedBindings) {
        usedInScope.add(cb.mangled || cb.name);
      }

      // Keep existing 1-char bindings as-is if they don't collide, so inner `{ a = outerDefault }` never shadows!
      const toMangle = [];
      for (const [, b] of scope.bindings) {
        if (b.name.length === 1 && !usedInScope.has(b.name) && !JS_KEYWORDS.has(b.name)) {
          b.mangled = b.name;
          usedInScope.add(b.name);
        } else {
          toMangle.push(b);
        }
      }

      // Sort by reference count descending so hottest bindings get 1-char names
      toMangle.sort((a, b) => b.refs.length - a.refs.length);

      let candidateIdx = 0;
      for (const b of toMangle) {
        let chosen = null;
        while (chosen === null) {
          const cand = generateShortName(candidateIdx++);
          if (JS_KEYWORDS.has(cand) || usedInScope.has(cand)) continue;
          if (b.scope.forbiddenNames.has(cand)) continue;
          if (isBindingCapturedInSubtreeOfName(b, cand)) continue;
          chosen = cand;
        }
        // Only mangle if shorter or avoids shadowing collision
        if (chosen.length <= b.name.length) {
          b.mangled = chosen;
          usedInScope.add(chosen);
        } else {
          b.mangled = b.name;
          usedInScope.add(b.name);
        }
      }
    }

    for (const child of scope.children) {
      assignScopeNames(child);
    }
  }

  assignScopeNames(rootScope);

  // Rewrite token stream with mangled identifiers, shorthand expansions, and constant folding
  const out = [];
  const nextBlockCloseBraces = new Set();

  for (let i = 0; i < n; i++) {
    const t = tokens[i];
    const role = tokRole[i];

    if (blockCloseBraces.has(i)) {
      // Track mapped index of statement-block closing `}`
      const mappedIdx = out.length;
      out.push(t);
      nextBlockCloseBraces.add(mappedIdx);
      continue;
    }

    if (t.type === 'ident') {
      const declB = tokDeclBinding[i];
      const refB = refBindings[i];
      const binding = declB || refB;

      if (binding && binding.mangled && binding.mangled !== binding.name) {
        if (role === 'shorthand_decl' || role === 'shorthand_ref') {
          // `{ longProp }` -> `{ longProp: a }`
          out.push({ type: 'ident', value: binding.name, line: t.line, nlBefore: t.nlBefore });
          out.push({ type: 'punct', value: ':', line: t.line, nlBefore: false });
          out.push({ type: 'ident', value: binding.mangled, line: t.line, nlBefore: false });
          continue;
        }
        out.push({ type: 'ident', value: binding.mangled, line: t.line, nlBefore: t.nlBefore });
        continue;
      }

      // Constant folding: standalone `undefined` -> `void 0`
      if (
        t.value === 'undefined' &&
        !binding &&
        role === 'ref'
      ) {
        const prev = i > 0 ? tokens[i - 1] : null;
        if (!isTok(prev, 'ident', 'typeof')) {
          out.push({ type: 'ident', value: 'void', line: t.line, nlBefore: t.nlBefore });
          out.push({ type: 'num', value: '0', line: t.line, nlBefore: false });
          continue;
        }
      }

      // Constant folding: standalone `true` -> `!0`, `false` -> `!1`
      if (
        (t.value === 'true' || t.value === 'false') &&
        role !== 'prop' &&
        role !== 'obj_key' &&
        role !== 'class_member'
      ) {
        const prev = i > 0 ? tokens[i - 1] : null;
        const next = i + 1 < n ? tokens[i + 1] : null;
        const unsafePrev =
          isPunct(prev, '.') ||
          isPunct(prev, '?.') ||
          isTok(prev, 'ident', 'typeof');
        const unsafeNext =
          isPunct(next, '.') ||
          isPunct(next, '?.') ||
          isPunct(next, '[') ||
          isPunct(next, '(') ||
          (isPunct(next, ':') && (isPunct(prev, '{') || isPunct(prev, ',')));
        if (!unsafePrev && !unsafeNext) {
          out.push({ type: 'punct', value: '!', line: t.line, nlBefore: t.nlBefore });
          out.push({ type: 'num', value: t.value === 'true' ? '0' : '1', line: t.line, nlBefore: false });
          continue;
        }
      }
    }

    out.push(t);
  }

  return { tokens: out, blockCloseBraces: nextBlockCloseBraces };
}

/**
 * Pass 3: Merge adjacent `const ...; const ...` and `let ...; let ...` statements
 * when the first declaration terminates with an explicit `;` outside `for (...)` headers.
 */
function mergeAdjacentDeclarations(tokens, blockCloseBraces) {
  const n = tokens.length;
  const skipIndices = new Set();
  const replaceWithComma = new Set();

  const delimStack = [];
  let i = 0;

  while (i < n) {
    const t = tokens[i];
    if (t.type === 'punct') {
      if (t.value === '(' || t.value === '[' || t.value === '{') {
        delimStack.push(t.value);
      } else if (t.value === ')' || t.value === ']' || t.value === '}') {
        if (delimStack.length > 0) delimStack.pop();
      }
    }

    const topDelim = delimStack.length > 0 ? delimStack[delimStack.length - 1] : null;
    if (
      (topDelim === null || topDelim === '{') &&
      t.type === 'ident' &&
      (t.value === 'const' || t.value === 'let')
    ) {
      const prev = i > 0 ? tokens[i - 1] : null;
      const validStmtStart =
        !prev ||
        isPunct(prev, ';') ||
        isPunct(prev, '{') ||
        blockCloseBraces.has(i - 1);

      if (validStmtStart) {
        const kw = t.value;
        let cursor = i + 1;
        while (cursor < n) {
          // Scan declarators of current const/let until explicit `;` or ASI break
          let p = 0;
          let b = 0;
          let br = 0;
          let tm = 0;
          let endedWithSemi = -1;
          let j = cursor;
          while (j < n) {
            const tj = tokens[j];
            if (tj.type === 'tmpl_head') tm += 1;
            else if (tj.type === 'tmpl_tail' && tm > 0) tm -= 1;

            if (p === 0 && b === 0 && br === 0 && tm === 0) {
              if (isPunct(tj, ';')) {
                endedWithSemi = j;
                break;
              }
              if (j > cursor && tj.nlBefore) {
                const pj = tokens[j - 1];
                const prevCont =
                  (pj.type === 'punct' && (BINARY_CONT_PUNCTS.has(pj.value) || pj.value === '=' || pj.value === '=>')) ||
                  (pj.type === 'ident' && (pj.value === 'in' || pj.value === 'instanceof' || pj.value === 'typeof' || pj.value === 'void' || pj.value === 'delete' || pj.value === 'new' || pj.value === 'await'));
                const curCont =
                  (tj.type === 'punct' && BINARY_CONT_PUNCTS.has(tj.value)) ||
                  (tj.type === 'ident' && (tj.value === 'in' || tj.value === 'instanceof'));
                if (!prevCont && !curCont) {
                  break; // ASI break — do NOT merge across ASI!
                }
              }
            }
            if (tj.type === 'punct') {
              if (tj.value === '(') p += 1;
              else if (tj.value === ')') {
                if (p === 0) break;
                p -= 1;
              } else if (tj.value === '[') b += 1;
              else if (tj.value === ']') {
                if (b === 0) break;
                b -= 1;
              } else if (tj.value === '{') br += 1;
              else if (tj.value === '}') {
                if (br === 0) break;
                br -= 1;
              }
            }
            j += 1;
          }

          if (endedWithSemi !== -1 && isTok(tokens[endedWithSemi + 1], 'ident', kw)) {
            replaceWithComma.add(endedWithSemi);
            skipIndices.add(endedWithSemi + 1);
            cursor = endedWithSemi + 2;
            continue;
          }
          i = endedWithSemi !== -1 ? endedWithSemi : j;
          break;
        }
      }
    }
    i += 1;
  }

  if (replaceWithComma.size === 0) return { tokens, blockCloseBraces };

  const out = [];
  const mappedBraces = new Set();
  for (let k = 0; k < n; k++) {
    if (skipIndices.has(k)) continue;
    const mappedIdx = out.length;
    if (blockCloseBraces.has(k)) mappedBraces.add(mappedIdx);
    if (replaceWithComma.has(k)) {
      out.push({ type: 'punct', value: ',', line: tokens[k].line, nlBefore: false });
    } else if (skipIndices.has(k - 1) && tokens[k].nlBefore) {
      out.push({ ...tokens[k], nlBefore: false });
    } else {
      out.push(tokens[k]);
    }
  }
  return { tokens: out, blockCloseBraces: mappedBraces };
}

function isWordCharCode(code) {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 36 ||
    code === 95 ||
    code > 127
  );
}

const NO_ASI_BEFORE_PUNCTS = new Set([
  ';', ',', ')', ']', '}', '.', '?.', ':', '?',
  '&&', '||', '??', '==', '===', '!=', '!==',
  '<', '<=', '>', '>=', '<<', '>>', '>>>',
  '*', '**', '/', '%', '&', '|', '^', '=>',
  '=', '+=', '-=', '*=', '**=', '/=', '%=', '&=', '|=', '^=', '&&=', '||=', '??=', '<<=', '>>=', '>>>=',
]);

const NO_ASI_AFTER_PUNCTS = new Set([
  ';', '{', '(', '[', ',', ':', '?', '=>', '=',
  '+', '-', '*', '**', '/', '%', '!', '~',
  '&&', '||', '??', '&', '|', '^',
  '==', '===', '!=', '!==', '<', '<=', '>', '>=', '<<', '>>', '>>>',
  '+=', '-=', '*=', '**=', '/=', '%=', '&=', '|=', '^=', '&&=', '||=', '??=', '<<=', '>>=', '>>>=',
  '.', '?.', '...',
]);

const ASI_RESTRICTED_KEYWORDS = new Set(['return', 'throw', 'break', 'continue', 'yield']);

function needsAsiNewline(prev, cur, prevIdx, blockCloseBraces) {
  if (!cur.nlBefore || !prev) return false;

  // Statement blocks (`if {}`, `for {}`, `try {} catch {} finally {}`) and function/class declarations
  // NEVER need a trailing ASI newline!
  if (blockCloseBraces.has(prevIdx)) return false;

  // `return\nexpr`, `throw\nexpr`, `break\nlbl`, `continue\nlbl`, `yield\nexpr` MUST keep newline
  if (prev.type === 'ident' && ASI_RESTRICTED_KEYWORDS.has(prev.value)) {
    if (!isPunct(cur, ';') && !isPunct(cur, '}')) return true;
  }

  // Postfix / prefix `++` and `--` across newline
  if (isPunct(cur, '++') || isPunct(cur, '--')) return true;

  if (prev.type === 'punct' && NO_ASI_AFTER_PUNCTS.has(prev.value)) return false;
  if (cur.type === 'punct' && NO_ASI_BEFORE_PUNCTS.has(cur.value)) return false;

  if (cur.type === 'ident' && (cur.value === 'in' || cur.value === 'instanceof' || cur.value === 'else' || cur.value === 'catch' || cur.value === 'finally')) {
    return false;
  }
  if (prev.type === 'ident' && (prev.value === 'else' || prev.value === 'do' || prev.value === 'typeof' || prev.value === 'void' || prev.value === 'delete' || prev.value === 'new' || prev.value === 'await')) {
    return false;
  }

  // Otherwise, prev could end an expression/declaration without `;` — preserve newline for ASI safety!
  return true;
}

function needsSpaceBetween(prev, cur) {
  if (!prev) return false;
  if (prev.type === 'tmpl_head' || prev.type === 'tmpl_mid') return false;
  if (cur.type === 'tmpl_mid' || cur.type === 'tmpl_tail') return false;

  const pVal = prev.value;
  const cVal = cur.value;
  const pLast = pVal.charCodeAt(pVal.length - 1);
  const cFirst = cVal.charCodeAt(0);

  // Integer literal followed by `.prop` (`1 .toString()`): keep space so `1.toString()` isn't parsed as float!
  if (prev.type === 'num' && isPunct(cur, '.') && !pVal.includes('.') && !/[eEn]$/.test(pVal)) {
    return true;
  }

  // Number followed by leading-dot number or ident
  if (isWordCharCode(pLast) && (isWordCharCode(cFirst) || cFirst === 46 && cur.type === 'num')) {
    return true;
  }

  // Word followed by leading-dot number (`return .5`)
  if (isWordCharCode(pLast) && cur.type === 'num' && cFirst === 46) {
    return true;
  }

  // Ambiguous adjacent punctuators: `+ +`, `+ ++`, `- -`, `- --`, `/ /`, `/ /*`, `< !--`
  if ((pLast === 43 && cFirst === 43) || (pLast === 45 && cFirst === 45)) return true;
  if (pLast === 47 && (cFirst === 47 || cFirst === 42)) return true;
  if (pVal === '<' && cVal.startsWith('!')) return true;

  return false;
}

function emitMinified(tokens, blockCloseBraces) {
  const parts = [];
  for (let i = 0; i < tokens.length; i++) {
    const cur = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;

    // Strip redundant `;` right before `}`
    if (isPunct(cur, ';') && isPunct(tokens[i + 1], '}')) {
      // Wait: keep `;` after empty loop body like `while (--count > 0); }`!
      const prevIsLoopClose =
        prev &&
        isPunct(prev, ')') &&
        (() => {
          const openP = findMatchingOpenForEmit(tokens, i - 1);
          const kw = openP > 0 ? tokens[openP - 1] : null;
          return Boolean(kw && kw.type === 'ident' && (kw.value === 'while' || kw.value === 'for' || kw.value === 'if'));
        })();
      if (!prevIsLoopClose) continue;
    }

    if (needsAsiNewline(prev, cur, i - 1, blockCloseBraces)) {
      parts.push('\n');
    } else if (needsSpaceBetween(prev, cur)) {
      parts.push(' ');
    }
    parts.push(cur.value);
  }
  return `${parts.join('')}\n`;
}

function findMatchingOpenForEmit(tokens, closeParenIdx) {
  let depth = 0;
  for (let i = closeParenIdx; i >= 0; i--) {
    if (tokens[i].type === 'punct') {
      if (tokens[i].value === ')') depth += 1;
      else if (tokens[i].value === '(') {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

export function minifyJs(source) {
  if (typeof source !== 'string' || source.length === 0) return '';
  const rawTokens = tokenizeJs(source);
  if (rawTokens.length === 0) return '';

  const strippedTokens = stripDeadTopLevelIifeDecls(rawTokens);
  const mangled = mangleScopes(strippedTokens);
  const merged = mergeAdjacentDeclarations(mangled.tokens, mangled.blockCloseBraces);
  return emitMinified(merged.tokens, merged.blockCloseBraces);
}
