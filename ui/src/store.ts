import type { ChatState, HostMessage } from '../../src/chat/protocol';
import type { AssistantMessage, AssistantStep, Message, UserMessage } from '../../src/chat/session';
import type { AttachmentRef, IndexStatus, PlanItem, QuotaInfo } from '../../src/chat/types';

/** The assistant message a turn is currently writing, kept apart from the snapshot. */
export interface LiveTurn {
  message: AssistantMessage;
  /** The step new deltas belong to. */
  stepIndex: number;
  /** False once turnEnd arrived; the message stays visible until the host's state catches up. */
  streaming: boolean;
}

export interface Notice {
  id: number;
  level: 'info' | 'warning' | 'error';
  message: string;
}

export interface QuestionRequest {
  id: string;
  question: string;
  options?: string[];
}

export interface ConfirmRequest {
  id: string;
  message: string;
}

export interface ChatStoreState {
  /** The last authoritative snapshot from the host. */
  snapshot: ChatState | null;
  live: LiveTurn | null;
  /** User messages that arrived before any snapshot did. */
  pendingUsers: UserMessage[];
  questions: QuestionRequest[];
  confirms: ConfirmRequest[];
  plan: PlanItem[] | null;
  notices: Notice[];
  attachments: AttachmentRef[];
  /** Mirrors of the snapshot so quota/index messages work before the first state. */
  quota: QuotaInfo | null;
  index: IndexStatus | null;
  appName: string | null;
  noticeSeq: number;
  /** A user turn started but no assistant message exists yet. */
  turnActive: boolean;
}

export type ChatAction =
  | { type: 'host'; message: HostMessage }
  | { type: 'dismissNotice'; id: number }
  | { type: 'addAttachment'; attachment: AttachmentRef }
  | { type: 'removeAttachment'; index: number }
  | { type: 'clearAttachments' }
  | { type: 'resolveQuestion'; id: string }
  | { type: 'resolveConfirm'; id: string }
  | { type: 'clearPlan' };

export const initialStore: ChatStoreState = {
  snapshot: null,
  live: null,
  pendingUsers: [],
  questions: [],
  confirms: [],
  plan: null,
  notices: [],
  attachments: [],
  quota: null,
  index: null,
  appName: null,
  noticeSeq: 0,
  turnActive: false,
};

function emptyStep(): AssistantStep {
  return { text: '', toolCalls: [] };
}

function padSteps(steps: AssistantStep[], stepIndex: number): AssistantStep[] {
  const out = steps.slice();
  while (out.length <= stepIndex) {
    out.push(emptyStep());
  }
  return out;
}

function newLive(messageId: string, stepIndex: number): LiveTurn {
  return {
    message: {
      id: messageId,
      role: 'assistant',
      steps: padSteps([], stepIndex),
      createdAt: Date.now(),
    },
    stepIndex,
    streaming: true,
  };
}

/** The live turn for messageId, created or padded if the host skipped ahead. */
function ensureLive(state: ChatStoreState, messageId: string, stepIndex: number): LiveTurn {
  if (state.live && state.live.message.id === messageId) {
    return {
      ...state.live,
      stepIndex,
      message: { ...state.live.message, steps: padSteps(state.live.message.steps, stepIndex) },
    };
  }
  return newLive(messageId, stepIndex);
}

function patchStep(
  state: ChatStoreState,
  messageId: string,
  stepIndex: number,
  update: (step: AssistantStep) => AssistantStep,
): ChatStoreState {
  const live = ensureLive(state, messageId, stepIndex);
  const steps = live.message.steps.map((step, index) => (index === stepIndex ? update(step) : step));
  return { ...state, live: { ...live, stepIndex, message: { ...live.message, steps } } };
}

function attachmentKey(attachment: AttachmentRef): string {
  return `${attachment.kind}:${attachment.label}:${attachment.path ?? ''}`;
}

function addNotice(state: ChatStoreState, level: Notice['level'], message: string): ChatStoreState {
  const id = state.noticeSeq + 1;
  return { ...state, noticeSeq: id, notices: [...state.notices, { id, level, message }] };
}

/** Everything the chat shows in order: snapshot messages, then the live assistant turn. */
export function visibleMessages(state: ChatStoreState): Message[] {
  const base = state.snapshot?.session.messages ?? [];
  const ids = new Set(base.map((message) => message.id));
  const out: Message[] = [...base];
  for (const user of state.pendingUsers) {
    if (!ids.has(user.id)) {
      out.push(user);
    }
  }
  if (state.live && !ids.has(state.live.message.id)) {
    out.push(state.live.message);
  }
  return out;
}

/** A live turn, or a snapshot that says the host is working, means the Stop button shows. */
export function isBusy(state: ChatStoreState): boolean {
  if (state.live) {
    return state.live.streaming;
  }
  return state.turnActive || (state.snapshot?.busy ?? false);
}

export function chatReducer(state: ChatStoreState, action: ChatAction): ChatStoreState {
  switch (action.type) {
    case 'dismissNotice':
      return { ...state, notices: state.notices.filter((notice) => notice.id !== action.id) };
    case 'addAttachment': {
      const key = attachmentKey(action.attachment);
      if (state.attachments.some((attachment) => attachmentKey(attachment) === key)) {
        return state;
      }
      return { ...state, attachments: [...state.attachments, action.attachment] };
    }
    case 'removeAttachment':
      return { ...state, attachments: state.attachments.filter((_, index) => index !== action.index) };
    case 'clearAttachments':
      return state.attachments.length === 0 ? state : { ...state, attachments: [] };
    case 'resolveQuestion':
      return { ...state, questions: state.questions.filter((question) => question.id !== action.id) };
    case 'resolveConfirm':
      return { ...state, confirms: state.confirms.filter((confirm) => confirm.id !== action.id) };
    case 'clearPlan':
      return state.plan ? { ...state, plan: null } : state;
    case 'host':
      return reduceHostMessage(state, action.message);
    default:
      return state;
  }
}

