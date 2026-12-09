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
]);
const MULTI_CHAR_PUNCTS = [
  '>>>=', '===', '!==', '>>>', '**=', '<<=', '>>=', '&&=', '||=', '??=', '...',
  '?.', '??', '&&', '||', '=>', '==', '!=', '<=', '>=', '++', '--', '**', '<<', '>>',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
];

const isIdentStart = (ch) => /[A-Za-z_$]/.test(ch);
const isIdentPart = (ch) => /[A-Za-z0-9_$]/.test(ch);
const isDigit = (ch) => ch >= '0' && ch <= '9';
const isHexDigit = (ch) => /[0-9A-Fa-f]/.test(ch);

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

  function pushTok(type, value, tokLine = line) {
    tokens.push({ type, value, line: tokLine, nlBefore: pendingNewline, spBefore: pendingSpace });
    pendingNewline = false;
    pendingSpace = false;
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
        pushTok(isHead ? 'tpl' : 'tpl_tail', source.slice(start, i), startLine);
        lastWord = '';
        prevWasDot = false;
        canStartRegex = false;
        return;
      }
      if (ch === '$' && source[i + 1] === '{') {
        i += 2;
        pushTok(isHead ? 'tpl_head' : 'tpl_mid', source.slice(start, i), startLine);
        templateBraceStack.push(0);
        lastWord = '';
        prevWasDot = false;
        canStartRegex = true;
        return;
      }
      i += 1;
    }
    pushTok(isHead ? 'tpl' : 'tpl_tail', source.slice(start, i), startLine);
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
        while (i < len && /[a-zA-Z]/.test(source[i])) i += 1;
        pushTok('regex', source.slice(start, i));
        lastWord = '';
        prevWasDot = false;
        canStartRegex = false;
        continue;
      }
      if (next === '=') {
        pushTok('punct', '/=');
        i += 2;
      } else {
        pushTok('punct', '/');
        i += 1;
      }
      lastWord = '';
      prevWasDot = false;
      canStartRegex = true;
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
      pushTok('str', source.slice(start, i), startLine);
      lastWord = '';
      prevWasDot = false;
      canStartRegex = false;
      continue;
    }

    if (ch === '`') {
      scanTemplateRest(true);
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(source[i])) i += 1;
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

    if (isDigit(ch)) {
      const start = i;
      if (ch === '0' && i + 1 < len && (source[i + 1] === 'x' || source[i + 1] === 'X')) {
        i += 2;
        while (i < len && (isHexDigit(source[i]) || source[i] === '_')) i += 1;
        if (i < len && source[i] === 'n') i += 1;
      } else if (ch === '0' && i + 1 < len && (source[i + 1] === 'b' || source[i + 1] === 'B')) {
        i += 2;
        while (i < len && (source[i] === '0' || source[i] === '1' || source[i] === '_')) i += 1;
        if (i < len && source[i] === 'n') i += 1;
      } else if (ch === '0' && i + 1 < len && (source[i + 1] === 'o' || source[i + 1] === 'O')) {
        i += 2;
        while (i < len && ((source[i] >= '0' && source[i] <= '7') || source[i] === '_')) i += 1;
        if (i < len && source[i] === 'n') i += 1;
      } else {
        i += 1;
        while (i < len && (isDigit(source[i]) || source[i] === '_')) i += 1;
        let hasDot = false;
        if (i < len && source[i] === '.' && source[i + 1] !== '.') {
          if (i + 1 >= len || !isIdentStart(source[i + 1])) {
            hasDot = true;
            i += 1;
            while (i < len && (isDigit(source[i]) || source[i] === '_')) i += 1;
          }
        }
        let hasExp = false;
        if (i < len && (source[i] === 'e' || source[i] === 'E')) {
          let ePos = i + 1;
          if (ePos < len && (source[ePos] === '+' || source[ePos] === '-')) ePos += 1;
          if (ePos < len && isDigit(source[ePos])) {
            hasExp = true;
            i = ePos + 1;
            while (i < len && (isDigit(source[i]) || source[i] === '_')) i += 1;
          }
        }
        if (!hasDot && !hasExp && i < len && source[i] === 'n') {
          i += 1;
        }
      }
      const numRaw = source.slice(start, i);
      pushTok('num', numRaw.includes('_') ? numRaw.replace(/_/g, '') : numRaw);
      lastWord = '';
      prevWasDot = false;
      canStartRegex = false;
      continue;
    }

    if (ch === '(') {
      parenStack.push({ isControl: CONTROL_PAREN_KEYWORDS.has(lastWord), isFor: lastWord === 'for' });
      pushTok('punct', '(');
      i += 1;
      lastWord = '';
      prevWasDot = false;
      canStartRegex = true;
      continue;
    }
    if (ch === ')') {
      const popped = parenStack.length > 0 ? parenStack.pop() : null;
      pushTok('punct', ')');
      i += 1;
      lastWord = '';
      prevWasDot = false;
      canStartRegex = popped ? popped.isControl : false;
      continue;
    }
    if (ch === '{') {
      if (templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1] += 1;
      }
      const prevTok = tokens.length > 0 ? tokens[tokens.length - 1] : null;
      const isExprBrace =
        prevTok !== null &&
        ((prevTok.type === 'punct' && OBJ_PREFIX_PUNCTS.has(prevTok.value)) ||
          (prevTok.type === 'ident' && OBJ_PREFIX_KEYWORDS.has(prevTok.value)) ||
          prevTok.type === 'tpl_head' ||
          prevTok.type === 'tpl_mid');
      braceStack.push(isExprBrace ? 'expr' : 'stmt');
      pushTok('punct', '{');
      i += 1;
      lastWord = '';
      prevWasDot = false;
      canStartRegex = true;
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
      pushTok('punct', '}');
      i += 1;
      lastWord = '';
      prevWasDot = false;
      canStartRegex = poppedBrace !== 'expr';
      continue;
    }
    if (ch === ']') {
      pushTok('punct', ']');
      i += 1;
      lastWord = '';
      prevWasDot = false;
      canStartRegex = false;
      continue;
    }

    let matchedPunct = null;
    for (let p = 0; p < MULTI_CHAR_PUNCTS.length; p++) {
      const cand = MULTI_CHAR_PUNCTS[p];
      if (source.startsWith(cand, i)) {
        if (cand === '?.' && i + 2 < len && isDigit(source[i + 2])) continue;
        matchedPunct = cand;
        break;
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
