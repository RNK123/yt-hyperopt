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

const MANGLE_HEAD = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_$';
const MANGLE_TAIL = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$';

function createNameGenerator(reserved) {
  let idx = 0;
  return () => {
    while (true) {
      let n = idx++;
      let name = MANGLE_HEAD[n % MANGLE_HEAD.length];
      n = Math.floor(n / MANGLE_HEAD.length);
      while (n > 0) {
        n -= 1;
        name += MANGLE_TAIL[n % MANGLE_TAIL.length];
        n = Math.floor(n / MANGLE_TAIL.length);
      }
      if (!reserved.has(name)) {
        reserved.add(name);
        return name;
      }
    }
  };
}

function mangleIifeTokens(tokens) {
  const n = tokens.length;
  const delimStack = [{ kind: 'block', ternaryDepth: 0, declActive: false, declInInit: false }];
  const matchParenEnd = new Int32Array(n).fill(-1);
  {
    const openParens = [];
    for (let k = 0; k < n; k++) {
      const t = tokens[k];
      if (t.type === 'punct' && t.value === '(') openParens.push(k);
      else if (t.type === 'punct' && t.value === ')' && openParens.length > 0) {
        matchParenEnd[openParens.pop()] = k;
      }
    }
  }

  const declared = new Set();
  const blacklisted = new Set(RESERVED_GLOBALS);
  const varPositions = new Uint8Array(n); // 1 = var/decl position, 2 = shorthand { name } position
  const refCounts = new Map();
  const shorthandCounts = new Map();
  const usedVarIdents = new Set();
  let classHeaderDepth = -1;
  let lastColonWasExpr = false;
  let undefinedShadowed = false;
  const undefinedFoldTokens = [];

  function currentBraceDepth() {
    let d = 0;
    for (let s = 1; s < delimStack.length; s++) {
      const k = delimStack[s].kind;
      if (k === 'block' || k === 'obj' || k === 'class') d += 1;
    }
    return d;
  }

  for (let k = 0; k < n; k++) {
    const tok = tokens[k];
    const prev = k > 0 ? tokens[k - 1] : null;
    const prev2 = k > 1 ? tokens[k - 2] : null;
    const next = k + 1 < n ? tokens[k + 1] : null;
    const top = delimStack[delimStack.length - 1];

    if (
      top.declActive &&
      tok.nlBefore &&
      prev &&
      !(prev.type === 'punct' && SAFE_NEWLINE_AFTER_TOK.has(prev.value)) &&
      !(prev.type === 'ident' && DECL_KEYWORDS.has(prev.value)) &&
      !(tok.type === 'punct' && SAFE_NEWLINE_BEFORE_TOK.has(tok.value))
    ) {
      top.declActive = false;
      top.declInInit = false;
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
        const prevNotMember = !(prev2 && prev2.type === 'punct' && (prev2.value === '.' || prev2.value === '?.'));
        if (prev && prev.type === 'ident' && prevNotMember && CONTROL_PAREN_KEYWORDS.has(prev.value)) {
          pKind = 'control';
        } else if (
          (prev && prev.type === 'ident' && prev.value === 'function') ||
          (prev && prev.type === 'ident' && prev2 && prev2.type === 'ident' && prev2.value === 'function')
        ) {
          pKind = 'funcParams';
        } else if (
          prev &&
          prev.type === 'ident' &&
          (top.kind === 'obj' || top.kind === 'class') &&
          (!prev2 ||
            (top.kind === 'class' && prev.nlBefore) ||
            (prev2.type === 'punct' && (prev2.value === '{' || prev2.value === ',' || prev2.value === ';' || prev2.value === '}' || prev2.value === '*')) ||
            (prev2.type === 'ident' && (prev2.value === 'async' || prev2.value === 'static' || prev2.value === 'get' || prev2.value === 'set')))
        ) {
          pKind = 'funcParams';
        } else {
          const closeIdx = matchParenEnd[k];
          if (closeIdx !== -1 && closeIdx + 1 < n && tokens[closeIdx + 1].type === 'punct' && tokens[closeIdx + 1].value === '=>') {
            pKind = 'arrowParams';
          }
        }
        delimStack.push({ kind: 'paren', pKind, ternaryDepth: 0, inDefault: false });
      } else if (v === ')') {
        const popped = delimStack.length > 1 ? delimStack.pop() : null;
        if (popped && popped.kind === 'paren' && popped.pKind === 'control') {
          tok.isControlClose = true;
        }
      } else if (v === '[') {
        const isDeclPattern = Boolean(
          (top.declActive && !top.declInInit) ||
          (top.isDeclPattern && !top.inDefault && (top.kind !== 'obj' || (prev && prev.type === 'punct' && prev.value === ':')))
        );
        delimStack.push({ kind: 'bracket', ternaryDepth: 0, isDeclPattern, inDefault: false });
      } else if (v === ']') {
        if (delimStack.length > 1) delimStack.pop();
      } else if (v === '{') {
        let bKind = 'block';
        let isStmtBlock = false;
        let isDeclPattern = false;
        if (classHeaderDepth === delimStack.length) {
          bKind = 'class';
          classHeaderDepth = -1;
        } else if (top.declActive && !top.declInInit && prev && (DECL_KEYWORDS.has(prev.value) || prev.value === ',')) {
          bKind = 'obj';
          isDeclPattern = true;
        } else if (top.isDeclPattern && !top.inDefault && prev && (prev.value === '[' || prev.value === ',' || prev.value === ':')) {
          bKind = 'obj';
          isDeclPattern = true;
        } else if (prev) {
          if (prev.type === 'punct') {
            if (prev.value === ':') {
              bKind = colonWasExpr ? 'obj' : 'block';
            } else if (
              prev.value !== ';' &&
              prev.value !== '}' &&
              prev.value !== '=>' &&
              prev.value !== '{' &&
              prev.value !== ')' &&
              OBJ_PREFIX_PUNCTS.has(prev.value)
            ) {
              bKind = 'obj';
            } else if (prev.value === ')' && prev.isControlClose) {
              isStmtBlock = true;
            }
          } else if (prev.type === 'ident') {
            if (OBJ_PREFIX_KEYWORDS.has(prev.value)) {
              bKind = 'obj';
            } else if (STMT_BLOCK_KEYWORDS.has(prev.value)) {
              isStmtBlock = true;
            }
          } else if (prev.type === 'tpl_head' || prev.type === 'tpl_mid') {
            bKind = 'obj';
          }
        }
        delimStack.push({ kind: bKind, ternaryDepth: 0, isStmtBlock, isDeclPattern, inDefault: false, declActive: false, declInInit: false });
      } else if (v === '}') {
        const popped = delimStack.length > 1 ? delimStack.pop() : null;
        if (popped && popped.isStmtBlock) {
          tok.isStmtBlockClose = true;
        }
      } else if (v === '?') {
        top.ternaryDepth += 1;
      } else if (v === ':') {
        if (top.ternaryDepth > 0) {
          top.ternaryDepth -= 1;
          lastColonWasExpr = true;
        } else if (top.kind === 'obj') {
          lastColonWasExpr = true;
        }
      } else {
        if (v === ';' && classHeaderDepth === delimStack.length) {
          classHeaderDepth = -1;
        }
        if (top.declActive) {
          if (v === ';') {
            top.declActive = false;
            top.declInInit = false;
          } else if (v === '=') {
            top.declInInit = true;
          } else if (v === ',') {
            top.declInInit = false;
          }
        }
        if ((top.kind === 'paren' && (top.pKind === 'funcParams' || top.pKind === 'arrowParams')) || top.isDeclPattern) {
          if (v === '=') top.inDefault = true;
          else if (v === ',') top.inDefault = false;
        }
      }
      continue;
    }

    lastColonWasExpr = false;
    if (tok.type !== 'ident') continue;

    const name = tok.value;

    // 1. Property access: obj.name / obj?.name (must precede `class` keyword check!)
    if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) {
      continue;
    }

    // 2. Object literal property key (`{ class: ... }`, `{ name: ... }`) & labels
    if (next && next.type === 'punct' && next.value === ':' && top.ternaryDepth === 0) {
      if (top.kind === 'block' && !JS_KEYWORDS.has(name)) {
        blacklisted.add(name);
        usedVarIdents.add(name);
      }
      continue;
    }

    if (name === 'class') {
      classHeaderDepth = delimStack.length;
      continue;
    }
    if (DECL_KEYWORDS.has(name) && currentBraceDepth() >= 1) {
      top.declActive = true;
      top.declInInit = false;
      continue;
    }
    if ((name === 'in' || name === 'of') && top.declActive) {
      top.declActive = false;
      top.declInInit = false;
      continue;
    }
    if (name === 'undefined') {
      const isParamOrDecl =
        (top.kind === 'paren' && (top.pKind === 'funcParams' || top.pKind === 'arrowParams') && !top.inDefault) ||
        (top.isDeclPattern && !top.inDefault) ||
        (top.declActive && !top.declInInit) ||
        (prev &&
          prev.type === 'ident' &&
          (prev.value === 'function' ||
            prev.value === 'const' ||
            prev.value === 'let' ||
            prev.value === 'var' ||
            prev.value === 'class')) ||
        (next && next.type === 'punct' && next.value === '=>');
      if (isParamOrDecl) {
        undefinedShadowed = true;
        continue;
      }
      const isShorthandProp =
        top.kind === 'obj' &&
        prev &&
        prev.type === 'punct' &&
        (prev.value === '{' || prev.value === ',') &&
        next &&
        next.type === 'punct' &&
        (next.value === ',' || next.value === '}' || next.value === '=');
      if (
        !isShorthandProp &&
        top.kind !== 'class' &&
        !(
          next &&
          next.type === 'punct' &&
          (next.value === '=' ||
            next.value === ':' ||
            next.value === '.' ||
            next.value === '?.' ||
            next.value === '[' ||
            next.value === '**' ||
            next.value === '(')
        )
      ) {
        undefinedFoldTokens.push(tok);
      }
      continue;
    }
    if (JS_KEYWORDS.has(name)) continue;

    // 2b. Labels: break/continue label
    if (prev && prev.type === 'ident' && (prev.value === 'break' || prev.value === 'continue')) {
      blacklisted.add(name);
      usedVarIdents.add(name);
      continue;
    }

    // 3. Object/class shorthand methods and class fields
    if (
      (top.kind === 'obj' || top.kind === 'class') &&
      next &&
      next.type === 'punct' &&
      next.value === '(' &&
      (!prev ||
        (top.kind === 'class' && tok.nlBefore) ||
        (prev.type === 'punct' && (prev.value === '{' || prev.value === ',' || prev.value === ';' || prev.value === '}' || prev.value === '*')) ||
        (prev.type === 'ident' && (prev.value === 'async' || prev.value === 'static' || prev.value === 'get' || prev.value === 'set')))
    ) {
      continue;
    }
    if (
      top.kind === 'class' &&
      next &&
      next.type === 'punct' &&
      (next.value === '=' || next.value === ';') &&
      (!prev ||
        tok.nlBefore ||
        (prev.type === 'punct' && (prev.value === '{' || prev.value === ';' || prev.value === '}')) ||
        (prev.type === 'ident' && prev.value === 'static'))
    ) {
      continue;
    }

    usedVarIdents.add(name);

    // 4. Shorthand object property OR object destructuring key
    if (
      top.kind === 'obj' &&
      prev &&
      prev.type === 'punct' &&
      (prev.value === '{' || prev.value === ',') &&
      next &&
      next.type === 'punct' &&
      (next.value === ',' || next.value === '}' || next.value === '=')
    ) {
      varPositions[k] = 2;
      shorthandCounts.set(name, (shorthandCounts.get(name) || 0) + 1);
      continue;
    }

    // 5. Variable or declaration reference
    varPositions[k] = 1;
    refCounts.set(name, (refCounts.get(name) || 0) + 1);

    if (currentBraceDepth() >= 1) {
      if (
        prev &&
        prev.type === 'ident' &&
        (prev.value === 'function' ||
          prev.value === 'const' ||
          prev.value === 'let' ||
          prev.value === 'var' ||
          prev.value === 'class')
      ) {
        declared.add(name);
      } else if (
        top.kind === 'paren' &&
        (top.pKind === 'funcParams' || top.pKind === 'arrowParams') &&
        !top.inDefault &&
        prev &&
        prev.type === 'punct' &&
        (prev.value === '(' || prev.value === ',' || prev.value === '...')
      ) {
        declared.add(name);
      } else if (
        top.kind === 'paren' &&
        top.pKind === 'control' &&
        prev &&
        prev.type === 'punct' &&
        prev.value === '(' &&
        k >= 2 &&
        tokens[k - 2].type === 'ident' &&
        tokens[k - 2].value === 'catch' &&
        !(k >= 3 && tokens[k - 3].type === 'punct' && (tokens[k - 3].value === '.' || tokens[k - 3].value === '?.'))
      ) {
        declared.add(name);
      } else if (next && next.type === 'punct' && next.value === '=>') {
        declared.add(name);
      } else if (top.declActive && !top.declInInit && prev && prev.type === 'punct' && prev.value === ',') {
        declared.add(name);
      } else if (
        top.kind === 'bracket' &&
        top.isDeclPattern &&
        !top.inDefault &&
        prev &&
        prev.type === 'punct' &&
        (prev.value === '[' || prev.value === ',' || prev.value === '...')
      ) {
        declared.add(name);
      } else if (
        top.kind === 'obj' &&
        top.isDeclPattern &&
        !top.inDefault &&
        prev &&
        prev.type === 'punct' &&
        (prev.value === ':' || prev.value === '...')
      ) {
        declared.add(name);
      }
    }
  }

  const candidates = [];
  for (const name of declared) {
    if (name.length <= 1 || blacklisted.has(name)) continue;
    const count = refCounts.get(name) || 0;
    const shCount = shorthandCounts.get(name) || 0;
    const estSaved = (name.length - 1) * count - 2 * shCount;
    if (count === 0 || estSaved <= 0) continue;
    candidates.push({ name, count, shCount, saved: estSaved });
  }
  candidates.sort((a, b) => b.saved - a.saved);

  const reserved = new Set([...RESERVED_GLOBALS, ...usedVarIdents]);
  const nextShort = createNameGenerator(reserved);
  const renameMap = new Map();
  for (let c = 0; c < candidates.length; c++) {
    const { name: orig, count, shCount } = candidates[c];
    const short = nextShort();
    const netSaved = (orig.length - short.length) * count - (short.length + 1) * shCount;
    if (short.length < orig.length && netSaved > 0) {
      renameMap.set(orig, short);
    }
  }

  for (let k = 0; k < n; k++) {
    const pos = varPositions[k];
    if (pos === 1) {
      const mapped = renameMap.get(tokens[k].value);
      if (mapped) tokens[k].value = mapped;
    } else if (pos === 2) {
      const mapped = renameMap.get(tokens[k].value);
      if (mapped) tokens[k].value = `${tokens[k].value}:${mapped}`;
    }
  }
  if (!undefinedShadowed) {
    for (let u = 0; u < undefinedFoldTokens.length; u++) {
      undefinedFoldTokens[u].canFoldUndefined = true;
    }
  }
  return tokens;
}

