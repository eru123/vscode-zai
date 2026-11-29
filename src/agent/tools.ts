import type { CancellationToken } from 'vscode';
import { z } from 'zod';
import type { ChatToolDefinition } from '../core/glmClient';
import type { PlanItem } from '../chat/types';

/** What a tool does to the user's machine; modes allow kinds, not names. */
export type ToolKind = 'read' | 'write' | 'execute';

/** A hit from the codebase index. */
export interface CodebaseSearchHit {
  path: string;
  score: number;
  /** Where in the file the match sits, 1-based inclusive. */
  lines?: { start: number; end: number };
  snippet?: string;
}

/** What the codebase index offers to tools. */
export interface CodebaseSearch {
  search(query: string, limit?: number): Promise<CodebaseSearchHit[]>;
}

/** The rules a tool enforces on itself; the host fills them from settings. */
export interface ToolPolicy {
  allowOutsideWorkspace: boolean;
  commandDenylist: readonly string[];
  commandAsklist: readonly string[];
  /** Files the tools never read, index, or write. */
  secretPatterns: readonly string[];
}

/** How a tool talks to the person watching the chat. */
export interface ToolUi {
  /** Asks a question and resolves with the answer, or undefined when dismissed. */
  ask(question: string, options?: readonly string[]): Promise<string | undefined>;
  /** Asks for a yes/no before something the policy says to confirm. */
  confirm(message: string): Promise<boolean>;
  /** Replaces the plan shown in the chat. */
  plan(items: readonly PlanItem[]): void;
  /** A short note outside the tool-result stream. */
  notify(message: string, level?: 'info' | 'warning' | 'error'): void;
}

/** One change a tool made to the workspace, with the way back. */
export interface AppliedEdit {
  path: string;
  added: number;
  removed: number;
  created: boolean;
  undo(): Promise<void>;
}

/** Collects the edits of one turn so the chat can offer to undo them together. */
export interface EditJournal {
  record(edit: AppliedEdit): void;
}

/** Lets a tool hand work to a sub-agent; present when the harness runs the turn. */
export interface SubagentDispatcher {
  dispatch(request: {
    agent: string;
    prompt: string;
    wait: boolean;
  }): Promise<{ agentId: string; name: string; report?: string; started: boolean }>;
  listAgents(): { name: string; description: string }[];
}

/** Skills the model can load on demand, when the harness provides them. */
export interface SkillSource {
  list(): { name: string; description: string }[];
  load(name: string): Promise<{ name: string; body: string } | undefined>;
  loaded(): string[];
}

/** Search over the user's other chat sessions, clipped to what fits. */
export interface SessionSearch {
  search(
    query: string,
    limit: number
  ): Promise<{ id: string; title: string; excerpt: string }[]>;
}

/** What a tool may touch while it runs. */
export interface ToolContext {
  /** Absolute paths of the workspace folders. */
  workspaceFolders: readonly string[];
  /** False in a restricted (untrusted) workspace. */
  trusted: boolean;
  policy: ToolPolicy;
  token: CancellationToken;
  log(message: string): void;
  ui: ToolUi;
  /** Present when the codebase index is on. */
  index?: CodebaseSearch;
  /** The GLM endpoint and key, for the tools that call Z.AI's own services. */
  glm?: { baseUrl: string; apiKey: string };
  /** Where a tool records the edits it applied, so the turn can be undone as a whole. */
  journal?: EditJournal;
  /** Sub-agents, skills and past sessions, when the harness provides them. */
  subagents?: SubagentDispatcher;
  skills?: SkillSource;
  sessions?: SessionSearch;
}

export interface ToolResult {
  /** What the model sees. */
  content: string;
  /** A small structured summary for the chat UI: paths, counts, diffs. */
  details?: Record<string, unknown>;
}

export interface Tool<S extends z.ZodType = z.ZodType> {
  readonly name: string;
  readonly description: string;
  readonly kind: ToolKind;
  readonly schema: S;
  /** The JSON Schema to send the model, when it is not derived from `schema` (MCP tools). */
  readonly parameters?: Record<string, unknown>;
  run(args: z.output<S>, ctx: ToolContext): Promise<ToolResult>;
}

export type ArgParse<S extends z.ZodType> =
  | { ok: true; data: z.output<S> }
  | { ok: false; error: string };

/** Names GLM accepts for a function. */
const NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/** Validates the model's arguments against a tool's schema, in words the model can act on. */
export function parseToolArgs<S extends z.ZodType>(schema: S, args: unknown): ArgParse<S> {
  const result = schema.safeParse(args);
  if (result.success) {
    return { ok: true, data: result.data };
  }
  const error = result.error.issues
    .map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`)
    .join('; ');
  return { ok: false, error };
}

/** The tool as the model sees it: name, description, and a JSON Schema for its arguments. */
export function toDefinition(tool: Tool<z.ZodType>): ChatToolDefinition {
  if (tool.parameters) {
    return { name: tool.name, description: tool.description, parameters: tool.parameters };
  }
  const schema = z.toJSONSchema(tool.schema, {
    target: 'draft-7',
    io: 'input',
  }) as Record<string, unknown>;
  // The dialect marker is of no use to the model.
  delete schema.$schema;
  return { name: tool.name, description: tool.description, parameters: schema };
}

/** Declares a tool with `args` typed from its schema. */
export function defineTool<S extends z.ZodType>(tool: Tool<S>): Tool<S> {
  return tool;
}

export class ToolRegistry {
  private readonly tools = new Map<string, Tool<z.ZodType>>();

  register<S extends z.ZodType>(tool: Tool<S>): this {
    if (!NAME.test(tool.name)) {
      throw new Error(`Tool name "${tool.name}" must match ${NAME}`);
    }
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool "${tool.name}" is registered twice`);
    }
    this.tools.set(tool.name, tool as Tool<z.ZodType>);
    return this;
  }

  get(name: string): Tool<z.ZodType> | undefined {
    return this.tools.get(name);
  }

  /** Removes one tool; false when there was none. Lets a server's tools be swapped. */
  remove(name: string): boolean {
    return this.tools.delete(name);
  }

  /** Removes every tool whose name starts with `prefix`. */
  removePrefix(prefix: string): number {
    let removed = 0;
    for (const name of [...this.tools.keys()]) {
      if (name.startsWith(prefix)) {
        this.tools.delete(name);
        removed += 1;
      }
    }
    return removed;
  }

  list(): Tool<z.ZodType>[] {
    return [...this.tools.values()];
  }

  /** A registry holding only the tools of the given kinds, for a restricted mode. */
  allow(kinds: readonly ToolKind[]): ToolRegistry {
    const subset = new ToolRegistry();
    for (const tool of this.tools.values()) {
      if (kinds.includes(tool.kind)) {
        subset.tools.set(tool.name, tool);
      }
    }
    return subset;
  }

  definitions(): ChatToolDefinition[] {
    return this.list().map(toDefinition);
  }
}
