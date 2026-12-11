/**
 * Zero-dependency CSS & HTML minifier for yt-hyperopt build pipeline.
 * Preserves strings, url(...) verbatim, descendant pseudo selectors inside
 * @media/@supports, calc()/min()/max()/clamp(), @keyframes, custom properties,
 * and flex/flex-basis 0px units.
 */

const ZERO_UNIT_RE = /(^|[\s,:(])([+-]?)0(?:px|em|rem|ex|ch|vw|vh|vmin|vmax|cm|mm|in|pt|pc)(?=$|[\s,;)!])/gi;
const LEADING_ZERO_RE = /(^|[\s,:(])([+-]?)0+(\.\d+)/g;
const HEX6_RE = /#([0-9a-f])\1([0-9a-f])\2([0-9a-f])\3\b/gi;

function maskProtected(css) {
  const slots = [];
  let out = '';
  let i = 0;
  const n = css.length;

  while (i < n) {
    const ch = css[i];

    // Block comments
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      out += ' ';
      continue;
    }

    // Quoted strings (verbatim)
    if (ch === '"' || ch === '\'') {
      const quote = ch;
      const start = i;
      i++;
      while (i < n) {
        if (css[i] === '\\') {
          i += 2;
          continue;
        }
        if (css[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      const idx = slots.length;
      slots.push(css.slice(start, i));
      out += `\u0000P${idx}\u0000`;
      continue;
    }

    // url(...) (verbatim)
    if (
      (ch === 'u' || ch === 'U') &&
      css.slice(i, i + 4).toLowerCase() === 'url(' &&
      (i === 0 || !/[a-zA-Z0-9_-]/.test(css[i - 1]))
    ) {
      const start = i;
      i += 4;
      let depth = 1;
      while (i < n && depth > 0) {
        const c = css[i];
        if (c === '\\') {
          i += 2;
          continue;
        }
        if (c === '"' || c === '\'') {
          const q = c;
          i++;
          while (i < n) {
            if (css[i] === '\\') {
              i += 2;
              continue;
            }
            if (css[i] === q) {
              i++;
              break;
            }
            i++;
          }
          continue;
        }
        if (c === '(') depth++;
        else if (c === ')') depth--;
        i++;
      }
      const idx = slots.length;
      slots.push(css.slice(start, i));
      out += `\u0000P${idx}\u0000`;
      continue;
    }

    out += ch;
    i++;
  }

  return { masked: out, slots };
}

function unmaskProtected(str, slots) {
  return str.replace(/\u0000P(\d+)\u0000/g, (_, idx) => slots[Number(idx)]);
}

function minifySelector(sel) {
  let s = sel.trim().replace(/\s+/g, ' ');
  // Remove spaces around combinators >, +, ~, and commas — NEVER strip space before ':'!
  s = s.replace(/\s*([>+~,])\s*/g, '$1');
  // Remove spaces inside attribute selectors [ a = b ] and around parens in :is( .a, .b )
  s = s.replace(/\(\s+/g, '(').replace(/\s+\)/g, ')');
  s = s.replace(/\[\s+/g, '[').replace(/\s+\]/g, ']');
  return s;
}

function minifyAtPrelude(prelude) {
  let s = prelude.trim().replace(/\s+/g, ' ');
  // Inside @media / @supports / @container parens, strip space around ':'
  s = s.replace(/\(\s*/g, '(').replace(/\s*\)/g, ')');
  s = s.replace(/\s*,\s*/g, ',');
  // Strip spaces around ':' inside (...) feature expressions
  let out = '';
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(') {
      depth++;
      out += ch;
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
      out += ch;
    } else if (ch === ':' && depth > 0) {
      while (out.endsWith(' ')) out = out.slice(0, -1);
      out += ':';
      while (s[i + 1] === ' ') i++;
    } else {
      out += ch;
    }
  }
  return out.trim();
}

function minifyValue(prop, rawVal, inKeyframes) {
  let val = rawVal.trim().replace(/\s+/g, ' ');
  if (!val) return '';

  const isCustomProp = prop.startsWith('--');
  const lowerProp = prop.toLowerCase();
  const isFlexZeroSensitive = lowerProp === 'flex' || lowerProp === 'flex-basis';

  // Mask calc()/min()/max()/clamp() calls so 0px and +/- spacing inside them remain intact
  const mathSlots = [];
  val = val.replace(/\b(calc|min|max|clamp)\(/gi, (m, fn, offset, full) => {
    return m;
  });

  // Walk to extract nested calc/min/max/clamp blocks properly
  let withMathMasked = '';
  let i = 0;
  while (i < val.length) {
    const m = /^(calc|min|max|clamp)\(/i.exec(val.slice(i));
    if (m && (i === 0 || !/[a-zA-Z0-9_-]/.test(val[i - 1]))) {
      const start = i;
      i += m[0].length;
      let depth = 1;
      while (i < val.length && depth > 0) {
        if (val[i] === '(') depth++;
        else if (val[i] === ')') depth--;
        i++;
      }
      const inner = val.slice(start, i).replace(/\s*,\s*/g, ',').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')');
      const idx = mathSlots.length;
      mathSlots.push(inner);
      withMathMasked += `\u0000M${idx}\u0000`;
      continue;
    }
    withMathMasked += val[i];
    i++;
  }
  val = withMathMasked;

  // Compact commas, parens, and !important
  val = val.replace(/\s*,\s*/g, ',');
  val = val.replace(/\(\s+/g, '(').replace(/\s+\)/g, ')');
  val = val.replace(/\s*!\s*important\b/gi, '!important');

  // Shorten #aabbcc -> #abc
  val = val.replace(HEX6_RE, '#$1$2$3');

  // Drop leading zeros on decimals (0.5 -> .5)
  val = val.replace(LEADING_ZERO_RE, '$1$2$3');

  // Safe 0<unit> -> 0 stripping
  if (!isCustomProp && !inKeyframes && !isFlexZeroSensitive) {
    // Run twice to handle adjacent zero lengths separated by single space/comma
    val = val.replace(ZERO_UNIT_RE, '$10').replace(ZERO_UNIT_RE, '$10');
  }

  val = val.replace(/\u0000M(\d+)\u0000/g, (_, idx) => mathSlots[Number(idx)]);
  return val;
}

function minifyDeclarationBlock(body, inKeyframes) {
  const decls = [];
  let start = 0;
  let parenDepth = 0;
  for (let i = 0; i <= body.length; i++) {
    const ch = i < body.length ? body[i] : ';';
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === ';' && parenDepth === 0) {
      const chunk = body.slice(start, i).trim();
      start = i + 1;
      if (!chunk) continue;
      const colonIdx = chunk.indexOf(':');
      if (colonIdx === -1) {
        decls.push(chunk.replace(/\s+/g, ' '));
        continue;
      }
      const prop = chunk.slice(0, colonIdx).trim();
      const rawVal = chunk.slice(colonIdx + 1);
      const minVal = minifyValue(prop, rawVal, inKeyframes);
      if (prop && minVal !== '') {
        decls.push(`${prop}:${minVal}`);
      }
    }
  }
  return decls.join(';');
}

const NESTED_AT_RULES = new Set([
  '@media',
  '@supports',
  '@container',
  '@layer',
  '@document',
  '@scope',
  '@starting-style',
  '@keyframes',
  '@-webkit-keyframes',
  '@-moz-keyframes',
]);

function minifyStylesheet(src, inKeyframes = false) {
  let out = '';
  let i = 0;
  const n = src.length;

  while (i < n) {
    while (i < n && /\s/.test(src[i])) i++;
    if (i >= n) break;

    const start = i;
    let parenDepth = 0;
    while (i < n && !(parenDepth === 0 && (src[i] === '{' || src[i] === ';'))) {
      if (src[i] === '(') parenDepth++;
      else if (src[i] === ')') parenDepth = Math.max(0, parenDepth - 1);
      i++;
    }

    if (i >= n) {
      const rem = src.slice(start).trim();
      if (rem) out += rem.replace(/\s+/g, ' ');
      break;
    }

    const header = src.slice(start, i).trim();
    if (src[i] === ';') {
      i++;
      if (header) out += `${minifyAtPrelude(header)};`;
      continue;
    }

    // Consume balanced '{ ... }'
    i++; // skip '{'
    const bodyStart = i;
    let braceDepth = 1;
    while (i < n && braceDepth > 0) {
      if (src[i] === '{') braceDepth++;
      else if (src[i] === '}') braceDepth--;
      i++;
    }
    const body = src.slice(bodyStart, i - 1);

    if (header.startsWith('@')) {
      const atName = (header.match(/^@[a-zA-Z-]+/) || [''])[0].toLowerCase();
      const isKf = atName === '@keyframes' || atName === '@-webkit-keyframes' || atName === '@-moz-keyframes';
      const minHeader = minifyAtPrelude(header);
      if (NESTED_AT_RULES.has(atName) || body.includes('{')) {
        const minBody = minifyStylesheet(body, inKeyframes || isKf);
        out += `${minHeader}{${minBody}}`;
      } else {
        const minBody = minifyDeclarationBlock(body, inKeyframes);
        out += `${minHeader}{${minBody}}`;
      }
    } else {
      const minSel = minifySelector(header);
      const minBody = minifyDeclarationBlock(body, inKeyframes);
      if (minBody) {
        out += `${minSel}{${minBody}}`;
      }
    }
  }

  return out;
}

export function minifyCss(source) {
  if (!source) return '';
  const { masked, slots } = maskProtected(String(source));
  const minified = minifyStylesheet(masked, false);
  return unmaskProtected(minified, slots);
}

export function minifyHtml(source) {
  if (!source) return '';
  const slots = [];
  let s = String(source);

  // Preserve <pre>, <script>, <style>, <textarea> verbatim
  s = s.replace(/<(pre|script|style|textarea)\b[^>]*>[\s\S]*?<\/\1>/gi, (m) => {
    const idx = slots.length;
    slots.push(m);
    return `\u0000H${idx}\u0000`;
  });

  // Remove HTML comments
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  // Collapse whitespace sequences inside tags and between tags
  s = s.replace(/\s+/g, ' ');
  s = s.replace(/>\s+</g, '><');
  s = s.replace(/\s+\/>/g, '/>');
  s = s.trim();

  return s.replace(/\u0000H(\d+)\u0000/g, (_, idx) => slots[Number(idx)]);
}
