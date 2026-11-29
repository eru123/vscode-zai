import { useState } from 'react';
import type { EditSummary } from '../../../src/chat/protocol';
import type { AssistantMessage, AssistantStep } from '../../../src/chat/session';
import { formatTokens } from '../lib/format';
import ChangesCard from './ChangesCard';
import Markdown from './Markdown';
import ToolCard from './ToolCard';

interface AssistantMessageViewProps {
  message: AssistantMessage;
  /** True while this message is still streaming from the host. */
  live?: boolean;
  /** The files this reply changed so far; the card under the steps offers to undo them. */
  changes?: EditSummary[];
  undoPending?: boolean;
  onUndo?: () => void;
  onOpenFile: (path: string, line?: number) => void;
}

export default function AssistantMessageView({
  message,
  live = false,
  changes,
  undoPending = false,
  onUndo,
  onOpenFile,
}: AssistantMessageViewProps) {
  const usage = message.usage;
  const hasUsage = usage !== undefined && (usage.promptTokens !== undefined || usage.completionTokens !== undefined);
  return (
    <article className="message assistant" aria-label="ZAI response">
      <div className="assistant-meta">
        <i className="codicon codicon-sparkle" aria-hidden="true" />
        <span>ZAI</span>
        {live && <span className="assistant-live">generating</span>}
      </div>
      <div className="assistant-steps">
        {message.steps.map((step, index) => (
          <StepView key={index} step={step} live={live} onOpenFile={onOpenFile} />
        ))}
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

interface StepViewProps {
  step: AssistantStep;
  live: boolean;
  onOpenFile: (path: string, line?: number) => void;
}

function StepView({ step, live, onOpenFile }: StepViewProps) {
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const hasReasoning = !!step.reasoning && step.reasoning.trim().length > 0;
  const hasText = step.text.trim().length > 0;
  const waiting = live && !hasReasoning && !hasText && step.toolCalls.length === 0;

  return (
    <div className="assistant-step">
      {hasReasoning && (
        <div className="thinking">
          <button
            type="button"
            className="thinking-toggle"
            aria-expanded={thinkingOpen}
            onClick={() => setThinkingOpen((value) => !value)}
          >
            <i className={`codicon codicon-chevron-${thinkingOpen ? 'down' : 'right'}`} aria-hidden="true" />
            <span>Thinking</span>
          </button>
          {thinkingOpen && (
            <div className="thinking-body">
              <pre>{step.reasoning}</pre>
            </div>
          )}
        </div>
      )}
      {hasText && (
        <div className="assistant-text" aria-live={live ? 'polite' : undefined} aria-atomic="false">
          <Markdown source={step.text} streaming={live} />
        </div>
      )}
      {step.toolCalls.map((call) => (
        <ToolCard key={call.id} call={call} onOpenFile={onOpenFile} />
      ))}
      {waiting && (
        <div className="streaming-indicator">
          <i className="codicon codicon-loading codicon-modifier-spin" aria-hidden="true" />
          <span>Thinking…</span>
        </div>
      )}
    </div>
  );
}
