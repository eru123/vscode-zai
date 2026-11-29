import { describe, expect, it } from 'vitest';
import type { ChatState, Offer, SubagentEvent } from '../../src/chat/protocol';
import { MAX_HOOKS, chatReducer, footerKey, initialStore, isBusy, isUndoPending, visibleMessages, visibleSubagents } from './store';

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

  it('accumulates the changes of a reply and clears them once undone', () => {
    let state = chatReducer(initialStore, { type: 'host', message: { type: 'state', state: baseState } });
    state = chatReducer(state, {
      type: 'host',
      message: {
        type: 'changes',
        messageId: 'm1',
        edits: [{ path: '/ws/a.ts', added: 3, removed: 1, created: false }],
      },
    });
    state = chatReducer(state, {
      type: 'host',
      message: {
        type: 'changes',
        messageId: 'm1',
        edits: [{ path: '/ws/new.ts', added: 5, removed: 0, created: true }],
      },
    });
    expect(state.changesByMessage['m1']).toEqual([
      { path: '/ws/a.ts', added: 3, removed: 1, created: false },
      { path: '/ws/new.ts', added: 5, removed: 0, created: true },
    ]);

    state = chatReducer(state, { type: 'undoTurn', messageId: 'm1' });
    expect(isUndoPending(state, 'm1')).toBe(true);
    state = chatReducer(state, { type: 'undoTurn', messageId: 'm1' });
    expect(state.undoPending).toEqual(['m1']);

    state = chatReducer(state, { type: 'host', message: { type: 'changesUndone', messageId: 'm1' } });
    expect(state.changesByMessage).toEqual({});
    expect(state.undoPending).toEqual([]);
  });

  it('keeps a streaming reply\'s card across snapshots and drops it when the session no longer shows the reply', () => {
    let state = chatReducer(initialStore, { type: 'host', message: { type: 'state', state: baseState } });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'assistantStart', messageId: 'm1', stepIndex: 0 },
    });
    state = chatReducer(state, {
      type: 'host',
      message: {
        type: 'changes',
        messageId: 'm1',
        edits: [{ path: '/ws/a.ts', added: 1, removed: 0, created: true }],
      },
    });
    // Mid-turn snapshot: the live message is not stored yet, its card must survive.
    state = chatReducer(state, { type: 'host', message: { type: 'state', state: { ...baseState, busy: true } } });
    expect(state.changesByMessage['m1']).toHaveLength(1);

    const stored: ChatState = {
      ...baseState,
      session: {
        ...baseState.session,
        messages: [{ id: 'm1', role: 'assistant', steps: [{ text: 'done', toolCalls: [] }], createdAt: 1 }],
      },
    };
    state = chatReducer(state, { type: 'host', message: { type: 'state', state: stored } });
    expect(state.changesByMessage['m1']).toHaveLength(1);

    // Another chat is opened: m1 is gone from the snapshot, so is its card.
    state = chatReducer(state, { type: 'host', message: { type: 'state', state: baseState } });
    expect(state.changesByMessage).toEqual({});
  });

  it('puts the undo button back when the host answers a refused undo with a notice', () => {
    let state = chatReducer(initialStore, { type: 'undoTurn', messageId: 'm1' });
    expect(state.undoPending).toEqual(['m1']);
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'notice', message: 'Wait for the reply to finish.', level: 'warning' },
    });
    expect(state.undoPending).toEqual([]);
  });

  it('removes a confirm card on confirmResolved, as the optimistic reply does', () => {
    let state = chatReducer(initialStore, {
      type: 'host',
      message: { type: 'confirmRequest', id: 'c1', message: 'Run the tests?' },
    });
    expect(state.confirms).toHaveLength(1);
    state = chatReducer(state, { type: 'host', message: { type: 'confirmResolved', id: 'c1' } });
    expect(state.confirms).toHaveLength(0);
  });
});

function userMessage(id: string, text: string) {
  return { id, role: 'user' as const, text, attachments: [], createdAt: 1 };
}

function progress(agentId: string, event: SubagentEvent) {
  return { type: 'host' as const, message: { type: 'subagentProgress' as const, agentId, name: 'reviewer', event } };
}

function offer(id: string, kind: Offer['kind'] = 'bug'): Offer {
  return { id, kind, title: `Offer ${id}`, detail: 'detail', confidence: 0.82, createdAt: 1 };
}

