import type { EditSummary } from '../../../src/chat/protocol';
import { stripSharedRoot } from '../lib/format';

interface ChangesCardProps {
  edits: EditSummary[];
  /** The undo was sent; the button waits for the host to answer. */
  pending: boolean;
  /** A turn is running; the host would refuse the undo until it ends. */
  disabled?: boolean;
  onOpenFile: (path: string) => void;
  onUndo: () => void;
}

/** The files one reply changed, each openable, with one button that reverts the lot. */
export default function ChangesCard({ edits, pending, disabled = false, onOpenFile, onUndo }: ChangesCardProps) {
  const labels = stripSharedRoot(edits.map((edit) => edit.path));
  const created = edits.filter((edit) => edit.created).length;
  const added = edits.reduce((total, edit) => total + edit.added, 0);
  const removed = edits.reduce((total, edit) => total + edit.removed, 0);
  const summary = `${edits.length} file${edits.length === 1 ? '' : 's'} changed${created > 0 ? `, ${created} new` : ''}`;

  return (
    <section className="changes-card" aria-label="Files changed">
      <div className="changes-header">
        <i className="codicon codicon-diff" aria-hidden="true" />
        <span className="changes-summary">{summary}</span>
        <span className="changes-total" title={`${added} lines added, ${removed} removed`}>
          +{added} −{removed}
        </span>
      </div>
      <ul className="changes-list">
        {edits.map((edit, index) => (
          <li key={`${edit.path}-${index}`} className="changes-row">
            <button type="button" className="changes-file" title={edit.path} onClick={() => onOpenFile(edit.path)}>
              <i className={`codicon ${edit.created ? 'codicon-add' : 'codicon-file'}`} aria-hidden="true" />
              <span>{labels[index] ?? edit.path}</span>
            </button>
            <span className="changes-counts">
              {edit.created && <span className="changes-created">new</span>}
              <span className="changes-added">+{edit.added}</span>
              <span className="changes-removed">−{edit.removed}</span>
            </span>
          </li>
        ))}
      </ul>
      <button type="button" className="changes-undo" onClick={onUndo} disabled={pending || disabled}>
        <i
          className={`codicon ${pending ? 'codicon-loading codicon-modifier-spin' : 'codicon-discard'}`}
          aria-hidden="true"
        />
        Undo all
      </button>
    </section>
  );
}
