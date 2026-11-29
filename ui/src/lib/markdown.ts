import DOMPurify from 'dompurify';
import { marked, Renderer } from 'marked';
import { parseFenceInfo } from './format';

marked.setOptions({ gfm: true, breaks: true });

// Markdown links must leave the webview instead of replacing it.
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A' && node.getAttribute('href')) {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
});

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** One fenced code block lifted out of the rendered HTML, to be drawn as a React card. */
export interface FenceBlock {
  code: string;
  language: string;
  path: string | undefined;
}

export interface RenderOptions {
  /** When given, fenced blocks are collected here and replaced by placeholders in the HTML. */
  fences?: FenceBlock[];
  /** True while tokens still arrive; the caller decides when to highlight. */
  streaming?: boolean;
}

const PLACEHOLDER = /<div data-zai-code="(\d+)"><\/div>/g;

/**
 * Markdown to sanitized HTML. Everything the model writes is untrusted.
 * Fenced code blocks become `<div data-zai-code="N"></div>` placeholders (N
 * indexes into `options.fences`) so React can draw them as CodeBlock cards.
 */
export function renderMarkdown(source: string, options: RenderOptions = {}): string {
  if (!source.trim()) {
    return '';
  }
  const fences = options.fences;
  let raw: string;
  try {
    if (fences) {
      const renderer = new Renderer();
      renderer.code = ({ text, lang }) => {
        const info = parseFenceInfo(lang);
        fences.push({ code: text.replace(/\n$/, ''), language: info.language, path: info.path });
        return `<div data-zai-code="${fences.length - 1}"></div>`;
      };
      raw = marked.parse(source, { async: false, gfm: true, breaks: true, renderer });
    } else {
      raw = marked.parse(source, { async: false, gfm: true, breaks: true });
    }
  } catch {
    raw = `<p>${escapeHtml(source)}</p>`;
  }
  return DOMPurify.sanitize(raw, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'form', 'input', 'iframe', 'object', 'embed'],
  });
}

export interface SplitResult {
  /** HTML strings and placeholder indexes, in document order. */
  segments: Array<string | number>;
  fences: FenceBlock[];
}

/** Cuts the sanitized HTML at its code placeholders. */
export function splitCodeBlocks(html: string, fences: FenceBlock[] = []): SplitResult {
  const segments: Array<string | number> = [];
  let last = 0;
  for (const match of html.matchAll(PLACEHOLDER)) {
    const start = match.index ?? 0;
    if (start > last) {
      segments.push(html.slice(last, start));
    }
    segments.push(Number(match[1]));
    last = start + match[0].length;
  }
  if (last < html.length) {
    segments.push(html.slice(last));
  }
  return { segments, fences };
}
