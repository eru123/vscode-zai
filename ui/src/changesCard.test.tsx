import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ChatState, HostMessage, UiMessage } from '../../src/chat/protocol';
import type { Host } from './host';
import App from './App';

const state: ChatState = {
  session: {
    id: 's1',
    title: 'Test chat',
    createdAt: 1,
    updatedAt: 1,
    mode: 'agent',
    model: 'glm-5.3',
    messages: [
      {
        id: 'a1',
        role: 'assistant',
        steps: [{ text: 'I updated the files.', toolCalls: [] }],
        createdAt: 1,
      },
    ],
  },
  sessions: [{ id: 's1', title: 'Test chat', updatedAt: 1, mode: 'agent' }],
  mode: 'agent',
  model: 'glm-5.3',
  models: ['glm-5.3'],
  apiKeySet: true,
  trusted: true,
  quota: null,
  index: { state: 'ready', semantic: false, files: 12 },
  customCommands: [],
  busy: false,
};

const edits = [
  { path: '/ws/src/a.ts', added: 3, removed: 1, created: false },
  { path: '/ws/src/new.ts', added: 5, removed: 0, created: true },
];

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

afterEach(cleanup);

describe('ChangesCard', () => {
  it('lists the files a reply changed, opens one, and sends one undoTurn that waits for the host', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({ type: 'state', state });
    expect(screen.queryByRole('region', { name: 'Files changed' })).toBeNull();

    fake.emit({ type: 'changes', messageId: 'a1', edits });

    const card = screen.getByRole('region', { name: 'Files changed' });
    expect(within(card).getByText('2 files changed, 1 new')).toBeTruthy();
    expect(within(card).getByText('+8 −1')).toBeTruthy();
    // Paths drop the folder they share; the full path stays on the button.
    const file = within(card).getByRole('button', { name: 'a.ts' });
    expect(file.getAttribute('title')).toBe('/ws/src/a.ts');
    expect(within(card).getByText('new')).toBeTruthy();
    expect(within(card).getByText('new.ts')).toBeTruthy();

    fireEvent.click(file);
    expect(fake.sent).toContainEqual({ type: 'openFile', path: '/ws/src/a.ts' });

    const undo = within(card).getByRole('button', { name: 'Undo all' }) as HTMLButtonElement;
    fireEvent.click(undo);
    expect(fake.sent).toContainEqual({ type: 'undoTurn', messageId: 'a1' });
    expect(undo.disabled).toBe(true);
    fireEvent.click(undo);
    expect(fake.sent.filter((message) => message.type === 'undoTurn')).toHaveLength(1);
  });

  it('removes the card when the host reports the changes undone', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({ type: 'state', state });
    fake.emit({ type: 'changes', messageId: 'a1', edits });

    fake.emit({ type: 'changesUndone', messageId: 'a1' });
    expect(screen.queryByRole('region', { name: 'Files changed' })).toBeNull();
  });

  it('shows the card while the reply streams with Undo disabled, then enables it after turnEnd', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({ type: 'state', state: { ...state, session: { ...state.session, messages: [] } } });
    fake.emit({
      type: 'turnStart',
      message: { id: 'u1', role: 'user', text: 'go', attachments: [], createdAt: 1 },
    });
    fake.emit({ type: 'assistantStart', messageId: 'a1', stepIndex: 0 });
    fake.emit({ type: 'changes', messageId: 'a1', edits: [edits[0]] });
    fake.emit({ type: 'changes', messageId: 'a1', edits: [edits[1]] });

    const card = screen.getByRole('region', { name: 'Files changed' });
    expect(within(card).getByText('2 files changed, 1 new')).toBeTruthy();
    const undo = within(card).getByRole('button', { name: 'Undo all' }) as HTMLButtonElement;
    expect(undo.disabled).toBe(true);

    fake.emit({ type: 'turnEnd', messageId: 'a1' });
    expect(undo.disabled).toBe(false);
  });
});
