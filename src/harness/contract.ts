import type { CancelToken, ChatMessage } from '../core/glmClient';
import type { Budget } from '../agent/budget';
import type {
  CodebaseSearch,
  SessionSearch,
  SkillSource,
  SubagentDispatcher,
  ToolPolicy,
  ToolRegistry,
  ToolUi,
} from '../agent/tools';
import type { TurnEvent } from '../agent/turn';
import type { AssistantStep, ChatMode } from '../chat/session';
import type { ToolCallRecord, Usage } from '../chat/types';

/**
 * The harness around the agent loop: hooks at the points ZCode and Claude
 * Code hook, and sub-agents a turn can hand work to. Every transition is an
 * event, so a long-running turn can end while its sub-agents keep working and
 * the chat resumes when they report back.
 */

export type HookEvent =
  | 'SessionStart'
  | 'UserPromptSubmit'
  | 'PreToolUse'
  | 'PostToolUse'
  | 'Stop'
  | 'SubagentStop'
  | 'PreCompact'
  | 'Notification';

/** What a hook is told about the thing it is asked about. */
export interface HookInput {
  event: HookEvent;
  sessionId: string;
  cwd: string;
  toolName?: string;
  toolInput?: unknown;
  toolResult?: string;
  toolError?: boolean;
  prompt?: string;
  agent?: string;
  /** Why the agent wants to stop, for Stop and SubagentStop. */
  stopReason?: string;
}

export interface HookDecision {
  /** Refuse the action; `reason` is told to the model. */
  block: boolean;
  reason?: string;
  /** Extra text to put in front of the model with its next message. */
  context?: string;
  /** Replace the tool's input (PreToolUse). */
  updatedInput?: Record<string, unknown>;
  /** Stop/SubagentStop: keep going instead of stopping. */
  continue?: boolean;
}

export interface HookRunner {
  run(event: HookEvent, input: HookInput, token: CancelToken): Promise<HookDecision>;
}

export interface AgentDefinition {
  name: string;
  description: string;
  systemPrompt: string;
  /** Tool names the agent may use, or '*' for every tool the parent has. */
  tools: '*' | string[];
  model?: string;
  maxSteps?: number;
  thinking?: boolean;
  source: 'builtin' | 'project' | 'user';
}

export interface AgentCatalog {
  list(): AgentDefinition[];
  get(name: string): AgentDefinition | undefined;
}

export interface SubagentRequest {
  agent: string;
  prompt: string;
  parentMessageId: string;
  /** Wait for the report, or start it and let the chat resume when it finishes. */
  wait: boolean;
}

export interface SubagentReport {
  agentId: string;
  name: string;
  report: string;
  usage: Usage;
  steps: AssistantStep[];
  cancelled: boolean;
  error?: string;
}

export interface SubagentHandle {
  agentId: string;
  name: string;
  prompt: string;
  done: Promise<SubagentReport>;
  cancel(): void;
}

export type HarnessEvent =
  | TurnEvent
  | {
      type: 'hook';
      event: HookEvent;
      status: 'running' | 'allowed' | 'blocked' | 'failed';
      detail?: string;
    }
  | { type: 'subagentStart'; agentId: string; name: string; prompt: string; wait: boolean }
  | { type: 'subagentProgress'; agentId: string; name: string; event: TurnEvent }
  | {
      type: 'subagentEnd';
      agentId: string;
      name: string;
      report: string;
      cancelled: boolean;
      error?: string;
    };

export interface HarnessSettings {
  baseUrl: string;
  model: string;
  thinking: boolean;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
  mode: ChatMode;
}

export interface HarnessDeps {
  messageId: string;
  sessionId: string;
  cwd: string;
  settings: HarnessSettings;
  registry: ToolRegistry;
  policy: ToolPolicy;
  budget: Budget;
  apiKey: string;
  token: CancelToken;
  workspaceFolders: readonly string[];
  trusted: boolean;
  ui: ToolUi;
  index?: CodebaseSearch;
  log(message: string): void;
  hooks: HookRunner;
  /** The harness's extras, handed to the loop and so to every tool. */
  subagents?: SubagentDispatcher;
  skills?: SkillSource;
  sessions?: SessionSearch;
  onEvent(event: HarnessEvent): void;
  stream?: typeof import('../core/glmClient').streamChat;
}

export interface HarnessOutcome {
  steps: AssistantStep[];
  text: string;
  toolCalls: ToolCallRecord[];
  usage: Usage;
  cancelled: boolean;
  error?: string;
  undoEdits?: () => Promise<void>;
  /** Text hooks asked to add before the model's first message. */
  addedContext?: string;
}

export interface HarnessRuntime {
  run(messages: readonly ChatMessage[], deps: HarnessDeps): Promise<HarnessOutcome>;
}

/** How many times a Stop hook may send the agent back to work in one turn. */
export const STOP_CONTINUATION_LIMIT = 3;
