interface JumpToLatestProps {
  onClick: () => void;
}

/** The floating "↓ Jump to latest" shown while the user is scrolled away from a streaming reply. */
export default function JumpToLatest({ onClick }: JumpToLatestProps) {
  return (
    <button type="button" className="jump-latest" aria-label="Jump to latest" title="Jump to latest" onClick={onClick}>
      <i className="codicon codicon-arrow-down" aria-hidden="true" />
      <span>Jump to latest</span>
    </button>
  );
}
