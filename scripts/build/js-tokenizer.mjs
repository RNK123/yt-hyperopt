export const JS_KEYWORDS = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function',
  'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null',
  'package', 'private', 'protected', 'public', 'return', 'static', 'super', 'switch', 'this',
  'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
  'arguments', 'eval', 'undefined', 'NaN', 'Infinity', 'async', 'of', 'get', 'set', 'from', 'as',
]);

export const RESERVED_GLOBALS = new Set([
  ...JS_KEYWORDS,
  ...Object.getOwnPropertyNames(globalThis),
  'window', 'document', 'self', 'top', 'parent', 'frames', 'location', 'navigator', 'history',
  'localStorage', 'sessionStorage', 'chrome', 'browser', 'performance', 'screen', 'visualViewport',
  'importScripts', 'innerWidth', 'innerHeight', 'outerWidth', 'outerHeight', 'devicePixelRatio',
  'scrollX', 'scrollY', 'pageXOffset', 'pageYOffset', 'scrollTo', 'scrollBy',
  'origin', 'status', 'name', 'caches', 'customElements', 'ShadowRoot', 'NodeFilter',
  'Range', 'Selection', 'TreeWalker', 'MessageChannel', 'MessagePort', 'BroadcastChannel',
  'Worker', 'SharedWorker', 'Notification', 'Permissions', 'Clipboard', 'scheduler', 'navigation',
  'addEventListener', 'removeEventListener', 'dispatchEvent', 'postMessage', 'reportError',
  'Node', 'Element', 'HTMLElement', 'HTMLMediaElement', 'HTMLVideoElement', 'HTMLAnchorElement',
  'HTMLIFrameElement', 'HTMLScriptElement', 'HTMLImageElement', 'HTMLInputElement', 'HTMLButtonElement',
  'HTMLStyleElement', 'HTMLLinkElement', 'SVGElement',
  'MediaSource', 'SourceBuffer', 'XMLHttpRequest', 'MutationObserver',
  'IntersectionObserver', 'ResizeObserver', 'PerformanceObserver', 'CustomEvent', 'Event',
  'MouseEvent', 'PointerEvent', 'KeyboardEvent', 'MessageEvent', 'FocusEvent', 'InputEvent',
  'TouchEvent', 'WheelEvent', 'UIEvent',
  'EventTarget', 'Document', 'Window', 'DocumentFragment', 'DOMException', 'DOMParser',
  'AbortController', 'AbortSignal', 'DecompressionStream', 'CompressionStream',
  'Response', 'Request', 'Headers', 'TextEncoder', 'TextDecoder', 'URL', 'URLSearchParams',
  'ReadableStream', 'WritableStream', 'TransformStream', 'Blob', 'File', 'FormData', 'CSS',
  'Image', 'Audio', 'Video', 'crypto', 'SubtleCrypto', 'atob', 'btoa', 'structuredClone',
  'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback',
  'getComputedStyle', 'matchMedia', 'queueMicrotask', 'fetch', 'console',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'yt', 'ytplayer', 'ytcsi', 'ytcfg', 'ytInitialData', 'ytInitialPlayerResponse', 'ytInitialGuideData',
  'Polymer', 'trustedTypes',
]);

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'yield', 'await',
  'in', 'instanceof', 'new', 'else', 'do',
]);
export const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with', 'catch', 'switch']);
export const OBJ_PREFIX_KEYWORDS = new Set(['return', 'throw', 'yield', 'await', 'case', 'of', 'in', 'const', 'let', 'var']);
export const OBJ_PREFIX_PUNCTS = new Set([
  '=', '(', '[', ',', '?', '&&', '||', '??', '!', '~', '+', '-', '*', '/', '%', '**',
  '&', '|', '^', '<', '>', '<=', '>=', '==', '!=', '===', '!==',
  '+=', '-=', '*=', '/=', '%=', '**=', '&=', '|=', '^=', '<<=', '>>=', '>>>=', '&&=', '||=', '??=',
  '...', // `{ ...{ shorthand } }`: the spread operand is an object literal, not a block
]);
const MULTI_CHAR_PUNCTS = [
  '>>>=', '===', '!==', '>>>', '**=', '<<=', '>>=', '&&=', '||=', '??=', '...',
  '?.', '??', '&&', '||', '=>', '==', '!=', '<=', '>=', '++', '--', '**', '<<', '>>',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
];

const MULTI_CHAR_BY_FIRST = new Map();
for (const p of MULTI_CHAR_PUNCTS) {
  const first = p[0];
  let list = MULTI_CHAR_BY_FIRST.get(first);
  if (!list) {
    list = [];
    MULTI_CHAR_BY_FIRST.set(first, list);
  }
  list.push(p);
}

const isIdentStartCode = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
const isIdentPartCode = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36;
const isDigitCode = (c) => c >= 48 && c <= 57;
const isHexDigitCode = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
const isAlphaCode = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isIdentPart = (ch) => isIdentPartCode(ch.charCodeAt(0));
const isDigit = (ch) => isDigitCode(ch.charCodeAt(0));

