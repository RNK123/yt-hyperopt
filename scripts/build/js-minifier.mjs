/**
 * Zero-dependency JS minifier with:
 * - Fixed-point dead top-level IIFE function & pure const stripping
 * - Adjacent const / let statement merging (ASI-safe)
 * - Scope-aware identifier mangling (with sibling 1-char reuse & anti-shadowing)
 * - Safe boolean (true -> !0, false -> !1) and standalone undefined -> void 0 folding
 * - ASI-safe compact token emission (dropping newlines after statement/function-decl blocks)
 */
import { tokenizeJs } from './js-tokenizer.mjs';

const RESERVED = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false',
  'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'let',
  'new', 'null', 'of', 'return', 'static', 'super', 'switch', 'this', 'throw',
  'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
  'arguments', 'eval', 'undefined', 'NaN', 'Infinity', 'async', 'as', 'from',
  'get', 'set', 'target', 'meta',
]);

const FIRST_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_$';
const REST_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$';

function generateName(index) {
  let n = index;
  if (n < FIRST_CHARS.length) return FIRST_CHARS[n];
  n -= FIRST_CHARS.length;
  let out = '';
  const first = n % FIRST_CHARS.length;
  n = Math.floor(n / FIRST_CHARS.length);
  out = FIRST_CHARS[first];
  do {
    out += REST_CHARS[n % REST_CHARS.length];
    n = Math.floor(n / REST_CHARS.length) - 1;
  } while (n >= 0);
  return out;
}

const ASSIGN_OPS = new Set([
  '=', '+=', '-=', '*=', '/=', '%=', '**=',
  '<<=', '>>=', '>>>=', '&=', '|=', '^=',
  '&&=', '||=', '??=',
]);

const BINARY_OPS = new Set([
  '+', '-', '*', '/', '%', '**',
  '==', '!=', '===', '!==', '<', '>', '<=', '>=',
  '<<', '>>', '>>>', '&', '|', '^',
  '&&', '||', '??', 'in', 'instanceof',
]);

const UNARY_PREFIX = new Set(['!', '~', '+', '-', 'typeof', 'void', 'delete', 'await']);

const EXPR_CONT_PUNCTS = new Set([
  '.', '?.', '(', '[', '?', ':', ',',
  '+', '-', '*', '/', '%', '**',
  '==', '!=', '===', '!==', '<', '>', '<=', '>=',
  '<<', '>>', '>>>', '&', '|', '^',
  '&&', '||', '??', '=', '+=', '-=', '*=', '/=', '%=', '**=',
  '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=', '=>',
]);

const EXPR_CONT_KEYWORDS = new Set(['in', 'instanceof']);

function isIdentLike(tok) {
  return tok && tok.type === 'ident';
}

function isPunct(tok, val) {
  return tok && tok.type === 'punct' && (val === undefined || tok.value === val);
}

function isKw(tok, val) {
  return tok && tok.type === 'ident' && tok.value === val;
}

// ---------- AST-lite Recursive Descent Scope & Role Analyzer ----------

class Scope {
  constructor(kind, parent) {
    this.kind = kind; // 'program' | 'function' | 'block' | 'for' | 'catch'
    this.parent = parent;
    this.children = [];
    this.decls = new Map(); // origName -> Binding
    this.freeRefs = new Set(); // unresolved identifier names
    this.capturedBindings = new Set(); // outer Binding objects referenced here or in descendants
    this.hasUnsafeDynamic = false; // direct eval or with
    if (parent) parent.children.push(this);
  }

  functionScope() {
    let s = this;
    while (s && s.kind !== 'function' && s.kind !== 'program') s = s.parent;
    return s || this;
  }

  declare(name, kind, tokIndex) {
    const target = kind === 'var' ? this.functionScope() : this;
    let binding = target.decls.get(name);
    if (!binding) {
      binding = {
        origName: name,
        scope: target,
        kind,
        refCount: 0,
        tokIndices: [],
        mangledName: null,
        fixed: name.length <= 1 || name.startsWith('#') || RESERVED.has(name),
      };
      target.decls.set(name, binding);
    }
    if (tokIndex !== undefined) {
      binding.tokIndices.push(tokIndex);
      binding.refCount += 1;
    }
    return binding;
  }

  resolve(name) {
    let s = this;
    while (s) {
      const b = s.decls.get(name);
      if (b) return b;
      s = s.parent;
    }
    return null;
  }
}

