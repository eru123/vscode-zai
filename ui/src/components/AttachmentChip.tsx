import type { AttachmentRef } from '../../../src/chat/types';
import { basename } from '../lib/format';

const ICONS: Record<AttachmentRef['kind'], string> = {
  file: 'codicon-file',
  selection: 'codicon-selection',
  diagnostics: 'codicon-warning',
  git: 'codicon-git-branch',
};

interface AttachmentChipProps {
  attachment: AttachmentRef;
  onRemove?: () => void;
}

/** A pinned file/selection/diagnostics/diff chip. Removable only in the composer. */
export default function AttachmentChip({ attachment, onRemove }: AttachmentChipProps) {
  const label = attachment.kind === 'file' && attachment.path ? basename(attachment.path) : attachment.label;
  const title = attachment.path ?? attachment.label;
  return (
    <span className={onRemove ? 'composer-chip' : 'message-attachment'} title={title}>
      <i className={`codicon ${ICONS[attachment.kind]}`} aria-hidden="true" />
      <span className="chip-label">{label}</span>
      {onRemove && (
        <button type="button" className="chip-remove" onClick={onRemove} aria-label={`Remove ${label}`}>
          <i className="codicon codicon-close" aria-hidden="true" />
        </button>
      )}
    </span>
  );
}
