import { useMemo, useState } from 'react';
import type { EditSummary } from '../../../src/chat/protocol';
import type { AssistantMessage, AssistantStep, ChatMode } from '../../../src/chat/session';
import type { ToolCallRecord } from '../../../src/chat/types';
import { formatTokens, parseDiff } from '../lib/format';
import ChangesCard from './ChangesCard';
import Markdown from './Markdown';
import ToolGroup from './ToolGroup';
import type { DiffCounts } from './CodeBlock';

interface AssistantMessageViewProps {
  message: AssistantMessage;
  /** True while this message is still streaming from the host. */
  live?: boolean;
  /** The session's mode and model, used when the reply does not carry its own. */
  sessionMode?: ChatMode;
  sessionModel?: string;
  /** The files this reply changed so far; the card under the steps offers to undo them. */
  changes?: EditSummary[];
  undoPending?: boolean;
  onUndo?: () => void;
  onOpenFile: (path: string, line?: number) => void;
  /** Apply / View diff for a fenced file in the reply. */
  onApplyCode?: (path: string, code: string, language: string) => void;
  onViewDiff?: (path: string, code: string) => void;
  dismissedFooters?: string[];
  onDismissFooter?: (key: string) => void;
}

const MODE_LABEL: Record<ChatMode, string> = { ask: 'Ask', agent: 'Agent' };

/** Prose, thinking or tools, in the order the reply produced them. */
type Block =
  | { kind: 'thinking'; step: AssistantStep }
  | { kind: 'text'; step: AssistantStep }
  | { kind: 'tools'; calls: ToolCallRecord[] }
  | { kind: 'waiting'; step: AssistantStep };

/** Lays the reply out as blocks, merging tool calls that follow one another with no prose between. */
export function layoutBlocks(steps: readonly AssistantStep[], live: boolean): Block[] {
  const blocks: Block[] = [];
  steps.forEach((step, index) => {
    const hasReasoning = Boolean(step.reasoning) && step.reasoning!.trim().length > 0;
    const hasText = step.text.trim().length > 0;
    if (hasReasoning) {
      blocks.push({ kind: 'thinking', step });
    }
    if (hasText) {
      blocks.push({ kind: 'text', step });
    }
    if (step.toolCalls.length > 0) {
      const previous = blocks.at(-1);
      if (previous && previous.kind === 'tools') {
        previous.calls.push(...step.toolCalls);
      } else {
        blocks.push({ kind: 'tools', calls: [...step.toolCalls] });
      }
    }
    // Only the newest step can be the one everyone is waiting on.
    if (live && !hasReasoning && !hasText && step.toolCalls.length === 0 && index === steps.length - 1) {
      blocks.push({ kind: 'waiting', step });
    }
  });
  return blocks;
}

/**
 * Lines added and removed per file, counted from the diffs the edit tools
 * reported. When a tool gives only a total for one file, that total is used.
 */
export function diffCountsFromCalls(calls: readonly ToolCallRecord[]): Record<string, DiffCounts> {
  const out: Record<string, DiffCounts> = {};
  const bump = (path: string, added: number, removed: number) => {
    const current = out[path] ?? { added: 0, removed: 0 };
    out[path] = { added: current.added + added, removed: current.removed + removed };
  };
  for (const call of calls) {
    if (call.name !== 'edit_file' && call.name !== 'write_file') {
      continue;
    }
    const details = call.details ?? {};
    const diffs = details.diffs;
    if (diffs && typeof diffs === 'object') {
      for (const [path, diff] of Object.entries(diffs as Record<string, unknown>)) {
        if (typeof diff !== 'string') {
          continue;
        }
        const lines = parseDiff(diff);
        // A unified diff's "+++ file" / "--- file" headers are not changes.
        const isHeader = (line: { text: string; kind: string }) =>
          (line.kind === 'added' && line.text.startsWith('+++')) || (line.kind === 'removed' && line.text.startsWith('---'));
        bump(
          path,
          lines.filter((line) => line.kind === 'added' && !isHeader(line)).length,
          lines.filter((line) => line.kind === 'removed' && !isHeader(line)).length,
        );
      }
      continue;
    }
    const path = typeof details.path === 'string' ? details.path : undefined;
    if (path && typeof details.added === 'number' && typeof details.removed === 'number') {
      bump(path, details.added, details.removed);
    }
  }
  return out;
}

