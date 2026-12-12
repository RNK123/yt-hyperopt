/**
 * Zero-dependency CSS & HTML minifier for yt-hyperopt extension assets.
 * Preserves string/url() literals verbatim, descendant pseudo selectors inside at-rules,
 * flex-basis 0px, calc() zero units, custom properties, and @keyframes units.
 */

const RULE_BLOCK_AT_RULES = new Set([
  'media', 'supports', 'container', 'layer', 'document', 'scope', 'starting-style',
]);

const SAFE_ZERO_LENGTH_RE = /(?<![\w.-])0(?:px|em|rem|vh|vw|vmin|vmax|ch|ex|cm|mm|in|pt|pc)\b/gi;

function extractLiteralsAndStripComments(source) {
  const literals = [];
  let out = '';
  const n = source.length;
  let i = 0;

  while (i < n) {
    const ch = source[i];

    // Block comment
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    // Quoted string literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < n) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      const idx = literals.length;
      literals.push(source.slice(start, i));
      out += `\u0000L${idx}\u0000`;
      continue;
    }

    // url(...) literal — preserve verbatim (including internal whitespace or data: URIs)
    if (
      (ch === 'u' || ch === 'U') &&
      (source[i + 1] === 'r' || source[i + 1] === 'R') &&
      (source[i + 2] === 'l' || source[i + 2] === 'L') &&
      source[i + 3] === '(' &&
      (i === 0 || !/[\w-]/.test(source[i - 1]))
    ) {
      const start = i;
      i += 4;
      let depth = 1;
      while (i < n && depth > 0) {
        const uc = source[i];
        if (uc === '\\') {
          i += 2;
          continue;
        }
        if (uc === '"' || uc === "'") {
          const q = uc;
          i += 1;
          while (i < n) {
            if (source[i] === '\\') {
              i += 2;
              continue;
            }
            if (source[i] === q) {
              i += 1;
              break;
            }
            i += 1;
          }
          continue;
        }
        if (uc === '(') depth += 1;
        else if (uc === ')') depth -= 1;
        i += 1;
      }
      const idx = literals.length;
      literals.push(source.slice(start, i));
      out += `\u0000L${idx}\u0000`;
      continue;
    }

    out += ch;
    i += 1;
  }

  return { masked: out, literals };
}

function minifyPrelude(rawPrelude) {
  const s = rawPrelude.replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const isAtRule = s.startsWith('@');
  let out = '';
  let parenDepth = 0;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(') {
      parenDepth += 1;
      out += '(';
      while (s[i + 1] === ' ') i += 1;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      if (out.endsWith(' ')) out = out.slice(0, -1);
      out += ')';
      continue;
    }
    if (ch === ',' || ch === '>' || ch === '+' || ch === '~') {
      if (out.endsWith(' ')) out = out.slice(0, -1);
      out += ch;
      while (s[i + 1] === ' ') i += 1;
      continue;
    }
    if (ch === ':') {
      // Inside @media/@supports/(...) feature queries strip space before ':',
      // but in selectors keep descendant space (`div :hover`, `a :is(b)`).
      if (isAtRule && parenDepth > 0 && out.endsWith(' ')) {
        out = out.slice(0, -1);
      }
      out += ':';
      while (s[i + 1] === ' ') i += 1;
      continue;
    }
    if (ch === ' ') {
      const next = s[i + 1];
      if (!next) continue;
      if (next === ')' || next === ',' || next === '>' || next === '+' || next === '~') continue;
      if (next === '(') {
        // Keep space before '(' after @media/@supports logical keywords (and, or, not, only)
        // and inside selectors (e.g. unlikely, `:is(` has ':' before '(' anyway).
        if (isAtRule && /\b(?:and|or|not|only)$/i.test(out)) {
          out += ' ';
        }
        continue;
      }
      out += ' ';
      continue;
    }
    out += ch;
  }

  return out;
}

