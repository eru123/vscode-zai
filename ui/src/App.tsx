import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { UiMessage } from '../../src/chat/protocol';
import type { AttachmentRef } from '../../src/chat/types';
import type { Host } from './host';
import { chatReducer, initialStore, isBusy, visibleMessages } from './store';
import Composer from './components/Composer';
import ConfirmCard from './components/ConfirmCard';
import Header from './components/Header';
import MessageList from './components/MessageList';
import NoticeList from './components/NoticeList';
import PlanCard from './components/PlanCard';
import QuestionCard from './components/QuestionCard';
import SessionHistory from './components/SessionHistory';

export default function App({ host }: { host: Host }) {
  const [store, dispatch] = useReducer(chatReducer, initialStore);
  const [draft, setDraft] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const snapshot = store.snapshot;

  useEffect(() => {
    const off = host.onMessage((message) => dispatch({ type: 'host', message }));
    host.send({ type: 'ready' });
    return off;
  }, [host]);

  const send = useCallback((message: UiMessage) => host.send(message), [host]);

  const handleSend = useCallback(
    (text: string, attachments: AttachmentRef[]) => {
      send({ type: 'send', text, attachments });
      dispatch({ type: 'clearAttachments' });
    },
    [send],
  );

  const handleNewSession = useCallback(() => {
    send({ type: 'newSession' });
    setDraft('');
    dispatch({ type: 'clearAttachments' });
  }, [send]);

  const openFile = useCallback(
    (path: string, line?: number) => {
      send(line === undefined ? { type: 'openFile', path } : { type: 'openFile', path, line });
    },
    [send],
  );

  const handleAnswer = useCallback(
    (id: string, text: string) => {
      send({ type: 'answer', id, text });
    },
    [send],
  );

  const handleConfirm = useCallback(
    (id: string, ok: boolean) => {
      send({ type: 'confirmReply', id, ok });
      // The protocol has no acknowledgement, so the card leaves immediately.
      dispatch({ type: 'resolveConfirm', id });
    },
    [send],
  );

  const dismissNotice = useCallback((id: number) => dispatch({ type: 'dismissNotice', id }), []);

  const busy = isBusy(store);
  const messages = useMemo(() => visibleMessages(store), [store]);
  const liveId = store.live?.message.id;
  const liveStreaming = store.live?.streaming ?? false;

  return (
    <div className="app">
      <Header
        mode={snapshot?.mode ?? 'ask'}
        model={snapshot?.model ?? ''}
        models={snapshot?.models ?? []}
        quota={store.quota}
        index={store.index}
        historyOpen={historyOpen}
        onToggleHistory={() => setHistoryOpen((open) => !open)}
        onMode={(mode) => send({ type: 'setMode', mode })}
        onModel={(model) => send({ type: 'setModel', model })}
        onRefreshQuota={() => send({ type: 'refreshQuota' })}
        onRebuildIndex={() => send({ type: 'rebuildIndex' })}
      />
      {snapshot && !snapshot.trusted && (
        <div className="banner" role="alert">
          <i className="codicon codicon-warning" aria-hidden="true" />
          <span>
            This workspace is restricted, so the assistant can only read files. Enable Workspace Trust to
            allow edits and commands.
          </span>
        </div>
      )}
      <div className="app-body">
        {historyOpen && (
          <SessionHistory
            sessions={snapshot?.sessions ?? []}
            currentId={snapshot?.session.id}
            onOpen={(id) => {
              send({ type: 'openSession', id });
              setHistoryOpen(false);
            }}
            onDelete={(id) => send({ type: 'deleteSession', id })}
            onRename={(id, title) => send({ type: 'renameSession', id, title })}
            onExport={(id) => send({ type: 'exportSession', id })}
            onNew={() => {
              handleNewSession();
              setHistoryOpen(false);
            }}
            onClose={() => setHistoryOpen(false)}
          />
        )}
        <main className="chat-column">
          <NoticeList notices={store.notices} onDismiss={dismissNotice} />
          <MessageList
            messages={messages}
            liveId={liveId}
            liveStreaming={liveStreaming}
            loading={!snapshot}
            apiKeySet={snapshot?.apiKeySet ?? true}
            onOpenFile={openFile}
            onPickSuggestion={(text) => {
              setDraft(text);
              composerRef.current?.focus();
            }}
            onRequestApiKey={() => send({ type: 'requestApiKey' })}
          />
          {store.plan && <PlanCard items={store.plan} />}
          {(store.questions.length > 0 || store.confirms.length > 0) && (
            <div className="pending-region">
              {store.questions.map((question) => (
                <QuestionCard key={question.id} request={question} onAnswer={handleAnswer} />
              ))}
              {store.confirms.map((confirm) => (
                <ConfirmCard key={confirm.id} request={confirm} onReply={handleConfirm} />
              ))}
            </div>
          )}
          <Composer
            value={draft}
            onChange={setDraft}
            onSend={handleSend}
            onStop={() => send({ type: 'stop' })}
            onNewSession={handleNewSession}
            busy={busy}
            attachments={store.attachments}
            onAddAttachment={(attachment) => dispatch({ type: 'addAttachment', attachment })}
            onRemoveAttachment={(index) => dispatch({ type: 'removeAttachment', index })}
            onPickFile={() => send({ type: 'pickFile' })}
            customCommands={snapshot?.customCommands ?? []}
            inputRef={composerRef}
            disabled={!snapshot}
          />
        </main>
      </div>
    </div>
  );
}
