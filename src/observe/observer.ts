import { truncateMiddle } from '../agent/budget';
import type { ChatMessage } from '../core/glmClient';
import { snapshotChange, statsOf, type ChangeSet } from './diff';
import {
  buildReviewMessages,
  buildSweepMessages,
  diagnosticOffer,
  parseOfferResponse,
  parseSweepResponse,
  type Offer,
} from './engine';
import { OfferGate } from './gate';
import type { ObserveSettings } from './settings';

/** How long after a save the review runs, so rapid saves share one call. */
export const SAVE_DEBOUNCE_MS = 1_500;
/** Most offers kept in memory, newest first. */
export const MAX_OFFERS = 20;
/** Most offers one sweep may add. */
export const MAX_SWEEP_OFFERS = 5;
/** Longest working-tree diff handed to the sweep model. */
export const MAX_SWEEP_DIFF_CHARS = 40_000;
/** Longest git diff for a single file handed to the review model. */
export const MAX_GIT_DIFF_CHARS = 12_000;

const MAX_RECENT_TITLES = 10;
const DEFAULT_DUPLICATE_WINDOW_MS = 10 * 60_000;
const HOUR_MS = 3_600_000;
const QUOTA_SKIP_PERCENTAGE = 90;
const QUOTA_LOG_INTERVAL_MS = HOUR_MS;

export type ObserverEvent =
  | { type: 'offer'; offer: Offer }
  | { type: 'offerRemoved'; id: string }
  | { type: 'offersReset'; offers: Offer[] }
  | { type: 'status'; enabled: boolean; watching: number }
  | { type: 'reviewed'; path: string; offered: boolean };

/** Everything the observer needs from its host; the core itself is plain Node. */
export interface ObserverDeps {
  /** Read on every decision, so settings changes apply without a restart. */
  settings: () => ObserveSettings;
  /** One completion call. The token reports cancellation; the observer also ignores stale results. */
  complete: (
    messages: ChatMessage[],
    model: string,
    token: { isCancellationRequested: boolean }
  ) => Promise<string>;
  /** The editor's diagnostics for a file, already as text. */
  diagnosticsFor: (path: string) => string[];
  /** The file's working-tree diff, when the host can provide one; preferred over the snapshot. */
  gitDiffFor?: (path: string) => Promise<string | undefined>;
  /** The whole working-tree diff, for the periodic sweep. */
  workingTreeDiff?: () => Promise<{ repo: string; diff: string } | undefined>;
  /** The plan's remaining quota; a high `maxPercentage` pauses model calls. */
  quota?: () => Promise<{ maxPercentage?: number } | null>;
  /** Clock, for tests. */
  now?: () => number;
  onEvent(event: ObserverEvent): void;
  log(message: string): void;
}

interface DocState {
  text: string;
  languageId: string;
  lastEditAt: number;
  /** The version the last review covered; the next diff starts here. */
  reviewedText?: string;
  dirty: boolean;
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function changeFromGitDiff(path: string, diff: string): ChangeSet {
  const capped = truncateMiddle(diff, MAX_GIT_DIFF_CHARS);
  const { added, removed } = statsOf(capped);
  return { path, added, removed, diff: capped, truncated: diff.length > MAX_GIT_DIFF_CHARS };
}

/**
 * Watches documents, reviews them quietly with the fast model, and emits
 * offers when something is worth the developer's attention. Every failure is
 * logged and swallowed: the observer must never get in the way of editing.
 */
export class CodeObserver {
  readonly offers: Offer[] = [];

  private readonly docs = new Map<string, DocState>();
  private readonly saveTimers = new Map<string, NodeJS.Timeout>();
  private readonly reviewing = new Set<string>();
  private readonly seenDiagnostics = new Map<string, Set<string>>();
  private readonly gate: OfferGate;
  private readonly offeredTitles: string[] = [];
  private enabled: boolean;
  private generation = 0;
  private busy = false;
  private sweeping = false;
  private disposed = false;
  private lastSweepAt: number;
  private lastQuotaLogAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly deps: ObserverDeps) {
    const settings = deps.settings();
    this.enabled = settings.enabled;
    this.gate = new OfferGate({
      minConfidence: settings.minConfidence,
      maxPerHour: settings.maxPerHour,
      duplicateWindowMs: DEFAULT_DUPLICATE_WINDOW_MS,
    });
    this.lastSweepAt = this.now();
  }

