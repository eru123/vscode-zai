import type { Tool, ToolRegistry } from '../agent/tools';
import { createDiagnosticsTool } from './diagnostics';
import { createEditorTools } from './editor';
import { createGitTools } from './git';
import { createReadFsTools } from './readFs';
import { createSearchTools } from './search';
import { createSymbolsTool } from './symbols';
import { createWebTools } from './web';

/** What the read tool set needs from the host. */
export interface ReadToolDeps {
  /** Web tools call Z.AI's MCP servers, so they are opt-in. */
  web?: { enabled: boolean };
}

/** Every read-only tool the chat offers, in a stable order. */
export function createReadTools(deps: ReadToolDeps = {}): Tool[] {
  const tools: Tool[] = [
    ...createReadFsTools(),
    ...createSearchTools(),
    createDiagnosticsTool(),
    createSymbolsTool(),
    ...createEditorTools(),
    ...createGitTools(),
  ];
  if (deps.web?.enabled) {
    tools.push(...createWebTools());
  }
  return tools;
}

/** Registers the read tool set on `registry` and returns it, for chaining. */
export function registerReadTools(registry: ToolRegistry, deps: ReadToolDeps = {}): ToolRegistry {
  for (const tool of createReadTools(deps)) {
    registry.register(tool);
  }
  return registry;
}
