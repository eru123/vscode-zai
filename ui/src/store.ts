import type { ChatState, EditSummary, HostMessage, Offer } from '../../src/chat/protocol';
import type { AssistantMessage, AssistantStep, Message, UserMessage } from '../../src/chat/session';
import type { AttachmentRef, IndexStatus, PlanItem, QuotaInfo, ToolCallRecord } from '../../src/chat/types';

/** The assistant message a turn is currently writing, kept apart from the snapshot. */
export interface LiveTurn {
  message: AssistantMessage;
  /** The step new deltas belong to. */
  stepIndex: number;
  /** False once turnEnd arrived; the message stays visible until the host's state catches up. */
  streaming: boolean;
}

export type SubagentStatus = 'running' | 'done' | 'error' | 'cancelled';

/**
 * One sub-agent the harness spawned during a turn, with the transcript it
 * produced. A background agent outlives the turn that started it: it stays
 * here until the next turnStart, so its report still has somewhere to land.
 */
export interface SubagentEntry {
  agentId: string;
  name: string;
  prompt: string;
  /** True when the reply waited for the report; false for a background agent. */
  wait: boolean;
  status: SubagentStatus;
  text: string;
  reasoning: string;
  calls: ToolCallRecord[];
  report?: string;
  error?: string;
}

export type HookStatus = 'running' | 'allowed' | 'blocked' | 'failed';

/** One hook run at a harness hook point; the store keeps the newest MAX_HOOKS. */
export interface HookEvent {
  id: number;
  event: string;
  status: HookStatus;
  detail?: string;
}

/** Most hook lines kept for one turn. */
export const MAX_HOOKS = 12;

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

/** Every menu or popover the webview can show; only one is open at a time. */
export type MenuKind = 'chats' | 'history' | 'more' | 'mode' | 'model';

/** Purely local view state: nothing here is ever sent to the host. */
export interface UiState {
  /** The open menu, if any. */
  openMenu: MenuKind | null;
  /** True once the user scrolled away from the bottom during a stream. */
  jumpedUp: boolean;
  /** Code-block footers (Apply / View diff / Reject) the user rejected, by key. */
  dismissedFooters: string[];
}

export const initialUi: UiState = { openMenu: null, jumpedUp: false, dismissedFooters: [] };

export interface ChatStoreState {
  /** The last authoritative snapshot from the host. */
  snapshot: ChatState | null;
  ui: UiState;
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
  /** The files each reply changed, by assistant message id, grown by `changes` events as the reply runs. */
  changesByMessage: Record<string, EditSummary[]>;
  /** Replies whose undo was sent and not yet answered, so the button waits instead of resending. */
  undoPending: string[];
  /** Sub-agents of the current turn by agent id; `subagentOrder` fixes their order. */
  subagents: Record<string, SubagentEntry>;
  subagentOrder: string[];
  /** The hooks that ran during the current turn, newest first, at most MAX_HOOKS. */
  hooks: HookEvent[];
  hookSeq: number;
  /** Help the background observer offers, newest first, until the host removes it. */
  offers: Offer[];
  /** The observer's switch; undefined until the host says whether it is on. */
  watch: boolean | undefined;
  /** Files the observer currently has dirty and queued for review. */
  watching: number | undefined;
}

export type ChatAction =
  | { type: 'host'; message: HostMessage }
  | { type: 'dismissNotice'; id: number }
  | { type: 'addAttachment'; attachment: AttachmentRef }
  | { type: 'removeAttachment'; index: number }
  | { type: 'clearAttachments' }
  | { type: 'resolveQuestion'; id: string }
  | { type: 'resolveConfirm'; id: string }
  | { type: 'undoTurn'; messageId: string }
  | { type: 'clearPlan' }
  /** The local half of acting on an offer; the host gets the `offerAct` message from the caller. */
  | { type: 'offerAct'; id?: string; action: 'apply' | 'dismiss' | 'dismissAll' }
  /** Flips the chip at once; `watchStatus` confirms or corrects it. The caller sends `setWatch`. */
  | { type: 'setWatch'; enabled: boolean }
  /** Opens a menu and closes any other; null closes all. */
  | { type: 'openMenu'; menu: MenuKind | null }
  /** Whether the user is still within reach of the latest message. */
  | { type: 'setJumpedUp'; value: boolean }
  /** Hides the Apply / View diff / Reject footer of one code block for good. */
  | { type: 'dismissFooter'; key: string };

export const initialStore: ChatStoreState = {
  snapshot: null,
  ui: initialUi,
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
  changesByMessage: {},
  undoPending: [],
  subagents: {},
  subagentOrder: [],
  hooks: [],
  hookSeq: 0,
  offers: [],
  watch: undefined,
  watching: undefined,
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
  // Two pasted images can share a name ("image.png") and differ in bytes; the
  // data URL's length and tail tell them apart without hashing in the webview.
  const content = attachment.content;
  const imagePart =
    content !== undefined && content.startsWith('data:image/')
      ? `:${content.length}:${content.slice(-64)}`
      : '';
  return `${attachment.kind}:${attachment.label}:${attachment.path ?? ''}${imagePart}`;
}