export function needsSpaceBetween(prev, next) {
  if (!prev || !next) return false;
  if (isIdentPart(prev) && isIdentPart(next)) return true;
  if ((prev === '+' && next === '+') || (prev === '-' && next === '-')) return true;
  if (prev === '/' && (next === '/' || next === '*')) return true;
  if (isDigit(prev) && next === '.') return true;
  return (prev === '<' && next === '!') || (prev === '-' && next === '>');
}

export function tokenizeJs(source) {
  const len = source.length;
  const tokens = [];
  const parenStack = [];
  const braceStack = [];
  const templateBraceStack = [];
  let i = 0;
  let line = 1;
  let lastWord = '';
  let prevWasDot = false;
  let canStartRegex = true;
  let pendingNewline = false;
  let pendingSpace = false;

  function pushTok(type, value, nextRegex, tokLine = line) {
    tokens.push({ type, value, line: tokLine, nlBefore: pendingNewline, spBefore: pendingSpace });
    pendingNewline = false;
    pendingSpace = false;
    if (nextRegex !== undefined) {
      lastWord = '';
      prevWasDot = false;
      canStartRegex = nextRegex;
    }
  }

  function scanTemplateRest(isHead) {
    const start = isHead ? i : i - 1; // include opening ` or closing }
    const startLine = line;
    if (isHead) i += 1;
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        if (source[i + 1] === '\n') line += 1;
        i += 2;
        continue;
      }
      if (ch === '\n') line += 1;
      if (ch === '`') {
        i += 1;
        pushTok(isHead ? 'tpl' : 'tpl_tail', source.slice(start, i), false, startLine);
        return;
      }
      if (ch === '$' && source[i + 1] === '{') {
        i += 2;
        pushTok(isHead ? 'tpl_head' : 'tpl_mid', source.slice(start, i), true, startLine);
        templateBraceStack.push(0);
        return;
      }
      i += 1;
    }
    pushTok(isHead ? 'tpl' : 'tpl_tail', source.slice(start, i), undefined, startLine);
  }

  while (i < len) {
    const ch = source[i];

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') {
      if (ch === '\n') {
        line += 1;
        pendingNewline = true;
      } else if (ch === '\r') {
        pendingNewline = true;
      } else {
        pendingSpace = true;
      }
      i += 1;
      continue;
    }

    if (ch === '/') {
      const next = source[i + 1];
      if (next === '/') {
        i += 2;
        while (i < len && source[i] !== '\n' && source[i] !== '\r') i += 1;
        continue;
      }
      if (next === '*') {
        let hadNl = false;
        i += 2;
        while (i < len) {
          if (source[i] === '*' && source[i + 1] === '/') {
            i += 2;
            break;
          }
          if (source[i] === '\n') {
            line += 1;
            hadNl = true;
          } else if (source[i] === '\r') {
            hadNl = true;
          }
          i += 1;
        }
        if (hadNl) pendingNewline = true;
        else pendingSpace = true;
        continue;
      }
      if (canStartRegex) {
        const start = i;
        i += 1;
        let inClass = false;
        while (i < len) {
          const rc = source[i];
          if (rc === '\\') {
            i += 2;
            continue;
          }
          if (rc === '[') inClass = true;
          else if (rc === ']') inClass = false;
          else if (rc === '/' && !inClass) {
            i += 1;
            break;
          }
          i += 1;
        }
        while (i < len && isAlphaCode(source.charCodeAt(i))) i += 1;
        pushTok('regex', source.slice(start, i), false);
        continue;
      }
      pushTok('punct', next === '=' ? '/=' : '/', true);
      i += next === '=' ? 2 : 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      const startLine = line;
      i += 1;
      while (i < len) {
        const sc = source[i];
        if (sc === '\\') {
          if (source[i + 1] === '\n') line += 1;
          i += 2;
          continue;
        }
        if (sc === '\n') line += 1;
        if (sc === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      pushTok('str', source.slice(start, i), false, startLine);
      continue;
    }

    if (ch === '`') {
      scanTemplateRest(true);
      continue;
    }

    const chCode = ch.charCodeAt(0);
    if (isIdentStartCode(chCode)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPartCode(source.charCodeAt(i))) i += 1;
      const word = source.slice(start, i);
      pushTok('ident', word);
      if (prevWasDot) {
        lastWord = '';
        canStartRegex = false;
      } else {
        lastWord = word;
        const inFor = parenStack.length > 0 && parenStack[parenStack.length - 1].isFor;
        canStartRegex = REGEX_PREFIX_KEYWORDS.has(word) || (word === 'of' && inFor);
      }
      prevWasDot = false;
      continue;
    }

    // Leading-dot decimals (`.5`) must be one num token: as punct('.') + num, the emitter could
    // drop the newline before '.' (`return\n.5` -> `return.5`) or glue it to a previous number.
    const isLeadingDotNum = chCode === 46 && i + 1 < len && isDigitCode(source.charCodeAt(i + 1));
    if (isDigitCode(chCode) || isLeadingDotNum) {
      const start = i;
      let baseKind = 0;
      if (chCode === 48 && i + 1 < len) {
        const c2 = source.charCodeAt(i + 1);
        if (c2 === 120 || c2 === 88) baseKind = 16;
        else if (c2 === 98 || c2 === 66) baseKind = 2;
        else if (c2 === 111 || c2 === 79) baseKind = 8;
      }
      if (baseKind !== 0) {
        i += 2;
        while (i < len) {
          const nc = source.charCodeAt(i);
          const ok =
            nc === 95 ||
            (baseKind === 16 ? isHexDigitCode(nc) : baseKind === 2 ? nc === 48 || nc === 49 : nc >= 48 && nc <= 55);
          if (!ok) break;
          i += 1;
        }
        if (i < len && source.charCodeAt(i) === 110) i += 1;
      } else {
        i += 1;
        while (i < len) {
          const nc = source.charCodeAt(i);
          if (!isDigitCode(nc) && nc !== 95) break;
          i += 1;
        }
        let hasDot = isLeadingDotNum;
        if (
          !hasDot &&
          i < len &&
          source.charCodeAt(i) === 46 &&
          source.charCodeAt(i + 1) !== 46 &&
          (i + 1 >= len || !isIdentStartCode(source.charCodeAt(i + 1)))
        ) {
          hasDot = true;
          i += 1;
          while (i < len) {
            const nc = source.charCodeAt(i);
            if (!isDigitCode(nc) && nc !== 95) break;
            i += 1;
          }
        }
        let hasExp = false;
        if (i < len) {
          const ec = source.charCodeAt(i);
          if (ec === 101 || ec === 69) {
            let ePos = i + 1;
            if (ePos < len) {
              const sc = source.charCodeAt(ePos);
              if (sc === 43 || sc === 45) ePos += 1;
            }
            if (ePos < len && isDigitCode(source.charCodeAt(ePos))) {
              hasExp = true;
              i = ePos + 1;
              while (i < len) {
                const nc = source.charCodeAt(i);
                if (!isDigitCode(nc) && nc !== 95) break;
                i += 1;
              }
            }
          }
        }
        if (!hasDot && !hasExp && i < len && source.charCodeAt(i) === 110) i += 1;
      }
      const numRaw = source.slice(start, i);
      pushTok('num', numRaw.includes('_') ? numRaw.replace(/_/g, '') : numRaw, false);
      continue;
    }

    if (ch === '(') {
      parenStack.push({ isControl: CONTROL_PAREN_KEYWORDS.has(lastWord), isFor: lastWord === 'for' });
      pushTok('punct', '(', true);
      i += 1;
      continue;
    }
    if (ch === ')') {
      const popped = parenStack.length > 0 ? parenStack.pop() : null;
      pushTok('punct', ')', popped ? popped.isControl : false);
      i += 1;
      continue;
    }
    if (ch === '{') {
      if (templateBraceStack.length > 0) templateBraceStack[templateBraceStack.length - 1] += 1;
      const prevTok = tokens.length > 0 ? tokens[tokens.length - 1] : null;
      const isExprBrace =
        prevTok !== null &&
        ((prevTok.type === 'punct' && OBJ_PREFIX_PUNCTS.has(prevTok.value)) ||
          (prevTok.type === 'ident' && OBJ_PREFIX_KEYWORDS.has(prevTok.value)) ||
          prevTok.type === 'tpl_head' ||
          prevTok.type === 'tpl_mid');
      braceStack.push(isExprBrace ? 'expr' : 'stmt');
      pushTok('punct', '{', true);
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (templateBraceStack.length > 0) {
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop();
          i += 1;
          scanTemplateRest(false);
          continue;
        }
        templateBraceStack[templateBraceStack.length - 1] -= 1;
      }
      const poppedBrace = braceStack.length > 0 ? braceStack.pop() : 'stmt';
      pushTok('punct', '}', poppedBrace !== 'expr');
      i += 1;
      continue;
    }
    if (ch === ']') {
      pushTok('punct', ']', false);
      i += 1;
      continue;
    }

    let matchedPunct = null;
    const cands = MULTI_CHAR_BY_FIRST.get(ch);
    if (cands) {
      for (let p = 0; p < cands.length; p++) {
        const cand = cands[p];
        if (source.startsWith(cand, i)) {
          if (cand === '?.' && i + 2 < len && isDigitCode(source.charCodeAt(i + 2))) continue;
          matchedPunct = cand;
          break;
        }
      }
    }
    const punct = matchedPunct || ch;
    pushTok('punct', punct);
    i += punct.length;
    lastWord = '';
    prevWasDot = punct === '.' || punct === '?.';
    canStartRegex = punct !== '++' && punct !== '--' && punct !== '.' && punct !== '?.';
  }

  return tokens;
}
