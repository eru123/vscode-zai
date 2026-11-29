import type { ChatMode } from './session';

export const KNOWN_COMMANDS = ['new', 'clear', 'help', 'compact', 'index', 'review', 'export', 'model', 'mode'] as const;
export type KnownCommand = (typeof KNOWN_COMMANDS)[number];

const SLASH = /^\/([A-Za-z0-9_-]+)(?:[ \t]+([\s\S]*))?$/;

/** `/name args`, only when the text starts with the slash. */
export function parseSlash(text: string): { name: string; args: string } | undefined {
  const match = SLASH.exec(text);
  if (!match) {
    return undefined;
  }
  return { name: match[1], args: (match[2] ?? '').trim() };
}

/** The built-in commands plus the workspace's own, as a chat notice. */
export function formatHelp(custom: readonly string[]): string {
  const lines = [
    'ZAI chat commands:',
    '- `/new`, `/clear` — start a new chat',
    '- `/help` — show this help',
    '- `/compact` — summarize the older turns now',
    '- `/index` — show the codebase index status (`/index rebuild` rebuilds it)',
    '- `/review [focus]` — review the current git changes',
    '- `/export` — export this chat to markdown',
    '- `/model <id>` — switch the chat model',
    '- `/mode ask|agent` — switch between Ask and Agent',
  ];
  if (custom.length > 0) {
    lines.push('', 'Custom commands from .zai/prompts:');
    for (const name of custom) {
      lines.push(`- \`/${name}\``);
    }
  }
  return lines.join('\n');
}

export function parseModelArg(args: string): string | undefined {
  const model = args.trim();
  return model || undefined;
}

export function parseModeArg(args: string): ChatMode | undefined {
  const mode = args.trim().toLowerCase();
  return mode === 'ask' || mode === 'agent' ? mode : undefined;
}
