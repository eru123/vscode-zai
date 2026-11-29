import type { SessionSummary } from '../../../src/chat/session';
import { formatShortTime } from '../lib/format';
import Menu, { MenuItem, MenuHeading } from './Menu';

interface ChatMenuProps {
  sessions: SessionSummary[];
  currentId: string | undefined;
  /** True when the open chat has no messages yet, so it is offered as "New chat". */
  currentEmpty: boolean;
  onOpen: (id: string) => void;
  onNew: () => void;
  onClose: () => void;
}

/** The chat switcher under the title: recent chats, newest first, and a row that starts a new one. */
export default function ChatMenu({ sessions, currentId, currentEmpty, onOpen, onNew, onClose }: ChatMenuProps) {
  // The host sends them newest first; sort again so the popover never depends on that.
  const sorted = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
  const recent = sorted.filter((session) => !(session.id === currentId && currentEmpty)).slice(0, 8);
  return (
    <Menu onClose={onClose} align="left" label="Recent chats" className="chat-menu">
      {recent.length > 0 && <MenuHeading>Recent</MenuHeading>}
      {recent.length === 0 && <div className="menu-empty">No other chats yet</div>}
      {recent.map((session) => (
        <button
          key={session.id}
          type="button"
          role="menuitem"
          className="menu-item chat-menu-item"
          aria-current={session.id === currentId ? 'true' : undefined}
          title={session.title}
          onClick={() => {
            onOpen(session.id);
            onClose();
          }}
        >
          <span className="chat-menu-title">{session.title}</span>
          <span className="menu-item-detail">{formatShortTime(session.updatedAt)}</span>
        </button>
      ))}
      <div className="menu-separator" />
      <MenuItem
        icon="codicon-add"
        label="New chat"
        onSelect={() => {
          onNew();
          onClose();
        }}
      />
    </Menu>
  );
}