function analyzeTokens(tokens) {
  const n = tokens.length;
  let pos = 0;

  // Per-token annotations
  const roles = new Array(n).fill(null);
  // role values: 'decl' | 'ref' | 'prop' | 'label' | 'shorthand_obj' | 'shorthand_pat' | 'keyword' | null
  const tokenBindings = new Array(n).fill(null);
  const tokenScopes = new Array(n).fill(null);
  const dropNlAfter = new Uint8Array(n); // 1 if '}' at this index closes a statement/fnDecl/classDecl/switch block
  const exprEndAt = new Uint8Array(n); // optional markers

  const rootScope = new Scope('program', null);
  let curScope = rootScope;

  // Track refs to resolve after hoisting within scopes
  const pendingRefs = []; // { idx, scope, name, role }

  function peek(offset = 0) {
    return pos + offset < n ? tokens[pos + offset] : null;
  }

  function next() {
    return pos < n ? tokens[pos++] : null;
  }

  function enterScope(kind) {
    curScope = new Scope(kind, curScope);
    return curScope;
  }

  function exitScope() {
    if (curScope.parent) curScope = curScope.parent;
  }

  function recordRef(idx, name, role = 'ref') {
    roles[idx] = role;
    tokenScopes[idx] = curScope;
    pendingRefs.push({ idx, scope: curScope, name, role });
  }

  function recordDecl(idx, name, kind, role = 'decl') {
    roles[idx] = role;
    tokenScopes[idx] = curScope;
    const binding = curScope.declare(name, kind, idx);
    tokenBindings[idx] = binding;
    return binding;
  }

  function canAsi() {
    const t = peek();
    return !t || t.nlBefore || isPunct(t, ';') || isPunct(t, '}');
  }

  function eatSemi() {
    if (isPunct(peek(), ';')) pos++;
  }

  // Look ahead to check if '(' starts an arrow function parameter list
  function isArrowAfterParen(startPos) {
    if (!isPunct(tokens[startPos], '(')) return false;
    let depth = 0;
    let i = startPos;
    while (i < n) {
      const t = tokens[i];
      if (isPunct(t, '(')) depth++;
      else if (isPunct(t, ')')) {
        depth--;
        if (depth === 0) {
          return isPunct(tokens[i + 1], '=>');
        }
      }
      i++;
    }
    return false;
  }

  // Look ahead for `async (...) =>` or `async x =>`
  function isAsyncArrowAt(startPos) {
    if (!isKw(tokens[startPos], 'async')) return false;
    const t1 = tokens[startPos + 1];
    if (!t1 || t1.nlBefore) return false;
    if (isPunct(t1, '(')) return isArrowAfterParen(startPos + 1);
    if (isIdentLike(t1) && isPunct(tokens[startPos + 2], '=>') && !tokens[startPos + 2].nlBefore) {
      return true;
    }
    return false;
  }

  function parseBindingPattern(kind) {
    const t = peek();
    if (!t) return;
    if (isPunct(t, '{')) {
      pos++; // '{'
      while (pos < n && !isPunct(peek(), '}')) {
        if (isPunct(peek(), '...')) {
          pos++;
          parseBindingPattern(kind);
          if (isPunct(peek(), ',')) pos++;
          continue;
        }
        if (isPunct(peek(), '[')) {
          // Computed property key: `[expr]: pattern`
          pos++; // '['
          parseExpression(true);
          if (isPunct(peek(), ']')) pos++;
          if (isPunct(peek(), ':')) {
            pos++;
            parseBindingPattern(kind);
          }
        } else if (isIdentLike(peek())) {
          const keyIdx = pos;
          const keyTok = next();
          if (isPunct(peek(), ':')) {
            // `{ origKey: targetPattern }`
            roles[keyIdx] = 'prop';
            pos++; // ':'
            parseBindingPattern(kind);
          } else {
            // Shorthand `{ prop }` or `{ prop = default }`
            recordDecl(keyIdx, keyTok.value, kind, 'shorthand_pat');
          }
        } else if (peek()?.type === 'str' || peek()?.type === 'num') {
          pos++;
          if (isPunct(peek(), ':')) {
            pos++;
            parseBindingPattern(kind);
          }
        } else {
          pos++;
        }
        if (isPunct(peek(), '=')) {
          pos++;
          parseAssignmentExpr(true);
        }
        if (isPunct(peek(), ',')) pos++;
      }
      if (isPunct(peek(), '}')) pos++;
      return;
    }

    if (isPunct(t, '[')) {
      pos++; // '['
      while (pos < n && !isPunct(peek(), ']')) {
        if (isPunct(peek(), ',')) {
          pos++;
          continue;
        }
        if (isPunct(peek(), '...')) {
          pos++;
          parseBindingPattern(kind);
          if (isPunct(peek(), ',')) pos++;
          continue;
        }
        parseBindingPattern(kind);
        if (isPunct(peek(), '=')) {
          pos++;
          parseAssignmentExpr(true);
        }
        if (isPunct(peek(), ',')) pos++;
      }
      if (isPunct(peek(), ']')) pos++;
      return;
    }

    if (isIdentLike(t)) {
      const idx = pos;
      const tok = next();
      recordDecl(idx, tok.value, kind, 'decl');
    }
  }

  function parseParamList() {
    if (!isPunct(peek(), '(')) return;
    pos++; // '('
    while (pos < n && !isPunct(peek(), ')')) {
      if (isPunct(peek(), '...')) pos++;
      parseBindingPattern('param');
      if (isPunct(peek(), '=')) {
        pos++;
        parseAssignmentExpr(true);
      }
      if (isPunct(peek(), ',')) pos++;
      else if (!isPunct(peek(), ')')) pos++;
    }
    if (isPunct(peek(), ')')) pos++;
  }

  function parseBlock(createScope, markDropNl) {
    if (!isPunct(peek(), '{')) return;
    pos++; // '{'
    if (createScope) enterScope('block');
    while (pos < n && !isPunct(peek(), '}')) {
      parseStatement();
    }
    if (createScope) exitScope();
    if (isPunct(peek(), '}')) {
      if (markDropNl) dropNlAfter[pos] = 1;
      pos++;
    }
  }

  function parseFunction(isDecl) {
    // Optional 'async' already consumed or at pos
    if (isKw(peek(), 'async')) pos++;
    if (isKw(peek(), 'function')) pos++;
    if (isPunct(peek(), '*')) pos++;

    let fnNameIdx = -1;
    let fnName = null;
    if (isIdentLike(peek())) {
      fnNameIdx = pos;
      fnName = next().value;
      if (isDecl) {
        recordDecl(fnNameIdx, fnName, 'var', 'decl');
      }
    }

    enterScope('function');
    if (!isDecl && fnName !== null) {
      recordDecl(fnNameIdx, fnName, 'const', 'decl');
    }
    parseParamList();
    parseBlock(false, isDecl);
    exitScope();
  }

  function parseClass(isDecl) {
    pos++; // 'class'
    if (isIdentLike(peek()) && !isKw(peek(), 'extends')) {
      const idx = pos;
      const tok = next();
      if (isDecl) {
        recordDecl(idx, tok.value, 'let', 'decl');
      } else {
        enterScope('block');
        recordDecl(idx, tok.value, 'const', 'decl');
        parseClassHeritageAndBody(isDecl);
        exitScope();
        return;
      }
    }
    parseClassHeritageAndBody(isDecl);
  }

  function parseClassHeritageAndBody(isDecl) {
    if (isKw(peek(), 'extends')) {
      pos++;
      parseLeftHandExpr(true);
    }
    if (!isPunct(peek(), '{')) return;
    pos++; // '{'
    while (pos < n && !isPunct(peek(), '}')) {
      if (isPunct(peek(), ';')) {
        pos++;
        continue;
      }
      // Static initialization block `static { ... }`
      if (isKw(peek(), 'static') && isPunct(peek(1), '{')) {
        pos++;
        enterScope('function');
        parseBlock(false, false);
        exitScope();
        continue;
      }
      // Modifiers: static, async, get, set, *
      if (isKw(peek(), 'static') && !isPunct(peek(1), '(') && !isPunct(peek(1), '=') && !isPunct(peek(1), ';') && !isPunct(peek(1), '}')) {
        pos++;
      }
      if (isKw(peek(), 'async') && !peek(1)?.nlBefore && !isPunct(peek(1), '(') && !isPunct(peek(1), '=') && !isPunct(peek(1), ';') && !isPunct(peek(1), '}')) {
        pos++;
      }
      if (isPunct(peek(), '*')) {
        pos++;
      }
      if ((isKw(peek(), 'get') || isKw(peek(), 'set')) && !isPunct(peek(1), '(') && !isPunct(peek(1), '=') && !isPunct(peek(1), ';') && !isPunct(peek(1), '}')) {
        pos++;
      }

      // Property / method key
      if (isPunct(peek(), '[')) {
        pos++;
        parseExpression(true);
        if (isPunct(peek(), ']')) pos++;
      } else if (isIdentLike(peek()) || peek()?.type === 'str' || peek()?.type === 'num') {
        if (isIdentLike(peek())) roles[pos] = 'prop';
        pos++;
      } else {
        pos++;
        continue;
      }

      if (isPunct(peek(), '(')) {
        enterScope('function');
        parseParamList();
        parseBlock(false, false);
        exitScope();
      } else if (isPunct(peek(), '=')) {
        pos++;
        parseAssignmentExpr(true);
        eatSemi();
      } else {
        eatSemi();
      }
    }
    if (isPunct(peek(), '}')) {
      if (isDecl) dropNlAfter[pos] = 1;
      pos++;
    }
  }

  function parseVarDecl(kind, allowIn) {
    pos++; // 'var' | 'let' | 'const'
    while (pos < n) {
      parseBindingPattern(kind);
      if (isPunct(peek(), '=')) {
        pos++;
        parseAssignmentExpr(allowIn);
      }
      if (isPunct(peek(), ',')) {
        pos++;
      } else {
        break;
      }
    }
  }

  function parseStatement() {
    const t = peek();
    if (!t) return;

    if (isPunct(t, ';')) {
      pos++;
      return;
    }

    if (isPunct(t, '{')) {
      parseBlock(true, true);
      return;
    }

    if (isKw(t, 'function') || (isKw(t, 'async') && isKw(peek(1), 'function') && !peek(1).nlBefore)) {
      parseFunction(true);
      return;
    }

    if (isKw(t, 'class')) {
      parseClass(true);
      return;
    }

    if (isKw(t, 'var') || isKw(t, 'const') || (isKw(t, 'let') && isLetDeclStart())) {
      parseVarDecl(t.value, true);
      eatSemi();
      return;
    }

    if (isKw(t, 'if')) {
      pos++;
      if (isPunct(peek(), '(')) {
        pos++;
        parseExpression(true);
        if (isPunct(peek(), ')')) pos++;
      }
      parseStatement();
      if (isKw(peek(), 'else')) {
        pos++;
        parseStatement();
      }
      return;
    }

    if (isKw(t, 'for')) {
      pos++;
      if (isKw(peek(), 'await')) pos++;
      enterScope('for');
      if (isPunct(peek(), '(')) {
        pos++;
        if (isKw(peek(), 'var') || isKw(peek(), 'const') || (isKw(peek(), 'let') && isLetDeclStart())) {
          parseVarDecl(peek().value, false);
        } else if (!isPunct(peek(), ';')) {
          parseExpression(false);
        }
        if (isKw(peek(), 'in') || isKw(peek(), 'of')) {
          pos++;
          parseExpression(true);
        } else {
          if (isPunct(peek(), ';')) pos++;
          if (!isPunct(peek(), ';') && !isPunct(peek(), ')')) parseExpression(true);
          if (isPunct(peek(), ';')) pos++;
          if (!isPunct(peek(), ')')) parseExpression(true);
        }
        if (isPunct(peek(), ')')) pos++;
      }
      if (isPunct(peek(), '{')) {
        parseBlock(false, true);
      } else {
        parseStatement();
      }
      exitScope();
      return;
    }

    if (isKw(t, 'while')) {
      pos++;
      if (isPunct(peek(), '(')) {
        pos++;
        parseExpression(true);
        if (isPunct(peek(), ')')) pos++;
      }
      parseStatement();
      return;
    }

    if (isKw(t, 'do')) {
      pos++;
      parseStatement();
      if (isKw(peek(), 'while')) {
        pos++;
        if (isPunct(peek(), '(')) {
          pos++;
          parseExpression(true);
          if (isPunct(peek(), ')')) pos++;
        }
      }
      eatSemi();
      return;
    }

    if (isKw(t, 'switch')) {
      pos++;
      if (isPunct(peek(), '(')) {
        pos++;
        parseExpression(true);
        if (isPunct(peek(), ')')) pos++;
      }
      if (isPunct(peek(), '{')) {
        pos++;
        enterScope('block');
        while (pos < n && !isPunct(peek(), '}')) {
          if (isKw(peek(), 'case')) {
            pos++;
            parseExpression(true);
            if (isPunct(peek(), ':')) pos++;
          } else if (isKw(peek(), 'default')) {
            pos++;
            if (isPunct(peek(), ':')) pos++;
          } else {
            parseStatement();
          }
        }
        exitScope();
        if (isPunct(peek(), '}')) {
          dropNlAfter[pos] = 1;
          pos++;
        }
      }
      return;
    }

    if (isKw(t, 'try')) {
      pos++;
      parseBlock(true, true);
      if (isKw(peek(), 'catch')) {
        pos++;
        enterScope('catch');
        if (isPunct(peek(), '(')) {
          pos++;
          parseBindingPattern('param');
          if (isPunct(peek(), ')')) pos++;
        }
        parseBlock(false, true);
        exitScope();
      }
      if (isKw(peek(), 'finally')) {
        pos++;
        parseBlock(true, true);
      }
      return;
    }

    if (isKw(t, 'with')) {
      curScope.hasUnsafeDynamic = true;
      pos++;
      if (isPunct(peek(), '(')) {
        pos++;
        parseExpression(true);
        if (isPunct(peek(), ')')) pos++;
      }
      parseStatement();
      return;
    }

    if (isKw(t, 'return') || isKw(t, 'throw')) {
      pos++;
      if (!canAsi()) parseExpression(true);
      eatSemi();
      return;
    }

    if (isKw(t, 'break') || isKw(t, 'continue')) {
      pos++;
      if (!canAsi() && isIdentLike(peek())) {
        roles[pos] = 'label';
        pos++;
      }
      eatSemi();
      return;
    }

    if (isKw(t, 'debugger')) {
      pos++;
      eatSemi();
      return;
    }

    // Labeled statement: `ident : stmt`
    if (isIdentLike(t) && isPunct(peek(1), ':')) {
      roles[pos] = 'label';
      pos += 2;
      parseStatement();
      return;
    }

    // Expression statement
    const startPos = pos;
    parseExpression(true);
    eatSemi();
    if (pos === startPos) pos++; // safety progress
  }

  function isLetDeclStart() {
    const t1 = peek(1);
    if (!t1) return false;
    if (isPunct(t1, '{') || isPunct(t1, '[')) return true;
    if (isIdentLike(t1) && !t1.nlBefore) return true;
    return false;
  }

  function parseExpression(allowIn) {
    parseAssignmentExpr(allowIn);
    while (isPunct(peek(), ',')) {
      pos++;
      parseAssignmentExpr(allowIn);
    }
  }

  function parseAssignmentExpr(allowIn) {
    const t = peek();
    if (!t) return;

    // yield [ * ] expr
    if (isKw(t, 'yield')) {
      pos++;
      if (isPunct(peek(), '*') && !peek().nlBefore) pos++;
      if (!canAsi() && !isPunct(peek(), ',') && !isPunct(peek(), ')') && !isPunct(peek(), ']') && !isPunct(peek(), ':')) {
        parseAssignmentExpr(allowIn);
      }
      return;
    }

    // Arrow function: `async (...) =>`, `async x =>`, `(...) =>`, `x =>`
    if (isAsyncArrowAt(pos)) {
      pos++; // 'async'
      enterScope('function');
      if (isPunct(peek(), '(')) {
        parseParamList();
      } else {
        const idx = pos;
        const tok = next();
        recordDecl(idx, tok.value, 'param', 'decl');
      }
      if (isPunct(peek(), '=>')) pos++;
      if (isPunct(peek(), '{')) parseBlock(false, false);
      else parseAssignmentExpr(allowIn);
      exitScope();
      return;
    }

    if (isPunct(t, '(') && isArrowAfterParen(pos)) {
      enterScope('function');
      parseParamList();
      if (isPunct(peek(), '=>')) pos++;
      if (isPunct(peek(), '{')) parseBlock(false, false);
      else parseAssignmentExpr(allowIn);
      exitScope();
      return;
    }

    if (isIdentLike(t) && isPunct(peek(1), '=>') && !peek(1).nlBefore) {
      enterScope('function');
      const idx = pos;
      const tok = next();
      recordDecl(idx, tok.value, 'param', 'decl');
      pos++; // '=>'
      if (isPunct(peek(), '{')) parseBlock(false, false);
      else parseAssignmentExpr(allowIn);
      exitScope();
      return;
    }

    parseConditionalExpr(allowIn);

    if (peek() && peek().type === 'punct' && ASSIGN_OPS.has(peek().value)) {
      pos++;
      parseAssignmentExpr(allowIn);
    }
  }

  function parseConditionalExpr(allowIn) {
    parseBinaryExpr(allowIn);
    if (isPunct(peek(), '?')) {
      pos++;
      parseAssignmentExpr(true);
      if (isPunct(peek(), ':')) {
        pos++;
        parseAssignmentExpr(allowIn);
      }
    }
  }

  function parseBinaryExpr(allowIn) {
    parseUnaryExpr();
    while (pos < n) {
      const t = peek();
      if (!t) break;
      if (t.type === 'punct' && BINARY_OPS.has(t.value)) {
        pos++;
        parseUnaryExpr();
        continue;
      }
      if (t.type === 'ident' && ((allowIn && t.value === 'in') || t.value === 'instanceof')) {
        pos++;
        parseUnaryExpr();
        continue;
      }
      break;
    }
  }

  function parseUnaryExpr() {
    const t = peek();
    if (!t) return;
    if ((t.type === 'punct' || t.type === 'ident') && UNARY_PREFIX.has(t.value)) {
      pos++;
      parseUnaryExpr();
      return;
    }
    if (isPunct(t, '++') || isPunct(t, '--')) {
      pos++;
      parseUnaryExpr();
      return;
    }
    parsePostfixExpr();
  }

  function parsePostfixExpr() {
    parseLeftHandExpr(false);
    const t = peek();
    if (t && !t.nlBefore && (isPunct(t, '++') || isPunct(t, '--'))) {
      pos++;
    }
  }

  function parseLeftHandExpr(forExtends) {
    if (isKw(peek(), 'new')) {
      pos++;
      if (isPunct(peek(), '.')) {
        // new.target
        pos++;
        if (isIdentLike(peek())) {
          roles[pos] = 'prop';
          pos++;
        }
      } else {
        parseLeftHandExpr(true);
      }
    } else {
      parsePrimaryExpr();
    }

    while (pos < n) {
      const t = peek();
      if (!t) break;
      if (isPunct(t, '.') || isPunct(t, '?.')) {
        const isOpt = t.value === '?.';
        pos++;
        if (isOpt && isPunct(peek(), '(')) {
          parseArgList();
        } else if (isOpt && isPunct(peek(), '[')) {
          pos++;
          parseExpression(true);
          if (isPunct(peek(), ']')) pos++;
        } else if (isIdentLike(peek())) {
          roles[pos] = 'prop';
          pos++;
        }
        continue;
      }
      if (isPunct(t, '[')) {
        pos++;
        parseExpression(true);
        if (isPunct(peek(), ']')) pos++;
        continue;
      }
      if (isPunct(t, '(')) {
        // Check direct eval(...)
        const prev = tokens[pos - 1];
        if (prev && prev.type === 'ident' && prev.value === 'eval' && roles[pos - 1] === 'ref') {
          curScope.hasUnsafeDynamic = true;
        }
        parseArgList();
        continue;
      }
      if (!forExtends && (t.type === 'tpl' || t.type === 'tpl_head')) {
        parseTemplateExpr();
        continue;
      }
      break;
    }
  }

  function parseArgList() {
    if (!isPunct(peek(), '(')) return;
    pos++;
    while (pos < n && !isPunct(peek(), ')')) {
      if (isPunct(peek(), '...')) pos++;
      parseAssignmentExpr(true);
      if (isPunct(peek(), ',')) pos++;
      else if (!isPunct(peek(), ')')) pos++;
    }
    if (isPunct(peek(), ')')) pos++;
  }

  function parseTemplateExpr() {
    const t = next();
    if (t.type === 'tpl') return;
    // tpl_head -> expr -> (tpl_mid -> expr)* -> tpl_tail
    while (pos < n) {
      if (peek()?.type === 'tpl_tail') {
        pos++;
        return;
      }
      if (peek()?.type === 'tpl_mid') {
        pos++;
        continue;
      }
      parseExpression(true);
    }
  }

  function parseObjectLiteral() {
    pos++; // '{'
    while (pos < n && !isPunct(peek(), '}')) {
      if (isPunct(peek(), '...')) {
        pos++;
        parseAssignmentExpr(true);
        if (isPunct(peek(), ',')) pos++;
        continue;
      }

      // Async / generator / getter / setter method modifiers
      let isMethodMod = false;
      if (isKw(peek(), 'async') && !peek(1)?.nlBefore && !isPunct(peek(1), ':') && !isPunct(peek(1), ',') && !isPunct(peek(1), '}') && !isPunct(peek(1), '(')) {
        pos++;
        isMethodMod = true;
      }
      if (isPunct(peek(), '*')) {
        pos++;
        isMethodMod = true;
      }
      if ((isKw(peek(), 'get') || isKw(peek(), 'set')) && !isPunct(peek(1), ':') && !isPunct(peek(1), ',') && !isPunct(peek(1), '}') && !isPunct(peek(1), '(')) {
        pos++;
        isMethodMod = true;
      }

      if (isPunct(peek(), '[')) {
        pos++;
        parseExpression(true);
        if (isPunct(peek(), ']')) pos++;
        if (isPunct(peek(), '(')) {
          enterScope('function');
          parseParamList();
          parseBlock(false, false);
          exitScope();
        } else if (isPunct(peek(), ':')) {
          pos++;
          parseAssignmentExpr(true);
        }
      } else if (isIdentLike(peek())) {
        const keyIdx = pos;
        const keyTok = next();
        if (isPunct(peek(), '(')) {
          roles[keyIdx] = 'prop';
          enterScope('function');
          parseParamList();
          parseBlock(false, false);
          exitScope();
        } else if (isPunct(peek(), ':')) {
          roles[keyIdx] = 'prop';
          pos++;
          parseAssignmentExpr(true);
        } else if (!isMethodMod) {
          // Shorthand property `{ myVal }` or destructuring assignment `{ myVal = 1 }`
          recordRef(keyIdx, keyTok.value, 'shorthand_obj');
          if (isPunct(peek(), '=')) {
            pos++;
            parseAssignmentExpr(true);
          }
        }
      } else if (peek()?.type === 'str' || peek()?.type === 'num') {
        pos++;
        if (isPunct(peek(), '(')) {
          enterScope('function');
          parseParamList();
          parseBlock(false, false);
          exitScope();
        } else if (isPunct(peek(), ':')) {
          pos++;
          parseAssignmentExpr(true);
        }
      } else {
        pos++;
      }

      if (isPunct(peek(), ',')) pos++;
    }
    if (isPunct(peek(), '}')) pos++;
  }

  function parseArrayLiteral() {
    pos++; // '['
    while (pos < n && !isPunct(peek(), ']')) {
      if (isPunct(peek(), ',')) {
        pos++;
        continue;
      }
      if (isPunct(peek(), '...')) pos++;
      parseAssignmentExpr(true);
      if (isPunct(peek(), ',')) pos++;
      else if (!isPunct(peek(), ']')) pos++;
    }
    if (isPunct(peek(), ']')) pos++;
  }

  function parsePrimaryExpr() {
    const t = peek();
    if (!t) return;

    if (t.type === 'num' || t.type === 'str' || t.type === 'regex') {
      pos++;
      return;
    }

    if (t.type === 'tpl' || t.type === 'tpl_head') {
      parseTemplateExpr();
      return;
    }

    if (isPunct(t, '(')) {
      pos++;
      if (!isPunct(peek(), ')')) parseExpression(true);
      if (isPunct(peek(), ')')) pos++;
      return;
    }

    if (isPunct(t, '{')) {
      parseObjectLiteral();
      return;
    }

    if (isPunct(t, '[')) {
      parseArrayLiteral();
      return;
    }

    if (isKw(t, 'function') || (isKw(t, 'async') && isKw(peek(1), 'function') && !peek(1).nlBefore)) {
      parseFunction(false);
      return;
    }

    if (isKw(t, 'class')) {
      parseClass(false);
      return;
    }

    if (isIdentLike(t)) {
      const idx = pos;
      pos++;
      if (t.value === 'this' || t.value === 'super' || t.value === 'null') {
        roles[idx] = 'keyword';
      } else {
        recordRef(idx, t.value, 'ref');
      }
      return;
    }

    // Fallback progress
    pos++;
  }

  while (pos < n) {
    parseStatement();
  }

  // Resolve all pending references against completed scopes (handles hoisting)
  for (const ref of pendingRefs) {
    const binding = ref.scope.resolve(ref.name);
    if (binding) {
      tokenBindings[ref.idx] = binding;
      binding.refCount += 1;
      binding.tokIndices.push(ref.idx);
      // Mark as captured in every intermediate scope between ref.scope and binding.scope
      let s = ref.scope;
      while (s && s !== binding.scope) {
        s.capturedBindings.add(binding);
        s = s.parent;
      }
    } else {
      // Free/global reference: mark in ref.scope and all ancestors so no enclosing binding shadows it
      let s = ref.scope;
      while (s) {
        s.freeRefs.add(ref.name);
        s = s.parent;
      }
    }
  }

  // Propagate hasUnsafeDynamic upward so enclosing scopes of direct eval/with don't mangle captured vars
  function propagateUnsafe(scope) {
    for (const child of scope.children) {
      if (propagateUnsafe(child)) scope.hasUnsafeDynamic = true;
    }
    return scope.hasUnsafeDynamic;
  }
  propagateUnsafe(rootScope);

  return { rootScope, roles, tokenBindings, tokenScopes, dropNlAfter };
}

