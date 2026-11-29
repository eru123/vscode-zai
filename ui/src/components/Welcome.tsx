const SUGGESTIONS = [
  'Explain the structure of this project',
  'Find where authentication is handled',
  'Write tests for the selected code',
  'Review my current changes',
];

interface WelcomeProps {
  apiKeySet: boolean;
  onPickSuggestion: (text: string) => void;
  onRequestApiKey: () => void;
}

export default function Welcome({ apiKeySet, onPickSuggestion, onRequestApiKey }: WelcomeProps) {
  return (
    <div className="welcome">
      <div>
        <h2>How can I help?</h2>
        <p>
          Ask about this codebase, or switch to <strong>Agent</strong> mode to let ZAI read files, run
          commands, and make edits across the workspace.
        </p>
      </div>
      {!apiKeySet && (
        <div className="callout" role="status">
          <i className="codicon codicon-key" aria-hidden="true" />
          <span>No API key yet. Connect your GLM Coding Plan key to start chatting.</span>
          <button type="button" className="primary" onClick={onRequestApiKey}>
            Set API key
          </button>
        </div>
      )}
      <div className="suggestions">
        {SUGGESTIONS.map((suggestion) => (
          <button
            key={suggestion}
            type="button"
            className="suggestion"
            onClick={() => onPickSuggestion(suggestion)}
          >
            {suggestion}
          </button>
        ))}
      </div>
    </div>
  );
}
