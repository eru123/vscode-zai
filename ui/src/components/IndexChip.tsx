import type { IndexStatus } from '../../../src/chat/types';

const LABELS: Record<IndexStatus['state'], string> = {
  off: 'Index off',
  idle: 'Index idle',
  indexing: 'Indexing…',
  ready: 'Index ready',
  error: 'Index error',
};

interface IndexChipProps {
  index: IndexStatus | null;
  onRebuild: () => void;
}

export default function IndexChip({ index, onRebuild }: IndexChipProps) {
  if (!index) {
    return null;
  }
  const clickable = index.state === 'error' || index.state === 'ready';
  const files =
    index.state === 'ready' && typeof index.files === 'number' ? ` · ${index.files.toLocaleString()} files` : '';
  const text = `${LABELS[index.state]}${files}`;
  const tooltip =
    index.message ?? (clickable ? 'Click to rebuild the code index.' : LABELS[index.state]);

  return (
    <button
      type="button"
      className={`chip${index.state === 'error' ? ' quota-error' : ''}`}
      title={tooltip}
      aria-label={tooltip}
      aria-disabled={!clickable}
      onClick={() => {
        if (clickable) {
          onRebuild();
        }
      }}
    >
      {index.state === 'indexing' && (
        <i className="codicon codicon-loading codicon-modifier-spin" aria-hidden="true" />
      )}
      {text}
    </button>
  );
}
