import * as vscode from 'vscode';
import type { QuotaInfo } from '../chat/types';
import type { QuotaReader } from './quota';

export interface QuotaBarDeps {
  /** Overrides the status bar item factory, for tests. */
  createStatusBarItem?: typeof vscode.window.createStatusBarItem;
}

export const QUOTA_REFRESH_COMMAND = 'zai.quota.refresh';

const UNAVAILABLE = '$(pulse) quota unavailable';

/** Formats a figure the way a person reads it: 492,000,000, not 492000000. */
function count(value: number): string {
  return value.toLocaleString('en-US', { maximumFractionDigits: 1 });
}

/** An ISO time as a tooltip shows it: 2027-01-15 08:00:00 UTC. */
function moment(iso: string): string {
  return iso.replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
}

/**
 * The plan's quota in the status bar: `$(pulse) 5h 62%`, with both windows,
 * their reset times and the plan level in the tooltip. Hidden until the
 * first reading says something. Clicking asks again.
 */
export class QuotaBar {
  private readonly item: vscode.StatusBarItem;
  private info?: QuotaInfo;
  private visible = true;

  constructor(
    private readonly reader: QuotaReader,
    deps: QuotaBarDeps = {}
  ) {
    const create = deps.createStatusBarItem ?? vscode.window.createStatusBarItem;
    this.item = create(vscode.StatusBarAlignment.Right, 101);
    this.item.name = 'ZAI quota';
    this.item.command = QUOTA_REFRESH_COMMAND;
  }

  /** The last reading, for whoever wants it without asking Z.AI again. */
  get current(): QuotaInfo | undefined {
    return this.info;
  }

  async refresh(): Promise<void> {
    try {
      this.info = await this.reader.read();
    } catch (error) {
      this.info = {
        scope: 'personal',
        windows: [],
        checkedAt: new Date().toISOString(),
        error: `the quota could not be read: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    this.render();
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.render();
  }

  dispose(): void {
    this.item.dispose();
  }

  private render(): void {
    if (!this.visible || !this.info || (this.info.windows.length === 0 && !this.info.error)) {
      this.item.hide();
      return;
    }
    this.item.text = this.text(this.info);
    this.item.tooltip = new vscode.MarkdownString(this.tooltip(this.info));
    this.item.show();
  }

  private text(info: QuotaInfo): string {
    if (info.windows.length === 0) {
      return UNAVAILABLE;
    }
    const five = info.windows.find((window) => window.span === 'fiveHour') ?? info.windows[0];
    const span = five.span === 'fiveHour' ? '5h' : 'wk';
    return five.percentage !== undefined
      ? `$(pulse) ${span} ${Math.round(five.percentage)}%`
      : `$(pulse) ${span}`;
  }

  private tooltip(info: QuotaInfo): string {
    const lines: string[] = [];
    if (info.windows.length > 0) {
      const plan =
        info.scope === 'team'
          ? `Team plan${info.team ? ` of ${info.team}` : ''}`
          : `${info.level ? `${info.level} ` : ''}Coding Plan`;
      lines.push(`**Z.AI ${plan}**`);
      for (const window of info.windows) {
        const name = window.span === 'fiveHour' ? 'Five-hour window' : 'Weekly window';
        const parts: string[] = [];
        if (window.percentage !== undefined) {
          parts.push(`${window.percentage.toFixed(1)}% used`);
        }
        // A figure Z.AI left out is left out here too, not shown as a zero.
        if (window.used !== undefined && window.limit !== undefined) {
          parts.push(`${count(window.used)} of ${count(window.limit)} ${window.unit} used`);
        } else if (window.used !== undefined) {
          parts.push(`${count(window.used)} ${window.unit} used`);
        } else if (window.limit !== undefined) {
          parts.push(`limit ${count(window.limit)} ${window.unit}`);
        }
        if (window.resetsAt) {
          parts.push(`resets ${moment(window.resetsAt)}`);
        }
        lines.push(`${name}: ${parts.join(', ') || 'usage not told'}`);
      }
    }
    if (info.error) {
      lines.push(`Quota unavailable: ${info.error}`);
    }
    lines.push(`Checked ${moment(info.checkedAt)}.`);
    lines.push('Click to refresh.');
    return lines.join('\n\n');
  }
}