// ---------- Pass 1: Dead Top-Level IIFE Function & Pure Const Elimination ----------

const PURE_CTORS = new Set(['Set', 'Map', 'WeakSet', 'WeakMap', 'RegExp', 'Array', 'Uint8Array', 'Uint16Array', 'Uint32Array', 'Int32Array', 'Float64Array']);

function isPureExprTokens(tokens, start, end) {
  if (start >= end) return false;
  // Reject any assignment, ++/--, await, yield, throw, delete
  let depth = 0;
  for (let i = start; i < end; i++) {
    const t = tokens[i];
    if (isPunct(t, '(') || isPunct(t, '[') || isPunct(t, '{')) {
      depth++;
      continue;
    }
    if (isPunct(t, ')') || isPunct(t, ']') || isPunct(t, '}')) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    // Skip checking inside arrow/function bodies — defining a function/arrow is pure!
    if (isKw(t, 'function') || (isPunct(t, '=>') && depth === 0)) {
      if (isKw(t, 'function') && depth === 0) return true;
      if (isPunct(t, '=>') && depth === 0) return true;
    }
  }

  // Check if entire expression is an arrow function or function expression
  if (isKw(tokens[start], 'function') || (isKw(tokens[start], 'async') && isKw(tokens[start + 1], 'function'))) {
    return true;
  }
  // Check top-level `=>` for arrow function
  {
    let d = 0;
    for (let i = start; i < end; i++) {
      const t = tokens[i];
      if (isPunct(t, '(') || isPunct(t, '[') || isPunct(t, '{')) d++;
      else if (isPunct(t, ')') || isPunct(t, ']') || isPunct(t, '}')) d = Math.max(0, d - 1);
      else if (d === 0 && isPunct(t, '=>')) return true;
    }
  }

  // Otherwise inspect all tokens at expression level for side effects
  for (let i = start; i < end; i++) {
    const t = tokens[i];
    if (t.type === 'punct') {
      if (ASSIGN_OPS.has(t.value) || t.value === '++' || t.value === '--') return false;
      if (t.value === '(') {
        // Call expression? Allow grouping parens and whitelisted pure calls/ctors
        const prev = i > start ? tokens[i - 1] : null;
        if (!prev || prev.type === 'punct' && prev.value !== ')' && prev.value !== ']') {
          continue; // grouping paren `(expr)`
        }
        if (prev.type === 'ident') {
          const prev2 = i - 2 >= start ? tokens[i - 2] : null;
          // `new Set(...)` etc.
          if (prev2 && isKw(prev2, 'new') && PURE_CTORS.has(prev.value)) continue;
          // `Object.freeze(...)` / `Symbol.for(...)`
          if (
            prev2 &&
            isPunct(prev2, '.') &&
            i - 3 >= start &&
            ((isKw(tokens[i - 3], 'Object') && (prev.value === 'freeze' || prev.value === 'seal' || prev.value === 'create')) ||
              (isKw(tokens[i - 3], 'Symbol') && prev.value === 'for'))
          ) {
            continue;
          }
          if (prev.value === 'Symbol' || prev.value === 'RegExp') continue;
          if (prev.value === 'new' || prev.value === 'typeof' || prev.value === 'void') continue;
          return false;
        }
        return false;
      }
    } else if (t.type === 'ident') {
      if (t.value === 'delete' || t.value === 'await' || t.value === 'yield') return false;
    }
  }
  return true;
}

