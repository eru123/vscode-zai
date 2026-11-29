import type { SessionSummary } from '../../../src/chat/session';
import type { MenuKind } from '../store';
import ChatMenu from './ChatMenu';
import MoreMenu from './MoreMenu';

interface HeaderProps {
  title: string;
  /** True when the open chat has no messages; the title then reads "New chat". */
  empty: boolean;
  sessions: SessionSummary[];
  currentId: string | undefined;
  /** The open menu, shared with the composer's menus so only one shows at a time. */
  openMenu: MenuKind | null;
  onToggleMenu: (menu: MenuKind) => void;
  onCloseMenus: () => void;
  onOpenSession: (id: string) => void;
  onNewSession: () => void;
  watch: boolean | undefined;
  watching: number | undefined;
  onToggleWatch: (enabled: boolean) => void;
  onRebuildIndex: () => void;
  onOpenSettings: () => void;
}

/** The 44px title bar: the logo, the chat title as a switcher, and three icon buttons. */
export default function Header({
  title,
  empty,
  sessions,
  currentId,
  openMenu,
  onToggleMenu,
  onCloseMenus,
  onOpenSession,
  onNewSession,
  watch,
  watching,
  onToggleWatch,
  onRebuildIndex,
  onOpenSettings,
}: HeaderProps) {
  const chatsOpen = openMenu === 'chats';
  const historyOpen = openMenu === 'history';
  const moreOpen = openMenu === 'more';
  return (
    <header className="header" onKeyDown={(event) => event.key === 'Escape' && onCloseMenus()}>
      <i className="codicon codicon-sparkle header-logo" aria-hidden="true" />
      <button
        type="button"
        className="header-title"
        aria-haspopup="menu"
        aria-expanded={chatsOpen}
        aria-label={`${empty ? 'New chat' : title}. Switch chat`}
        title={empty ? 'New chat' : title}
        onClick={() => onToggleMenu('chats')}
      >
        <span className="header-title-text">{empty ? 'New chat' : title}</span>
        <i className="codicon codicon-chevron-down header-chevron" aria-hidden="true" />
      </button>
      <div className="header-actions">
        <button
          type="button"
          className="icon-button header-icon"
          aria-label="New chat"
          title="New chat"
          onClick={onNewSession}
        >
          <i className="codicon codicon-add" aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon-button header-icon"
          aria-label="Chat history"
          title="Chat history"
          aria-haspopup="menu"
          aria-expanded={historyOpen}
          onClick={() => onToggleMenu('history')}
        >
          <i className="codicon codicon-history" aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon-button header-icon"
          aria-label="More"
          title="More"
          aria-haspopup="menu"
          aria-expanded={moreOpen}
          onClick={() => onToggleMenu('more')}
        >
          <i className="codicon codicon-ellipsis" aria-hidden="true" />
        </button>
      </div>
      {chatsOpen && (
        <ChatMenu
          sessions={sessions}
          currentId={currentId}
          currentEmpty={empty}
          onOpen={onOpenSession}
          onNew={onNewSession}
          onClose={onCloseMenus}
        />
      )}
      {moreOpen && (
        <MoreMenu
          watch={watch}
          watching={watching}
          onToggleWatch={onToggleWatch}
          onRebuildIndex={onRebuildIndex}
          onOpenSettings={onOpenSettings}
          onClose={onCloseMenus}
        />
      )}
    </header>
  );
}