function addNotice(state: ChatStoreState, level: Notice['level'], message: string): ChatStoreState {
  const id = state.noticeSeq + 1;
  return { ...state, noticeSeq: id, notices: [...state.notices, { id, level, message }] };
}

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const out = { ...record };
  delete out[key];
  return out;
}

/** True from the click on Undo all until the host answers for that reply. */
export function isUndoPending(state: ChatStoreState, messageId: string): boolean {
  return state.undoPending.includes(messageId);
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

/** The sub-agents to show, in the order they started. */
export function visibleSubagents(state: ChatStoreState): SubagentEntry[] {
  const out: SubagentEntry[] = [];
  for (const id of state.subagentOrder) {
    const entry = state.subagents[id];
    if (entry) {
      out.push(entry);
    }
  }
  return out;
}

function newSubagent(agentId: string, name: string, prompt: string, wait: boolean): SubagentEntry {
  return { agentId, name, prompt, wait, status: 'running', text: '', reasoning: '', calls: [] };
}

/** Puts an entry back into the store, adding it to the order only when it is new. */
function withSubagent(state: ChatStoreState, entry: SubagentEntry): ChatStoreState {
  const known = state.subagents[entry.agentId] !== undefined;
  return {
    ...state,
    subagents: { ...state.subagents, [entry.agentId]: entry },
    subagentOrder: known ? state.subagentOrder : [...state.subagentOrder, entry.agentId],
  };
}

/** One event of a sub-agent's own transcript, folded into its entry. */
function reduceSubagentProgress(
  state: ChatStoreState,
  agentId: string,
  name: string,
  event: Extract<HostMessage, { type: 'subagentProgress' }>['event'],
): ChatStoreState {
  const current = state.subagents[agentId] ?? newSubagent(agentId, name, '', false);
  let entry: SubagentEntry;
  switch (event.type) {
    case 'assistantStart':
      entry = current;
      break;
    case 'textDelta':
      entry = { ...current, text: current.text + event.delta };
      break;
    case 'reasoningDelta':
      entry = { ...current, reasoning: current.reasoning + event.delta };
      break;
    case 'toolStart': {
      const call: ToolCallRecord = { ...event.call, status: 'running' };
      const exists = current.calls.some((item) => item.id === call.id);
      entry = {
        ...current,
        calls: exists ? current.calls.map((item) => (item.id === call.id ? call : item)) : [...current.calls, call],
      };
      break;
    }
    case 'toolEnd': {
      const record = {
        status: event.isError ? ('error' as const) : ('done' as const),
        result: event.result,
        ...(event.details ? { details: event.details } : {}),
      };
      const exists = current.calls.some((item) => item.id === event.callId);
      entry = {
        ...current,
        calls: exists
          ? current.calls.map((item) => (item.id === event.callId ? { ...item, ...record } : item))
          : // The matching toolStart never made it; still show what came back.
            [...current.calls, { id: event.callId, name: 'tool', args: '{}', ...record }],
      };
      break;
    }
    default:
      return state;
  }
  return withSubagent(state, { ...entry, name });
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
    case 'undoTurn':
      return isUndoPending(state, action.messageId)
        ? state
        : { ...state, undoPending: [...state.undoPending, action.messageId] };
    case 'clearPlan':
      return state.plan ? { ...state, plan: null } : state;
    case 'offerAct': {
      // Apply leaves the offer: the host starts a turn and removes it when it
      // chooses. Dismissals leave at once rather than waiting for offerRemoved.
      if (action.action === 'dismissAll') {
        return state.offers.length === 0 ? state : { ...state, offers: [] };
      }
      if (action.action === 'dismiss' && action.id !== undefined) {
        return state.offers.some((offer) => offer.id === action.id)
          ? { ...state, offers: state.offers.filter((offer) => offer.id !== action.id) }
          : state;
      }
      return state;
    }
    case 'setWatch':
      return state.watch === action.enabled ? state : { ...state, watch: action.enabled };
    case 'openMenu':
      return state.ui.openMenu === action.menu ? state : { ...state, ui: { ...state.ui, openMenu: action.menu } };
    case 'setJumpedUp':
      return state.ui.jumpedUp === action.value ? state : { ...state, ui: { ...state.ui, jumpedUp: action.value } };
    case 'dismissFooter':
      return state.ui.dismissedFooters.includes(action.key)
        ? state
        : { ...state, ui: { ...state.ui, dismissedFooters: [...state.ui.dismissedFooters, action.key] } };
    case 'host':
      return reduceHostMessage(state, action.message);
    default:
      return state;
  }
}