function findSingleTopLevelIifeBody(tokens) {
  // Matches `(() => { ... })()` or `(function() { ... })()` with optional trailing `;`
  const n = tokens.length;
  if (n < 8 || !isPunct(tokens[0], '(')) return null;

  let bodyOpen = -1;
  if (isPunct(tokens[1], '(') && isPunct(tokens[2], ')') && isPunct(tokens[3], '=>') && isPunct(tokens[4], '{')) {
    bodyOpen = 4;
  } else if (isKw(tokens[1], 'function') && isPunct(tokens[2], '(') && isPunct(tokens[3], ')') && isPunct(tokens[4], '{')) {
    bodyOpen = 4;
  } else {
    return null;
  }

  let depth = 0;
  let bodyClose = -1;
  for (let i = bodyOpen; i < n; i++) {
    if (isPunct(tokens[i], '{')) depth++;
    else if (isPunct(tokens[i], '}')) {
      depth--;
      if (depth === 0) {
        bodyClose = i;
        break;
      }
    }
  }
  if (bodyClose === -1) return null;
  // Expect `)(...)` or `)()` after bodyClose
  if (!isPunct(tokens[bodyClose + 1], ')') || !isPunct(tokens[bodyClose + 2], '(')) return null;
  let callClose = bodyClose + 2;
  let pDepth = 0;
  for (let i = callClose; i < n; i++) {
    if (isPunct(tokens[i], '(')) pDepth++;
    else if (isPunct(tokens[i], ')')) {
      pDepth--;
      if (pDepth === 0) {
        callClose = i;
        break;
      }
    }
  }
  if (callClose !== n - 1 && !(callClose === n - 2 && isPunct(tokens[n - 1], ';'))) {
    return null;
  }
  return { start: bodyOpen + 1, end: bodyClose };
}