export default function AssistantMessageView({
  message,
  live = false,
  sessionMode,
  sessionModel,
  changes,
  undoPending = false,
  onUndo,
  onOpenFile,
  onApplyCode,
  onViewDiff,
  dismissedFooters,
  onDismissFooter,
}: AssistantMessageViewProps) {
  const usage = message.usage;
  const hasUsage = usage !== undefined && (usage.promptTokens !== undefined || usage.completionTokens !== undefined);
  const blocks = useMemo(() => layoutBlocks(message.steps, live), [message.steps, live]);
  const diffCounts = useMemo(() => diffCountsFromCalls(message.steps.flatMap((step) => step.toolCalls)), [message.steps]);
  const model = message.model ?? sessionModel;
  const mode = message.mode ?? sessionMode;

  return (
    <article className="message assistant" aria-label="ZAI response">
      <div className="assistant-meta">
        <span className="assistant-name">ZAI</span>
        {model && (
          <>
            <span className="meta-dot" aria-hidden="true">
              ·
            </span>
            <span className="assistant-model">{model}</span>
          </>
        )}
        {mode && (
          <>
            <span className="meta-dot" aria-hidden="true">
              ·
            </span>
            <span className="assistant-mode">{MODE_LABEL[mode]}</span>
          </>
        )}
      </div>
      <div className="assistant-steps">
        {blocks.map((block, index) => {
          switch (block.kind) {
            case 'thinking':
              return <ThinkingBlock key={`t-${index}`} text={block.step.reasoning!} />;
            case 'text':
              return (
                <div
                  key={`x-${index}`}
                  className="assistant-text"
                  aria-live={live ? 'polite' : undefined}
                  aria-atomic="false"
                >
                  <Markdown
                    source={block.step.text}
                    streaming={live}
                    diffCounts={diffCounts}
                    dismissedFooters={dismissedFooters}
                    onApplyCode={onApplyCode}
                    onViewDiff={onViewDiff}
                    onDismissFooter={onDismissFooter}
                  />
                </div>
              );
            case 'tools':
              return <ToolGroup key={`c-${index}`} calls={block.calls} onOpenFile={onOpenFile} />;
            case 'waiting':
              return (
                <div key={`w-${index}`} className="streaming-indicator">
                  <i className="codicon codicon-loading codicon-modifier-spin" aria-hidden="true" />
                  <span>Thinking…</span>
                </div>
              );
            default:
              return null;
          }
        })}
      </div>
      {changes && changes.length > 0 && onUndo && (
        <ChangesCard edits={changes} pending={undoPending} disabled={live} onOpenFile={onOpenFile} onUndo={onUndo} />
      )}
      {message.error && (
        <div className="error-banner" role="alert">
          <i className="codicon codicon-error" aria-hidden="true" />
          <span>{message.error}</span>
        </div>
      )}
      {message.cancelled && (
        <div className="cancelled-label">
          <i className="codicon codicon-circle-slash" aria-hidden="true" />
          <span>Stopped</span>
        </div>
      )}
      {hasUsage && (
        <div className="usage-footer">
          <i className="codicon codicon-graph" aria-hidden="true" />
          <span>
            In {formatTokens(usage.promptTokens ?? 0)} · Out {formatTokens(usage.completionTokens ?? 0)} tokens
          </span>
        </div>
      )}
    </article>
  );
}

/** The model's reasoning, collapsed to a quiet row until asked for. */
function ThinkingBlock({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="thinking">
      <button type="button" className="thinking-toggle" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <i className={`codicon codicon-chevron-${open ? 'down' : 'right'}`} aria-hidden="true" />
        <span>Thinking</span>
      </button>
      {open && (
        <div className="thinking-body">
          <pre>{text}</pre>
        </div>
      )}
    </div>
  );
}
