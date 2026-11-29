import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ChatState, HostMessage, UiMessage } from '../../src/chat/protocol';
import type { Host } from './host';
import App from './App';

const state: ChatState = {
  session: {
    id: 's1',
    title: 'Test chat',
    createdAt: 1,
    updatedAt: 1,
    mode: 'ask',
    model: 'glm-5.3',
    messages: [],
  },
  sessions: [
    { id: 's1', title: 'Test chat', updatedAt: Date.now(), mode: 'agent' },
    { id: 's2', title: 'Older chat', updatedAt: Date.now() - 86_400_000, mode: 'ask' },
  ],
  mode: 'ask',
  model: 'glm-5.3',
  models: ['glm-5.3', 'glm-5.4'],
  apiKeySet: true,
  trusted: true,
  quota: null,
  index: { state: 'ready', semantic: false, files: 12 },
  customCommands: [],
  busy: false,
};

function fakeHost() {
  const sent: UiMessage[] = [];
  let handler: ((message: HostMessage) => void) | undefined;
  const host: Host = {
    send: (message) => {
      sent.push(message);
    },
    onMessage: (next) => {
      handler = next;
      return () => {
        handler = undefined;
      };
    },
  };
  const emit = (message: HostMessage) =>
    act(() => {
      handler?.(message);
    });
  return { host, sent, emit };
}

const userMessage = (id: string, text: string) => ({ id, role: 'user' as const, text, attachments: [], createdAt: 1 });

afterEach(cleanup);

