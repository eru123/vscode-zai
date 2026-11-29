import { z } from 'zod';
import { truncateMiddle } from '../agent/budget';
import { defineTool, type Tool, type ToolResult } from '../agent/tools';

/** Longest skill body handed to the model. */
const MAX_BODY_CHARS = 20_000;
/** Longest the list of available names may run in an error. */
const MAX_AVAILABLE_CHARS = 300;

function errorResult(message: string, extra: Record<string, unknown> = {}): ToolResult {
  return { content: message, details: { error: message, ...extra } };
}

/**
 * `load_skill`: pulls one skill's full instructions into the conversation.
 * Only names the registry discovered can be loaded; the body is capped like
 * any other tool result.
 */
export function createSkillTool(): Tool {
  return defineTool({
    name: 'load_skill',
    kind: 'read',
    description:
      "Load a skill's full instructions. Skills are packaged workflows and checklists " +
      'for particular kinds of task. Load one before relying on it.',
    schema: z.object({
      name: z.string().describe('The skill name, exactly as listed under Skills'),
    }),
    run: async (args, ctx) => {
      if (!ctx.skills) {
        return errorResult('Skills are not available.');
      }
      const skill = await ctx.skills.load(args.name);
      if (!skill) {
        const names = ctx.skills.list().map((entry) => entry.name);
        const available = truncateMiddle(names.join(', '), MAX_AVAILABLE_CHARS);
        return errorResult(`No skill named "${args.name}". Available skills: ${available}`, {
          available: names,
        });
      }
      return {
        content: truncateMiddle(skill.body, MAX_BODY_CHARS),
        details: { name: skill.name, loaded: ctx.skills.loaded() },
      };
    },
  });
}
