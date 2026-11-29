import { useMemo, useState } from 'react';
import { copyTextToClipboard, highlightToHtml, languageKnown } from '../lib/highlight';
import { basename } from '../lib/format';

export interface DiffCounts {
  added: number;
  removed: number;
}

interface CodeBlockProps {
  code: string;
  /** The fence's language, when it named one. */
  language: string;
  /** The file the fence names, when it named one; enables the footer. */
  path: string | undefined;
  /** Lines added and removed, when an edit tool reported them for this path. */
  counts: DiffCounts | undefined;
  /** False while tokens are still arriving, so highlighting waits for the whole block. */
  streaming?: boolean;
  /** The footer was rejected earlier for this block. */
  footerDismissed?: boolean;
  onCopy?: () => void;
  onApply?: (path: string, code: string, language: string) => void;
  onViewDiff?: (path: string, code: string) => void;
  onReject?: () => void;
}

/**
 * One fenced block as a card: a header with the path (or the language) and a
 * copy button, +/- counts when an edit reported them, the highlighted code,
 * and, for a block that names a file, Apply / View diff / Reject.
 */
export default function CodeBlock({
  code,
  language,
  path,
  counts,
  streaming = false,
  footerDismissed = false,
  onCopy,
  onApply,
  onViewDiff,
  onReject,
}: CodeBlockProps) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  // Highlighting a half-arrived block wastes work and flickers; plain text until the stream ends.
  const highlighted = !streaming && languageKnown(language);
  const html = useMemo(() => (streaming ? undefined : highlightToHtml(code, language)), [code, language, streaming]);

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(code);
    setFailed(!ok);
    setCopied(true);
    onCopy?.();
    window.setTimeout(() => setCopied(false), 1500);
  };

  const showFooter = Boolean(path && onApply && onViewDiff && onReject && !footerDismissed);
  const label = path ? basename(path) : language || 'text';

  return (
    <div className="code-block" data-path={path}>
      <div className="code-block-header">
        <i className={`codicon ${path ? 'codicon-file-code' : 'codicon-code'}`} aria-hidden="true" />
        {path ? (
          <>
            <span className="code-block-path" title={path}>
              {path}
            </span>
            {language && <span className="code-block-lang">{language}</span>}
          </>
        ) : (
          <span className="code-block-lang">{label}</span>
        )}
        {counts && (
          <span className="code-block-counts" aria-label={`${counts.added} lines added, ${counts.removed} removed`}>
            <span className="diff-added">+{counts.added}</span>
            <span className="diff-removed">−{counts.removed}</span>
          </span>
        )}
        <button
          type="button"
          className="icon-button code-copy"
          aria-label={copied ? (failed ? 'Copy failed' : 'Copied') : 'Copy code'}
          title={copied ? (failed ? 'Copy failed' : 'Copied') : 'Copy code'}
          onClick={() => void handleCopy()}
        >
          <i className={`codicon ${copied ? (failed ? 'codicon-close' : 'codicon-check') : 'codicon-copy'}`} aria-hidden="true" />
        </button>
      </div>
      <pre className="code-block-body">
        {html !== undefined ? (
          <code
            className={`${highlighted ? 'hljs ' : ''}language-${language || 'text'}`}
            dangerouslySetInnerHTML={{ __html: html }}
          />
        ) : (
          <code className={`language-${language || 'text'}`}>{code}</code>
        )}
      </pre>
      {showFooter && (
        <div className="code-block-footer" role="group" aria-label={`Actions for ${path}`}>
          <button type="button" className="primary-button" onClick={() => onApply?.(path!, code, language)}>
            <i className="codicon codicon-check" aria-hidden="true" />
            Apply
          </button>
          <button type="button" className="secondary-button" onClick={() => onViewDiff?.(path!, code)}>
            <i className="codicon codicon-diff" aria-hidden="true" />
            View diff
          </button>
          <button type="button" className="text-button" onClick={() => onReject?.()}>
            Reject
          </button>
        </div>
      )}
    </div>
  );
}
