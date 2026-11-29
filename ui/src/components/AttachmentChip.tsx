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

function isImageDataUrl(value: string | undefined): value is string {
  return value !== undefined && value.startsWith('data:image/');
}

/**
 * The image's data URL when the attachment carries one, else undefined. The
 * `preview` field wins: when it is present `content` holds the description the
 * model reads instead of the bytes. Mirrors the host's `isImageAttachment`.
 */
function imageDataUrl(attachment: AttachmentRef): string | undefined {
  if (isImageDataUrl(attachment.preview)) {
    return attachment.preview;
  }
  return isImageDataUrl(attachment.content) ? attachment.content : undefined;
}

/** A pinned file/selection/diagnostics/diff chip; image chips show a thumbnail. Removable only in the composer. */
export default function AttachmentChip({ attachment, onRemove }: AttachmentChipProps) {
  const dataUrl = imageDataUrl(attachment);
  const label = attachment.kind === 'file' && attachment.path ? basename(attachment.path) : attachment.label;
  // With a preview, the content is the description the model reads: a better tooltip than the path,
  // which the label already names.
  const description =
    attachment.preview !== undefined && !isImageDataUrl(attachment.content) ? attachment.content : undefined;
  const title = description ?? attachment.path ?? label;
  return (
    <span className={onRemove ? 'composer-chip' : 'message-attachment'} title={title}>
      {dataUrl ? (
        // The webview CSP allows img-src data:, so the thumbnail needs no protocol change.
        <img
          className="chip-thumb"
          src={dataUrl}
          alt=""
          style={{ maxHeight: 40, maxWidth: 160, borderRadius: 4, display: 'block' }}
        />
      ) : (
        <i className={`codicon ${ICONS[attachment.kind]}`} aria-hidden="true" />
      )}
      <span className="chip-label">{label}</span>
      {onRemove && (
        <button type="button" className="chip-remove" onClick={onRemove} aria-label={`Remove ${label}`} title={`Remove ${label}`}>
          <i className="codicon codicon-close" aria-hidden="true" />
        </button>
      )}
    </span>
  );
}