function emitMinifiedTokens(tokens) {
  const out = [];
  let lastTok = null;
  let lastChar = '';

  for (let k = 0; k < tokens.length; k++) {
    const tok = tokens[k];
    const next = k + 1 < tokens.length ? tokens[k + 1] : null;
    if (
      tok.type === 'punct' &&
      tok.value === ';' &&
      next &&
      next.type === 'punct' &&
      next.value === '}' &&
      !(
        lastTok &&
        (lastTok.isControlClose ||
          (lastTok.type === 'ident' && (lastTok.value === 'else' || lastTok.value === 'do')) ||
          (lastTok.type === 'punct' && lastTok.value === ':'))
      )
    ) {
      continue;
    }
    if (
      tok.type === 'punct' &&
      tok.value === ',' &&
      next &&
      next.type === 'punct' &&
      (next.value === '}' || next.value === ']' || next.value === ')') &&
      lastTok &&
      !(lastTok.type === 'punct' && (lastTok.value === ',' || lastTok.value === '['))
    ) {
      continue;
    }
    let val = tok.value;
    const isClassFieldBool =
      next &&
      next.type === 'punct' &&
      (next.value === '=' || next.value === ';') &&
      lastTok &&
      ((lastTok.type === 'punct' && (lastTok.value === '{' || lastTok.value === ';' || lastTok.value === '}')) ||
        (lastTok.type === 'ident' && (lastTok.value === 'static' || lastTok.value === 'get' || lastTok.value === 'set' || lastTok.value === 'async')));
    if (
      tok.type === 'ident' &&
      (val === 'true' || val === 'false') &&
      !isClassFieldBool &&
      !(lastTok && lastTok.type === 'punct' && (lastTok.value === '.' || lastTok.value === '?.')) &&
      !(
        next &&
        next.type === 'punct' &&
        (next.value === ':' || next.value === '.' || next.value === '?.' || next.value === '[' || next.value === '**' || next.value === '(')
      )
    ) {
      val = val === 'true' ? '!0' : '!1';
    } else if (tok.canFoldUndefined) {
      val = 'void 0';
    }
    const firstChar = val[0];

    if (out.length > 0 && lastTok) {
      if (tok.nlBefore) {
        const dropNl =
          (lastTok.type === 'punct' && SAFE_NEWLINE_AFTER_TOK.has(lastTok.value)) ||
          (tok.type === 'punct' && SAFE_NEWLINE_BEFORE_TOK.has(tok.value)) ||
          (lastTok.type === 'punct' && lastTok.value === '}' && tok.type === 'ident' && NO_NEWLINE_BEFORE_WORDS.has(val)) ||
          Boolean(lastTok.isStmtBlockClose);
        if (dropNl) {
          if (needsSpaceBetween(lastChar, firstChar)) {
            out.push(' ');
            lastChar = ' ';
          }
        } else {
          out.push('\n');
          lastChar = '\n';
        }
      } else if (needsSpaceBetween(lastChar, firstChar)) {
        out.push(' ');
        lastChar = ' ';
      }
    }

    out.push(val);
    lastChar = val[val.length - 1];
    lastTok = tok;
  }

  return `${out.join('')}\n`;
}

export function minifyJs(source, { mangle = true } = {}) {
  const tokens = tokenizeJs(source);
  if (mangle) mangleIifeTokens(tokens);
  return emitMinifiedTokens(tokens);
}
