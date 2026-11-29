import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import type { AttachmentRef } from '../../../src/chat/types';
import AttachmentChip from './AttachmentChip';

export interface SlashCommand {
  name: string;
  description: string;
}

const BUILTIN_COMMANDS: SlashCommand[] = [
  { name: 'new', description: 'Start a new chat' },
  { name: 'clear', description: 'Clear this chat and start over' },
  { name: 'help', description: 'Show what ZAI can do' },
  { name: 'compact', description: 'Summarize and shorten this chat' },
  { name: 'index', description: 'Show the codebase index status' },
  { name: 'review', description: 'Review the current changes' },
  { name: 'export', description: 'Export this chat' },
  { name: 'model', description: 'Switch model: /model <id>' },
  { name: 'mode', description: 'Switch mode: /mode ask|agent' },
];

/** Image types the composer accepts, by paste or by the file picker. */
const IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const IMAGE_ACCEPT = IMAGE_MIME_TYPES.join(',');

function isImageFile(file: File): boolean {
  return IMAGE_MIME_TYPES.includes(file.type);
}

/** The image as a `data:` URL, which is what the attachment schema can carry today. */
function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error(`could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

/**
 * An image as the attachment shape the protocol parses today: a file ref
 * whose content is the data URL. The host tells image content apart with
 * `isImageAttachment` and describes it before the turn.
 */
function imageAttachment(name: string, dataUrl: string): AttachmentRef {
  return { kind: 'file', label: name, content: dataUrl };
}

interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSend: (text: string, attachments: AttachmentRef[]) => void;
  onStop: () => void;
  onNewSession: () => void;
  busy: boolean;
  attachments: AttachmentRef[];
  onAddAttachment: (attachment: AttachmentRef) => void;
  onRemoveAttachment: (index: number) => void;
  onPickFile: () => void;
  customCommands: string[];
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  disabled?: boolean;
}

export default function Composer({
  value,
  onChange,
  onSend,
  onStop,
  onNewSession,
  busy,
  attachments,
  onAddAttachment,
  onRemoveAttachment,
  onPickFile,
  customCommands,
  inputRef,
  disabled = false,
}: ComposerProps) {
  const localRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = inputRef ?? localRef;
  const imageInputRef = useRef<HTMLInputElement>(null);
  const [highlighted, setHighlighted] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);

  const commands = useMemo(() => {
    const seen = new Set(BUILTIN_COMMANDS.map((command) => command.name));
    const custom = customCommands
      .filter((name) => !seen.has(name))
      .map((name) => ({ name, description: 'Custom prompt' }));
    return [...BUILTIN_COMMANDS, ...custom];
  }, [customCommands]);

  const slashActive = value.startsWith('/') && !/\s/.test(value);
  const token = slashActive ? value.slice(1).toLowerCase() : '';
  const filtered = slashActive ? commands.filter((command) => command.name.toLowerCase().startsWith(token)) : [];
  const popupOpen = slashActive && !slashDismissed && filtered.length > 0;

  useEffect(() => {
    setSlashDismissed(false);
    setHighlighted(0);
  }, [token]);

  useEffect(() => {
    const element = textareaRef.current;
    if (!element) {
      return;
    }
    element.style.height = '0px';
    element.style.height = `${Math.min(element.scrollHeight, 180)}px`;
  }, [value, textareaRef]);

  const hasSelection = attachments.some((attachment) => attachment.kind === 'selection');
  const hasDiagnostics = attachments.some((attachment) => attachment.kind === 'diagnostics');

  const submit = () => {
    const text = value.trim();
    if (busy) {
      onStop();
      return;
    }
    if (!text && attachments.length === 0) {
      return;
    }
    if (text === '/new' || text === '/clear') {
      onNewSession();
      onChange('');
      return;
    }
    onSend(text, attachments);
    onChange('');
  };

  const choose = (command: SlashCommand) => {
    if (command.name === 'new' || command.name === 'clear') {
      onNewSession();
      onChange('');
      return;
    }
    onSend(`/${command.name}`, attachments);
    onChange('');
  };

  const toggle = (attachment: AttachmentRef, present: boolean) => {
    if (present) {
      const index = attachments.findIndex((item) => item.kind === attachment.kind);
      if (index >= 0) {
        onRemoveAttachment(index);
      }
      return;
    }
    onAddAttachment(attachment);
  };

  const addImageFiles = async (files: readonly File[]) => {
    for (const file of files) {
      if (!isImageFile(file)) {
        continue;
      }
      try {
        onAddAttachment(imageAttachment(file.name, await readAsDataUrl(file)));
      } catch {
        // An unreadable image is skipped; the composer keeps working.
      }
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData?.files ?? []).filter(isImageFile);
    if (files.length === 0) {
      return;
    }
    // A screenshot carries no text; take the image instead of pasting nothing.
    event.preventDefault();
    void addImageFiles(files);
  };

  const handleImagesPicked = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    // Reset so picking the same image twice still fires a change.
    event.target.value = '';
    void addImageFiles(files);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape' && popupOpen) {
      event.preventDefault();
      setSlashDismissed(true);
      return;
    }
    if (popupOpen && filtered.length > 0 && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      setHighlighted((index) =>
        event.key === 'ArrowDown' ? (index + 1) % filtered.length : (index - 1 + filtered.length) % filtered.length,
      );
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      if (event.nativeEvent.isComposing) {
        return;
      }
      event.preventDefault();
      if (busy) {
        onStop();
        return;
      }
      if (popupOpen && filtered.length > 0) {
        choose(filtered[highlighted] ?? filtered[0]);
        return;
      }
      submit();
    }
  };

  const activeCommand = filtered[highlighted] ?? filtered[0];

  return (
    <div className="composer">
      {attachments.length > 0 && (
        <div className="composer-chips" aria-label="Attachments">
          {attachments.map((attachment, index) => (
            <AttachmentChip
              key={`${attachment.kind}-${attachment.label}-${index}`}
              attachment={attachment}
              onRemove={() => onRemoveAttachment(index)}
            />
          ))}
        </div>
      )}
      <div className="composer-input-wrap">
        {popupOpen && (
          <div className="slash-popup" role="listbox" id="slash-commands" aria-label="Slash commands">
            {filtered.map((command, index) => (
              <button
                key={command.name}
                id={`slash-${command.name}`}
                type="button"
                role="option"
                aria-selected={index === highlighted}
                className="slash-option"
                onMouseEnter={() => setHighlighted(index)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(command)}
              >
                <span className="slash-name">/{command.name}</span>
                <span className="slash-desc">{command.description}</span>
              </button>
            ))}
          </div>
        )}
        <textarea
          ref={textareaRef}
          className="composer-input"
          value={value}
          rows={1}
          placeholder="Ask ZAI anything…"
          aria-label="Message ZAI"
          aria-expanded={popupOpen}
          aria-controls={popupOpen ? 'slash-commands' : undefined}
          aria-activedescendant={popupOpen && activeCommand ? `slash-${activeCommand.name}` : undefined}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
        />
      </div>
      <div className="composer-actions">
        <button
          type="button"
          className="composer-action"
          onClick={onPickFile}
          aria-label="Add file"
          title="Add file"
          disabled={disabled}
        >
          <i className="codicon codicon-new-file" aria-hidden="true" />
          <span className="composer-action-label">Add file</span>
        </button>
        <input
          ref={imageInputRef}
          type="file"
          accept={IMAGE_ACCEPT}
          multiple
          hidden
          onChange={handleImagesPicked}
          aria-label="Image files"
        />
        <button
          type="button"
          className="composer-action"
          onClick={() => imageInputRef.current?.click()}
          aria-label="Add image"
          title="Add image, or paste a screenshot into the message"
          disabled={disabled}
        >
          <i className="codicon codicon-device-camera" aria-hidden="true" />
          <span className="composer-action-label">Add image</span>
        </button>
        <button
          type="button"
          className="composer-toggle"
          aria-pressed={hasSelection}
          aria-label="Attach current selection"
          title="Attach current selection"
          onClick={() => toggle({ kind: 'selection', label: 'Selection' }, hasSelection)}
          disabled={disabled}
        >
          <i className="codicon codicon-selection" aria-hidden="true" />
          <span className="composer-action-label">Selection</span>
        </button>
        <button
          type="button"
          className="composer-toggle"
          aria-pressed={hasDiagnostics}
          aria-label="Attach current diagnostics"
          title="Attach current diagnostics"
          onClick={() => toggle({ kind: 'diagnostics', label: 'Problems' }, hasDiagnostics)}
          disabled={disabled}
        >
          <i className="codicon codicon-warning" aria-hidden="true" />
          <span className="composer-action-label">Diagnostics</span>
        </button>
        <span className="composer-hint">Enter to send · Shift+Enter for newline</span>
        <button
          type="button"
          className={`send-button${busy ? ' stop' : ''}`}
          aria-label={busy ? 'Stop generating' : 'Send message'}
          title={busy ? 'Stop generating' : 'Send message'}
          onClick={busy ? onStop : submit}
          disabled={disabled || (!busy && value.trim().length === 0 && attachments.length === 0)}
        >
          <i className={`codicon ${busy ? 'codicon-debug-stop' : 'codicon-send'}`} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
