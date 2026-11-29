import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import type { ChatMode } from '../../../src/chat/session';
import type { AttachmentRef } from '../../../src/chat/types';
import type { MenuKind } from '../store';
import AttachmentChip from './AttachmentChip';
import ModeMenu from './ModeMenu';
import ModelMenu from './ModelMenu';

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

const MODE_LABEL: Record<ChatMode, string> = { ask: 'Ask', agent: 'Agent' };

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

/** True when the text ends in an "@" that starts a word: the file-picker trigger. */
export function endsWithMention(value: string): boolean {
  return /(^|\s)@$/.test(value);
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
  mode: ChatMode;
  model: string;
  models: string[];
  onMode: (mode: ChatMode) => void;
  onModel: (model: string) => void;
  /** The open menu, shared with the header so only one shows at a time. */
  openMenu: MenuKind | null;
  onToggleMenu: (menu: MenuKind) => void;
  onCloseMenus: () => void;
  /** The editor has a selection, so the dashed "+ Selection" chip is offered. */
  selectionAvailable?: boolean;
  /** The usage meters and hint drawn under the card. */
  footer?: ReactNode;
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
  mode,
  model,
  models,
  onMode,
  onModel,
  openMenu,
  onToggleMenu,
  onCloseMenus,
  selectionAvailable = false,
  footer,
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
    // Grow with the text; CSS caps the height at ten rows and turns on scrolling.
    element.style.height = '0px';
    element.style.height = `${element.scrollHeight}px`;
  }, [value, textareaRef]);

  const hasSelection = attachments.some((attachment) => attachment.kind === 'selection');
  const hasDiagnostics = attachments.some((attachment) => attachment.kind === 'diagnostics');
  const canSend = value.trim().length > 0 || attachments.length > 0;
  const hasContext = attachments.length > 0 || (selectionAvailable && !hasSelection);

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

  const handleChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const next = event.target.value;
    // "@" opening a word asks for a file instead of staying in the text.
    if (endsWithMention(next)) {
      onChange(next.slice(0, -1));
      onPickFile();
      return;
    }
    onChange(next);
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
  const modeOpen = openMenu === 'mode';
  const modelOpen = openMenu === 'model';

  return (
    <div className="composer">
      <div className="composer-card">
        {hasContext && (
          <div className="composer-chips" aria-label="Attachments">
            {attachments.map((attachment, index) => (
              <AttachmentChip
                key={`${attachment.kind}-${attachment.label}-${index}`}
                attachment={attachment}
                onRemove={() => onRemoveAttachment(index)}
              />
            ))}
            {selectionAvailable && !hasSelection && (
              <button
                type="button"
                className="composer-chip composer-chip-add"
                aria-label="Add selection"
                title="Attach the current selection"
                onClick={() => onAddAttachment({ kind: 'selection', label: 'Selection' })}
              >
                <i className="codicon codicon-selection" aria-hidden="true" />
                <span className="chip-label">+ Selection</span>
              </button>
            )}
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
            rows={2}
            placeholder="Ask, or type @ to add context"
            aria-label="Message ZAI"
            aria-expanded={popupOpen}
            aria-controls={popupOpen ? 'slash-commands' : undefined}
            aria-activedescendant={popupOpen && activeCommand ? `slash-${activeCommand.name}` : undefined}
            disabled={disabled}
            onChange={handleChange}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
          />
        </div>
        <div className="composer-toolbar">
          <div className="composer-tools">
            <button
              type="button"
              className="icon-button composer-tool"
              onClick={onPickFile}
              aria-label="Add file"
              title="Add file"
              disabled={disabled}
            >
              <i className="codicon codicon-attach" aria-hidden="true" />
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
              className="icon-button composer-tool"
              onClick={() => imageInputRef.current?.click()}
              aria-label="Add image"
              title="Add image, or paste a screenshot into the message"
              disabled={disabled}
            >
              <i className="codicon codicon-file-media" aria-hidden="true" />
            </button>
            <button
              type="button"
              className={`icon-button composer-tool${hasDiagnostics ? ' pressed' : ''}`}
              aria-pressed={hasDiagnostics}
              aria-label="Attach current diagnostics"
              title="Attach current diagnostics"
              onClick={() => toggle({ kind: 'diagnostics', label: 'Problems' }, hasDiagnostics)}
              disabled={disabled}
            >
              <i className="codicon codicon-warning" aria-hidden="true" />
            </button>
          </div>
          <div className="composer-pickers">
            <div className="composer-menu-wrap">
              <button
                type="button"
                className="mode-button"
                aria-label={`Mode: ${MODE_LABEL[mode]}`}
                aria-haspopup="menu"
                aria-expanded={modeOpen}
                title="Switch mode"
                onClick={() => onToggleMenu('mode')}
              >
                {MODE_LABEL[mode]}
                <i className="codicon codicon-chevron-down" aria-hidden="true" />
              </button>
              {modeOpen && (
                <ModeMenu
                  mode={mode}
                  onSelect={onMode}
                  onClose={onCloseMenus}
                />
              )}
            </div>
            <div className="composer-menu-wrap">
              <button
                type="button"
                className="model-button"
                aria-label={`Model: ${model}`}
                aria-haspopup="menu"
                aria-expanded={modelOpen}
                title={`Model: ${model}`}
                onClick={() => onToggleMenu('model')}
              >
                <span className="model-label">{model}</span>
                <i className="codicon codicon-chevron-down" aria-hidden="true" />
              </button>
              {modelOpen && <ModelMenu model={model} models={models} onSelect={onModel} onClose={onCloseMenus} />}
            </div>
            <button
              type="button"
              className={`send-button${busy ? ' stop' : canSend ? '' : ' idle'}`}
              aria-label={busy ? 'Stop generating' : 'Send message'}
              title={busy ? 'Stop generating' : 'Send message'}
              onClick={busy ? onStop : submit}
              disabled={disabled || (!busy && !canSend)}
            >
              <i className={`codicon ${busy ? 'codicon-debug-stop' : 'codicon-arrow-up'}`} aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
      {footer}
    </div>
  );
}
