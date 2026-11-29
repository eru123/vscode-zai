import { useState } from 'react';
import type { ToolCallRecord } from '../../../src/chat/types';
import { parseDiff, prettyToolArgs, summarizeToolArgs, toolFileLinks, truncate } from '../lib/format';

const PREVIEW_CHARS = 800;

interface ToolCardProps {
  call: ToolCallRecord;
  onOpenFile: (path: string, line?: number) => void;
}

export default function ToolCard({ call, onOpenFile }: ToolCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const statusIcon =
    call.status === 'running'
      ? 'codicon-loading codicon-modifier-spin'
      : call.status === 'error'
        ? 'codicon-error'
        : 'codicon-check';
  const summary = summarizeToolArgs(call.name, call.args);
  const links = toolFileLinks(call.details);
  const diff = typeof call.details?.diff === 'string' ? parseDiff(call.details.diff) : null;
  const result = call.result ?? '';
  const preview = showAll ? result : truncate(result, PREVIEW_CHARS);
  const canExpandResult = result.length > PREVIEW_CHARS;

  return (
    <div className="tool-card">
      <button
        type="button"
        className="tool-header"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <i className={`codicon ${statusIcon} tool-status-${call.status}`} aria-hidden="true" />
        <span className="tool-name">{call.name}</span>
        <span className="tool-summary">{summary}</span>
        <i className={`codicon codicon-chevron-${expanded ? 'down' : 'right'} tool-chevron`} aria-hidden="true" />
      </button>
      {links.length > 0 && (
        <div className="tool-links">
          {links.map((link, index) => (
            <button
              key={`${link.path}-${link.line ?? ''}-${index}`}
              type="button"
              className="file-link"
              title={link.path}
              onClick={() => onOpenFile(link.path, link.line)}
            >
              <i className="codicon codicon-file-code" aria-hidden="true" />
              <span>{link.path}</span>
            </button>
          ))}
        </div>
      )}
      {expanded && (
        <div className="tool-body">
          <span className="tool-section-label">Input</span>
          <pre className="tool-pre">{prettyToolArgs(call.args)}</pre>
          {diff && diff.length > 0 && (
            <>
              <span className="tool-section-label">Changes</span>
              <pre className="diff">
                {diff.map((line, index) => (
                  <span key={index} className={`diff-line ${line.kind}`}>
                    {line.text || ' '}
                  </span>
                ))}
              </pre>
            </>
          )}
          {call.status === 'running' ? (
            <span className="tool-running">
              <i className="codicon codicon-loading codicon-modifier-spin" aria-hidden="true" />
              Waiting for result…
            </span>
          ) : (
            <>
              <span className="tool-section-label">{call.status === 'error' ? 'Error' : 'Result'}</span>
              <pre className={`tool-pre${call.status === 'error' ? ' tool-error' : ''}`}>{preview || '(empty)'}</pre>
              {canExpandResult && (
                <button type="button" className="show-more" onClick={() => setShowAll((value) => !value)}>
                  {showAll ? 'Show less' : 'Show more'}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
