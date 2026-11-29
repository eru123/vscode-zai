import type { CancelToken } from '../core/glmClient';
import type { Budget } from './budget';
import type {
  AppliedEdit,
  CodebaseSearch,
  SessionSearch,
  SkillSource,
  SubagentDispatcher,
  ToolPolicy,
  ToolRegistry,
  ToolUi,
} from './tools';
import type { AssistantStep, ChatMode } from '../chat/session';
import type { ToolCallRecord, Usage } from '../chat/types';

/** An edit without its undo handle, for the UI. */
export type AppliedEditSummary = Omit<AppliedEdit, 'undo'>;

/** What the chat shows while a turn runs. */
export type TurnEvent =
  | { type: 'assistantStart'; messageId: string; stepIndex: number }
  | { type: 'textDelta'; messageId: string; stepIndex: number; delta: string }
  | { type: 'reasoningDelta'; messageId: string; stepIndex: number; delta: string }
  | { type: 'toolStart'; messageId: string; stepIndex: number; call: ToolCallRecord }
  | {
      type: 'toolEnd';
      messageId: string;
      stepIndex: number;
      callId: string;
      result: string;
      isError: boolean;
      details?: Record<string, unknown>;
    }
  | { type: 'edits'; messageId: string; edits: AppliedEditSummary[] }
  | { type: 'usage'; messageId: string; usage: Usage }
  | { type: 'assistantEnd'; messageId: string; stepIndex: number; finishReason?: string }
  | { type: 'notice'; message: string; level: 'info' | 'warning' | 'error' }
  | { type: 'error'; message: string };

/** The model settings for one turn. */
export interface TurnSettings {
  baseUrl: string;
  model: string;
  thinking: boolean;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
  mode: ChatMode;
}

/** Everything the loop needs besides the conversation. */
export interface TurnDeps {
  settings: TurnSettings;
  messageId: string;
  /** Every registered tool; the loop keeps only what the mode allows. */
  registry: ToolRegistry;
  policy: ToolPolicy;
  budget: Budget;
  apiKey: string;
  token: CancelToken;
  workspaceFolders: readonly string[];
  trusted: boolean;
  /** Present when the codebase index is on. */
  index?: CodebaseSearch;
  /** The harness's extras, when it runs the turn. */
  subagents?: SubagentDispatcher;
  skills?: SkillSource;
  sessions?: SessionSearch;
  ui: ToolUi;
  log(message: string): void;
  onEvent(event: TurnEvent): void;
  /** The model call; tests substitute a scripted one. */
  stream?: typeof import('../core/glmClient').streamChat;
}

export interface TurnOutcome {
  /** The steps the turn produced, in order, for the session record. */
  steps: AssistantStep[];
  /** The final answer text. */
  text: string;
  toolCalls: ToolCallRecord[];
  usage: Usage;
  cancelled: boolean;
  error?: string;
  /** Undoes every edit the turn applied, when any tool recorded one. */
  undoEdits?: () => Promise<void>;
}

/**
 * `runTurn(messages, deps)` lives in ./loop.ts: it streams the model, runs
 * the tools it asks for, feeds the results back, and repeats until the model
 * answers without tools, the step budget runs out, or the token cancels.
 * Events describe the turn as it happens; the outcome is the record.
 */