function findExpressionEnd(tokens, start, limit) {
  let braceD = 0;
  let parenD = 0;
  let brackD = 0;
  let i = start;

  while (i < limit) {
    const t = tokens[i];
    if (braceD === 0 && parenD === 0 && brackD === 0) {
      if (isPunct(t, ';') || isPunct(t, '}')) return i;
      if (i > start && t.nlBefore) {
        const prev = tokens[i - 1];
        // Can previous token end an expression and current token start a new statement?
        const prevContinues =
          (prev.type === 'punct' && EXPR_CONT_PUNCTS.has(prev.value) && prev.value !== ')' && prev.value !== ']' && prev.value !== '}') ||
          (prev.type === 'ident' && (UNARY_PREFIX.has(prev.value) || EXPR_CONT_KEYWORDS.has(prev.value) || prev.value === 'new'));
        const curContinues =
          (t.type === 'punct' && (t.value === '.' || t.value === '?.' || t.value === '?' || t.value === ':' || (BINARY_OPS.has(t.value) && t.value !== '+' && t.value !== '-'))) ||
          (t.type === 'ident' && EXPR_CONT_KEYWORDS.has(t.value));
        if (!prevContinues && !curContinues) {
          return i;
        }
      }
    }

    if (isPunct(t, '{')) braceD++;
    else if (isPunct(t, '}')) {
      if (braceD === 0) return i;
      braceD--;
    } else if (isPunct(t, '(')) parenD++;
    else if (isPunct(t, ')')) {
      if (parenD === 0) return i;
      parenD--;
    } else if (isPunct(t, '[')) brackD++;
    else if (isPunct(t, ']')) {
      if (brackD === 0) return i;
      brackD--;
    }
    i++;
  }
  return i;
}

