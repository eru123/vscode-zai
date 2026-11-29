import { z } from 'zod';
import { defineTool } from '../agent/tools';

/**
 * `codebase_search`: lexical lookup over the always-on workspace index. It
 * returns the best chunk per file so the model can read_file the full context.
 */
export function createCodebaseTool() {
  return defineTool({
    name: 'codebase_search',
    kind: 'read',
    description:
      'Search the workspace index for code by keywords (names, symbols, words). ' +
      'Returns the best matching chunks with file paths and line ranges; read_file them ' +
      'for the full context. Use this before grep when you do not know the exact identifier.',
    schema: z.object({
      query: z.string().describe('Keywords, identifiers or a short description'),
      limit: z.number().int().min(1).max(20).optional(),
    }),
    run: async (args, ctx) => {
      if (!ctx.index) {
        return {
          content: 'The codebase index is disabled (zaiAutocomplete.index.enabled).',
          details: { hits: 0 },
        };
      }
      const hits = await ctx.index.search(args.query, args.limit ?? 8);
      if (hits.length === 0) {
        return {
          content: `No matches found for "${args.query}".`,
          details: { hits: [] },
        };
      }
      const content = hits
        .map((hit) => {
          const lines = hit.lines ? `${hit.lines.start}-${hit.lines.end}` : '?';
          const snippet = hit.snippet ?? '';
          return `${hit.path}:${lines} (${hit.score.toFixed(2)})\n${snippet}`;
        })
        .join('\n\n');
      return {
        content,
        details: {
          hits: hits.map((hit) => ({
            path: hit.path,
            lines: hit.lines,
            score: hit.score,
          })),
        },
      };
    },
  });
}
