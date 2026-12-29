import { RESERVED_WORDS } from './constants.mjs';

export function createStatementParser(ctx) {
  const {
    stmtBlockCloseSet,
    peek,
    isPunct,
    isIdent,
    enterScope,
    parseBindingPattern,
    parseBlock,
    parseClass,
    parseFunction,
    parseVarDecl,
    parseExpr,
  } = ctx;

  function parseStatement(scope) {
    const t = peek();
    if (!t) return;

    if (isPunct(t, ';')) {
      ctx.pos += 1;
      return;
    }

    // Labeled statement `lbl: <stmt>`
    if (t.type === 'ident' && !RESERVED_WORDS.has(t.value) && isPunct(peek(1), ':')) {
      ctx.pos += 2;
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
      ctx.pos += 1;
      if (isPunct(peek(), '(')) {
        ctx.pos += 1;
        parseExpr(scope);
        if (isPunct(peek(), ')')) ctx.pos += 1;
      }
      parseStatement(scope);
      if (isIdent(peek(), 'else')) {
        ctx.pos += 1;
        parseStatement(scope);
      }
      return;
    }

    // `for [await] (...) <stmt>` — creates dedicated block scope even for braceless single-statement body!
    if (isIdent(t, 'for')) {
      ctx.pos += 1;
      if (isIdent(peek(), 'await')) ctx.pos += 1;
      const loopScope = enterScope(scope, false);
      if (isPunct(peek(), '(')) {
        ctx.pos += 1;
        if (isIdent(peek(), 'const') || isIdent(peek(), 'let') || isIdent(peek(), 'var')) {
          const kind = peek().value;
          ctx.pos += 1;
          parseBindingPattern(loopScope, kind);
          if (isIdent(peek(), 'in') || isIdent(peek(), 'of')) {
            ctx.pos += 1;
            parseExpr(loopScope);
          } else {
            while (isPunct(peek(), ',')) {
              ctx.pos += 1;
              parseBindingPattern(loopScope, kind);
            }
            if (isPunct(peek(), ';')) ctx.pos += 1;
            if (!isPunct(peek(), ';') && !isPunct(peek(), ')')) parseExpr(loopScope);
            if (isPunct(peek(), ';')) ctx.pos += 1;
            if (!isPunct(peek(), ')')) parseExpr(loopScope);
          }
        } else {
          if (!isPunct(peek(), ';') && !isPunct(peek(), ')')) {
            parseExpr(loopScope, false);
            if (isIdent(peek(), 'in') || isIdent(peek(), 'of')) {
              ctx.pos += 1;
              parseExpr(loopScope);
            }
          }
          if (isPunct(peek(), ';')) {
            ctx.pos += 1;
            if (!isPunct(peek(), ';') && !isPunct(peek(), ')')) parseExpr(loopScope);
            if (isPunct(peek(), ';')) ctx.pos += 1;
            if (!isPunct(peek(), ')')) parseExpr(loopScope);
          }
        }
        if (isPunct(peek(), ')')) ctx.pos += 1;
      }
      parseStatement(loopScope);
      return;
    }

    // `while (...) <stmt>`
    if (isIdent(t, 'while')) {
      ctx.pos += 1;
      if (isPunct(peek(), '(')) {
        ctx.pos += 1;
        parseExpr(scope);
        if (isPunct(peek(), ')')) ctx.pos += 1;
      }
      parseStatement(scope);
      return;
    }

    // `do <stmt> while (...)`
    if (isIdent(t, 'do')) {
      ctx.pos += 1;
      parseStatement(scope);
      if (isIdent(peek(), 'while')) {
        ctx.pos += 1;
        if (isPunct(peek(), '(')) {
          ctx.pos += 1;
          parseExpr(scope);
          if (isPunct(peek(), ')')) ctx.pos += 1;
        }
      }
      if (isPunct(peek(), ';')) ctx.pos += 1;
      return;
    }

    // `switch (...) { case ...: default: }`
    if (isIdent(t, 'switch')) {
      ctx.pos += 1;
      if (isPunct(peek(), '(')) {
        ctx.pos += 1;
        parseExpr(scope);
        if (isPunct(peek(), ')')) ctx.pos += 1;
      }
      const swScope = enterScope(scope, false);
      if (isPunct(peek(), '{')) {
        ctx.pos += 1;
        while (ctx.pos < ctx.len && !isPunct(peek(), '}')) {
          if (isIdent(peek(), 'case')) {
            ctx.pos += 1;
            parseExpr(swScope);
            if (isPunct(peek(), ':')) ctx.pos += 1;
          } else if (isIdent(peek(), 'default')) {
            ctx.pos += 1;
            if (isPunct(peek(), ':')) ctx.pos += 1;
          } else {
            parseStatement(swScope);
          }
        }
        if (isPunct(peek(), '}')) {
          stmtBlockCloseSet.add(ctx.pos);
          ctx.pos += 1;
        }
      }
      return;
    }

    // `try { ... } [catch [(e)] { ... }] [finally { ... }]`
    if (isIdent(t, 'try')) {
      ctx.pos += 1;
      const tryScope = enterScope(scope, false);
      parseBlock(tryScope, true);
      if (isIdent(peek(), 'catch')) {
        ctx.pos += 1;
        const catchScope = enterScope(scope, false);
        if (isPunct(peek(), '(')) {
          ctx.pos += 1;
          parseBindingPattern(catchScope, 'let');
          if (isPunct(peek(), ')')) ctx.pos += 1;
        }
        parseBlock(catchScope, true);
      }
      if (isIdent(peek(), 'finally')) {
        ctx.pos += 1;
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
      ctx.pos += 1;
      if (isPunct(peek(), '(')) {
        ctx.pos += 1;
        parseExpr(scope);
        if (isPunct(peek(), ')')) ctx.pos += 1;
      }
      parseStatement(scope);
      return;
    }

    // `return` / `throw`
    if (isIdent(t, 'return') || isIdent(t, 'throw')) {
      ctx.pos += 1;
      if (peek() && !peek().nlBefore && !isPunct(peek(), ';') && !isPunct(peek(), '}')) {
        parseExpr(scope);
      }
      if (isPunct(peek(), ';')) ctx.pos += 1;
      return;
    }

    // `break` / `continue` (optional label — NOT a variable ref!)
    if (isIdent(t, 'break') || isIdent(t, 'continue')) {
      ctx.pos += 1;
      if (peek()?.type === 'ident' && !peek().nlBefore) ctx.pos += 1;
      if (isPunct(peek(), ';')) ctx.pos += 1;
      return;
    }

    if (isIdent(t, 'debugger')) {
      ctx.pos += 1;
      if (isPunct(peek(), ';')) ctx.pos += 1;
      return;
    }

    // Expression statement
    const before = ctx.pos;
    parseExpr(scope);
    if (isPunct(peek(), ';')) ctx.pos += 1;
    // Safety forward-progress guard on unexpected syntax
    if (ctx.pos === before) ctx.pos += 1;
  }

  return parseStatement;
}
