import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import cpp from 'highlight.js/lib/languages/cpp';
import css from 'highlight.js/lib/languages/css';
import go from 'highlight.js/lib/languages/go';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import githubCss from 'highlight.js/styles/github.css?raw';
import githubDarkCss from 'highlight.js/styles/github-dark.css?raw';

// Only the common languages, so the bundle stays small.
const languages: Array<[string[], Parameters<typeof hljs.registerLanguage>[1]]> = [
  [['javascript', 'js'], javascript],
  [['typescript', 'ts'], typescript],
  [['python', 'py'], python],
  [['json'], json],
  [['bash', 'sh', 'shell', 'zsh'], bash],
  [['css'], css],
  [['xml', 'html', 'svg'], xml],
  [['markdown', 'md'], markdown],
  [['yaml', 'yml'], yaml],
  [['sql'], sql],
  [['go'], go],
  [['rust', 'rs'], rust],
  [['java'], java],
  [['cpp', 'c', 'cc', 'c++'], cpp],
];

for (const [names, definition] of languages) {
  for (const name of names) {
    hljs.registerLanguage(name, definition);
  }
}

hljs.configure({ ignoreUnescapedHTML: true });

const THEME_STYLE_ID = 'zai-highlight-theme';

function isDarkTheme(): boolean {
  const body = document.body;
  const kind =
    body.getAttribute('data-vscode-theme-kind') ??
    document.documentElement.getAttribute('data-vscode-theme-kind') ??
    '';
  if (kind === 'light' || kind === 'high-contrast-light') {
    return false;
  }
  if (kind === 'dark' || kind === 'high-contrast' || kind === 'highContrast') {
    return true;
  }
  return (
    body.classList.contains('vscode-dark') ||
    body.classList.contains('vscode-high-contrast') ||
    document.documentElement.classList.contains('vscode-dark')
  );
}

/** Installs the highlight.js theme matching the current VS Code theme kind. */
export function applyHighlightTheme(): void {
  let style = document.getElementById(THEME_STYLE_ID) as HTMLStyleElement | null;
  if (!style) {
    style = document.createElement('style');
    style.id = THEME_STYLE_ID;
    document.head.appendChild(style);
  }
  const css = isDarkTheme() ? githubDarkCss : githubCss;
  if (style.textContent !== css) {
    style.textContent = css;
  }
}

/** Watches theme changes on the webview body; returns an unsubscribe function. */
export function watchHighlightTheme(): () => void {
  applyHighlightTheme();
  const observer = new MutationObserver(applyHighlightTheme);
  const options = { attributes: true, attributeFilter: ['data-vscode-theme-kind', 'class'] };
  observer.observe(document.body, options);
  observer.observe(document.documentElement, options);
  return () => observer.disconnect();
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy path.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand('copy');
    document.body.removeChild(area);
    return copied;
  } catch {
    return false;
  }
}

/**
 * Decorates the code blocks of a rendered markdown tree: a language label,
 * a copy button, and syntax colors. Safe to call again as the HTML changes.
 */
export function highlightCodeBlocks(root: HTMLElement, streaming = false): void {
  root.querySelectorAll<HTMLPreElement>('pre').forEach((pre) => {
    const code = pre.querySelector<HTMLElement>('code');
    const match = code?.className.match(/language-([\w+#.-]+)/);
    const language = match?.[1] ?? '';

    if (code && !streaming && language && hljs.getLanguage(language) && code.dataset.highlighted !== 'yes') {
      try {
        hljs.highlightElement(code);
      } catch {
        // Highlighting is cosmetic; leave the plain text in place.
      }
    }

    if (pre.querySelector('.code-header')) {
      return;
    }
    const header = document.createElement('div');
    header.className = 'code-header';
    const label = document.createElement('span');
    label.className = 'code-lang';
    label.textContent = language || 'text';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'code-copy';
    button.setAttribute('aria-label', 'Copy code');
    const icon = document.createElement('i');
    icon.className = 'codicon codicon-copy';
    icon.setAttribute('aria-hidden', 'true');
    button.appendChild(icon);
    button.addEventListener('click', () => {
      void copyText(code?.textContent ?? '').then((copied) => {
        button.classList.add('copied');
        button.setAttribute('aria-label', copied ? 'Copied' : 'Copy failed');
        icon.className = copied ? 'codicon codicon-check' : 'codicon codicon-close';
        window.setTimeout(() => {
          button.classList.remove('copied');
          button.setAttribute('aria-label', 'Copy code');
          icon.className = 'codicon codicon-copy';
        }, 1500);
      });
    });
    header.append(label, button);
    pre.prepend(header);
  });
}