function stripDeadTopLevelIifeDecls(tokens) {
  const body = findSingleTopLevelIifeBody(tokens);
  if (!body) return tokens;

  // Scan top-level statements inside IIFE body to collect candidate dead functions & pure consts
  const candidates = []; // { name, start, end }
  let i = body.start;
  while (i < body.end) {
    const t = tokens[i];
    if (isPunct(t, ';')) {
      i++;
      continue;
    }

    // Top-level `function foo(...) { ... }` or `async function foo(...) { ... }` or `function* foo(...) { ... }`
    let fnOff = i;
    if (isKw(tokens[fnOff], 'async') && isKw(tokens[fnOff + 1], 'function') && !tokens[fnOff + 1].nlBefore) {
      fnOff++;
    }
    if (isKw(tokens[fnOff], 'function')) {
      let nameIdx = fnOff + 1;
      if (isPunct(tokens[nameIdx], '*')) nameIdx++;
      if (isIdentLike(tokens[nameIdx]) && isPunct(tokens[nameIdx + 1], '(')) {
        const name = tokens[nameIdx].value;
        // Skip param parens
        let j = nameIdx + 1;
        let pd = 0;
        while (j < body.end) {
          if (isPunct(tokens[j], '(')) pd++;
          else if (isPunct(tokens[j], ')')) {
            pd--;
            if (pd === 0) { j++; break; }
          }
          j++;
        }
        if (isPunct(tokens[j], '{')) {
          let bd = 0;
          while (j < body.end) {
            if (isPunct(tokens[j], '{')) bd++;
            else if (isPunct(tokens[j], '}')) {
              bd--;
              if (bd === 0) { j++; break; }
            }
            j++;
          }
          if (isPunct(tokens[j], ';')) j++;
          candidates.push({ name, start: i, end: j });
          i = j;
          continue;
        }
      }
    }

    // Top-level single-declarator `const NAME = <pureExpr>[;]`
    if (isKw(t, 'const') && isIdentLike(tokens[i + 1]) && isPunct(tokens[i + 2], '=')) {
      const name = tokens[i + 1].value;
      const exprEnd = findExpressionEnd(tokens, i + 3, body.end);
      // Ensure not a multi-declarator (`const a = 1, b = 2`) at top depth
      let hasTopComma = false;
      let d = 0;
      for (let k = i + 3; k < exprEnd; k++) {
        if (isPunct(tokens[k], '(') || isPunct(tokens[k], '[') || isPunct(tokens[k], '{')) d++;
        else if (isPunct(tokens[k], ')') || isPunct(tokens[k], ']') || isPunct(tokens[k], '}')) d = Math.max(0, d - 1);
        else if (d === 0 && isPunct(tokens[k], ',')) { hasTopComma = true; break; }
      }
      const stmtEnd = isPunct(tokens[exprEnd], ';') ? exprEnd + 1 : exprEnd;
      if (!hasTopComma && isPureExprTokens(tokens, i + 3, exprEnd)) {
        candidates.push({ name, start: i, end: stmtEnd });
      }
      i = stmtEnd;
      continue;
    }

    // Skip any other top-level statement cleanly
    const nextPos = skipTopLevelStatement(tokens, i, body.end);
    i = nextPos > i ? nextPos : i + 1;
  }

  if (candidates.length === 0) return tokens;

  // Exclude candidates whose names are declared more than once or in unsafe dynamic scopes
  const nameCounts = new Map();
  for (const c of candidates) nameCounts.set(c.name, (nameCounts.get(c.name) || 0) + 1);
  // Check for `eval` or `with` anywhere in file
  for (const t of tokens) {
    if (isKw(t, 'eval') || isKw(t, 'with')) return tokens;
  }

  const dead = new Uint8Array(tokens.length);
  const removed = new Set();

  let changed = true;
  while (changed) {
    changed = false;
    // Count identifier occurrences outside dead ranges (excluding property access `.name` and non-shorthand keys `name:`)
    const counts = new Map();
    for (let idx = 0; idx < tokens.length; idx++) {
      if (dead[idx]) continue;
      const t = tokens[idx];
      if (t.type !== 'ident') continue;
      const prev = idx > 0 ? tokens[idx - 1] : null;
      if (prev && (isPunct(prev, '.') || isPunct(prev, '?.'))) continue;
      const nxt = idx + 1 < tokens.length ? tokens[idx + 1] : null;
      if (nxt && isPunct(nxt, ':') && prev && (isPunct(prev, '{') || isPunct(prev, ','))) continue;
      counts.set(t.value, (counts.get(t.value) || 0) + 1);
    }

    for (let ci = 0; ci < candidates.length; ci++) {
      if (removed.has(ci)) continue;
      const c = candidates[ci];
      if (nameCounts.get(c.name) !== 1) continue;
      // Count occurrences of c.name inside c's own range
      let ownCount = 0;
      for (let idx = c.start; idx < c.end; idx++) {
        const t = tokens[idx];
        if (t.type !== 'ident' || t.value !== c.name) continue;
        const prev = idx > 0 ? tokens[idx - 1] : null;
        if (prev && (isPunct(prev, '.') || isPunct(prev, '?.'))) continue;
        const nxt = idx + 1 < tokens.length ? tokens[idx + 1] : null;
        if (nxt && isPunct(nxt, ':') && prev && (isPunct(prev, '{') || isPunct(prev, ','))) continue;
        ownCount++;
      }
      const total = counts.get(c.name) || 0;
      if (total <= ownCount) {
        removed.add(ci);
        for (let idx = c.start; idx < c.end; idx++) dead[idx] = 1;
        changed = true;
      }
    }
  }

  if (removed.size === 0) return tokens;

  const out = [];
  let carryNl = false;
  for (let idx = 0; idx < tokens.length; idx++) {
    if (dead[idx]) {
      if (tokens[idx].nlBefore) carryNl = true;
      continue;
    }
    if (carryNl) {
      out.push({ ...tokens[idx], nlBefore: true });
      carryNl = false;
    } else {
      out.push(tokens[idx]);
    }
  }
  return out;
}

function skipTopLevelStatement(tokens, start, limit) {
  let i = start;
  let braceD = 0;
  let parenD = 0;
  let brackD = 0;
  while (i < limit) {
    const t = tokens[i];
    if (braceD === 0 && parenD === 0 && brackD === 0) {
      if (isPunct(t, ';')) return i + 1;
      if (i > start && t.nlBefore) {
        const prev = tokens[i - 1];
        const prevContinues =
          (prev.type === 'punct' && EXPR_CONT_PUNCTS.has(prev.value) && prev.value !== ')' && prev.value !== ']' && prev.value !== '}') ||
          (prev.type === 'ident' && (UNARY_PREFIX.has(prev.value) || EXPR_CONT_KEYWORDS.has(prev.value) || prev.value === 'new' || prev.value === 'else' || prev.value === 'const' || prev.value === 'let' || prev.value === 'var'));
        const curContinues =
          (t.type === 'punct' && (t.value === '.' || t.value === '?.' || t.value === '?' || t.value === ':')) ||
          (t.type === 'ident' && (EXPR_CONT_KEYWORDS.has(t.value) || t.value === 'else' || t.value === 'catch' || t.value === 'finally'));
        if (!prevContinues && !curContinues) return i;
      }
    }
    if (isPunct(t, '{')) braceD++;
    else if (isPunct(t, '}')) {
      if (braceD > 0) braceD--;
      if (braceD === 0 && parenD === 0 && brackD === 0) {
        // Could be end of a block statement or object expr
        const nxt = tokens[i + 1];
        if (!nxt || (!isPunct(nxt, '.') && !isPunct(nxt, '?.') && !isPunct(nxt, '(') && !isPunct(nxt, '[') && !isPunct(nxt, ';') && !isKw(nxt, 'else') && !isKw(nxt, 'catch') && !isKw(nxt, 'finally') && !isKw(nxt, 'while'))) {
          return i + 1;
        }
      }
    } else if (isPunct(t, '(')) parenD++;
    else if (isPunct(t, ')')) parenD = Math.max(0, parenD - 1);
    else if (isPunct(t, '[')) brackD++;
    else if (isPunct(t, ']')) brackD = Math.max(0, brackD - 1);
    i++;
  }
  return i;
}

