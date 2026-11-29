import DOMPurify from 'dompurify';
import { marked } from 'marked';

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

/** Markdown to sanitized HTML. Everything the model writes is untrusted. */
export function renderMarkdown(source: string): string {
  if (!source.trim()) {
    return '';
  }
  let raw: string;
  try {
    raw = marked.parse(source, { async: false, gfm: true, breaks: true });
  } catch {
    raw = `<p>${escapeHtml(source)}</p>`;
  }
  return DOMPurify.sanitize(raw, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'form', 'input', 'iframe', 'object', 'embed'],
  });
}
