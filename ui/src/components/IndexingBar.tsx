import type { IndexStatus } from '../../../src/chat/types';

interface IndexingBarProps {
  index: IndexStatus | null;
}

/** The line under the header while the index crawls: a progress bar and "Indexing workspace · N of M files". */
export default function IndexingBar({ index }: IndexingBarProps) {
  if (!index || index.state !== 'indexing') {
    return null;
  }
  const determinate = typeof index.indexed === 'number' && typeof index.total === 'number' && index.total > 0;
  const percent = determinate ? Math.max(0, Math.min(100, (index.indexed! / index.total!) * 100)) : 0;
  const label = determinate
    ? `Indexing workspace · ${index.indexed!.toLocaleString()} of ${index.total!.toLocaleString()} files`
    : typeof index.files === 'number'
      ? `Indexing workspace · ${index.files.toLocaleString()} files`
      : 'Indexing workspace';
  return (
    <div className="indexing-bar" role="status" aria-label={label}>
      <div
        className={`indexing-track${determinate ? '' : ' indeterminate'}`}
        role="progressbar"
        aria-label="Indexing workspace"
        {...(determinate ? { 'aria-valuenow': Math.round(percent), 'aria-valuemin': 0, 'aria-valuemax': 100 } : {})}
      >
        <div className="indexing-fill" style={determinate ? { width: `${percent}%` } : undefined} />
      </div>
      <span className="indexing-label">{label}</span>
    </div>
  );
}
