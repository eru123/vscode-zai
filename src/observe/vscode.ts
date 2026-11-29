import { readObserveSettings, type ObserveSettings } from './settings';
import type { CodeObserver } from './observer';

type Vscode = typeof import('vscode');

/** The least a disposable needs, so tests and hosts can pass plain objects. */
export interface DisposableLike {
  dispose(): void;
}

/** The slice of a VS Code text document the wiring reads. */
export interface TextDocumentLike {
  uri: { fsPath: string };
  languageId: string;
  getText(): string;
}

export interface DiagnosticLike {
  line: number;
  message: string;
  source?: string;
}

/**
 * The VS Code event adapters `attachCodeObserver` wires to the observer. The
 * host builds them from `vscode.workspace`, which keeps this module free of a
 * runtime VS Code dependency.
 */
export interface AttachObserverDeps {
  onDidSaveTextDocument(cb: (document: TextDocumentLike) => void): DisposableLike;
  onDidChangeTextDocument(cb: (event: { document: TextDocumentLike }) => void): DisposableLike;
  onDidChangeDiagnostics(cb: (paths: string[]) => void): DisposableLike;
  /** Errors for one file, as the editor reports them. */
  diagnosticsFor(path: string): DiagnosticLike[];
  workingTreeDiff(): Promise<{ repo: string; diff: string } | undefined>;
  gitDiffFor(path: string): Promise<string | undefined>;
  /** How often `tick()` runs; default 10 s. */
  intervalMs?: number;
}

/**
 * Connects a CodeObserver to VS Code events: edits, saves, diagnostics and a
 * periodic tick. Every listener is pushed onto `context.subscriptions`.
 */
export function attachCodeObserver(
  observer: CodeObserver,
  context: { subscriptions: { push(...disposables: DisposableLike[]): void } },
  deps: AttachObserverDeps
): void {
  const changeSub = deps.onDidChangeTextDocument((event) => {
    const document = event.document;
    observer.noteDocument(document.uri.fsPath, document.getText(), document.languageId);
  });
  const saveSub = deps.onDidSaveTextDocument((document) => {
    observer.noteSaved(document.uri.fsPath);
  });
  const diagnosticsSub = deps.onDidChangeDiagnostics((paths) => {
    for (const path of paths) {
      const errors = deps.diagnosticsFor(path);
      if (errors.length > 0) {
        observer.noteDiagnostics(path, '', errors);
      }
    }
  });
  const timer = setInterval(() => {
    void observer.tick();
  }, deps.intervalMs ?? 10_000);

  context.subscriptions.push(changeSub, saveSub, diagnosticsSub, {
    dispose: () => clearInterval(timer),
  });
}

/** Reads the observer settings from VS Code configuration. */
export function vscodeObserveSettings(): ObserveSettings {
  const vscode = vscodeApi();
  const config = vscode.workspace.getConfiguration('zaiAutocomplete');
  const get = <T>(key: string, fallback: T): T => config.get<T>(key, fallback);
  return readObserveSettings(get, get<string>('models.fast', 'glm-5.3-flash'));
}

function vscodeApi(): Vscode {
  return require('vscode') as Vscode;
}
