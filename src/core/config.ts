import * as vscode from 'vscode';
import { DEFAULT_SECRET_PATTERNS } from '../agent/permissions';

export const SECTION = 'zaiAutocomplete';
export const SECRET_KEY = 'zaiAutocomplete.apiKey';

export interface Settings {
  enabled: boolean;
  baseUrl: string;
  model: string;
  maxTokens: number;
  temperature: number;
  debounceMs: number;
  prefixChars: number;
  suffixChars: number;
  maxCompletionLines: number;
  timeoutMs: number;
  disableThinking: boolean;
  commitModel: string;
  maxCommitDiffChars: number;
  excludeLanguages: string[];
  maxFileChars: number;
  showStatusBar: boolean;
}

export function readSettings(): Settings {
  const c = vscode.workspace.getConfiguration(SECTION);
  const get = <T>(key: string, fallback: T): T => c.get<T>(key, fallback);
  return {
    enabled: get('enabled', true),
    baseUrl: get('baseUrl', 'https://api.z.ai/api/coding/paas/v4').replace(/\/+$/, ''),
    model: get('model', 'glm-5.3-flash'),
    maxTokens: get('maxTokens', 256),
    temperature: get('temperature', 0.2),
    debounceMs: get('debounceMs', 300),
    prefixChars: get('prefixChars', 3000),
    suffixChars: get('suffixChars', 1500),
    maxCompletionLines: get('maxCompletionLines', 8),
    timeoutMs: get('timeoutMs', 10000),
    disableThinking: get('disableThinking', true),
    commitModel: get('commitModel', 'glm-5.3'),
    maxCommitDiffChars: get('maxCommitDiffChars', 60000),
    excludeLanguages: get('excludeLanguages', ['plaintext', 'log']),
    maxFileChars: get('maxFileChars', 200000),
    showStatusBar: get('showStatusBar', true),
  };
}

/** The settings the chat assistant runs on; the completion settings stay above. */
export interface AssistantSettings {
  baseUrl: string;
  models: { fast: string; chat: string; agent: string };
  thinking: { ask: boolean; agent: boolean };
  maxSteps: number;
  contextBudgetTokens: number;
  maxToolResultChars: number;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
  allowOutsideWorkspace: boolean;
  commandDenylist: string[];
  commandAsklist: string[];
  commandTimeoutMs: number;
  index: {
    enabled: boolean;
    maxFiles: number;
    maxFileSizeKb: number;
    exclude: string[];
    secretPatterns: string[];
    embeddings: boolean;
    embeddingModel: string;
  };
  webSearch: boolean;
  mcpServers: Record<string, unknown>;
}

export function readAssistantSettings(): AssistantSettings {
  const c = vscode.workspace.getConfiguration(SECTION);
  const get = <T>(key: string, fallback: T): T => c.get<T>(key, fallback);
  return {
    baseUrl: get('baseUrl', 'https://api.z.ai/api/coding/paas/v4').replace(/\/+$/, ''),
    models: {
      fast: get('models.fast', 'glm-5.3-flash'),
      chat: get('models.chat', 'glm-5.3'),
      agent: get('models.agent', 'glm-5.3'),
    },
    thinking: {
      ask: get('chat.thinkingAsk', false),
      agent: get('chat.thinkingAgent', true),
    },
    maxSteps: get('chat.maxSteps', 25),
    contextBudgetTokens: get('chat.contextBudgetTokens', 100_000),
    maxToolResultChars: get('chat.maxToolResultChars', 20_000),
    temperature: get('chat.temperature', 0.3),
    maxTokens: get('chat.maxTokens', 4096),
    timeoutMs: get('chat.timeoutMs', 120_000),
    allowOutsideWorkspace: get('agent.allowOutsideWorkspace', false),
    commandDenylist: get('agent.commandDenylist', []),
    commandAsklist: get('agent.commandAsklist', []),
    commandTimeoutMs: get('agent.commandTimeoutMs', 120_000),
    index: {
      enabled: get('index.enabled', true),
      maxFiles: get('index.maxFiles', 10_000),
      maxFileSizeKb: get('index.maxFileSizeKb', 1024),
      exclude: get('index.exclude', []),
      secretPatterns: get('index.secretPatterns', [...DEFAULT_SECRET_PATTERNS]),
      embeddings: get('index.embeddings', false),
      embeddingModel: get('index.embeddingModel', 'Xenova/all-MiniLM-L6-v2'),
    },
    webSearch: get('web.searchEnabled', true),
    mcpServers: get('mcp.servers', {}),
  };
}
