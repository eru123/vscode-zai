import type { QuotaInfo } from '../../../src/chat/types';
import { usageTone } from '../lib/format';

interface FooterProps {
  quota: QuotaInfo | null;
  /** The index finished crawling, so the hint can say so. */
  indexReady: boolean;
  /** The composer has no text: the only time the index hint is worth showing. */
  composerEmpty: boolean;
  /** A turn is running. */
  turnActive: boolean;
  /** Asks the host for fresh numbers; the meters are the refresh control. */
  onRefresh?: () => void;
}

type QuotaWindow = QuotaInfo['windows'][number];

function percentage(window: QuotaWindow | undefined): number | null {
  if (!window) {
    return null;
  }
  if (typeof window.percentage === 'number') {
    return Math.max(0, Math.min(100, window.percentage));
  }
  if (typeof window.used === 'number' && typeof window.limit === 'number' && window.limit > 0) {
    return Math.max(0, Math.min(100, (window.used / window.limit) * 100));
  }
  return null;
}

/** "5h ▬ 60%": a label, a 36px bar filled to the percentage, and the percentage. */
function Meter({ label, value }: { label: string; value: number }) {
  const tone = usageTone(value);
  return (
    <span className={`meter meter-${tone}`} title={`${label} window: ${Math.round(value)}% used`}>
      <span className="meter-label">{label}</span>
      <span className="meter-track" aria-hidden="true">
        <span className="meter-fill" style={{ width: `${value}%` }} />
      </span>
      <span className="meter-value">{Math.round(value)}%</span>
    </span>
  );
}

/**
 * The line under the composer: Coding Plan usage on the left (hidden when the
 * host reports no quota or no windows; a button that refreshes it) and the
 * Enter/Shift+Enter hint on the right, which reads "Index ready" while the
 * index is fresh and nothing is being typed or run.
 */
export default function Footer({ quota, indexReady, composerEmpty, turnActive, onRefresh }: FooterProps) {
  const fiveHour = quota && !quota.error ? quota.windows.find((window) => window.span === 'fiveHour') : undefined;
  const weekly = quota && !quota.error ? quota.windows.find((window) => window.span === 'weekly') : undefined;
  const five = percentage(fiveHour);
  const week = percentage(weekly);
  const hasMeters = five !== null || week !== null;
  const showIndex = indexReady && composerEmpty && !turnActive;

  const meters = quota?.error ? (
    <span className="meter meter-error" title={quota.error}>
      quota unavailable
    </span>
  ) : (
    <>
      {hasMeters && five !== null && <Meter label="5h" value={five} />}
      {hasMeters && week !== null && <Meter label="Week" value={week} />}
    </>
  );

  return (
    <div className="composer-footer">
      {(hasMeters || quota?.error) &&
        (onRefresh ? (
          <button
            type="button"
            className="footer-meters footer-meters-button"
            aria-label="Coding Plan usage. Refresh"
            title="Refresh quota"
            onClick={onRefresh}
          >
            {meters}
          </button>
        ) : (
          <div className="footer-meters" aria-label="Coding Plan usage">
            {meters}
          </div>
        ))}
      <div className="footer-hint">
        {showIndex ? (
          <span className="footer-index">
            <i className="codicon codicon-check" aria-hidden="true" />
            Index ready
          </span>
        ) : (
          <span>
            <kbd>⏎</kbd> send · <kbd>⇧⏎</kbd> newline
          </span>
        )}
      </div>
    </div>
  );
}
