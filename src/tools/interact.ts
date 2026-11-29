import { z } from 'zod';
import type { PlanItem } from '../chat/types';
import { defineTool, type Tool } from '../agent/tools';
import { createGitTools } from './gitWrite';
import { createTerminalTools } from './terminal';
import { createWriteTools } from './writeFs';

export const todoStatusSchema = z.enum(['pending', 'in_progress', 'completed']);
export type TodoStatus = z.infer<typeof todoStatusSchema>;

export const todoItemSchema = z.object({
  content: z.string().describe('One step, as a short sentence.'),
  status: todoStatusSchema.describe('pending, in_progress (one step at a time), or completed.'),
});
export type TodoItem = z.infer<typeof todoItemSchema>;

const PLAN_STATUS: Record<TodoStatus, PlanItem['status']> = {
  pending: 'pending',
  in_progress: 'in_progress',
  completed: 'done',
};

/** The chat's plan items for the model's todo list. */
export function toPlanItems(items: readonly TodoItem[]): PlanItem[] {
  return items.map((item) => ({ text: item.content, status: PLAN_STATUS[item.status] }));
}

export function createInteractTools(): Tool[] {
  const todo = defineTool({
    name: 'todo',
    description:
      'Shows the user a plan for multi-step work and keeps it current. Post the full list when you ' +
      'start, mark a step in_progress while you work on it, and completed when done. Use it for any ' +
      'task with three or more steps so the user can see where you are.',
    kind: 'read',
    schema: z.object({
      items: z
        .array(todoItemSchema)
        .describe('The whole plan, replacing whatever was shown before. Keep at most one step in_progress.'),
    }),
    run: async (args, ctx): Promise<{ content: string; details: Record<string, unknown> }> => {
      ctx.ui.plan(toPlanItems(args.items));
      return { content: 'Plan updated.', details: { items: args.items.length } };
    },
  });

  const askUser = defineTool({
    name: 'ask_user',
    description:
      'Asks the user a question and returns the answer. Use it only when you are truly blocked on a ' +
      'decision that is theirs to make; otherwise pick a sensible default and say so. Options, when ' +
      'given, are shown as choices.',
    kind: 'read',
    schema: z.object({
      question: z.string().describe('One clear question.'),
      options: z.array(z.string()).optional().describe('Answers to offer, when the question has a fixed set of them.'),
    }),
    run: async (args, ctx): Promise<{ content: string; details: Record<string, unknown> }> => {
      const answer = await ctx.ui.ask(args.question, args.options);
      if (answer === undefined) {
        return { content: 'The user dismissed the question.', details: { dismissed: true } };
      }
      return { content: answer, details: { answer } };
    },
  });

  return [todo, askUser];
}

/** Every tool that changes the workspace or talks to the user, in the order the model should see them. */
export function createChangeTools(): Tool[] {
  return [...createWriteTools(), ...createTerminalTools(), ...createGitTools(), ...createInteractTools()];
}
