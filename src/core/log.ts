import * as vscode from 'vscode';

/** The extension's output channel, passed around instead of the raw channel. */
export class Log {
  readonly channel: vscode.OutputChannel;

  constructor(name: string) {
    this.channel = vscode.window.createOutputChannel(name);
  }

  write(message: string): void {
    this.channel.appendLine(message);
  }

  show(): void {
    this.channel.show();
  }

  dispose(): void {
    this.channel.dispose();
  }
}
