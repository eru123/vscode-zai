import * as vscode from 'vscode';
import { SECRET_KEY } from './config';
import type { Log } from './log';

/**
 * Where the GLM API key comes from: VS Code's secret storage first, then
 * `ZAI_API_KEY` from the extension host's environment for headless setups.
 * The stored key is read once per session and kept in step by set() and clear().
 */
export class ApiKeyStore {
  private cached: string | undefined;
  private loaded = false;

  constructor(
    private readonly secrets: vscode.SecretStorage,
    private readonly log: Log,
    private readonly env: NodeJS.ProcessEnv = process.env
  ) {}

  async get(): Promise<string | undefined> {
    if (!this.loaded) {
      this.cached = await this.secrets.get(SECRET_KEY);
      this.loaded = true;
      if (this.cached) {
        this.log.write('API key loaded from secret storage');
      }
    }
    if (this.cached) {
      return this.cached;
    }
    return this.env.ZAI_API_KEY || undefined;
  }

  async set(key: string): Promise<void> {
    const trimmed = key.trim();
    await this.secrets.store(SECRET_KEY, trimmed);
    this.cached = trimmed;
    this.loaded = true;
  }

  async clear(): Promise<void> {
    await this.secrets.delete(SECRET_KEY);
    this.cached = undefined;
    this.loaded = true;
  }
}
