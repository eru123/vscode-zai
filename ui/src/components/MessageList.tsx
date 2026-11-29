import { useEffect, useRef } from 'react';
import type { EditSummary } from '../../../src/chat/protocol';
import type { ChatMode, Message, SessionSummary } from '../../../src/chat/session';
import AssistantMessageView from './AssistantMessageView';
import EmptyState, { type SuggestionAttachment } from './EmptyState';
import JumpToLatest from './JumpToLatest';
import UserMessageView from './UserMessageView';

interface MessageListProps {
  messages: Message[];
  liveId?: string;
  liveStreaming: boolean;
  loading: boolean;
  apiKeySet: boolean;
  sessionMode?: ChatMode;
  sessionModel?: string;
  /** The files each reply changed, by message id, shown as a card with an undo under the reply. */
  changesByMessage: Record<string, EditSummary[]>;
  undoPending: string[];
  /** True while the user is scrolled away from the bottom. */
  jumpedUp: boolean;
  dismissedFooters: string[];
  /** The empty state's material. */
  sessions: SessionSummary[];
  diagnostics: number;
  selection: { path: string; label: string } | null;
  onUndoTurn: (messageId: string) => void;
  onOpenFile: (path: string, line?: number) => void;
  onJumpedUpChange: (value: boolean) => void;
  onDismissFooter: (key: string) => void;
  onApplyCode: (path: string, code: string, language: string) => void;
  onViewDiff: (path: string, code: string) => void;
  onSuggestion: (prompt: string, attachments: SuggestionAttachment[]) => void;
  onOpenSession: (id: string) => void;
  onRequestApiKey: () => void;
}

/** Within this many pixels of the bottom counts as "at the bottom" for auto-scroll. */
const BOTTOM_SLACK = 80;

export default function MessageList({
  messages,
  liveId,
  liveStreaming,
  loading,
  apiKeySet,
  sessionMode,
  sessionModel,
  changesByMessage,
  undoPending,
  jumpedUp,
  dismissedFooters,
  sessions,
  diagnostics,
  selection,
  onUndoTurn,
  onOpenFile,
  onJumpedUpChange,
  onDismissFooter,
  onApplyCode,
  onViewDiff,
  onSuggestion,
  onOpenSession,
  onRequestApiKey,
}: MessageListProps) {
  const listRef = useRef<HTMLDivElement>(null);
  // A ref, not state: the scroll handler runs often and only the button needs to re-render.
  const atBottom = useRef(true);

  const scrollToBottom = (smooth = false) => {
    const element = listRef.current;
    if (!element) {
      return;
    }
    if (typeof element.scrollTo === 'function') {
      element.scrollTo({ top: element.scrollHeight, ...(smooth ? { behavior: 'smooth' } : {}) });
    } else {
      element.scrollTop = element.scrollHeight;
    }
  };

  useEffect(() => {
    if (atBottom.current && !jumpedUp) {
      scrollToBottom();
    }
    // Only content changes pull the view down; a scroll event itself must not.
  }, [messages, liveId, liveStreaming, changesByMessage, jumpedUp]);

  const handleScroll = () => {
    const element = listRef.current;
    if (!element) {
      return;
    }
    const near = element.scrollHeight - element.scrollTop - element.clientHeight < BOTTOM_SLACK;
    atBottom.current = near;
    onJumpedUpChange(!near);
  };

  if (loading) {
    return (
      <div className="message-list loading">
        <i className="codicon codicon-loading codicon-modifier-spin" aria-hidden="true" />
        <span>Connecting to ZAI…</span>
      </div>
    );
  }

  return (
    <div className="message-list-wrap">
      <div
        className="message-list"
        role="log"
        aria-live="off"
        aria-label="Conversation"
        ref={listRef}
        onScroll={handleScroll}
      >
        {messages.length === 0 ? (
          <EmptyState
            apiKeySet={apiKeySet}
            diagnostics={diagnostics}
            hasSelection={selection !== null}
            selectionLabel={selection?.label ?? ''}
            selectionPath={selection?.path}
            sessions={sessions}
            onSuggestion={onSuggestion}
            onOpenSession={onOpenSession}
            onRequestApiKey={onRequestApiKey}
          />
        ) : (
          messages.map((message) =>
            message.role === 'user' ? (
              <UserMessageView key={message.id} message={message} />
            ) : (
              <AssistantMessageView
                key={message.id}
                message={message}
                live={message.id === liveId && liveStreaming}
                sessionMode={sessionMode}
                sessionModel={sessionModel}
                changes={changesByMessage[message.id]}
                undoPending={undoPending.includes(message.id)}
                onUndo={() => onUndoTurn(message.id)}
                onOpenFile={onOpenFile}
                onApplyCode={onApplyCode}
                onViewDiff={onViewDiff}
                dismissedFooters={dismissedFooters}
                onDismissFooter={onDismissFooter}
              />
            ),
          )
        )}
      </div>
      {jumpedUp && (
        <JumpToLatest
          onClick={() => {
            atBottom.current = true;
            onJumpedUpChange(false);
            scrollToBottom(true);
          }}
        />
      )}
    </div>
  );
}