  /** Whether reviews, sweeps and diagnostic offers are currently allowed. */
  isEnabled(): boolean {
    return this.enabled;
  }

  /** Records a document's text and edit time. The first sight is the review baseline. */
  noteDocument(path: string, text: string, languageId: string): void {
    if (this.disposed) {
      return;
    }
    const now = this.now();
    const existing = this.docs.get(path);
    if (!existing) {
      this.docs.set(path, {
        text,
        languageId,
        lastEditAt: now,
        reviewedText: text,
        dirty: false,
      });
      return;
    }
    existing.languageId = languageId;
    existing.lastEditAt = now;
    if (existing.text !== text) {
      existing.text = text;
      existing.dirty = true;
    }
  }

  /** Schedules a review 1.5 s after the latest save of a file. */
  noteSaved(path: string): void {
    if (this.disposed || !this.enabled) {
      return;
    }
    if (!this.deps.settings().onSave) {
      return;
    }
    this.clearSaveTimer(path);
    const generation = this.generation;
    const languageId = this.docs.get(path)?.languageId ?? '';
    const timer = setTimeout(() => {
      this.saveTimers.delete(path);
      if (generation !== this.generation || this.disposed || !this.enabled) {
        return;
      }
      // onSave may have been switched off while the timer was pending.
      if (!this.deps.settings().onSave) {
        return;
      }
      void this.reviewDocument(path, languageId).catch((err: unknown) => {
        this.safeLog(`observe: save review failed: ${describeError(err)}`);
      });
    }, SAVE_DEBOUNCE_MS);
    this.saveTimers.set(path, timer);
  }

