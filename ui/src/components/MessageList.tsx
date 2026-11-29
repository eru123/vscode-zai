import { useEffect, useRef } from 'react';
import type { EditSummary } from '../../../src/chat/protocol';
import type { Message } from '../../../src/chat/session';
import AssistantMessageView from './AssistantMessageView';
import UserMessageView from './UserMessageView';
import Welcome from './Welcome';

interface MessageListProps {
  messages: Message[];
  liveId?: string;
  liveStreaming: boolean;
  loading: boolean;
  apiKeySet: boolean;
  /** The files each reply changed, by message id, shown as a card with an undo under the reply. */
  changesByMessage: Record<string, EditSummary[]>;
  undoPending: string[];
  onUndoTurn: (messageId: string) => void;
  onOpenFile: (path: string, line?: number) => void;
  onPickSuggestion: (text: string) => void;
  onRequestApiKey: () => void;
}

export default function MessageList({
  messages,
  liveId,
  liveStreaming,
  loading,
  apiKeySet,
  changesByMessage,
  undoPending,
  onUndoTurn,
  onOpenFile,
  onPickSuggestion,
  onRequestApiKey,
}: MessageListProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  useEffect(() => {
    const element = listRef.current;
    if (element && stickToBottom.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [messages, liveId, liveStreaming, changesByMessage]);

  const handleScroll = () => {
    const element = listRef.current;
    if (element) {
      stickToBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
    }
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
    <div
      className="message-list"
      role="log"
      aria-live="off"
      aria-label="Conversation"
      ref={listRef}
      onScroll={handleScroll}
    >
      {messages.length === 0 ? (
        <Welcome
          apiKeySet={apiKeySet}
          onPickSuggestion={onPickSuggestion}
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
              changes={changesByMessage[message.id]}
              undoPending={undoPending.includes(message.id)}
              onUndo={() => onUndoTurn(message.id)}
              onOpenFile={onOpenFile}
            />
          ),
        )
      )}
    </div>
  );
}
