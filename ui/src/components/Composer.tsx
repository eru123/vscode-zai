import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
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
