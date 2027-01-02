import { tokenizeJs } from '../js-tokenizer.mjs';
import { stripDeadTopLevelIifeDecls } from './dead-code.mjs';
import { mergeAdjacentDeclarations } from './merge-decls.mjs';
import { analyzeAndTransform } from './scope.mjs';
import { isWordLike, canEndExprToken } from './utils.mjs';
import { BINARY_CONTINUATION_PUNCT, BINARY_CONTINUATION_KW, RESTRICTED_LINE_KW } from './constants.mjs';

export function emitTokens(tokens) {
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
      if (
        (prev.type === 'ident' && RESTRICTED_LINE_KW.has(prev.value)) ||
        (curr.type === 'punct' && (curr.value === '++' || curr.value === '--')) ||
        (prev.type === 'punct' && (prev.value === '++' || prev.value === '--') && canEndExprToken(curr))
      ) {
        needNl = true;
      } else if (prev.type === 'punct' && prev.value === '}') {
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
        const prevEndsExpr =
          prev.type === 'ident' || prev.type === 'num' || prev.type === 'str' || prev.type === 'regex' ||
          (prev.type === 'tpl' && prev.value.endsWith('`')) ||
          (prev.type === 'punct' && (prev.value === ')' || prev.value === ']' || prev.value === '++' || prev.value === '--'));
        const currStartsStmt =
          curr.type === 'ident' || curr.type === 'num' || curr.type === 'str' || curr.type === 'regex' || curr.type === 'tpl' ||
          (curr.type === 'punct' && (curr.value === '[' || curr.value === '(' || curr.value === '{' || curr.value === '!' || curr.value === '~' || curr.value === '+' || curr.value === '-' || curr.value === '++' || curr.value === '--'));
        if (prevEndsExpr && currStartsStmt) {
          if (!(prev.type === 'punct' && prev.value === ')' && prev._condClose)) {
            needNl = true;
          }
        }
      }
    }

    if (!needNl) {
      if (isWordLike(prev) && isWordLike(curr)) {
        needSpace = true;
      } else if (prev.type === 'num' && curr.type === 'punct' && curr.value === '.' && !/[.eExXbBoOn]/.test(prev.value)) {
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

export function stripTrailingCommas(tokens) {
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

export function stripRedundantSemis(tokens) {
  const out = [];
  const len = tokens.length;
  for (let i = 0; i < len; i += 1) {
    const tok = tokens[i];
    if (tok.type === 'punct' && tok.value === ';' && i + 1 < len && tokens[i + 1].type === 'punct' && tokens[i + 1].value === '}') {
      const prev = out.length > 0 ? out[out.length - 1] : null;
      if (
        prev &&
        !prev._condClose &&
        !(prev.type === 'punct' && (prev.value === ';' || prev.value === '{' || prev.value === ':' || prev.value === ')')) &&
        !(prev.type === 'ident' && (prev.value === 'else' || prev.value === 'do'))
      ) {
        continue;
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
  tokens = stripRedundantSemis(tokens);
  return emitTokens(tokens);
}