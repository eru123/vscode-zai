import { z } from 'zod';
import { defineTool, type SubagentDispatcher, type Tool } from '../agent/tools';

export interface AgentToolDeps {
  /** The agents a turn can hand work to; read once, when the tool is created. */
  listAgents: () => { name: string; description: string }[];
}

/**
 * What the dispatcher resolves with, plus the two fields a manager adds for a
 * waited child. The dispatcher contract does not promise them, so they are
 * optional and the tool copes without.
 */
type Dispatched = Awaited<ReturnType<SubagentDispatcher['dispatch']>> & {
  cancelled?: boolean;
  error?: string;
};

/** Longest the agent list in the schema may be, so it never crowds the prompt. */
export const AGENT_LIST_CHARS = 400;

export const AGENT_TOOL_DESCRIPTION =
  'Hand a self-contained task to a sub-agent with its own context. Give it everything it needs — it cannot ' +
  'see this conversation. wait:false starts it and lets the chat resume with its report later (good for long ' +
  'tasks); wait:true waits for the report now.';

/** The agents as the model sees them in the schema: `name: description; ...`, clipped to `maxChars`. */
export function describeAgents(
  agents: readonly { name: string; description: string }[],
  maxChars = AGENT_LIST_CHARS
): string {
  if (agents.length === 0) {
    return 'none are configured';
  }
  const text = agents.map((agent) => `${agent.name}: ${agent.description}`).join('; ');
  return text.length > maxChars ? `${text.slice(0, maxChars - 3)}...` : text;
}

/**
 * `dispatch_agent(agent, prompt, wait)`: hands a task to a sub-agent through
 * `ctx.subagents`. The agent list is read when the tool is created, so the
 * service creates a fresh tool each turn (or passes a callable that reads the
 * current catalog). Read-only: it changes nothing itself.
 */
export function createAgentTool(deps: AgentToolDeps): Tool {
  const agents = deps.listAgents();
  return defineTool({
    name: 'dispatch_agent',
    description: AGENT_TOOL_DESCRIPTION,
    kind: 'read',
    schema: z.object({
      agent: z.string().describe(`The sub-agent to run, by name. Available: ${describeAgents(agents)}`),
      prompt: z
        .string()
        .describe('The whole task in one message: the goal, the files and context it needs, and what to report back.'),
      wait: z
        .boolean()
        .describe(
          'true to wait for the report now; false (the default) to start the sub-agent and let the chat resume with its report later.'
        )
        .default(false),
    }),
    run: async (args, ctx) => {
      const subagents = ctx.subagents;
      if (!subagents) {
        throw new Error('Sub-agents are not available.');
      }
      // An unknown name throws here; the loop records it as the call's error.
      const started = (await subagents.dispatch({
        agent: args.agent,
        prompt: args.prompt,
        wait: args.wait,
      })) as Dispatched;
      if (!args.wait) {
        return {
          content: `Started sub-agent "${started.name}". Its report arrives as a new message when it finishes.`,
          details: { agentId: started.agentId, name: started.name },
        };
      }
      const cancelled = Boolean(started.cancelled);
      const error = started.error;
      const lines = [started.report ?? ''];
      if (error) {
        lines.push(`[sub-agent error: ${error}]`);
      }
      if (cancelled) {
        lines.push('[agent cancelled]');
      }
      return {
        content: lines.join('\n'),
        details: {
          agentId: started.agentId,
          name: started.name,
          cancelled,
          ...(error ? { error } : {}),
        },
      };
    },
  });
}