describe('sub-agents, hooks and the background observer', () => {
  it('shapes a sub-agent from start, progress and end', () => {
    let state = chatReducer(initialStore, { type: 'host', message: { type: 'state', state: baseState } });
    state = chatReducer(state, { type: 'host', message: { type: 'turnStart', message: userMessage('u1', 'go') } });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'subagentStart', agentId: 'a1', name: 'reviewer', prompt: 'Check the diff', wait: false },
    });
    expect(state.subagentOrder).toEqual(['a1']);
    expect(state.subagents['a1']).toMatchObject({
      agentId: 'a1',
      name: 'reviewer',
      prompt: 'Check the diff',
      wait: false,
      status: 'running',
      text: '',
      reasoning: '',
      calls: [],
    });

    state = chatReducer(
      state,
      progress('a1', { type: 'textDelta', messageId: 'm', stepIndex: 0, delta: 'Hello ' }),
    );
    state = chatReducer(
      state,
      progress('a1', { type: 'reasoningDelta', messageId: 'm', stepIndex: 0, delta: 'thinking' }),
    );
    state = chatReducer(
      state,
      progress('a1', {
        type: 'toolStart',
        messageId: 'm',
        stepIndex: 0,
        call: { id: 'c1', name: 'read_file', args: '{"path":"a.ts"}', status: 'running' },
      }),
    );
    state = chatReducer(
      state,
      progress('a1', {
        type: 'toolEnd',
        messageId: 'm',
        stepIndex: 0,
        callId: 'c1',
        result: 'contents',
        isError: true,
        details: { path: 'a.ts' },
      }),
    );
    state = chatReducer(state, progress('a1', { type: 'textDelta', messageId: 'm', stepIndex: 0, delta: 'world' }));
    expect(state.subagents['a1']?.text).toBe('Hello world');
    expect(state.subagents['a1']?.reasoning).toBe('thinking');
    expect(state.subagents['a1']?.calls).toEqual([
      { id: 'c1', name: 'read_file', args: '{"path":"a.ts"}', status: 'error', result: 'contents', details: { path: 'a.ts' } },
    ]);
    expect(state.subagents['a1']?.status).toBe('running');

    state = chatReducer(state, {
      type: 'host',
      message: { type: 'subagentEnd', agentId: 'a1', name: 'reviewer', report: 'Found one issue', cancelled: false },
    });
    expect(state.subagents['a1']?.status).toBe('done');
    expect(state.subagents['a1']?.report).toBe('Found one issue');
    expect(visibleSubagents(state)).toHaveLength(1);
  });

  it('marks a cancelled or failed sub-agent and keeps a toolEnd whose toolStart never came', () => {
    let state = chatReducer(initialStore, {
      type: 'host',
      message: { type: 'subagentStart', agentId: 'a1', name: 'reviewer', prompt: 'p', wait: true },
    });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'subagentEnd', agentId: 'a1', name: 'reviewer', report: '', cancelled: true },
    });
    expect(state.subagents['a1']?.status).toBe('cancelled');

    state = chatReducer(state, {
      type: 'host',
      message: { type: 'subagentStart', agentId: 'a2', name: 'reviewer', prompt: 'p', wait: false },
    });
    state = chatReducer(
      state,
      progress('a2', { type: 'toolEnd', messageId: 'm', stepIndex: 0, callId: 'c9', result: 'boom', isError: true }),
    );
    expect(state.subagents['a2']?.calls[0]).toMatchObject({ id: 'c9', status: 'error', result: 'boom' });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'subagentEnd', agentId: 'a2', name: 'reviewer', report: 'failed', cancelled: false, error: 'model refused' },
    });
    expect(state.subagents['a2']?.status).toBe('error');
    expect(state.subagents['a2']?.error).toBe('model refused');
    expect(state.subagentOrder).toEqual(['a1', 'a2']);
  });

  it('keeps a running background agent across turnEnd and clears everything on the next turnStart', () => {
    let state = chatReducer(initialStore, { type: 'host', message: { type: 'state', state: baseState } });
    state = chatReducer(state, { type: 'host', message: { type: 'turnStart', message: userMessage('u1', 'go') } });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'assistantStart', messageId: 'm1', stepIndex: 0 },
    });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'subagentStart', agentId: 'bg', name: 'reviewer', prompt: 'p', wait: false },
    });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'subagentStart', agentId: 'fg', name: 'reviewer', prompt: 'p', wait: true },
    });
    state = chatReducer(state, { type: 'host', message: { type: 'turnEnd', messageId: 'm1' } });
    expect(visibleSubagents(state).map((agent) => agent.agentId)).toEqual(['bg', 'fg']);

    // The report lands after the turn ended; it stays visible...
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'subagentEnd', agentId: 'bg', name: 'reviewer', report: 'late report', cancelled: false },
    });
    expect(state.subagents['bg']?.status).toBe('done');
    expect(state.subagents['bg']?.report).toBe('late report');
    // ...even across a snapshot that says the host is idle...
    state = chatReducer(state, { type: 'host', message: { type: 'state', state: { ...baseState, busy: false } } });
    expect(visibleSubagents(state)).toHaveLength(2);
    // ...until the next turn starts.
    state = chatReducer(state, { type: 'host', message: { type: 'turnStart', message: userMessage('u2', 'again') } });
    expect(state.subagents).toEqual({});
    expect(state.subagentOrder).toEqual([]);
  });

  it('drops agents and hooks with the session they belonged to', () => {
    let state = chatReducer(initialStore, { type: 'host', message: { type: 'state', state: baseState } });
    state = chatReducer(state, {
      type: 'host',
      message: { type: 'subagentStart', agentId: 'a1', name: 'reviewer', prompt: 'p', wait: false },
    });
    state = chatReducer(state, { type: 'host', message: { type: 'hookEvent', event: 'PreToolUse', status: 'allowed' } });
    const other: ChatState = { ...baseState, session: { ...baseState.session, id: 's2' } };
    state = chatReducer(state, { type: 'host', message: { type: 'state', state: other } });
    expect(state.subagents).toEqual({});
    expect(state.hooks).toEqual([]);
  });

  it('caps hook events at 12, newest first, and clears them on turnStart', () => {
    let state = chatReducer(initialStore, { type: 'host', message: { type: 'state', state: baseState } });
    for (let index = 0; index < MAX_HOOKS + 3; index += 1) {
      state = chatReducer(state, {
        type: 'host',
        message: { type: 'hookEvent', event: `Hook${index}`, status: index % 2 === 0 ? 'allowed' : 'blocked', detail: `d${index}` },
      });
    }
    expect(state.hooks).toHaveLength(MAX_HOOKS);
    expect(state.hooks[0]).toMatchObject({ event: `Hook${MAX_HOOKS + 2}`, status: 'allowed', detail: `d${MAX_HOOKS + 2}` });
    expect(state.hooks[1]).toMatchObject({ event: `Hook${MAX_HOOKS + 1}`, status: 'blocked' });
    expect(state.hooks.at(-1)).toMatchObject({ event: 'Hook3' });
    expect(new Set(state.hooks.map((hook) => hook.id)).size).toBe(MAX_HOOKS);

    state = chatReducer(state, { type: 'host', message: { type: 'turnStart', message: userMessage('u1', 'go') } });
    expect(state.hooks).toEqual([]);
  });

  it('upserts offers newest first, removes and resets them, and seeds them from state', () => {
    let state = chatReducer(initialStore, { type: 'host', message: { type: 'offer', offer: offer('o1') } });
    state = chatReducer(state, { type: 'host', message: { type: 'offer', offer: offer('o2', 'improvement') } });
    expect(state.offers.map((item) => item.id)).toEqual(['o2', 'o1']);
    // The same offer again moves to the front instead of duplicating.
    state = chatReducer(state, { type: 'host', message: { type: 'offer', offer: { ...offer('o1'), title: 'Updated' } } });
    expect(state.offers.map((item) => item.id)).toEqual(['o1', 'o2']);
    expect(state.offers[0]?.title).toBe('Updated');

    state = chatReducer(state, { type: 'host', message: { type: 'offerRemoved', id: 'o1' } });
    expect(state.offers.map((item) => item.id)).toEqual(['o2']);
    state = chatReducer(state, { type: 'host', message: { type: 'offerRemoved', id: 'missing' } });
    expect(state.offers).toHaveLength(1);

    state = chatReducer(state, { type: 'host', message: { type: 'offersReset', offers: [offer('r1'), offer('r2')] } });
    expect(state.offers.map((item) => item.id)).toEqual(['r1', 'r2']);

    // A snapshot that carries the list replaces it; one without the key leaves it alone.
    state = chatReducer(state, { type: 'host', message: { type: 'state', state: { ...baseState, offers: [offer('s1')] } } });
    expect(state.offers.map((item) => item.id)).toEqual(['s1']);
    state = chatReducer(state, { type: 'host', message: { type: 'state', state: baseState } });
    expect(state.offers.map((item) => item.id)).toEqual(['s1']);
  });

  it('removes offers locally on dismiss and dismissAll, but not on apply', () => {
    let state = chatReducer(initialStore, { type: 'host', message: { type: 'state', state: { ...baseState, offers: [offer('o1'), offer('o2')] } } });
    state = chatReducer(state, { type: 'offerAct', id: 'o1', action: 'apply' });
    expect(state.offers).toHaveLength(2);
    state = chatReducer(state, { type: 'offerAct', id: 'o1', action: 'dismiss' });
    expect(state.offers.map((item) => item.id)).toEqual(['o2']);
    state = chatReducer(state, { type: 'offerAct', action: 'dismissAll' });
    expect(state.offers).toEqual([]);
    // Offers survive a new turn: the host drops them when it is done with them.
    state = chatReducer(state, { type: 'host', message: { type: 'offer', offer: offer('o3') } });
    state = chatReducer(state, { type: 'host', message: { type: 'turnStart', message: userMessage('u1', 'go') } });
    expect(state.offers.map((item) => item.id)).toEqual(['o3']);
  });

  it('tracks the watch switch from state and watchStatus', () => {
    let state = chatReducer(initialStore, { type: 'host', message: { type: 'state', state: baseState } });
    expect(state.watch).toBeUndefined();
    expect(state.watching).toBeUndefined();

    // A snapshot without the keys leaves the switch alone.
    state = chatReducer(state, { type: 'host', message: { type: 'watchStatus', enabled: true, watching: 3 } });
    expect(state.watch).toBe(true);
    expect(state.watching).toBe(3);
    state = chatReducer(state, { type: 'host', message: { type: 'state', state: baseState } });
    expect(state.watch).toBe(true);

    // The toggle flips the chip at once; the host confirms with watchStatus.
    state = chatReducer(state, { type: 'setWatch', enabled: false });
    expect(state.watch).toBe(false);
    state = chatReducer(state, { type: 'host', message: { type: 'watchStatus', enabled: false, watching: 0 } });
    expect(state.watch).toBe(false);
    expect(state.watching).toBe(0);

    state = chatReducer(state, { type: 'host', message: { type: 'state', state: { ...baseState, watch: true, watching: 7 } } });
    expect(state.watch).toBe(true);
    expect(state.watching).toBe(7);
  });
});

