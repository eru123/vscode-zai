import type { WebviewApi } from 'vscode-webview';
import { parseHostMessage, type HostMessage, type UiMessage } from '../../src/chat/protocol';

/** The typed bridge to the extension host; the raw API is wrapped once here. */
export interface Host {
  send(message: UiMessage): void;
  onMessage(handler: (message: HostMessage) => void): () => void;
}

export function acquireHost(): Host {
  const api: WebviewApi<unknown> = acquireVsCodeApi();
  return {
    send: (message) => api.postMessage(message),
    onMessage: (handler) => {
      const listener = (event: MessageEvent<unknown>) => {
        const message = parseHostMessage(event.data);
        if (message) {
          handler(message);
        }
      };
      window.addEventListener('message', listener);
      return () => window.removeEventListener('message', listener);
    },
  };
}