// ---------- Pass 2: Adjacent const / let Merging ----------

function mergeAdjacentDecls(tokens) {
  const n = tokens.length;
  const out = [];
  const delimStack = []; // '{' | '(' | '['
  let activeDeclKind = null; // 'const' | 'let' | null
  let declDepth = 0;

  for (let i = 0; i < n; i++) {
    const t = tokens[i];
    const prev = out.length > 0 ? out[out.length - 1] : null;
    const inBlockOrTop = delimStack.length === 0 || delimStack[delimStack.length - 1] === '{';

    // Detect start of statement-level `const` / `let` (inside block or top level, not inside `for (...)`)
    const atStmtStart =
      !prev ||
      isPunct(prev, ';') ||
      isPunct(prev, '{') ||
      isPunct(prev, '}') ||
      t.nlBefore;

    if (
      activeDeclKind === null &&
      inBlockOrTop &&
      (isKw(t, 'const') || isKw(t, 'let')) &&
      atStmtStart &&
      !(prev && (isPunct(prev, '.') || isPunct(prev, '?.') || isKw(prev, 'else') || isKw(prev, 'case')))
    ) {
      const nxt = tokens[i + 1];
      if (nxt && (isIdentLike(nxt) || isPunct(nxt, '{') || isPunct(nxt, '['))) {
        activeDeclKind = t.value;
        declDepth = delimStack.length;
      }
    } else if (
      activeDeclKind !== null &&
      t.nlBefore &&
      delimStack.length === declDepth &&
      !isPunct(t, ';')
    ) {
      const prevTok = tokens[i - 1];
      const prevContinues =
        prevTok &&
        ((prevTok.type === 'punct' && EXPR_CONT_PUNCTS.has(prevTok.value) && prevTok.value !== ')' && prevTok.value !== ']' && prevTok.value !== '}') ||
          (prevTok.type === 'ident' && (UNARY_PREFIX.has(prevTok.value) || EXPR_CONT_KEYWORDS.has(prevTok.value) || prevTok.value === 'new' || prevTok.value === 'const' || prevTok.value === 'let')));
      const curContinues =
        (t.type === 'punct' && (t.value === '.' || t.value === '?.' || t.value === '?' || t.value === ':' || t.value === ',' || (BINARY_OPS.has(t.value) && t.value !== '+' && t.value !== '-'))) ||
        (t.type === 'ident' && EXPR_CONT_KEYWORDS.has(t.value));
      if (!prevContinues && !curContinues) {
        activeDeclKind = null;
      }
    }

    // If at the explicit `;` ending an active `const`/`let` declaration and the next token is the SAME kind:
    if (
      activeDeclKind !== null &&
      isPunct(t, ';') &&
      delimStack.length === declDepth
    ) {
      const nxt = tokens[i + 1];
      const nxt2 = tokens[i + 2];
      if (
        nxt &&
        isKw(nxt, activeDeclKind) &&
        nxt2 &&
        (isIdentLike(nxt2) || isPunct(nxt2, '{') || isPunct(nxt2, '['))
      ) {
        out.push({ type: 'punct', value: ',', line: t.line, nlBefore: false });
        i++; // skip repeated `const`/`let`
        continue;
      }
      activeDeclKind = null;
    }

    if (isPunct(t, '{') || isPunct(t, '(') || isPunct(t, '[')) {
      delimStack.push(t.value);
    } else if (isPunct(t, '}') || isPunct(t, ')') || isPunct(t, ']')) {
      delimStack.pop();
      if (activeDeclKind !== null && delimStack.length < declDepth) activeDeclKind = null;
    }

    out.push(t);
  }
  return out;
}

// ---------- Pass 3: Scope-Aware Name Allocation ----------

function assignMangledNames(rootScope) {
  // Collect all unmangled (fixed) names inside descendants that reference a binding from an ancestor scope.
  // If descendant scope D has a fixed binding named `x` AND references outer binding B (declared in scope S),
  // then B must NEVER be assigned `x`!
  const bindingForbidden = new Map(); // Binding -> Set<string>

  function forbidFor(binding, name) {
    let set = bindingForbidden.get(binding);
    if (!set) {
      set = new Set();
      bindingForbidden.set(binding, set);
    }
    set.add(name);
  }

  function collectFixedConflicts(scope) {
    // Any fixed (unmangled) binding in this scope conflicts with any outer binding captured in this scope
    for (const [origName, b] of scope.decls) {
      if (b.fixed || scope.hasUnsafeDynamic || scope.kind === 'program') {
        for (const outerB of scope.capturedBindings) {
          forbidFor(outerB, origName);
        }
      }
    }
    for (const child of scope.children) {
      collectFixedConflicts(child);
    }
  }
  collectFixedConflicts(rootScope);

  function allocateScope(scope, ancestorAssigned) {
    // Program-level (top-level global) bindings are never mangled; only function/block/for/catch scopes inside functions.
    const canMangleScope = scope.kind !== 'program' && !scope.hasUnsafeDynamic;

    // Collect names that cannot be used in THIS scope:
    // 1. All free/global refs in this scope or descendants
    // 2. All outer bindings captured in this scope or descendants (using their already-assigned names)
    // 3. All fixed (unmangled) local bindings in this scope
    const scopeTaken = new Set(scope.freeRefs);
    for (const outerB of scope.capturedBindings) {
      const name = outerB.mangledName || outerB.origName;
      scopeTaken.add(name);
    }
    for (const [origName, b] of scope.decls) {
      if (!canMangleScope || b.fixed) {
        b.mangledName = origName;
        scopeTaken.add(origName);
      }
    }

    if (canMangleScope) {
      // Sort mangleable bindings by reference frequency descending (most frequent get shortest 1-char names)
      const toMangle = [];
      for (const b of scope.decls.values()) {
        if (!b.fixed) toMangle.push(b);
      }
      toMangle.sort((a, b) => b.refCount - a.refCount || (a.tokIndices[0] ?? 0) - (b.tokIndices[0] ?? 0));

      let genIdx = 0;
      for (const b of toMangle) {
        const extraForbidden = bindingForbidden.get(b);
        let cand;
        while (true) {
          cand = generateName(genIdx++);
          if (RESERVED.has(cand)) continue;
          if (scopeTaken.has(cand)) continue;
          if (extraForbidden && extraForbidden.has(cand)) continue;
          break;
        }
        b.mangledName = cand;
        scopeTaken.add(cand);
      }
    }

    for (const child of scope.children) {
      allocateScope(child, ancestorAssigned);
    }
  }

  allocateScope(rootScope, new Set());
}

// ---------- Pass 4: Compact ASI-Safe Code Emission ----------