describe('view state', () => {
  it('keeps one menu open at a time and starts with none', () => {
    expect(initialStore.ui).toEqual({ openMenu: null, jumpedUp: false, dismissedFooters: [] });
    let state = chatReducer(initialStore, { type: 'openMenu', menu: 'chats' });
    expect(state.ui.openMenu).toBe('chats');
    state = chatReducer(state, { type: 'openMenu', menu: 'model' });
    expect(state.ui.openMenu).toBe('model');
    state = chatReducer(state, { type: 'openMenu', menu: null });
    expect(state.ui.openMenu).toBeNull();
  });

  it('tracks whether the user scrolled away from the latest message', () => {
    let state = chatReducer(initialStore, { type: 'setJumpedUp', value: true });
    expect(state.ui.jumpedUp).toBe(true);
    state = chatReducer(state, { type: 'setJumpedUp', value: true });
    expect(state.ui.jumpedUp).toBe(true);
    state = chatReducer(state, { type: 'setJumpedUp', value: false });
    expect(state.ui.jumpedUp).toBe(false);
  });

  it('remembers rejected code footers once per key', () => {
    const key = footerKey('src/a.ts', 0);
    expect(key).toBe('src/a.ts#0');
    let state = chatReducer(initialStore, { type: 'dismissFooter', key });
    state = chatReducer(state, { type: 'dismissFooter', key });
    state = chatReducer(state, { type: 'dismissFooter', key: 'src/a.ts#1' });
    expect(state.ui.dismissedFooters).toEqual(['src/a.ts#0', 'src/a.ts#1']);
  });

  it('closes menus and follows the reply when a turn starts, and when another chat opens', () => {
    let state = chatReducer(initialStore, { type: 'host', message: { type: 'state', state: baseState } });
    state = chatReducer(state, { type: 'openMenu', menu: 'more' });
    state = chatReducer(state, { type: 'setJumpedUp', value: true });
    state = chatReducer(state, { type: 'host', message: { type: 'turnStart', message: userMessage('u1', 'go') } });
    expect(state.ui).toEqual({ openMenu: null, jumpedUp: false, dismissedFooters: [] });

    state = chatReducer(state, { type: 'openMenu', menu: 'history' });
    state = chatReducer(state, { type: 'setJumpedUp', value: true });
    // A snapshot of the same chat leaves the menus alone...
    state = chatReducer(state, { type: 'host', message: { type: 'state', state: baseState } });
    expect(state.ui.openMenu).toBe('history');
    expect(state.ui.jumpedUp).toBe(true);
    // ...but opening another chat resets the view.
    const other: ChatState = { ...baseState, session: { ...baseState.session, id: 's2' } };
    state = chatReducer(state, { type: 'host', message: { type: 'state', state: other } });
    expect(state.ui.openMenu).toBeNull();
    expect(state.ui.jumpedUp).toBe(false);
  });
});
