import { useMemo } from 'react';
import { renderMarkdown, splitCodeBlocks, type FenceBlock } from '../lib/markdown';
import CodeBlock, { type DiffCounts } from './CodeBlock';

interface MarkdownProps {
  source: string;
  /** Skip syntax highlighting while tokens are still arriving; it runs once done. */
  streaming?: boolean;
  className?: string;
  /** Lines added/removed per file path, from the reply's edit tool cards. */
  diffCounts?: Record<string, DiffCounts>;
  /** Footer keys (path#index) the user rejected. */
  dismissedFooters?: string[];
  onApplyCode?: (path: string, code: string, language: string) => void;
  onViewDiff?: (path: string, code: string) => void;
  onDismissFooter?: (key: string) => void;
}

/**
 * Markdown body of an assistant step. Prose goes through marked + DOMPurify as
 * HTML; fenced code blocks come out of that HTML as React `CodeBlock` cards so
 * they can carry a copy button and an Apply / View diff / Reject footer.
 */
export default function Markdown({
  source,
  streaming = false,
  className,
  diffCounts,
  dismissedFooters,
  onApplyCode,
  onViewDiff,
  onDismissFooter,
}: MarkdownProps) {
  const parts = useMemo(() => {
    const fences: FenceBlock[] = [];
    const html = renderMarkdown(source, { fences });
    return { ...splitCodeBlocks(html, fences), fences };
  }, [source]);

  let fenceIndex = -1;
  return (
    <div className={className ? `markdown ${className}` : 'markdown'}>
      {parts.segments.map((segment, index) => {
        if (typeof segment === 'string') {
          return segment.trim() ? <span key={index} dangerouslySetInnerHTML={{ __html: segment }} /> : null;
        }
        const fence = parts.fences[segment];
        if (!fence) {
          return null;
        }
        const n = ++fenceIndex;
        const key = `${fence.path ?? fence.language}#${n}`;
        return (
          <CodeBlock
            key={key}
            code={fence.code}
            language={fence.language}
            path={fence.path}
            counts={fence.path ? diffCounts?.[fence.path] : undefined}
            streaming={streaming}
            footerDismissed={dismissedFooters?.includes(key) ?? false}
            onApply={onApplyCode}
            onViewDiff={onViewDiff}
            onReject={onDismissFooter ? () => onDismissFooter(key) : undefined}
          />
        );
      })}
    </div>
  );
}
