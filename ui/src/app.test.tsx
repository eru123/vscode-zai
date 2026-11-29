import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

afterEach(cleanup);

describe('App', () => {
  it('sends ready, shows the welcome screen and fills the composer from a suggestion', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    expect(fake.sent[0]).toEqual({ type: 'ready' });
    fake.emit({ type: 'state', state });

    expect(screen.getByText('How can I help?')).toBeTruthy();
    fireEvent.click(screen.getByText('Explain the structure of this project'));
    expect((screen.getByRole('textbox', { name: 'Message ZAI' }) as HTMLTextAreaElement).value).toBe(
      'Explain the structure of this project',
    );
  });

  it('renders a live turn, swaps send for stop, then settles after turnEnd', async () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({ type: 'state', state });

    const textarea = screen.getByRole('textbox', { name: 'Message ZAI' }) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'hello' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(fake.sent.some((message) => message.type === 'send' && message.text === 'hello')).toBe(true);

    fake.emit({
      type: 'turnStart',
      message: { id: 'u1', role: 'user', text: 'hello', attachments: [], createdAt: 1 },
    });
    fake.emit({ type: 'assistantStart', messageId: 'a1', stepIndex: 0 });
    fake.emit({ type: 'textDelta', messageId: 'a1', stepIndex: 0, delta: 'Hello **world**' });

    expect(screen.getByText('hello')).toBeTruthy();
    expect(screen.getByText('world')).toBeTruthy();
    expect(screen.getByLabelText('Stop generating')).toBeTruthy();

    fake.emit({ type: 'turnEnd', messageId: 'a1' });
    await waitFor(() => expect(screen.getByLabelText('Send message')).toBeTruthy());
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

  it('opens the history panel and sends session intents', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({ type: 'state', state });
    fireEvent.click(screen.getByLabelText('Chat history'));

    expect(screen.getByText('Chats')).toBeTruthy();
    expect(screen.getByText('Older chat')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Export Test chat' }));
    expect(fake.sent.some((message) => message.type === 'exportSession' && message.id === 's1')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
    expect(fake.sent.some((message) => message.type === 'newSession')).toBe(true);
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

  it('renders a notice and lets the user dismiss it', () => {
    const fake = fakeHost();
    render(<App host={fake.host} />);
    fake.emit({ type: 'state', state });
    fake.emit({ type: 'notice', message: 'Indexed 12 files', level: 'info' });
    expect(screen.getByText('Indexed 12 files')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Dismiss notification'));
    expect(screen.queryByText('Indexed 12 files')).toBeNull();
  });
});
