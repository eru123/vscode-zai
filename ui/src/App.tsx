import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { UiMessage } from '../../src/chat/protocol';
import type { AttachmentRef } from '../../src/chat/types';
import type { Host } from './host';
import { basename } from './lib/format';
import { chatReducer, initialStore, isBusy, visibleMessages, visibleSubagents, type MenuKind } from './store';
import Composer from './components/Composer';
import ConfirmCard from './components/ConfirmCard';
import Footer from './components/Footer';
import Header from './components/Header';
import HookLine from './components/HookLine';
import IndexingBar from './components/IndexingBar';
import MessageList from './components/MessageList';
import NoticeList from './components/NoticeList';
import OffersCard from './components/OffersCard';
import PlanCard from './components/PlanCard';
import QuestionCard from './components/QuestionCard';
import SessionHistory from './components/SessionHistory';
import SubagentCard from './components/SubagentCard';

export default function App({ host }: { host: Host }) {
  const [store, dispatch] = useReducer(chatReducer, initialStore);
  const [draft, setDraft] = useState('');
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
    dispatch({ type: 'openMenu', menu: null });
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
      // The card leaves now rather than waiting for the host's confirmResolved,
      // which also removes it in case this surface never sent the reply.
      dispatch({ type: 'resolveConfirm', id });
    },
    [send],
  );

  const handleUndoTurn = useCallback(
    (messageId: string) => {
      send({ type: 'undoTurn', messageId });
      dispatch({ type: 'undoTurn', messageId });
    },
    [send],
  );

  const dismissNotice = useCallback((id: number) => dispatch({ type: 'dismissNotice', id }), []);

  const handleOfferAct = useCallback(
    (id: string | undefined, action: 'apply' | 'dismiss' | 'dismissAll') => {
      send(id === undefined ? { type: 'offerAct', action } : { type: 'offerAct', id, action });
      dispatch({ type: 'offerAct', action, ...(id !== undefined ? { id } : {}) });
    },
    [send],
  );

  const handleSetWatch = useCallback(
    (enabled: boolean) => {
      send({ type: 'setWatch', enabled });
      dispatch({ type: 'setWatch', enabled });
    },
    [send],
  );

  const openMenu = store.ui.openMenu;

  const handleToggleMenu = useCallback(
    (menu: MenuKind) => dispatch({ type: 'openMenu', menu: openMenu === menu ? null : menu }),
    [openMenu],
  );
  const closeMenus = useCallback(() => dispatch({ type: 'openMenu', menu: null }), []);

  /** Apply a fenced proposal as a new Agent turn that names the file and carries its current contents. */
  const handleApplyCode = useCallback(
    (path: string, code: string, language: string) => {
      send({ type: 'setMode', mode: 'agent' });
      send({
        type: 'send',
        text: `Apply this change to ${path}:\n\n\`\`\`${language}\n${code}\n\`\`\``,
        attachments: [{ kind: 'file', label: basename(path), path }],
      });
    },
    [send],
  );

  const handleViewDiff = useCallback(
    (path: string, content: string) => {
      send({ type: 'openDiff', path, content });
    },
    [send],
  );

  /** A suggestion fills the composer and goes out at once, with the context it promised. */
  const handleSuggestion = useCallback(
    (prompt: string, attachments: AttachmentRef[]) => {
      setDraft(prompt);
      handleSend(prompt, attachments);
      setDraft('');
      composerRef.current?.focus();
    },
    [handleSend],
  );

  const busy = isBusy(store);
  const messages = useMemo(() => visibleMessages(store), [store]);
  const subagents = useMemo(() => visibleSubagents(store), [store]);
  const liveId = store.live?.message.id;
  const liveStreaming = store.live?.streaming ?? false;
  const pendingOpen =
    store.hooks.length > 0 ||
    subagents.length > 0 ||
    store.offers.length > 0 ||
    store.plan !== null ||
    store.questions.length > 0 ||
    store.confirms.length > 0;
  const jumpedUp = store.ui.jumpedUp;

  return (
    <div className="app">
      <Header
        title={snapshot?.session.title ?? 'ZAI'}
        empty={messages.length === 0}
        sessions={snapshot?.sessions ?? []}
        currentId={snapshot?.session.id}
        openMenu={openMenu}
        onToggleMenu={handleToggleMenu}
        onCloseMenus={closeMenus}
        onOpenSession={(id) => send({ type: 'openSession', id })}
        onNewSession={handleNewSession}
        watch={store.watch}
        watching={store.watching}
        onToggleWatch={handleSetWatch}
        onRebuildIndex={() => send({ type: 'rebuildIndex' })}
        onOpenSettings={() => send({ type: 'openSettings' })}
      />
      <IndexingBar index={store.index} />
      {snapshot && !snapshot.trusted && (
        <div className="banner" role="alert">
          <i className="codicon codicon-warning" aria-hidden="true" />
          <span>
            This workspace is restricted, so the assistant can only read files. Enable Workspace Trust to allow edits
            and commands.
          </span>
        </div>
      )}
      {openMenu === 'history' && (
        <SessionHistory
          sessions={snapshot?.sessions ?? []}
          currentId={snapshot?.session.id}
          onOpen={(id) => send({ type: 'openSession', id })}
          onDelete={(id) => send({ type: 'deleteSession', id })}
          onRename={(id, title) => send({ type: 'renameSession', id, title })}
          onExport={(id) => send({ type: 'exportSession', id })}
          onNew={handleNewSession}
          onClose={closeMenus}
        />
      )}
      <div className="app-body">
        <main className="chat-column">
          <NoticeList notices={store.notices} onDismiss={dismissNotice} />
          <MessageList
            messages={messages}
            liveId={liveId}
            liveStreaming={liveStreaming}
            loading={!snapshot}
            apiKeySet={snapshot?.apiKeySet ?? true}
            sessionMode={snapshot?.session.mode}
            sessionModel={snapshot?.session.model}
            changesByMessage={store.changesByMessage}
            undoPending={store.undoPending}
            jumpedUp={jumpedUp}
            dismissedFooters={store.ui.dismissedFooters}
            sessions={snapshot?.sessions ?? []}
            diagnostics={snapshot?.activeFileDiagnostics ?? 0}
            selection={snapshot?.selection ?? null}
            onUndoTurn={handleUndoTurn}
            onOpenFile={openFile}
            onJumpedUpChange={(value) => dispatch({ type: 'setJumpedUp', value })}
            onDismissFooter={(key) => dispatch({ type: 'dismissFooter', key })}
            onApplyCode={handleApplyCode}
            onViewDiff={handleViewDiff}
            onSuggestion={handleSuggestion}
            onOpenSession={(id) => send({ type: 'openSession', id })}
            onRequestApiKey={() => send({ type: 'requestApiKey' })}
          />
          {pendingOpen && (
            <div className="pending-region">
              <HookLine hooks={store.hooks} />
              {subagents.map((agent) => (
                <SubagentCard key={agent.agentId} agent={agent} onOpenFile={openFile} />
              ))}
              <OffersCard
                offers={store.offers}
                onApply={(id) => handleOfferAct(id, 'apply')}
                onDismiss={(id) => handleOfferAct(id, 'dismiss')}
                onDismissAll={() => handleOfferAct(undefined, 'dismissAll')}
                onOpenFile={openFile}
              />
              {store.plan && <PlanCard items={store.plan} />}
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
            mode={snapshot?.mode ?? 'ask'}
            model={snapshot?.model ?? ''}
            models={snapshot?.models ?? []}
            onMode={(mode) => send({ type: 'setMode', mode })}
            onModel={(model) => send({ type: 'setModel', model })}
            openMenu={openMenu}
            onToggleMenu={handleToggleMenu}
            onCloseMenus={closeMenus}
            selectionAvailable={snapshot?.selection != null}
            footer={
              <Footer
                quota={store.quota}
                indexReady={store.index?.state === 'ready'}
                composerEmpty={draft.trim().length === 0}
                turnActive={busy}
                onRefresh={() => send({ type: 'refreshQuota' })}
              />
            }
          />
        </main>
      </div>
    </div>
  );
}