const WORD_START_RE = /^[a-zA-Z0-9_$#]/;
const WORD_END_RE = /[a-zA-Z0-9_$]$/;

function needsSpaceBetween(prevText, nextText, prevTok, nextTok) {
  if (!prevText || !nextText) return false;
  const lastCh = prevText[prevText.length - 1];
  const firstCh = nextText[0];

  // Two word/number chars touching: `const a`, `return 1`, `void 0`, `a in b`
  if (WORD_END_RE.test(lastCh) && WORD_START_RE.test(firstCh)) {
    return true;
  }

  // Integer number followed by `.` (e.g. `1 .toString()`): keep space so `1.` isn't parsed as float!
  if (prevTok && prevTok.type === 'num' && !prevText.includes('.') && !prevText.includes('e') && !prevText.includes('E') && !prevText.includes('x') && !prevText.includes('X') && !prevText.includes('b') && !prevText.includes('B') && !prevText.includes('o') && !prevText.includes('O') && !prevText.endsWith('n') && firstCh === '.') {
    return true;
  }

  // `+` + `+` / `++`, `-` + `-` / `--`
  if (lastCh === '+' && firstCh === '+') return true;
  if (lastCh === '-' && firstCh === '-') return true;

  // `/` followed by `/` or `*` (would become comment)
  if (lastCh === '/' && (firstCh === '/' || firstCh === '*')) return true;

  // `in` / `return` / `throw` / `case` / `typeof` / `void` / `delete` / `yield` / `await` / `new` before regex or `/`:
  // handled by WORD_END_RE + non-word, actually `return/a/` is valid JS, `typeof!0` is valid JS!
  // Wait: `a /b/g` vs `return /a/` — `return/a/` IS valid JS, whereas `return .5` -> `return.5` IS valid JS? NO! `return .5` -> `return.5` is valid in V8? Actually `return.5` works in JS, wait: `return .5` vs `return\n.5`!
  return false;
}

const RESTRICTED_LINE_KW = new Set(['return', 'throw', 'break', 'continue', 'yield']);

function shouldKeepNewline(prevTok, nextTok, prevIdx, dropNlAfter) {
  if (!nextTok.nlBefore) return false;
  if (!prevTok) return false;

  // Statement / function-declaration / class-declaration / switch closing `}` can drop newline!
  if (isPunct(prevTok, '}') && dropNlAfter[prevIdx] === 1) {
    return false;
  }

  // Always drop newline after unambiguous non-ASI-terminating punctuation
  if (prevTok.type === 'punct') {
    const pv = prevTok.value;
    if (
      pv === ';' || pv === '{' || pv === '(' || pv === '[' || pv === ',' ||
      pv === ':' || pv === '?' || pv === '=' || pv === '=>' || pv === '.' || pv === '?.' ||
      pv === '&&' || pv === '||' || pv === '??' || pv === '!' || pv === '~' ||
      pv === '*' || pv === '/' || pv === '%' || pv === '**' ||
      pv === '==' || pv === '!=' || pv === '===' || pv === '!==' ||
      pv === '<' || pv === '>' || pv === '<=' || pv === '>=' ||
      pv === '<<' || pv === '>>' || pv === '>>>' || pv === '&' || pv === '|' || pv === '^' ||
      ASSIGN_OPS.has(pv)
    ) {
      return false;
    }
  }

  // Always drop newline before unambiguous closing punctuation
  if (nextTok.type === 'punct') {
    const nv = nextTok.value;
    if (nv === ';' || nv === '}' || nv === ')' || nv === ']' || nv === ',' || nv === ':' || nv === '?') {
      return false;
    }
  }

  // Restricted productions (`return\n...`, `throw\n...`, `break\n...`, `continue\n...`, `yield\n...`) MUST preserve newline!
  if (prevTok.type === 'ident' && RESTRICTED_LINE_KW.has(prevTok.value)) {
    return true;
  }

  // Postfix `++` / `--` on a new line MUST preserve newline (ASI rule)
  if (isPunct(nextTok, '++') || isPunct(nextTok, '--')) {
    return true;
  }

  // Drop newline after non-restricted keywords that cannot end a statement (`else`, `do`, `try`, `finally`, `const`, `let`, `var`, `async`, `function`, `class`, `new`, `typeof`, `void`, `delete`, `in`, `instanceof`, `of`, `await`)
  if (
    prevTok.type === 'ident' &&
    (prevTok.value === 'else' || prevTok.value === 'do' || prevTok.value === 'try' ||
      prevTok.value === 'finally' || prevTok.value === 'const' || prevTok.value === 'let' ||
      prevTok.value === 'var' || prevTok.value === 'function' || prevTok.value === 'class' ||
      prevTok.value === 'new' || prevTok.value === 'typeof' || prevTok.value === 'void' ||
      prevTok.value === 'delete' || prevTok.value === 'in' || prevTok.value === 'instanceof' ||
      prevTok.value === 'of' || prevTok.value === 'await')
  ) {
    return false;
  }

  // Otherwise preserve the newline to guarantee ASI safety (e.g., `const obj = { a: 1 }\nconst next = ...`, `const fn = function(){}\nconst next = ...`, `class C { x = bar\n bar() {} }`, `let x = 1\n[y] = [2]`)!
  return true;
}

export function minifyJs(source) {
  if (!source) return '';
  let tokens = tokenizeJs(String(source));
  if (tokens.length === 0) return '';

  // 1. Fixed-point dead top-level IIFE decl elimination
  tokens = stripDeadTopLevelIifeDecls(tokens);

  // 2. Merge adjacent `const` / `let` statements
  tokens = mergeAdjacentDecls(tokens);

  // 3. Scope & role analysis + name allocation
  const { rootScope, roles, tokenBindings, dropNlAfter } = analyzeTokens(tokens);
  assignMangledNames(rootScope);

  // 4. Emit compact JS
  const parts = [];
  let prevTok = null;
  let prevText = '';
  let prevIdx = -1;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const nxt = i + 1 < tokens.length ? tokens[i + 1] : null;
    const prev = i > 0 ? tokens[i - 1] : null;
    const role = roles[i];
    const binding = tokenBindings[i];

    // Drop redundant semicolon right before `}` (except empty loop body `while (--count > 0);` which isn't followed by `}`? Wait: `if (true) { while (--count > 0); }` IS followed by `}`! NEVER drop `;` after `)` of while/for/if!)
    // So keep `;` safe — only drop duplicate `;;` when not in `for(;;)`.

    let text = t.value;

    if (t.type === 'ident') {
      if (role === 'ref') {
        if (t.value === 'true' || t.value === 'false') {
          const hasPostfix = nxt && (isPunct(nxt, '.') || isPunct(nxt, '?.') || isPunct(nxt, '[') || isPunct(nxt, '('));
          if (!hasPostfix) {
            text = t.value === 'true' ? '!0' : '!1';
          }
        } else if (t.value === 'undefined' && !binding) {
          const unsafeNext =
            nxt &&
            (isPunct(nxt, '.') || isPunct(nxt, '?.') || isPunct(nxt, '[') || isPunct(nxt, '(') ||
              isPunct(nxt, '++') || isPunct(nxt, '--') || isPunct(nxt, '**') || ASSIGN_OPS.has(nxt.value));
          const unsafePrev = prev && (isPunct(prev, '++') || isPunct(prev, '--'));
          if (!unsafeNext && !unsafePrev) {
            text = 'void 0';
          }
        } else if (binding && binding.mangledName && binding.mangledName !== binding.origName) {
          text = binding.mangledName;
        }
      } else if (role === 'decl') {
        if (binding && binding.mangledName && binding.mangledName !== binding.origName) {
          text = binding.mangledName;
        }
      } else if (role === 'shorthand_obj' || role === 'shorthand_pat') {
        if (binding && binding.mangledName && binding.mangledName !== binding.origName) {
          text = `${binding.origName}:${binding.mangledName}`;
        }
      }
    }

    if (prevTok !== null) {
      if (shouldKeepNewline(prevTok, t, prevIdx, dropNlAfter)) {
        parts.push('\n');
      } else if (needsSpaceBetween(prevText, text, prevTok, t)) {
        parts.push(' ');
      }
    }

    parts.push(text);
    prevTok = t;
    prevText = text;
    prevIdx = i;
  }

  return parts.join('');
}
