import { useEffect, useState } from 'react';
import type { SubagentEntry } from '../store';
import Markdown from './Markdown';
import ToolCard from './ToolCard';

const STATUS_ICON: Record<SubagentEntry['status'], string> = {
  running: 'codicon-loading codicon-modifier-spin',
  done: 'codicon-pass',
  error: 'codicon-error',
  cancelled: 'codicon-circle-slash',
};

interface SubagentCardProps {
  agent: SubagentEntry;
  onOpenFile: (path: string, line?: number) => void;
}

/**
 * One sub-agent: a header with its name, status and whether the reply waited
 * for it, then (collapsed while it runs, open once it is done) its prompt, a
 * compact transcript and the report it came back with.
 */
export default function SubagentCard({ agent, onOpenFile }: SubagentCardProps) {
  const [open, setOpen] = useState(false);
  const [reasoningOpen, setReasoningOpen] = useState(false);
  const running = agent.status === 'running';

  // The report opens itself when the agent finishes; a click still wins after that.
  useEffect(() => {
    if (!running) {
      setOpen(true);
    }
  }, [running]);

  const hasReasoning = agent.reasoning.trim().length > 0;
  const hasText = agent.text.trim().length > 0;
  const waiting = running && !hasReasoning && !hasText && agent.calls.length === 0;

  return (
    <section className={`subagent-card subagent-${agent.status}`} aria-label={`Sub-agent ${agent.name}`}>
      <button type="button" className="subagent-header" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <i className={`codicon ${STATUS_ICON[agent.status]} subagent-status`} aria-hidden="true" />
        <span className="subagent-title">Sub-agent · {agent.name}</span>
        <span className="subagent-badge">{agent.wait ? 'waits for it' : 'in the background'}</span>
        <i className={`codicon codicon-chevron-${open ? 'down' : 'right'} subagent-chevron`} aria-hidden="true" />
      </button>
      {open && (
        <div className="subagent-body">
          {agent.prompt.length > 0 && <p className="subagent-prompt">{agent.prompt}</p>}
          <div className="subagent-transcript">
            {hasReasoning && (
              <div className="thinking">
                <button
                  type="button"
                  className="thinking-toggle"
                  aria-expanded={reasoningOpen}
                  onClick={() => setReasoningOpen((value) => !value)}
                >
                  <i className={`codicon codicon-chevron-${reasoningOpen ? 'down' : 'right'}`} aria-hidden="true" />
                  <span>Thinking</span>
                </button>
                {reasoningOpen && (
                  <div className="thinking-body">
                    <pre>{agent.reasoning}</pre>
                  </div>
                )}
              </div>
            )}
            {hasText && (
              <div className="assistant-text subagent-text">
                <Markdown source={agent.text} streaming={running} />
              </div>
            )}
            {agent.calls.map((call) => (
              <ToolCard key={call.id} call={call} onOpenFile={onOpenFile} />
            ))}
            {waiting && (
              <div className="streaming-indicator">
                <i className="codicon codicon-loading codicon-modifier-spin" aria-hidden="true" />
                <span>Working…</span>
              </div>
            )}
          </div>
          {agent.error && (
            <div className="error-banner" role="alert">
              <i className="codicon codicon-error" aria-hidden="true" />
              <span>{agent.error}</span>
            </div>
          )}
          {agent.report && (
            <blockquote className="subagent-report">
              <Markdown source={agent.report} />
            </blockquote>
          )}
        </div>
      )}
    </section>
  );
}
