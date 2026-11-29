import { useState } from 'react';
import type { ToolCallRecord } from '../../../src/chat/types';
import { plural, summarizeToolGroup } from '../lib/format';
import ToolCard from './ToolCard';

interface ToolGroupProps {
  /** Consecutive tool calls of one reply, in order, with no prose between them. */
  calls: ToolCallRecord[];
  onOpenFile: (path: string, line?: number) => void;
}

/**
 * The tool calls between two pieces of prose, collapsed into one bordered row:
 * "✓ Read 3 files, searched 1 symbol ›". A running step shows a spinner in
 * place of the check; a failed one an error icon and "N steps failed".
 * Expanding lists the ToolCards with their args, results, links and diffs.
 */
export default function ToolGroup({ calls, onOpenFile }: ToolGroupProps) {
  const [expanded, setExpanded] = useState(false);
  const summary = summarizeToolGroup(calls);
  const statusIcon = summary.running
    ? 'codicon-loading codicon-modifier-spin'
    : summary.failed > 0
      ? 'codicon-error'
      : 'codicon-check';
  const statusClass = summary.running ? 'running' : summary.failed > 0 ? 'error' : 'done';
  const text = summary.failed > 0 ? `${summary.text}, ${plural(summary.failed, 'step')} failed` : summary.text;

  return (
    <div className="tool-group">
      <button
        type="button"
        className="tool-group-header"
        aria-expanded={expanded}
        aria-label={`${text}. Show details`}
        onClick={() => setExpanded((value) => !value)}
      >
        <i className={`codicon ${statusIcon} tool-group-status tool-group-${statusClass}`} aria-hidden="true" />
        <span className="tool-group-summary">{text}</span>
        <i className={`codicon codicon-chevron-${expanded ? 'down' : 'right'} tool-group-chevron`} aria-hidden="true" />
      </button>
      {expanded && (
        <div className="tool-group-body">
          {calls.map((call) => (
            <ToolCard key={call.id} call={call} onOpenFile={onOpenFile} />
          ))}
        </div>
      )}
    </div>
  );
}
