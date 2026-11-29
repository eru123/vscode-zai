import { useEffect, useMemo, useRef } from 'react';
import { highlightCodeBlocks } from '../lib/highlight';
import { renderMarkdown } from '../lib/markdown';

interface MarkdownProps {
  source: string;
  /** Skip syntax highlighting while tokens are still arriving; it runs once done. */
  streaming?: boolean;
  className?: string;
}

export default function Markdown({ source, streaming = false, className }: MarkdownProps) {
  const ref = useRef<HTMLDivElement>(null);
  const html = useMemo(() => renderMarkdown(source), [source]);

  useEffect(() => {
    if (ref.current) {
      highlightCodeBlocks(ref.current, streaming);
    }
  }, [html, streaming]);

  return (
    <div
      ref={ref}
      className={className ? `markdown ${className}` : 'markdown'}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
