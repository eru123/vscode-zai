import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { SessionSummary } from '../../../src/chat/session';
import { formatRelativeTime } from '../lib/format';

interface SessionHistoryProps {
  sessions: SessionSummary[];
  currentId: string | undefined;
  onOpen: (id: string) => void;
  onDelete: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onExport: (id: string) => void;
  onNew: () => void;
  onClose: () => void;
}

export default function SessionHistory({
  sessions,
  currentId,
  onOpen,
  onDelete,
  onRename,
  onExport,
  onNew,
  onClose,
}: SessionHistoryProps) {
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const clickTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(clickTimer.current), []);

  const openLater = (id: string) => {
    window.clearTimeout(clickTimer.current);
    // Distinguish a single click from the double-click that starts a rename.
    clickTimer.current = window.setTimeout(() => onOpen(id), 200);
  };

  const startRename = (session: SessionSummary) => {
    window.clearTimeout(clickTimer.current);
    setConfirmingId(null);
    setRenamingId(session.id);
    setRenameValue(session.title);
  };

  const commitRename = () => {
    if (renamingId) {
      const title = renameValue.trim();
      if (title) {
        onRename(renamingId, title);
      }
    }
    setRenamingId(null);
    setRenameValue('');
  };

  const cancelRename = () => {
    setRenamingId(null);
    setRenameValue('');
  };

  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
      return;
    }
    const items = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('[data-session-item]') ?? []);
    if (items.length === 0) {
      return;
    }
    event.preventDefault();
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === 'ArrowDown' ? (current + 1) % items.length : (current - 1 + items.length) % items.length;
    items[next]?.focus();
  };

  return (
    <aside className="history-drawer" aria-label="Chat history">
      <div className="history-header">
        <button type="button" className="icon-button" aria-label="Close history" title="Close history" onClick={onClose}>
          <i className="codicon codicon-close" aria-hidden="true" />
        </button>
        <h2>Chats</h2>
        <button type="button" className="text-button" onClick={onNew}>
          <i className="codicon codicon-add" aria-hidden="true" />
          New chat
        </button>
      </div>
      <div className="history-list" ref={listRef} role="list" aria-label="Saved chats" onKeyDown={moveFocus}>
        {sessions.length === 0 && <p className="history-empty">No chats yet.</p>}
        {sessions.map((session) => (
          <div key={session.id} className="session-row" role="listitem">
            {renamingId === session.id ? (
              <input
                className="rename-input"
                autoFocus
                value={renameValue}
                aria-label="Rename chat"
                onChange={(event) => setRenameValue(event.target.value)}
                onBlur={commitRename}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    commitRename();
                  } else if (event.key === 'Escape') {
                    event.preventDefault();
                    cancelRename();
                  }
                }}
              />
            ) : (
              <>
                <button
                  type="button"
                  className="session-main"
                  data-session-item
                  aria-current={session.id === currentId ? 'true' : undefined}
                  title={session.title}
                  onClick={() => openLater(session.id)}
                  onDoubleClick={() => startRename(session)}
                >
                  <span className="session-title">{session.title}</span>
                  <span className="session-meta">
                    <span className="mode-badge">{session.mode}</span>
                    <span>{formatRelativeTime(session.updatedAt)}</span>
                  </span>
                </button>
                {confirmingId === session.id ? (
                  <div className="delete-confirm">
                    <span>Delete?</span>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Confirm delete ${session.title}`}
                      onClick={() => {
                        onDelete(session.id);
                        setConfirmingId(null);
                      }}
                    >
                      <i className="codicon codicon-check" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label="Cancel delete"
                      onClick={() => setConfirmingId(null)}
                    >
                      <i className="codicon codicon-close" aria-hidden="true" />
                    </button>
                  </div>
                ) : (
                  <div className="session-actions">
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Rename ${session.title}`}
                      title="Rename"
                      onClick={() => startRename(session)}
                    >
                      <i className="codicon codicon-edit" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Export ${session.title}`}
                      title="Export"
                      onClick={() => onExport(session.id)}
                    >
                      <i className="codicon codicon-cloud-download" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Delete ${session.title}`}
                      title="Delete"
                      onClick={() => setConfirmingId(session.id)}
                    >
                      <i className="codicon codicon-trash" aria-hidden="true" />
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        ))}
      </div>
    </aside>
  );
}
