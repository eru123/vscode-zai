import * as vscode from 'vscode';
import type { AttachmentRef } from '../chat/types';

/** How the editor features hand a request to the chat. */
export interface ChatLaunch {
  open(input: { text: string; mode: 'agent'; attachments: AttachmentRef[] }): void;
}

/** The part of a diagnostic the launch text needs; a real Diagnostic fits. */
export interface DiagnosticLike {
  range: vscode.Range;
  message: string;
  source?: string;
  code?: string | number | { value: string | number } | undefined;
  severity?: vscode.DiagnosticSeverity;
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/** The lines around a range, widened by `lines` on each side and clamped to the document. */
export function contextRange(document: vscode.TextDocument, range: vscode.Range, lines: number): vscode.Range {
  const startLine = Math.max(0, range.start.line - lines);
  const endLine = Math.min(document.lineCount - 1, range.end.line + lines);
  return new vscode.Range(startLine, 0, endLine, document.lineAt(endLine).text.length);
}

/** A range of the editor's document as an attachment, labelled by file and 1-based lines; blank text gives none. */
export function rangeAttachment(editor: vscode.TextEditor, range: vscode.Range): AttachmentRef | undefined {
  const document = editor.document;
  const content = document.getText(range);
  if (content.trim() === '') {
    return undefined;
  }
  const label = `Selection in ${basename(document.fileName)}:${range.start.line + 1}-${range.end.line + 1}`;
  const attachment: AttachmentRef = {
    kind: 'selection',
    label,
    range: {
      start: { line: range.start.line, character: range.start.character },
      end: { line: range.end.line, character: range.end.character },
    },
    content,
  };
  if (!document.isUntitled) {
    attachment.path = document.uri.fsPath;
  }
  return attachment;
}

/** The selected text, or the line under the cursor when nothing is selected. */
export function selectionAttachment(editor: vscode.TextEditor): AttachmentRef | undefined {
  const selection = editor.selection;
  if (!selection.isEmpty) {
    return rangeAttachment(editor, selection);
  }
  return rangeAttachment(editor, editor.document.lineAt(selection.active.line).range);
}

// --- The texts sent to the chat ---

export function editSelectionText(label: string, instruction: string): string {
  return `Apply these instructions to the attached selection (${label}):\n\n${instruction.trim()}`;
}

export function explainSelectionText(label: string): string {
  return `Explain the attached selection (${label}): what it does, how it works, and anything worth noting about it.`;
}

export function addTestsText(label: string): string {
  return (
    `Add tests for the attached selection (${label}). Follow the project's existing test conventions, ` +
    'create or extend a test file, and leave the code under test unchanged unless a small refactor ' +
    'is needed to make it testable.'
  );
}

export function fixDiagnosticText(file: string, diagnostic: DiagnosticLike): string {
  const code = typeof diagnostic.code === 'object' && diagnostic.code !== null ? diagnostic.code.value : diagnostic.code;
  const origin = [diagnostic.source, code].filter((part) => part !== undefined && part !== '').join(' ');
  return (
    `Fix this problem in ${basename(file)} at line ${diagnostic.range.start.line + 1}:\n\n` +
    `${diagnostic.message}${origin ? ` (${origin})` : ''}\n\n` +
    'The code around it is attached. Explain the cause briefly, then make the edit.'
  );
}

/** The request for a diagnostic, with the code around it from the editor when there is one. */
export function fixRequest(
  editor: vscode.TextEditor | undefined,
  diagnostic: DiagnosticLike
): { text: string; attachments: AttachmentRef[] } {
  const attachments: AttachmentRef[] = [];
  if (editor) {
    const attachment = rangeAttachment(editor, contextRange(editor.document, diagnostic.range, 3));
    if (attachment) {
      attachments.push(attachment);
    }
  }
  const file = editor ? editor.document.fileName : 'the current file';
  return { text: fixDiagnosticText(file, diagnostic), attachments };
}

/** The selection request, or undefined when the editor has nothing to attach. */
export function selectionRequest(
  editor: vscode.TextEditor | undefined,
  text: (label: string) => string
): { text: string; attachments: AttachmentRef[] } | undefined {
  const attachment = editor ? selectionAttachment(editor) : undefined;
  if (!editor || !attachment) {
    return undefined;
  }
  return { text: text(attachment.label), attachments: [attachment] };
}

function openSelection(launch: ChatLaunch, text: (label: string) => string, hint: string): void {
  const request = selectionRequest(vscode.window.activeTextEditor, text);
  if (!request) {
    vscode.window.showInformationMessage(hint);
    return;
  }
  launch.open({ ...request, mode: 'agent' });
}

/** Sends the selection (or the cursor's line) to the chat with the user's instructions. */
export function startEditSelection(launch: ChatLaunch, instruction: string): void {
  openSelection(
    launch,
    (label) => editSelectionText(label, instruction),
    'Open a file and select the code to edit first.'
  );
}

/** Sends the selection (or the cursor's line) to the chat to be explained. */
export function startExplainSelection(launch: ChatLaunch): void {
  openSelection(
    launch,
    explainSelectionText,
    'Open a file and select the code to explain first.'
  );
}

/** Sends the selection (or the cursor's line) to the chat with a request for tests. */
export function startAddTests(launch: ChatLaunch): void {
  openSelection(
    launch,
    addTestsText,
    'Open a file and select the code to test first.'
  );
}

/** Sends a diagnostic, with the code around it in the active editor, to the chat to be fixed. */
export function startFixDiagnostic(launch: ChatLaunch, diagnostic: DiagnosticLike): void {
  launch.open({ ...fixRequest(vscode.window.activeTextEditor, diagnostic), mode: 'agent' });
}
