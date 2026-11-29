import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { Log } from '../core/log';
import { parseUiMessage, type HostMessage, type UiMessage } from './protocol';

/**
 * The chat surfaces: a sidebar view plus any number of editor tabs, all
 * running the same React app built by Vite into dist/webview under a
 * nonce-based CSP. The host owns the state and posts to every surface;
 * each webview renders and sends intents back through one handler.
 */
export class ChatPanel implements vscode.WebviewViewProvider {
  static readonly viewType = 'zai.chatView';
  static readonly editorViewType = 'zai.chatEditor';

  private view: vscode.WebviewView | undefined;
  private readonly editorPanels: vscode.WebviewPanel[] = [];
  private handler: ((message: UiMessage) => void) | undefined;
  private visibleHandler: (() => void) | undefined;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly log: Log
  ) {}

  /** Every message a webview sends goes here, after `ready` is answered. */
  setHandler(handler: (message: UiMessage) => void): void {
    this.handler = handler;
  }

  /** Called whenever a surface becomes visible, so the service can refresh context. */
  onVisible(handler: () => void): void {
    this.visibleHandler = handler;
    if (this.view?.visible) {
      handler();
    }
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const webview = view.webview;
    const dist = vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview');
    webview.options = {
      enableScripts: true,
      localResourceRoots: [dist],
    };
    webview.html = this.html(webview, dist);

    const subscriptions = [
      view.onDidChangeVisibility(() => {
        if (view.visible) {
          this.visibleHandler?.();
        }
      }),
      webview.onDidReceiveMessage((raw) => this.onMessage(raw)),
    ];
    view.onDidDispose(() => {
      for (const subscription of subscriptions) {
        subscription.dispose();
      }
      if (this.view === view) {
        this.view = undefined;
      }
    });
  }

  /** Opens the chat in an editor tab beside the current one, showing the same session. */
  openEditorPanel(): vscode.WebviewPanel {
    const dist = vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview');
    const panel = vscode.window.createWebviewPanel(
      ChatPanel.editorViewType,
      'ZAI',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false },
      { enableScripts: true, localResourceRoots: [dist] }
    );
    panel.webview.html = this.html(panel.webview, dist);
    const subscription = panel.webview.onDidReceiveMessage((raw) => this.onMessage(raw));
    panel.onDidDispose(() => {
      subscription.dispose();
      const at = this.editorPanels.indexOf(panel);
      if (at !== -1) {
        this.editorPanels.splice(at, 1);
      }
    });
    this.editorPanels.push(panel);
    this.visibleHandler?.();
    return panel;
  }

  post(message: HostMessage): void {
    this.postTo(this.view?.webview, message);
    for (const panel of this.editorPanels) {
      this.postTo(panel.webview, message);
    }
  }

  /** Whether any chat surface is on screen, for deciding if a notice is worth popping up. */
  isVisible(): boolean {
    return Boolean(this.view?.visible) || this.editorPanels.some((panel) => panel.active);
  }

  private postTo(webview: vscode.Webview | undefined, message: HostMessage): void {
    if (!webview) {
      return;
    }
    try {
      void webview.postMessage(message).then(undefined, () => undefined);
    } catch {
      // the surface went away between the check and the post
    }
  }

  private onMessage(raw: unknown): void {
    const message = parseUiMessage(raw);
    if (!message) {
      this.log.write(`chat: ignored a message the protocol does not know`);
      return;
    }
    if (message.type === 'ready') {
      this.post({ type: 'hello', name: vscode.env.appName });
    }
    this.handler?.(message);
  }

  private html(webview: vscode.Webview, dist: vscode.Uri): string {
    const nonce = randomBytes(16).toString('base64');
    const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'index.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'index.css'));
    const csp = [
      "default-src 'none'",
      `script-src 'nonce-${nonce}'`,
      // React writes inline style attributes, so styles may be inline.
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource}`,
      `img-src ${webview.cspSource} data:`,
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta http-equiv="Content-Security-Policy" content="${csp}" />
    <title>ZAI</title>
    <link rel="stylesheet" href="${style}" />
  </head>
  <body>
    <div id="root"></div>
    <script type="module" nonce="${nonce}" src="${script}"></script>
  </body>
</html>`;
  }
}
