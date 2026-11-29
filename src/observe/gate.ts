import type { Offer } from './engine';

/** How many offers may be admitted per trailing hour, and how long a repeat stays blocked. */
export interface OfferGateOptions {
  minConfidence: number;
  maxPerHour: number;
  /** Offers with the same path+title are duplicates for this long; 0 means the 10 minute default. */
  duplicateWindowMs: number;
}

export type GateReason = 'disabled' | 'confidence' | 'rate' | 'duplicate';

const DEFAULT_DUPLICATE_WINDOW_MS = 10 * 60_000;
const HOUR_MS = 3_600_000;

/** Lowercased, punctuation-free title, so "Missing await" matches "missing  await!". */
function normalizeTitle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Duplicates are the same path plus the same normalized title. */
function duplicateKey(offer: Offer): string {
  return `${(offer.path ?? '').replace(/\\/g, '/')}::${normalizeTitle(offer.title)}`;
}

/**
 * Keeps the observer quiet: a minimum confidence, at most `maxPerHour` marks
 * in the trailing hour, and no repeat of the same offer within the duplicate
 * window. `admit` is a pure question; `mark` records what got through.
 */
export class OfferGate {
  readonly options: OfferGateOptions;
  private marks: { at: number; key: string }[] = [];

  constructor(options: OfferGateOptions) {
    this.options = {
      minConfidence: options.minConfidence,
      maxPerHour: Math.max(0, Math.floor(options.maxPerHour)),
      duplicateWindowMs:
        options.duplicateWindowMs > 0 ? options.duplicateWindowMs : DEFAULT_DUPLICATE_WINDOW_MS,
    };
  }

  /** Lets the observer apply changed settings without dropping the marks. */
  updateOptions(options: Partial<OfferGateOptions>): void {
    if (typeof options.minConfidence === 'number') {
      this.options.minConfidence = options.minConfidence;
    }
    if (typeof options.maxPerHour === 'number') {
      this.options.maxPerHour = Math.max(0, Math.floor(options.maxPerHour));
    }
    if (typeof options.duplicateWindowMs === 'number' && options.duplicateWindowMs > 0) {
      this.options.duplicateWindowMs = options.duplicateWindowMs;
    }
  }

  admit(offer: Offer, now: number, enabled: boolean): { ok: true } | { ok: false; reason: GateReason } {
    if (!enabled) {
      return { ok: false, reason: 'disabled' };
    }
    if (!(offer.confidence >= this.options.minConfidence)) {
      return { ok: false, reason: 'confidence' };
    }
    const key = duplicateKey(offer);
    const duplicateStart = now - this.options.duplicateWindowMs;
    if (this.marks.some((mark) => mark.key === key && mark.at > duplicateStart)) {
      return { ok: false, reason: 'duplicate' };
    }
    const hourStart = now - HOUR_MS;
    // A new mark would make the trailing-hour count exceed maxPerHour.
    if (this.marks.filter((mark) => mark.at > hourStart).length >= this.options.maxPerHour) {
      return { ok: false, reason: 'rate' };
    }
    return { ok: true };
  }

  /** Records an admitted offer. */
  mark(offer: Offer, now: number): void {
    this.marks.push({ at: now, key: duplicateKey(offer) });
    // Marks older than any window can no longer matter.
    const keepAfter = now - Math.max(this.options.duplicateWindowMs, HOUR_MS);
    this.marks = this.marks.filter((mark) => mark.at >= keepAfter);
  }

  reset(): void {
    this.marks = [];
  }
}
