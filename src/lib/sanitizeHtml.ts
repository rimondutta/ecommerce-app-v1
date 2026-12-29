/**
 * Strict editorial HTML allowlist sanitizer implemented with a deterministic
 * character-level state scanner (no regex-based HTML tag filtering).
 *
 * Strips active content (`script`, `style`, `iframe`, `object`, `embed`, `svg`, `math`),
 * `on*` event attributes, inline `style`, `srcdoc`, and dangerous URI schemes (`javascript:`,
 * `vbscript:`, `data:`) while preserving safe formatting tags for blog articles.
 */

const ALLOWED_TAGS = new Set([
  'p',
  'br',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'blockquote',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'li',
  'a',
  'img',
  'hr',
  'code',
  'pre',
  'span',
  'div',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'figure',
  'figcaption',
]);

const VOID_TAGS = new Set(['br', 'hr', 'img']);

// Raw-content tags whose inner text/markup must also be discarded completely.
const DISCARD_CONTENT_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'svg',
  'math',
  'noscript',
  'template',
]);

const ALLOWED_ATTRS: Record<string, Set<string>> = {
  a: new Set(['href', 'title', 'target', 'rel']),
  img: new Set(['src', 'alt', 'title', 'width', 'height']),
};

const GLOBAL_ALLOWED_ATTRS = new Set(['class', 'id', 'aria-label']);

function escapeAttrValue(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeTextSegment(value: string): string {
  return value.replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function sanitizeHrefOrSrc(rawValue: string, attrName: string): string | null {
  const cleaned = rawValue.replace(/[\u0000-\u0020\u007F]/g, '').trim();
  if (!cleaned) return null;

  if (cleaned.startsWith('/') || cleaned.startsWith('#')) {
    return cleaned.startsWith('//') ? null : rawValue.trim();
  }

  try {
    const parsed = new URL(cleaned);
    const proto = parsed.protocol.toLowerCase();
    if (proto === 'https:' || proto === 'http:') {
      return parsed.href;
    }
    if (attrName === 'href' && proto === 'mailto:') {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

function parseAttributes(rawAttrs: string, tagName: string): string {
  const allowedForTag = ALLOWED_ATTRS[tagName];
  const result: string[] = [];
  let i = 0;
  const len = rawAttrs.length;

  while (i < len) {
    while (i < len && /[\s/]/.test(rawAttrs[i])) i++;
    if (i >= len) break;

    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(rawAttrs[i])) i++;
    const attrName = rawAttrs.slice(nameStart, i).toLowerCase();
    if (!attrName) break;

    while (i < len && /\s/.test(rawAttrs[i])) i++;

    let attrVal = '';
    if (rawAttrs[i] === '=') {
      i++;
      while (i < len && /\s/.test(rawAttrs[i])) i++;
      if (i < len && (rawAttrs[i] === '"' || rawAttrs[i] === "'")) {
        const quote = rawAttrs[i];
        i++;
        const valStart = i;
        while (i < len && rawAttrs[i] !== quote) i++;
        attrVal = rawAttrs.slice(valStart, i);
        if (i < len && rawAttrs[i] === quote) i++;
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(rawAttrs[i])) i++;
        attrVal = rawAttrs.slice(valStart, i);
      }
    }

    if (attrName.startsWith('on') || attrName === 'style' || attrName === 'srcdoc') {
      continue;
    }

    const isPermitted =
      Boolean(allowedForTag?.has(attrName)) || GLOBAL_ALLOWED_ATTRS.has(attrName);
    if (!isPermitted) continue;

    if (attrName === 'href' || attrName === 'src') {
      const safeUrl = sanitizeHrefOrSrc(attrVal, attrName);
      if (!safeUrl) continue;
      result.push(`${attrName}="${escapeAttrValue(safeUrl)}"`);
      continue;
    }

    if (attrName === 'target') {
      const cleanTarget = attrVal.toLowerCase();
      if (cleanTarget === '_blank') {
        result.push('target="_blank"');
      }
      continue;
    }

    if (attrName === 'width' || attrName === 'height') {
      if (/^\d{1,4}$/.test(attrVal.trim())) {
        result.push(`${attrName}="${attrVal.trim()}"`);
      }
      continue;
    }

    result.push(`${attrName}="${escapeAttrValue(attrVal)}"`);
  }

  if (tagName === 'a' && result.some((a) => a.startsWith('href='))) {
    if (!result.some((a) => a.startsWith('rel='))) {
      result.push('rel="noopener noreferrer"');
    }
  }

  return result.length > 0 ? ` ${result.join(' ')}` : '';
}

function readTagEnd(html: string, startAfterLt: number): number {
  let i = startAfterLt;
  const len = html.length;
  let quote: string | null = null;
  while (i < len) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
    i++;
  }
  return -1;
}

export function sanitizeEditorialHtml(rawHtml: string): string {
  if (!rawHtml || typeof rawHtml !== 'string') return '';

  const out: string[] = [];
  let skipUntilTag: string | null = null;
  let i = 0;
  const len = rawHtml.length;

  while (i < len) {
    const lt = rawHtml.indexOf('<', i);
    if (lt === -1) {
      if (!skipUntilTag) {
        out.push(escapeTextSegment(rawHtml.slice(i)));
      }
      break;
    }

    if (lt > i && !skipUntilTag) {
      out.push(escapeTextSegment(rawHtml.slice(i, lt)));
    }

    // Strip HTML comments safely
    if (rawHtml.startsWith('<!--', lt)) {
      const commentEnd = rawHtml.indexOf('-->', lt + 4);
      i = commentEnd === -1 ? len : commentEnd + 3;
      continue;
    }

    const gt = readTagEnd(rawHtml, lt + 1);
    if (gt === -1) {
      // Unclosed `<` — escape rest cleanly if not discarding
      if (!skipUntilTag) {
        out.push(escapeTextSegment(rawHtml.slice(lt)));
      }
      break;
    }

    const inside = rawHtml.slice(lt + 1, gt).trim();
    i = gt + 1;

    if (!inside || inside.startsWith('!') || inside.startsWith('?')) {
      continue;
    }

    const isClosing = inside.startsWith('/');
    const body = isClosing ? inside.slice(1).trim() : inside;
    const spaceIdx = body.search(/[\s/]/);
    const rawTagName = (spaceIdx === -1 ? body : body.slice(0, spaceIdx)).toLowerCase();

    if (!/^[a-z][a-z0-9-]*$/.test(rawTagName)) {
      continue;
    }

    if (skipUntilTag) {
      if (isClosing && rawTagName === skipUntilTag) {
        skipUntilTag = null;
      }
      continue;
    }

    if (!isClosing && DISCARD_CONTENT_TAGS.has(rawTagName)) {
      const selfClosing = inside.endsWith('/');
      if (!selfClosing) {
        skipUntilTag = rawTagName;
      }
      continue;
    }

    if (!ALLOWED_TAGS.has(rawTagName)) {
      continue;
    }

    if (isClosing) {
      if (!VOID_TAGS.has(rawTagName)) {
        out.push(`</${rawTagName}>`);
      }
      continue;
    }

    const attrPart = spaceIdx === -1 ? '' : body.slice(spaceIdx);
    const sanitizedAttrs = parseAttributes(attrPart, rawTagName);
    out.push(`<${rawTagName}${sanitizedAttrs}>`);
  }

  return out.join('');
}