describe('App', () => {
  it('sends ready, shows the empty state and sends a suggestion instead of just filling the composer', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    expect(fake.sent[0]).toEqual({ type: 'ready' });
    fake.emit({ type: 'state', state });

    expect(screen.getByText('What are we working on?')).toBeTruthy();
    expect(screen.getByText('Ask about your code, or switch to Agent to let ZAI edit files.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New chat' })).toBeTruthy();
    // The title reads "New chat" for a chat without messages.
    expect(screen.getByRole('button', { name: 'New chat. Switch chat' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Write tests/ }));
    const sent = fake.sent.find((message) => message.type === 'send');
    expect(sent).toMatchObject({ type: 'send', text: 'Write tests for the open file. Follow the project\'s existing test conventions.' });
    expect((screen.getByRole('textbox', { name: 'Message ZAI' }) as HTMLTextAreaElement).value).toBe('');
  });

  it('shows the diagnostics count on the Fix problems card and attaches diagnostics', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({ type: 'state', state: { ...state, activeFileDiagnostics: 3 } });
    expect(screen.getByText('3 problems in this file')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Fix problems/ }));
    expect(fake.sent).toContainEqual({
      type: 'send',
      text: 'Fix the problems in the open file. Explain each fix briefly.',
      attachments: [{ kind: 'diagnostics', label: 'Problems' }],
    });
  });

  it('says there are no problems when the host reports none, and attaches the selection when there is one', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({ type: 'state', state: { ...state, activeFileDiagnostics: 0 } });
    expect(screen.getByText('No problems in this file')).toBeTruthy();

    fake.emit({
      type: 'state',
      state: { ...state, selection: { path: '/ws/src/a.ts', label: 'Selection in a.ts:3-7' } },
    });
    fireEvent.click(screen.getByRole('button', { name: /Explain selection/ }));
    expect(fake.sent).toContainEqual({
      type: 'send',
      text: 'Explain this selection from #/ws/src/a.ts: what it does, and anything worth knowing about it.',
      attachments: [{ kind: 'selection', label: 'Selection in a.ts:3-7', path: '/ws/src/a.ts' }],
    });
  });

  it('lists the last three chats under RECENT and opens one', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({
      type: 'state',
      state: {
        ...state,
        sessions: [
          { id: 's1', title: 'Current', updatedAt: Date.now(), mode: 'ask' },
          { id: 's2', title: 'Older chat', updatedAt: Date.now() - 7_200_000, mode: 'ask' },
          { id: 's3', title: 'Third chat', updatedAt: Date.now() - 86_400_000, mode: 'agent' },
          { id: 's4', title: 'Fourth chat', updatedAt: Date.now() - 2 * 86_400_000, mode: 'agent' },
        ],
      },
    });
    const recent = screen.getByLabelText('Recent chats');
    const rows = within(recent).getAllByRole('button');
    expect(rows).toHaveLength(3);
    expect(rows[0]?.textContent).toContain('Current');
    expect(rows[1]?.textContent).toContain('2h');
    expect(rows[2]?.textContent).toContain('Yesterday');

    fireEvent.click(within(recent).getByRole('button', { name: /Older chat/ }));
    expect(fake.sent).toContainEqual({ type: 'openSession', id: 's2' });
  });

  it('renders a live turn, swaps send for stop, then settles after turnEnd', async () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({ type: 'state', state });

    const textarea = screen.getByRole('textbox', { name: 'Message ZAI' }) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'hello' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(fake.sent.some((message) => message.type === 'send' && message.text === 'hello')).toBe(true);

    fake.emit({ type: 'turnStart', message: userMessage('u1', 'hello') });
    fake.emit({ type: 'assistantStart', messageId: 'a1', stepIndex: 0 });
    fake.emit({ type: 'textDelta', messageId: 'a1', stepIndex: 0, delta: 'Hello **world**' });

    expect(screen.getByText('hello')).toBeTruthy();
    expect(screen.getByText('world')).toBeTruthy();
    expect(screen.getByLabelText('Stop generating')).toBeTruthy();
    // No reply model yet: the meta line falls back to the session's.
    expect(within(screen.getByText('ZAI').closest('.assistant-meta') as HTMLElement).getByText('glm-5.3')).toBeTruthy();

    fake.emit({ type: 'turnEnd', messageId: 'a1' });
    await waitFor(() => expect(screen.getByLabelText('Send message')).toBeTruthy());
  });

  it('shows the model and mode a reply was produced with', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({
      type: 'state',
      state: {
        ...state,
        session: {
          ...state.session,
          messages: [
            { id: 'a1', role: 'assistant', steps: [{ text: 'Hi', toolCalls: [] }], createdAt: 1, model: 'glm-5.4', mode: 'agent' },
          ],
        },
      },
    });
    const meta = screen.getByText('ZAI').closest('.assistant-meta') as HTMLElement;
    expect(meta.textContent).toBe('ZAI·glm-5.4·Agent');
    expect(meta.querySelector('.assistant-name')?.textContent).toBe('ZAI');
  });

  it('groups the tool calls of a reply into one row and expands it to the tool cards', () => {
    const fake = fakeHost();
    const { container } = render(<App host={fake.host} />);
    fake.emit({ type: 'state', state });
    fake.emit({ type: 'turnStart', message: userMessage('u1', 'go') });
    fake.emit({ type: 'assistantStart', messageId: 'a1', stepIndex: 0 });
    for (const n of ['a.ts', 'b.ts', 'c.ts']) {
      fake.emit({
        type: 'toolStart',
        messageId: 'a1',
        stepIndex: 0,
        call: { id: `r-${n}`, name: 'read_file', args: `{"path":"${n}"}`, status: 'running' },
      });
    }
    fake.emit({
      type: 'toolStart',
      messageId: 'a1',
      stepIndex: 0,
      call: { id: 's1', name: 'get_symbols', args: '{"path":"a.ts"}', status: 'running' },
    });
    const row = screen.getByRole('button', { name: /Read 3 files, searched 1 symbol/ });
    expect(row.querySelector('.codicon-loading')).not.toBeNull();
    expect(container.querySelectorAll('.tool-card')).toHaveLength(0);

    for (const n of ['a.ts', 'b.ts', 'c.ts']) {
      fake.emit({
        type: 'toolEnd',
        messageId: 'a1',
        stepIndex: 0,
        callId: `r-${n}`,
        result: 'contents',
        isError: false,
        details: { path: n },
      });
    }
    fake.emit({
      type: 'toolEnd',
      messageId: 'a1',
      stepIndex: 0,
      callId: 's1',
      result: 'boom',
      isError: true,
    });
    expect(screen.getByRole('button', { name: /Read 3 files, searched 1 symbol, 1 step failed/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /1 step failed/ }).querySelector('.codicon-error')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /1 step failed/ }));
    expect(container.querySelectorAll('.tool-card')).toHaveLength(4);
  });

  it('draws a fenced file as a card with copy, Apply, View diff and Reject', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({
      type: 'state',
      state: {
        ...state,
        session: {
          ...state.session,
          messages: [
            {
              id: 'a1',
              role: 'assistant',
              steps: [{ text: 'Here:\n\n```ts src/middleware/auth.ts\nconst a = 1;\n```\n', toolCalls: [] }],
              createdAt: 1,
            },
          ],
        },
      },
    });
    expect(screen.getByText('src/middleware/auth.ts')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy code' })).toBeTruthy();
    expect(document.querySelector('.code-block-body code')?.textContent).toBe('const a = 1;');
    expect(document.querySelector('code.hljs')).not.toBeNull();
    // No edit tool reported counts, so none are invented.
    expect(document.querySelector('.code-block-counts')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(fake.sent).toContainEqual({ type: 'setMode', mode: 'agent' });
    const sent = fake.sent.find((message) => message.type === 'send');
    expect(sent).toMatchObject({
      type: 'send',
      text: 'Apply this change to src/middleware/auth.ts:\n\n```ts\nconst a = 1;\n```',
      attachments: [{ kind: 'file', label: 'auth.ts', path: 'src/middleware/auth.ts' }],
    });

    fireEvent.click(screen.getByRole('button', { name: 'View diff' }));
    expect(fake.sent).toContainEqual({ type: 'openDiff', path: 'src/middleware/auth.ts', content: 'const a = 1;' });

    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    expect(screen.queryByRole('group', { name: 'Actions for src/middleware/auth.ts' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Copy code' })).toBeTruthy();
  });

  it('shows +/- counts on a fenced file that an edit tool changed', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({
      type: 'state',
      state: {
        ...state,
        session: {
          ...state.session,
          messages: [
            {
              id: 'a1',
              role: 'assistant',
              steps: [
                {
                  text: 'Done.\n\n```ts src/a.ts\nconst a = 2;\n```\n',
                  toolCalls: [
                    {
                      id: 'e1',
                      name: 'edit_file',
                      args: '{"path":"src/a.ts"}',
                      status: 'done',
                      result: 'Edited',
                      details: { files: ['src/a.ts'], diffs: { 'src/a.ts': '-const a = 1;\n+const a = 2;\n+const b = 3;\n' }, added: 2, removed: 1 },
                    },
                  ],
                },
              ],
              createdAt: 1,
            },
          ],
        },
      },
    });
    const counts = document.querySelector('.code-block-counts') as HTMLElement;
    expect(counts.textContent).toBe('+2−1');
  });

  it('focuses a question input when a question arrives', async () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({ type: 'state', state });
    fake.emit({ type: 'question', id: 'q1', question: 'Which file?', options: ['a.ts', 'b.ts'] });

    const input = screen.getByLabelText('Your answer');
    await waitFor(() => expect(document.activeElement).toBe(input));
    fireEvent.click(screen.getByRole('button', { name: 'a.ts' }));
    expect(fake.sent.some((message) => message.type === 'answer' && message.id === 'q1' && message.text === 'a.ts')).toBe(
      true,
    );
    fake.emit({ type: 'questionResolved', id: 'q1' });
    expect(screen.queryByLabelText('Your answer')).toBeNull();
  });

  it('opens the chat switcher from the title and opens a chat from it', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({ type: 'state', state: { ...state, session: { ...state.session, messages: [{ id: 'u1', role: 'user', text: 'hi', attachments: [], createdAt: 1 }] } } });
    expect(screen.queryByRole('menu', { name: 'Recent chats' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Test chat. Switch chat' }));
    const menu = screen.getByRole('menu', { name: 'Recent chats' });
    expect(screen.getByRole('button', { name: 'Test chat. Switch chat' }).getAttribute('aria-expanded')).toBe('true');
    const rows = within(menu).getAllByRole('menuitem');
    expect(rows[0]?.textContent).toContain('Test chat');
    expect(rows[1]?.textContent).toContain('Older chat');

    fireEvent.click(within(menu).getByRole('menuitem', { name: /Older chat/ }));
    expect(fake.sent).toContainEqual({ type: 'openSession', id: 's2' });
    expect(screen.queryByRole('menu', { name: 'Recent chats' })).toBeNull();
  });

  it('starts a new chat from the switcher', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({ type: 'state', state });
    fireEvent.click(screen.getByRole('button', { name: 'New chat. Switch chat' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'New chat' }));
    expect(fake.sent).toContainEqual({ type: 'newSession' });
  });

  it('opens the history popover and sends session intents', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({ type: 'state', state });
    fireEvent.click(screen.getByLabelText('Chat history'));

    const popover = screen.getByRole('menu', { name: 'Chats' });
    expect(within(popover).getByText('Chats')).toBeTruthy();
    expect(within(popover).getByText('Older chat')).toBeTruthy();
    fireEvent.click(within(popover).getByRole('button', { name: 'Export Test chat' }));
    expect(fake.sent.some((message) => message.type === 'exportSession' && message.id === 's1')).toBe(true);

    fireEvent.click(within(popover).getByRole('button', { name: 'Rename Older chat' }));
    fireEvent.change(screen.getByLabelText('Rename chat'), { target: { value: 'Renamed' } });
    fireEvent.keyDown(screen.getByLabelText('Rename chat'), { key: 'Enter' });
    expect(fake.sent).toContainEqual({ type: 'renameSession', id: 's2', title: 'Renamed' });

    fireEvent.click(within(popover).getByRole('button', { name: 'Delete Older chat' }));
    fireEvent.click(within(popover).getByRole('button', { name: 'Confirm delete Older chat' }));
    expect(fake.sent).toContainEqual({ type: 'deleteSession', id: 's2' });

    fireEvent.click(within(popover).getByRole('button', { name: 'New chat' }));
    expect(fake.sent.some((message) => message.type === 'newSession')).toBe(true);
    expect(screen.queryByRole('menu', { name: 'Chats' })).toBeNull();
  });

  it('closes a menu on Escape and on an outside press', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({ type: 'state', state });
    fireEvent.click(screen.getByLabelText('More'));
    expect(screen.getByRole('menu', { name: 'More actions' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: 'More actions' })).toBeNull();

    fireEvent.click(screen.getByLabelText('More'));
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menu', { name: 'More actions' })).toBeNull();
  });

  it('toggles the reviewer, re-indexes and opens settings from the More menu', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({ type: 'state', state });
    expect(screen.queryByRole('menuitem', { name: /Watch mode/ })).toBeNull();

    fake.emit({ type: 'watchStatus', enabled: true, watching: 3 });
    fireEvent.click(screen.getByLabelText('More'));
    const menu = screen.getByRole('menu', { name: 'More actions' });
    const watch = within(menu).getByRole('menuitem', { name: 'Watch mode on' });
    expect(watch.querySelector('.codicon-check')).not.toBeNull();
    expect(watch.textContent).toContain('3 files');
    fireEvent.click(watch);
    expect(fake.sent).toContainEqual({ type: 'setWatch', enabled: false });
    expect(screen.queryByRole('menu', { name: 'More actions' })).toBeNull();

    fake.emit({ type: 'watchStatus', enabled: false, watching: 0 });
    fireEvent.click(screen.getByLabelText('More'));
    const off = screen.getByRole('menuitem', { name: 'Watch mode off' });
    expect(off.querySelector('.codicon-blank')).not.toBeNull();

    fireEvent.click(screen.getByRole('menuitem', { name: 'Re-index workspace' }));
    expect(fake.sent).toContainEqual({ type: 'rebuildIndex' });

    fireEvent.click(screen.getByLabelText('More'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));
    expect(fake.sent).toContainEqual({ type: 'openSettings' });
  });

  it('shows the indexing bar with a determinate width, then hides it', () => {
    const fake = fakeHost();
    const { container } = render(<App host={fake.host} />);
    fake.emit({ type: 'state', state });
    expect(container.querySelector('.indexing-bar')).toBeNull();

    fake.emit({ type: 'indexStatus', status: { state: 'indexing', semantic: false, indexed: 1302, total: 3100 } });
    expect(screen.getByText('Indexing workspace · 1,302 of 3,100 files')).toBeTruthy();
    const fill = container.querySelector('.indexing-fill') as HTMLElement;
    expect(fill.style.width).toBe(`${(1302 / 3100) * 100}%`);
    expect(container.querySelector('.indexing-track.indeterminate')).toBeNull();

    fake.emit({ type: 'indexStatus', status: { state: 'indexing', semantic: false, files: 410 } });
    expect(screen.getByText('Indexing workspace · 410 files')).toBeTruthy();
    expect(container.querySelector('.indexing-track.indeterminate')).not.toBeNull();

    fake.emit({ type: 'indexStatus', status: { state: 'ready', semantic: false, files: 3100 } });
    expect(container.querySelector('.indexing-bar')).toBeNull();
  });

  it('offers a jump back to the latest message once the user scrolled up', () => {
    const fake = fakeHost();
    const { container } = render(<App host={fake.host} />);
    fake.emit({ type: 'state', state });
    expect(screen.queryByLabelText('Jump to latest')).toBeNull();

    const list = container.querySelector('.message-list') as HTMLElement;
    Object.defineProperty(list, 'scrollHeight', { value: 2000, configurable: true });
    Object.defineProperty(list, 'clientHeight', { value: 400, configurable: true });
    list.scrollTop = 0;
    fireEvent.scroll(list);
    expect(screen.getByLabelText('Jump to latest')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('Jump to latest'));
    expect(screen.queryByLabelText('Jump to latest')).toBeNull();
    expect(list.scrollTop).toBe(2000);
  });

  it('shows the restricted-workspace banner when the workspace is not trusted', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({ type: 'state', state: { ...state, trusted: false } });
    expect(screen.getByRole('alert').textContent).toContain('restricted');
  });

  it('offers to set the API key when the key is missing', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({ type: 'state', state: { ...state, apiKeySet: false } });
    fireEvent.click(screen.getByRole('button', { name: 'Set API key' }));
    expect(fake.sent).toContainEqual({ type: 'requestApiKey' });
  });

  it('shows usage meters under the composer and refreshes the quota from them', () => {
    const fake = fakeHost();
    const { container } = render(<App host={fake.host} />);
    fake.emit({ type: 'state', state });
    expect(container.querySelector('.footer-meters')).toBeNull();

    fake.emit({
      type: 'quota',
      quota: {
        scope: 'personal',
        windows: [
          { span: 'fiveHour', unit: 'credits', percentage: 60 },
          { span: 'weekly', unit: 'credits', percentage: 88 },
        ],
        checkedAt: new Date().toISOString(),
      },
    });
    const meters = container.querySelector('.footer-meters') as HTMLElement;
    expect(meters.textContent).toContain('5h');
    expect(meters.textContent).toContain('60%');
    expect(meters.textContent).toContain('Week');
    expect(meters.textContent).toContain('88%');
    // The index is ready and nothing is being typed or run, so the hint yields to it.
    expect(screen.getByText('Index ready')).toBeTruthy();
    expect(screen.queryByText(/send.*newline/)).toBeNull();

    fireEvent.click(meters);
    expect(fake.sent).toContainEqual({ type: 'refreshQuota' });
  });

  it('renders a notice and lets the user dismiss it', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({ type: 'state', state });
    fake.emit({ type: 'notice', message: 'Indexed 12 files', level: 'info' });
    expect(screen.getByText('Indexed 12 files')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Dismiss notification'));
    expect(screen.queryByText('Indexed 12 files')).toBeNull();
  });

  it('removes a composer attachment chip locally, without a host message', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({ type: 'state', state });
    fake.emit({
      type: 'attachment',
      attachment: { kind: 'file', label: 'a.ts', path: '/ws/a.ts' },
    });
    expect(screen.getByText('a.ts')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Remove a.ts' }));
    expect(screen.queryByText('a.ts')).toBeNull();
    expect(fake.sent.some((message) => message.type === 'send')).toBe(false);
  });

  it('shows hooks, sub-agents and offers above the composer, in that order', () => {
    const fake = fakeHost();
    const { container } = render(<App host={fake.host} />);
    fake.emit({ type: 'state', state });
    expect(container.querySelector('.pending-region')).toBeNull();

    fake.emit({ type: 'turnStart', message: userMessage('u1', 'go') });
    fake.emit({ type: 'hookEvent', event: 'PreToolUse', status: 'allowed', detail: 'ok' });
    fake.emit({ type: 'subagentStart', agentId: 'a1', name: 'reviewer', prompt: 'Check it', wait: false });
    fake.emit({ type: 'offer', offer: { id: 'o1', kind: 'bug', title: 'A bug', detail: 'It breaks', confidence: 0.9, createdAt: 1 } });

    const region = container.querySelector('.pending-region') as HTMLElement;
    const order = Array.from(region.children).map((child) => child.className.split(' ')[0]);
    expect(order.slice(0, 3)).toEqual(['hook-lines', 'subagent-card', 'offers-card']);
    expect(screen.getByText('hook PreToolUse · allowed')).toBeTruthy();
    expect(screen.getByText('Sub-agent · reviewer')).toBeTruthy();
    expect(screen.getByText('Suggestions · 1')).toBeTruthy();

    // A new turn sweeps the turn's hooks and agents; the offer waits for the host.
    fake.emit({ type: 'turnStart', message: userMessage('u2', 'more') });
    expect(screen.queryByText('hook PreToolUse · allowed')).toBeNull();
    expect(screen.queryByText('Sub-agent · reviewer')).toBeNull();
    expect(screen.getByText('Suggestions · 1')).toBeTruthy();
  });

  it('sends offerAct for apply and dismiss, and drops a dismissed offer at once', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({
      type: 'state',
      state: { ...state, offers: [{ id: 'o1', kind: 'bug', title: 'A bug', detail: 'It breaks', confidence: 0.9, createdAt: 1 }] },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Apply in chat' }));
    expect(fake.sent).toContainEqual({ type: 'offerAct', id: 'o1', action: 'apply' });
    expect(screen.getByText('A bug')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss suggestion' }));
    expect(fake.sent).toContainEqual({ type: 'offerAct', id: 'o1', action: 'dismiss' });
    expect(screen.queryByText('A bug')).toBeNull();
  });

  it('sends dismissAll from the suggestions header', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({
      type: 'state',
      state: {
        ...state,
        offers: [
          { id: 'o1', kind: 'bug', title: 'A bug', detail: 'It breaks', confidence: 0.9, createdAt: 1 },
          { id: 'o2', kind: 'test', title: 'A test', detail: 'Missing', confidence: 0.5, createdAt: 1 },
        ],
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(fake.sent).toContainEqual({ type: 'offerAct', action: 'dismissAll' });
    expect(screen.queryByText('Suggestions · 2')).toBeNull();
  });

  it('shows a sub-agent report that lands after the turn ended', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({ type: 'state', state });
    fake.emit({ type: 'turnStart', message: userMessage('u1', 'go') });
    fake.emit({ type: 'assistantStart', messageId: 'a1', stepIndex: 0 });
    fake.emit({ type: 'subagentStart', agentId: 'bg', name: 'reviewer', prompt: 'Check it', wait: false });
    fake.emit({ type: 'turnEnd', messageId: 'a1' });

    expect(screen.getByText('Sub-agent · reviewer')).toBeTruthy();
    fake.emit({ type: 'subagentEnd', agentId: 'bg', name: 'reviewer', report: 'All good', cancelled: false });
    expect(screen.getByText('All good')).toBeTruthy();
  });

  it('labels a sub-agent report in the conversation', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({
      type: 'state',
      state: {
        ...state,
        session: {
          ...state.session,
          messages: [{ id: 'r1', role: 'user', origin: 'subagent', text: 'Done: fixed it', attachments: [], createdAt: 1 }],
        },
      },
    });
    expect(screen.getByText('Sub-agent report')).toBeTruthy();
  });
});