  /**
   * New editor errors become an offer immediately, without a model call. A
   * diagnostic that was already seen for this file is never offered again.
   */
  noteDiagnostics(
    path: string,
    languageId: string,
    diagnostics: { line: number; message: string; source?: string }[]
  ): void {
    if (this.disposed) {
      return;
    }
    const seen = this.seenDiagnostics.get(path) ?? new Set<string>();
    const fresh: { line: number; message: string; source?: string }[] = [];
    for (const diagnostic of diagnostics ?? []) {
      const key = `${diagnostic.line}:${diagnostic.source ?? ''}:${diagnostic.message}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      fresh.push(diagnostic);
    }
    this.seenDiagnostics.set(path, seen);
    if (fresh.length === 0 || !this.enabled) {
      return;
    }
    const offer = diagnosticOffer(path, languageId, fresh, this.now());
    if (offer) {
      this.admitAndPush(offer, this.now());
    }
  }

  /** Called every ~10 s: reviews idle documents and runs the periodic sweep. */
  async tick(): Promise<void> {
    if (this.busy || this.disposed || !this.enabled) {
      return;
    }
    this.busy = true;
    try {
      const settings = this.deps.settings();
      const now = this.now();
      const idleMs = Math.max(0, settings.idleSeconds) * 1000;
      for (const [path, doc] of [...this.docs]) {
        if (this.disposed || !this.enabled) {
          return;
        }
        if (!doc.dirty || now - doc.lastEditAt < idleMs) {
          continue;
        }
        await this.reviewDocument(path, doc.languageId);
      }
      if (this.disposed || !this.enabled) {
        return;
      }
      if (settings.idleSweepMinutes > 0 && this.deps.workingTreeDiff) {
        const interval = settings.idleSweepMinutes * 60_000;
        if (this.now() - this.lastSweepAt >= interval) {
          await this.sweep();
        }
      }
    } catch (err) {
      this.safeLog(`observe: tick failed: ${describeError(err)}`);
    } finally {
      this.busy = false;
    }
  }

  /** Reviews one file: git diff when the host has one, otherwise the snapshot diff. */
  async reviewDocument(path: string, languageId: string): Promise<void> {
    if (this.disposed || !this.enabled || this.reviewing.has(path)) {
      return;
    }
    const doc = this.docs.get(path);
    this.reviewing.add(path);
    this.clearSaveTimer(path);
    const generation = this.generation;
    const settings = this.deps.settings();
    const capturedText = doc?.text ?? '';
    try {
      let change: ChangeSet | undefined;
      if (this.deps.gitDiffFor) {
        let gitDiff: string | undefined;
        try {
          gitDiff = await this.deps.gitDiffFor(path);
        } catch {
          gitDiff = undefined;
        }
        if (generation !== this.generation) {
          return;
        }
        if (gitDiff && gitDiff.trim().length > 0) {
          change = changeFromGitDiff(path, gitDiff);
        }
      }
      if (!change) {
        change = snapshotChange(doc?.reviewedText, capturedText, path);
      }
      const diagnostics = this.safeDiagnostics(path);
      if (change.diff.trim().length === 0 && diagnostics.length === 0) {
        this.finishReview(path, capturedText, false);
        return;
      }
      const messages = buildReviewMessages({
        path,
        languageId,
        diff: change,
        diagnostics,
        recentTitles: this.recentTitlesList(),
      });
      if (await this.quotaExhausted()) {
        if (generation !== this.generation) {
          return;
        }
        this.safeLog(`observe: quota high, skipped review of ${path}`);
        this.finishReview(path, capturedText, false);
        return;
      }
      if (generation !== this.generation) {
        return;
      }
      let text: string;
      try {
        text = await this.deps.complete(messages, settings.model, this.tokenFor(generation));
      } catch (err) {
        this.safeLog(`observe: review failed for ${path}: ${describeError(err)}`);
        if (generation !== this.generation) {
          return;
        }
        this.finishReview(path, capturedText, false);
        return;
      }
      if (generation !== this.generation) {
        return;
      }
      let offered = false;
      const offer = parseOfferResponse(text ?? '', this.now());
      if (offer) {
        offered = this.admitAndPush(offer, this.now());
      }
      this.finishReview(path, capturedText, offered);
    } finally {
      this.reviewing.delete(path);
    }
  }

  /** Reviews the whole working tree; at most 5 findings become offers. */
  async sweep(): Promise<void> {
    if (this.disposed || !this.enabled || this.sweeping || !this.deps.workingTreeDiff) {
      return;
    }
    this.sweeping = true;
    const generation = this.generation;
    const settings = this.deps.settings();
    this.lastSweepAt = this.now();
    try {
      let tree: { repo: string; diff: string } | undefined;
      try {
        tree = await this.deps.workingTreeDiff();
      } catch {
        tree = undefined;
      }
      if (generation !== this.generation || !tree) {
        return;
      }
      const diff = (tree.diff ?? '').trim();
      if (diff.length === 0) {
        return;
      }
      if (await this.quotaExhausted()) {
        if (generation !== this.generation) {
          return;
        }
        this.safeLog('observe: quota high, skipped sweep');
        return;
      }
      if (generation !== this.generation) {
        return;
      }
      const messages = buildSweepMessages(
        truncateMiddle(diff, MAX_SWEEP_DIFF_CHARS),
        this.diagnosticsSummary(),
        this.recentTitlesList()
      );
      let text: string;
      try {
        text = await this.deps.complete(messages, settings.model, this.tokenFor(generation));
      } catch (err) {
        this.safeLog(`observe: sweep failed: ${describeError(err)}`);
        return;
      }
      if (generation !== this.generation) {
        return;
      }
      let admitted = 0;
      for (const finding of parseSweepResponse(text ?? '', this.now())) {
        if (admitted >= MAX_SWEEP_OFFERS) {
          break;
        }
        if (this.admitAndPush(finding, this.now())) {
          admitted++;
        }
      }
    } finally {
      this.sweeping = false;
    }
  }

  offersList(): Offer[] {
    return [...this.offers];
  }

  dismiss(id: string): void {
    const index = this.offers.findIndex((offer) => offer.id === id);
    if (index < 0) {
      return;
    }
    this.offers.splice(index, 1);
    this.emit({ type: 'offerRemoved', id });
  }

  dismissAll(): void {
    const removed = [...this.offers];
    this.offers.length = 0;
    for (const offer of removed) {
      this.emit({ type: 'offerRemoved', id: offer.id });
    }
    this.emit({ type: 'offersReset', offers: [] });
  }

  /** Toggles the observer off or on. Off clears pending save reviews; in-flight results are ignored. */
  setEnabled(enabled: boolean): void {
    if (this.enabled !== enabled) {
      this.enabled = enabled;
      this.generation++;
      this.clearSaveTimers();
    }
    this.emit({ type: 'status', enabled, watching: this.watchingCount() });
  }

  dispose(): void {
    this.disposed = true;
    this.generation++;
    this.clearSaveTimers();
  }

  private admitAndPush(offer: Offer, now: number): boolean {
    const settings = this.deps.settings();
    this.gate.updateOptions({
      minConfidence: settings.minConfidence,
      maxPerHour: settings.maxPerHour,
    });
    const verdict = this.gate.admit(offer, now, this.enabled);
    if (!verdict.ok) {
      this.safeLog(`observe: offer skipped (${verdict.reason}): ${offer.title}`);
      return false;
    }
    this.gate.mark(offer, now);
    this.offeredTitles.push(offer.title);
    if (this.offeredTitles.length > MAX_RECENT_TITLES) {
      this.offeredTitles.splice(0, this.offeredTitles.length - MAX_RECENT_TITLES);
    }
    this.offers.unshift(offer);
    this.emit({ type: 'offer', offer });
    if (this.offers.length > MAX_OFFERS) {
      const evicted = this.offers.splice(MAX_OFFERS);
      for (const old of evicted) {
        this.emit({ type: 'offerRemoved', id: old.id });
      }
    }
    return true;
  }

  private finishReview(path: string, reviewedText: string, offered: boolean): void {
    const doc = this.docs.get(path);
    if (doc) {
      doc.reviewedText = reviewedText;
      // An edit made while the model was thinking still needs a review.
      doc.dirty = doc.text !== reviewedText;
    }
    this.emit({ type: 'reviewed', path, offered });
  }

  private recentTitlesList(): string[] {
    return [...new Set([...this.offers.map((offer) => offer.title), ...this.offeredTitles])].slice(
      0,
      MAX_OFFERS + MAX_RECENT_TITLES
    );
  }

  private diagnosticsSummary(): string {
    const parts: string[] = [];
    for (const path of this.docs.keys()) {
      const lines = this.safeDiagnostics(path);
      if (lines.length > 0) {
        parts.push(`${path}:\n${lines.join('\n')}`);
      }
    }
    if (parts.length === 0) {
      return 'No diagnostics.';
    }
    return truncateMiddle(parts.join('\n\n'), 4_000);
  }

  private safeDiagnostics(path: string): string[] {
    try {
      const lines = this.deps.diagnosticsFor(path);
      return Array.isArray(lines) ? lines.filter((line) => typeof line === 'string') : [];
    } catch {
      return [];
    }
  }

  private async quotaExhausted(): Promise<boolean> {
    if (!this.deps.quota) {
      return false;
    }
    try {
      const quota = await this.deps.quota();
      if (quota && typeof quota.maxPercentage === 'number' && quota.maxPercentage >= QUOTA_SKIP_PERCENTAGE) {
        const now = this.now();
        if (now - this.lastQuotaLogAt >= QUOTA_LOG_INTERVAL_MS) {
          this.lastQuotaLogAt = now;
          this.safeLog(
            `observe: quota at ${quota.maxPercentage}%; model reviews paused until it recovers`
          );
        }
        return true;
      }
    } catch {
      // an unreadable quota must not stop reviews
    }
    return false;
  }

  private tokenFor(generation: number): { isCancellationRequested: boolean } {
    const observer = this;
    return {
      get isCancellationRequested(): boolean {
        return observer.disposed || generation !== observer.generation;
      },
    };
  }

  private watchingCount(): number {
    let count = 0;
    for (const doc of this.docs.values()) {
      if (doc.dirty) {
        count++;
      }
    }
    return count;
  }

  private clearSaveTimer(path: string): void {
    const timer = this.saveTimers.get(path);
    if (timer) {
      clearTimeout(timer);
      this.saveTimers.delete(path);
    }
  }

  private clearSaveTimers(): void {
    for (const timer of this.saveTimers.values()) {
      clearTimeout(timer);
    }
    this.saveTimers.clear();
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private emit(event: ObserverEvent): void {
    try {
      this.deps.onEvent(event);
    } catch (err) {
      this.safeLog(`observe: event handler failed: ${describeError(err)}`);
    }
  }

  private safeLog(message: string): void {
    try {
      this.deps.log(message);
    } catch {
      // logging must never break the observer
    }
  }
}