function reduceHostMessage(state: ChatStoreState, message: HostMessage): ChatStoreState {
  switch (message.type) {
    case 'hello':
      return { ...state, appName: message.name };
    case 'state': {
      const snapshot = message.state;
      let live = state.live;
      if (live) {
        const stored = snapshot.session.messages.some((item) => item.id === live?.message.id);
        // Keep streaming into a snapshot taken mid-turn; once the turn ended
        // (or the message is stored) the snapshot is authoritative.
        if (stored || !live.streaming) {
          live = null;
        }
      }
      return {
        ...state,
        snapshot,
        live,
        pendingUsers: [],
        plan: snapshot.busy ? state.plan : null,
        turnActive: snapshot.busy ? state.turnActive : false,
        quota: snapshot.quota ?? null,
        index: snapshot.index,
      };
    }
    case 'turnStart': {
      const user = message.message;
      if (user.role !== 'user') {
        return state;
      }
      let snapshot = state.snapshot;
      let pendingUsers = state.pendingUsers;
      if (snapshot) {
        const exists = snapshot.session.messages.some((item) => item.id === user.id);
        snapshot = exists
          ? snapshot
          : { ...snapshot, session: { ...snapshot.session, messages: [...snapshot.session.messages, user] } };
        pendingUsers = [];
      } else {
        pendingUsers = [...pendingUsers, user];
      }
      return {
        ...state,
        snapshot,
        pendingUsers,
        live: null,
        plan: null,
        turnActive: true,
        questions: [],
        confirms: [],
      };
    }
    case 'assistantStart': {
      // A turn can have several steps; each start re-announces the same message id.
      const live = ensureLive(state, message.messageId, message.stepIndex);
      return { ...state, live: { ...live, streaming: true }, turnActive: true };
    }
    case 'textDelta':
      return patchStep(state, message.messageId, message.stepIndex, (step) => ({
        ...step,
        text: step.text + message.delta,
      }));
    case 'reasoningDelta':
      return patchStep(state, message.messageId, message.stepIndex, (step) => ({
        ...step,
        reasoning: (step.reasoning ?? '') + message.delta,
      }));
    case 'toolStart':
      return patchStep(state, message.messageId, message.stepIndex, (step) => {
        const call = { ...message.call, status: 'running' as const };
        const exists = step.toolCalls.some((item) => item.id === call.id);
        return {
          ...step,
          toolCalls: exists ? step.toolCalls.map((item) => (item.id === call.id ? call : item)) : [...step.toolCalls, call],
        };
      });
    case 'toolEnd':
      return patchStep(state, message.messageId, message.stepIndex, (step) => {
        const record = {
          status: message.isError ? ('error' as const) : ('done' as const),
          result: message.result,
          ...(message.details ? { details: message.details } : {}),
        };
        const exists = step.toolCalls.some((item) => item.id === message.callId);
        if (exists) {
          return {
            ...step,
            toolCalls: step.toolCalls.map((item) => (item.id === message.callId ? { ...item, ...record } : item)),
          };
        }
        // The matching toolStart never made it; still show what came back.
        return {
          ...step,
          toolCalls: [...step.toolCalls, { id: message.callId, name: 'tool', args: '{}', ...record }],
        };
      });
    case 'usage': {
      const live = ensureLive(state, message.messageId, state.live?.stepIndex ?? 0);
      return { ...state, live: { ...live, message: { ...live.message, usage: message.usage } } };
    }
    case 'turnEnd': {
      if (!state.live) {
        return state.turnActive ? { ...state, turnActive: false } : state;
      }
      if (message.messageId && state.live.message.id !== message.messageId) {
        return state;
      }
      return {
        ...state,
        live: {
          ...state.live,
          streaming: false,
          message: {
            ...state.live.message,
            error: message.error,
            cancelled: message.cancelled,
          },
        },
        turnActive: false,
      };
    }
    case 'question': {
      const question: QuestionRequest = {
        id: message.id,
        question: message.question,
        ...(message.options ? { options: message.options } : {}),
      };
      const exists = state.questions.some((item) => item.id === question.id);
      return {
        ...state,
        questions: exists ? state.questions.map((item) => (item.id === question.id ? question : item)) : [...state.questions, question],
      };
    }
    case 'questionResolved':
      return { ...state, questions: state.questions.filter((question) => question.id !== message.id) };
    case 'confirmRequest': {
      const confirm: ConfirmRequest = { id: message.id, message: message.message };
      const exists = state.confirms.some((item) => item.id === confirm.id);
      return { ...state, confirms: exists ? state.confirms : [...state.confirms, confirm] };
    }
    case 'plan':
      return { ...state, plan: message.items };
    case 'notice':
      return addNotice(state, message.level, message.message);
    case 'attachment': {
      const key = attachmentKey(message.attachment);
      if (state.attachments.some((item) => attachmentKey(item) === key)) {
        return state;
      }
      return { ...state, attachments: [...state.attachments, message.attachment] };
    }
    case 'quota':
      return { ...state, quota: message.quota };
    case 'indexStatus':
      return { ...state, index: message.status };
    default:
      return state;
  }
}