function foldZeroLengthsOutsideMathFns(val) {
  let out = '';
  let i = 0;
  const n = val.length;

  while (i < n) {
    const fnMatch = val.slice(i).match(/^(?:calc|min|max|clamp)\(/i);
    if (fnMatch && (i === 0 || !/[\w-]/.test(val[i - 1]))) {
      const start = i;
      i += fnMatch[0].length;
      let depth = 1;
      while (i < n && depth > 0) {
        if (val[i] === '(') depth += 1;
        else if (val[i] === ')') depth -= 1;
        i += 1;
      }
      out += val.slice(start, i);
      continue;
    }
    let nextMath = n;
    const rem = val.slice(i);
    const nextMatch = rem.match(/(?<![\w-])(?:calc|min|max|clamp)\(/i);
    if (nextMatch && nextMatch.index !== undefined) {
      nextMath = i + nextMatch.index;
    }
    out += val.slice(i, nextMath).replace(SAFE_ZERO_LENGTH_RE, '0');
    i = nextMath;
  }

  return out;
}

function minifyValue(prop, rawVal, inKeyframes) {
  let v = rawVal.replace(/\s+/g, ' ').trim();
  if (!v) return '';

  // Remove spaces around ',', '/', '!' and inside non-math parens
  v = v
    .replace(/\s*,\s*/g, ',')
    .replace(/\s*!\s*important\b/gi, '!important')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')');

  // Shorten #RRGGBB -> #rgb
  v = v.replace(/#([0-9a-fA-F])\1([0-9a-fA-F])\2([0-9a-fA-F])\3(?![0-9a-fA-F_\w-])/g, (_, r, g, b) =>
    `#${r}${g}${b}`.toLowerCase()
  );

  // Shorten 0.5 -> .5
  v = v.replace(/(?<![\w.-])0+\.(\d+)/g, '.$1');

  const lowerProp = prop.toLowerCase();
  const isCustomProp = prop.startsWith('--');
  const isFlexProp = lowerProp === 'flex' || lowerProp === 'flex-basis';
  if (!inKeyframes && !isCustomProp && !isFlexProp) {
    v = foldZeroLengthsOutsideMathFns(v);
  }

  return v;
}

function minifyDeclarationBlock(rawBody, inKeyframes) {
  const decls = [];
  let start = 0;
  let parenDepth = 0;
  for (let i = 0; i <= rawBody.length; i++) {
    const ch = rawBody[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if ((ch === ';' && parenDepth === 0) || i === rawBody.length) {
      const part = rawBody.slice(start, i).trim();
      start = i + 1;
      if (!part) continue;
      const colonIdx = part.indexOf(':');
      if (colonIdx === -1) {
        decls.push(part.replace(/\s+/g, ' '));
        continue;
      }
      const prop = part.slice(0, colonIdx).trim();
      const val = minifyValue(prop, part.slice(colonIdx + 1), inKeyframes);
      decls.push(`${prop}:${val}`);
    }
  }
  return decls.join(';');
}

function classifyAtRule(prelude) {
  const m = prelude.match(/^@(?:-webkit-|-moz-|-o-)?([a-zA-Z-]+)/);
  if (!m) return 'decls';
  const name = m[1].toLowerCase();
  if (name === 'keyframes') return 'keyframes';
  if (RULE_BLOCK_AT_RULES.has(name)) return 'rules';
  return 'decls';
}

function minifyCssBlockList(masked, inKeyframes = false) {
  let out = '';
  let i = 0;
  const n = masked.length;

  while (i < n) {
    while (i < n && /\s/.test(masked[i])) i += 1;
    if (i >= n) break;

    const preludeStart = i;
    let parenDepth = 0;
    while (i < n) {
      const ch = masked[i];
      if (ch === '(') parenDepth += 1;
      else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
      else if (parenDepth === 0 && (ch === '{' || ch === ';')) break;
      i += 1;
    }

    const rawPrelude = masked.slice(preludeStart, i);
    const term = masked[i];

    if (term === ';') {
      const minPre = minifyPrelude(rawPrelude);
      if (minPre) out += `${minPre};`;
      i += 1;
      continue;
    }

    if (term !== '{') {
      const minPre = minifyPrelude(rawPrelude);
      if (minPre) out += minPre;
      break;
    }

    // Find matching '}'
    const bodyStart = i + 1;
    let braceDepth = 1;
    i += 1;
    while (i < n && braceDepth > 0) {
      if (masked[i] === '{') braceDepth += 1;
      else if (masked[i] === '}') braceDepth -= 1;
      i += 1;
    }
    const rawBody = masked.slice(bodyStart, Math.max(bodyStart, i - 1));
    const minPre = minifyPrelude(rawPrelude);
    const kind = minPre.startsWith('@') ? classifyAtRule(minPre) : 'decls';

    let minBody;
    if (kind === 'rules') {
      minBody = minifyCssBlockList(rawBody, inKeyframes);
    } else if (kind === 'keyframes') {
      minBody = minifyCssBlockList(rawBody, true);
    } else {
      minBody = minifyDeclarationBlock(rawBody, inKeyframes);
    }

    out += `${minPre}{${minBody}}`;
  }

  return out;
}

export function minifyCss(source) {
  if (typeof source !== 'string' || source.length === 0) return '';
  const { masked, literals } = extractLiteralsAndStripComments(source);
  const minified = minifyCssBlockList(masked, false);
  const restored = minified.replace(/\u0000L(\d+)\u0000/g, (_, idx) => literals[Number(idx)]);
  return `${restored}\n`;
}

export function minifyHtml(source) {
  if (typeof source !== 'string' || source.length === 0) return '';
  const preserved = [];
  const masked = source.replace(/<(pre|script|style)\b[\s\S]*?<\/\1>/gi, (m) => {
    const idx = preserved.length;
    preserved.push(m);
    return `\u0000H${idx}\u0000`;
  });
  const minified = masked
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/>\s+</g, '><')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const restored = minified.replace(/\u0000H(\d+)\u0000/g, (_, idx) => preserved[Number(idx)]);
  return `${restored}\n`;
}
