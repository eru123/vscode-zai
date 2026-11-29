import type { SessionSummary } from '../../../src/chat/session';
import { formatShortTime } from '../lib/format';

export interface SuggestionAttachment {
  kind: 'selection' | 'diagnostics';
  label: string;
  path?: string;
}

interface EmptyStateProps {
  apiKeySet: boolean;
  /** Problems in the active file, when the host reported a count. */
  diagnostics: number;
  hasSelection: boolean;
  selectionLabel: string;
  selectionPath: string | undefined;
  sessions: SessionSummary[];
  onSuggestion: (prompt: string, attachments: SuggestionAttachment[]) => void;
  onOpenSession: (id: string) => void;
  onRequestApiKey: () => void;
}

interface Suggestion {
  title: string;
  description: string;
  icon: string;
  prompt: (context: EmptyStateProps) => string;
  attachments: (context: EmptyStateProps) => SuggestionAttachment[];
}

/** The four starting points, each a title and one line of description. */
const SUGGESTIONS: Suggestion[] = [
  {
    title: 'Explain selection',
    description: 'What does this code do?',
    icon: 'codicon-eye',
    prompt: ({ hasSelection, selectionPath }) =>
      hasSelection
        ? `Explain this selection from #${selectionPath}: what it does, and anything worth knowing about it.`
        : 'Explain the open file: what it does, how it is structured, and anything worth knowing about it.',
    attachments: ({ hasSelection, selectionLabel, selectionPath }) =>
      hasSelection ? [{ kind: 'selection', label: selectionLabel, path: selectionPath }] : [],
  },
  {
    title: 'Fix problems',
    description: 'Clean up the diagnostics',
    icon: 'codicon-warning',
    prompt: ({ hasSelection, selectionPath }) =>
      hasSelection
        ? `Fix the problems in this selection from #${selectionPath}. Explain each fix briefly.`
        : 'Fix the problems in the open file. Explain each fix briefly.',
    attachments: () => [{ kind: 'diagnostics', label: 'Problems' }],
  },
  {
    title: 'Write tests',
    description: 'For the open file',
    icon: 'codicon-beaker',
    prompt: ({ hasSelection, selectionPath }) =>
      hasSelection
        ? `Write tests for this selection from #${selectionPath}. Follow the project's existing test conventions.`
        : 'Write tests for the open file. Follow the project\'s existing test conventions.',
    attachments: ({ hasSelection, selectionLabel, selectionPath }) =>
      hasSelection ? [{ kind: 'selection', label: selectionLabel, path: selectionPath }] : [],
  },
  {
    title: 'Refactor',
    description: 'Clean up the selection',
    icon: 'codicon-wand',
    prompt: ({ hasSelection, selectionPath }) =>
      hasSelection
        ? `Refactor this selection from #${selectionPath}: simplify it without changing behaviour.`
        : 'Refactor the open file: simplify it without changing behaviour.',
    attachments: ({ hasSelection, selectionLabel, selectionPath }) =>
      hasSelection ? [{ kind: 'selection', label: selectionLabel, path: selectionPath }] : [],
  },
];

/** What a blank chat shows: a greeting, four suggestions, and the last few chats. */
export default function EmptyState({
  apiKeySet,
  diagnostics,
  hasSelection,
  selectionLabel,
  selectionPath,
  sessions,
  onSuggestion,
  onOpenSession,
  onRequestApiKey,
}: EmptyStateProps) {
  const context: EmptyStateProps = {
    apiKeySet,
    diagnostics,
    hasSelection,
    selectionLabel,
    selectionPath,
    sessions,
    onSuggestion,
    onOpenSession,
    onRequestApiKey,
  };
  const recent = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 3);
  const fixDescription =
    diagnostics > 0 ? `${diagnostics} ${diagnostics === 1 ? 'problem' : 'problems'} in this file` : 'No problems in this file';

  return (
    <div className="empty-state">
      <div className="empty-hero">
        <div className="empty-tile" aria-hidden="true">
          <i className="codicon codicon-sparkle" />
        </div>
        <h2>What are we working on?</h2>
        <p>Ask about your code, or switch to Agent to let ZAI edit files.</p>
      </div>
      {!apiKeySet && (
        <div className="callout" role="status">
          <i className="codicon codicon-key" aria-hidden="true" />
          <span>No API key yet. Connect your GLM Coding Plan key to start chatting.</span>
          <button type="button" className="primary-button" onClick={onRequestApiKey}>
            Set API key
          </button>
        </div>
      )}
      <div className="suggestions" aria-label="Suggestions">
        {SUGGESTIONS.map((suggestion) => (
          <button
            key={suggestion.title}
            type="button"
            className="suggestion"
            onClick={() => onSuggestion(suggestion.prompt(context), suggestion.attachments(context))}
          >
            <span className="suggestion-head">
              <i className={`codicon ${suggestion.icon}`} aria-hidden="true" />
              <span className="suggestion-title">{suggestion.title}</span>
            </span>
            <span className="suggestion-desc">
              {suggestion.title === 'Fix problems' ? fixDescription : suggestion.description}
            </span>
          </button>
        ))}
      </div>
      {recent.length > 0 && (
        <div className="recent" aria-label="Recent chats">
          <div className="recent-label">Recent</div>
          <div className="recent-list">
            {recent.map((session) => (
              <button
                key={session.id}
                type="button"
                className="recent-row"
                title={session.title}
                onClick={() => onOpenSession(session.id)}
              >
                <i className="codicon codicon-comment-discussion" aria-hidden="true" />
                <span className="recent-title">{session.title}</span>
                <span className="recent-time">{formatShortTime(session.updatedAt)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
