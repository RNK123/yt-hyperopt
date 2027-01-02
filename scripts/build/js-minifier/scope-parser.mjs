import { RESERVED_WORDS } from './constants.mjs';
import { findMatchingClose } from './utils.mjs';
import { createScope, declareBinding } from './scope-core.mjs';
import { createStatementParser } from './scope-statements.mjs';

export function parseTokens(tokens, rootScope) {
  const len = tokens.length;
  const refs = []; // { idx, name, scope, isShorthandObjProp }
  const foldCandidates = []; // { idx, kind: 'undefined'|'true'|'false', scope }
  const stmtBlockCloseSet = new Set();

  let pos = 0;
  let parseStatement = null;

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
      if (nt.type === 'tpl' && nt.value.startsWith('`')) {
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

  const ctx = {
    tokens,
    len,
    refs,
    foldCandidates,
    stmtBlockCloseSet,
    get pos() {
      return pos;
    },
    set pos(nextPos) {
      pos = nextPos;
    },
    peek,
    isPunct,
    isIdent,
    enterScope,
    parseBindingPattern,
    parseParamList,
    parseBlock,
    parseClassBody,
    parseClass,
    parseFunction,
    isArrowAhead,
    parseArrowFunction,
    parseObjectLiteral,
    parseTemplateLiteral,
    parsePrimaryAndPostfix,
    parseAssignmentExpr,
    parseExpr,
    parseVarDecl,
    parseStatement: null,
  };
  parseStatement = createStatementParser(ctx);
  ctx.parseStatement = parseStatement;

  while (pos < len) {
    parseStatement(rootScope);
  }

  return { refs, foldCandidates, stmtBlockCloseSet };
}