/** The footer key of a fenced code block: its path (or language) and its index among the reply's fences. */
export function footerKey(path: string, index: number): string {
  return `${path}#${index}`;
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
      // A reply the session no longer shows (another chat was opened) takes its card with it.
      const shown = new Set(snapshot.session.messages.map((item) => item.id));
      if (live) {
        shown.add(live.message.id);
      }
      let changesByMessage = state.changesByMessage;
      let undoPending = state.undoPending;
      for (const id of Object.keys(changesByMessage)) {
        if (!shown.has(id)) {
          changesByMessage = withoutKey(changesByMessage, id);
          undoPending = undoPending.filter((pending) => pending !== id);
        }
      }
      // Another session has no part in the turn that ran here: its agents and hooks go with it.
      const sessionChanged = state.snapshot !== null && state.snapshot.session.id !== snapshot.session.id;
      return {
        ...state,
        snapshot,
        live,
        pendingUsers: [],
        plan: snapshot.busy ? state.plan : null,
        turnActive: snapshot.busy ? state.turnActive : false,
        quota: snapshot.quota ?? null,
        index: snapshot.index,
        changesByMessage,
        undoPending,
        // The snapshot carries the observer's state only once a host has it; an
        // older host omits the keys, and then what watchStatus said stands.
        ...(snapshot.offers !== undefined ? { offers: snapshot.offers } : {}),
        ...(snapshot.watch !== undefined ? { watch: snapshot.watch } : {}),
        ...(snapshot.watching !== undefined ? { watching: snapshot.watching } : {}),
        ...(sessionChanged
          ? { subagents: {}, subagentOrder: [], hooks: [], ui: { ...state.ui, openMenu: null, jumpedUp: false } }
          : {}),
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
        undoPending: state.undoPending.length === 0 ? state.undoPending : [],
        // Agents and hooks belong to the turn that spawned them; offers stay until the host drops them.
        subagents: {},
        subagentOrder: [],
        hooks: [],
        // The user just sent something: follow the reply down, and tuck the menus away.
        ui: { ...state.ui, openMenu: null, jumpedUp: false },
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
    case 'changes': {
      const edits = state.changesByMessage[message.messageId];
      return {
        ...state,
        changesByMessage: {
          ...state.changesByMessage,
          [message.messageId]: [...(edits ?? []), ...message.edits],
        },
      };
    }
    case 'changesUndone': {
      const edits = state.changesByMessage[message.messageId];
      if (!edits && !isUndoPending(state, message.messageId)) {
        return state;
      }
      return {
        ...state,
        changesByMessage: withoutKey(state.changesByMessage, message.messageId),
        undoPending: state.undoPending.filter((pending) => pending !== message.messageId),
      };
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
    case 'confirmResolved':
      return { ...state, confirms: state.confirms.filter((confirm) => confirm.id !== message.id) };
    case 'confirmRequest': {
      const confirm: ConfirmRequest = { id: message.id, message: message.message };
      const exists = state.confirms.some((item) => item.id === confirm.id);
      return { ...state, confirms: exists ? state.confirms : [...state.confirms, confirm] };
    }
    case 'plan':
      return { ...state, plan: message.items };
    case 'notice': {
      // Every undoTurn is answered with a notice, so a refused or failed undo
      // puts its button back instead of leaving it disabled.
      const next = addNotice(state, message.level, message.message);
      return next.undoPending.length === 0 ? next : { ...next, undoPending: [] };
    }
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
    case 'hookEvent': {
      const id = state.hookSeq + 1;
      const hook: HookEvent = {
        id,
        event: message.event,
        status: message.status,
        ...(message.detail !== undefined ? { detail: message.detail } : {}),
      };
      return { ...state, hookSeq: id, hooks: [hook, ...state.hooks].slice(0, MAX_HOOKS) };
    }
    case 'subagentStart':
      return withSubagent(state, newSubagent(message.agentId, message.name, message.prompt, message.wait));
    case 'subagentProgress':
      return reduceSubagentProgress(state, message.agentId, message.name, message.event);
    case 'subagentEnd': {
      const status: SubagentStatus = message.cancelled ? 'cancelled' : message.error ? 'error' : 'done';
      const current = state.subagents[message.agentId] ?? newSubagent(message.agentId, message.name, '', false);
      return withSubagent(state, {
        ...current,
        name: message.name,
        status,
        report: message.report,
        ...(message.error !== undefined ? { error: message.error } : {}),
      });
    }
    case 'offer':
      return {
        ...state,
        offers: [message.offer, ...state.offers.filter((offer) => offer.id !== message.offer.id)],
      };
    case 'offerRemoved':
      return state.offers.some((offer) => offer.id === message.id)
        ? { ...state, offers: state.offers.filter((offer) => offer.id !== message.id) }
        : state;
    case 'offersReset':
      return { ...state, offers: message.offers };
    case 'watchStatus':
      return { ...state, watch: message.enabled, watching: message.watching };
    default:
      return state;
  }
}
