import { describe, expect, it } from 'vitest';
import type { ChatState } from '../../src/chat/protocol';
import { chatReducer, initialStore, isBusy, visibleMessages } from './store';

const baseState: ChatState = {
  session: {
    id: 's1',
    title: 'Test chat',
    createdAt: 1,
    updatedAt: 1,
    mode: 'ask',
    model: 'glm-5.3',
    messages: [],
  },
  sessions: [],
  mode: 'ask',
  model: 'glm-5.3',
  models: ['glm-5.3'],
  apiKeySet: true,
  trusted: true,
  quota: null,
  index: { state: 'ready', semantic: false, files: 12 },
  customCommands: [],
  busy: false,
};

describe('chatReducer', () => {
  it('replaces the snapshot and drops the live message once it is stored', () => {
    let state = chatReducer(initialStore, { type: 'host', message: { type: 'state', state: baseState } });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'assistantStart', messageId: 'm1', stepIndex: 0 },
    });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'textDelta', messageId: 'm1', stepIndex: 0, delta: 'Hello' },
    });
    expect(state.live?.message.steps[0]?.text).toBe('Hello');
    expect(isBusy(state)).toBe(true);

    const stored: ChatState = {
      ...baseState,
      session: {
        ...baseState.session,
        messages: [{ id: 'm1', role: 'assistant', steps: [{ text: 'Hello', toolCalls: [] }], createdAt: 1 }],
      },
    };
    state = chatReducer(state, { type: 'host', message: { type: 'state', state: stored } });
    expect(state.live).toBeNull();
    expect(visibleMessages(state)).toHaveLength(1);
    expect(isBusy(state)).toBe(false);
  });

  it('keeps a streaming turn across a busy snapshot and drops it after turnEnd', () => {
    let state = chatReducer(initialStore, { type: 'host', message: { type: 'state', state: baseState } });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'assistantStart', messageId: 'm1', stepIndex: 0 },
    });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'textDelta', messageId: 'm1', stepIndex: 0, delta: 'part' },
    });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'state', state: { ...baseState, busy: true } },
    });
    expect(state.live?.message.steps[0]?.text).toBe('part');

    state = chatReducer(state, { type: 'host', message: { type: 'turnEnd', messageId: 'm1' } });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'state', state: { ...baseState, busy: false } },
    });
    expect(state.live).toBeNull();
  });

  it('assembles a live assistant turn from deltas and tool events', () => {
    let state = chatReducer(initialStore, { type: 'host', message: { type: 'state', state: baseState } });
    state = chatReducer(state, {
      type: 'host',
      message: {
        type: 'turnStart',
        message: { id: 'u1', role: 'user', text: 'hi', attachments: [], createdAt: 1 },
      },
    });
    expect(isBusy(state)).toBe(true);
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'assistantStart', messageId: 'm1', stepIndex: 0 },
    });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'reasoningDelta', messageId: 'm1', stepIndex: 0, delta: 'thinking' },
    });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'textDelta', messageId: 'm1', stepIndex: 0, delta: 'answer' },
    });
    state = chatReducer(state, {
      type: 'host',
      message: {
        type: 'toolStart',
        messageId: 'm1',
        stepIndex: 0,
        call: { id: 'c1', name: 'read_file', args: '{"path":"a.ts"}', status: 'running' },
      },
    });
    state = chatReducer(state, {
      type: 'host',
      message: {
        type: 'toolEnd',
        messageId: 'm1',
        stepIndex: 0,
        callId: 'c1',
        result: 'contents',
        isError: false,
        details: { path: 'a.ts' },
      },
    });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'usage', messageId: 'm1', usage: { promptTokens: 10, completionTokens: 5 } },
    });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'turnEnd', messageId: 'm1' },
    });

    const step = state.live?.message.steps[0];
    expect(state.live?.streaming).toBe(false);
    expect(step?.text).toBe('answer');
    expect(step?.reasoning).toBe('thinking');
    expect(step?.toolCalls[0]?.status).toBe('done');
    expect(step?.toolCalls[0]?.result).toBe('contents');
    expect(state.live?.message.usage?.completionTokens).toBe(5);
    expect(visibleMessages(state)).toHaveLength(2);
    expect(isBusy(state)).toBe(false);
  });

  it('keeps earlier steps when a later step starts under the same message id', () => {
    let state = chatReducer(initialStore, { type: 'host', message: { type: 'state', state: baseState } });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'assistantStart', messageId: 'm1', stepIndex: 0 },
    });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'textDelta', messageId: 'm1', stepIndex: 0, delta: 'first' },
    });
    state = chatReducer(state, {
      type: 'host',
      message: {
        type: 'toolStart',
        messageId: 'm1',
        stepIndex: 0,
        call: { id: 'c1', name: 'read_file', args: '{}', status: 'running' },
      },
    });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'assistantStart', messageId: 'm1', stepIndex: 1 },
    });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'textDelta', messageId: 'm1', stepIndex: 1, delta: 'second' },
    });
    expect(state.live?.message.steps).toHaveLength(2);
    expect(state.live?.message.steps[0]?.text).toBe('first');
    expect(state.live?.message.steps[0]?.toolCalls).toHaveLength(1);
    expect(state.live?.message.steps[1]?.text).toBe('second');
  });

  it('marks errors and cancellation on the live message', () => {
    let state = chatReducer(initialStore, { type: 'host', message: { type: 'state', state: baseState } });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'assistantStart', messageId: 'm1', stepIndex: 0 },
    });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'turnEnd', messageId: 'm1', error: 'rate limited' },
    });
    expect(state.live?.message.error).toBe('rate limited');

    let cancelled = chatReducer(initialStore, { type: 'host', message: { type: 'state', state: baseState } });
    cancelled = chatReducer(cancelled, {
      type: 'host',
      message: { type: 'assistantStart', messageId: 'm2', stepIndex: 0 },
    });
    cancelled = chatReducer(cancelled, {
      type: 'host',
      message: { type: 'turnEnd', messageId: 'm2', cancelled: true },
    });
    expect(cancelled.live?.message.cancelled).toBe(true);
  });

  it('tracks questions and removes them when resolved', () => {
    let state = chatReducer(initialStore, {
      type: 'host',
      message: { type: 'question', id: 'q1', question: 'Which file?', options: ['a', 'b'] },
    });
    expect(state.questions).toHaveLength(1);
    expect(state.questions[0]?.options).toEqual(['a', 'b']);
    state = chatReducer(state, { type: 'host', message: { type: 'questionResolved', id: 'q1' } });
    expect(state.questions).toHaveLength(0);
  });

  it('updates quota and index chips outside of a snapshot', () => {
    let state = chatReducer(initialStore, {
      type: 'host',
      message: {
        type: 'quota',
        quota: {
          scope: 'personal',
          windows: [{ span: 'fiveHour', unit: 'credits', percentage: 42 }],
          checkedAt: new Date().toISOString(),
        },
      },
    });
    expect(state.quota?.windows[0]?.percentage).toBe(42);
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'indexStatus', status: { state: 'indexing', semantic: false } },
    });
    expect(state.index?.state).toBe('indexing');
  });

  it('adds attachments from the host and de-duplicates them', () => {
    const attachment = { kind: 'file' as const, label: 'a.ts', path: 'src/a.ts' };
    let state = chatReducer(initialStore, { type: 'host', message: { type: 'attachment', attachment } });
    state = chatReducer(state, { type: 'host', message: { type: 'attachment', attachment } });
    expect(state.attachments).toHaveLength(1);
  });
});
