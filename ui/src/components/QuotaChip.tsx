import type { QuotaInfo } from '../../../src/chat/types';
import { formatResetTime } from '../lib/format';

type QuotaWindow = QuotaInfo['windows'][number];

function percentage(window: QuotaWindow): number | null {
  if (typeof window.percentage === 'number') {
    return Math.max(0, Math.min(100, window.percentage));
  }
  if (typeof window.used === 'number' && typeof window.limit === 'number' && window.limit > 0) {
    return Math.max(0, Math.min(100, (window.used / window.limit) * 100));
  }
  return null;
}

function formatPercentage(value: number | null): string {
  return value === null ? '—' : `${Math.round(value)}%`;
}

function windowLine(label: string, window: QuotaWindow | undefined, value: number | null): string | null {
  if (!window) {
    return null;
  }
  const reset = formatResetTime(window.resetsAt);
  return `${label}: ${formatPercentage(value)} used${reset ? `, ${reset}` : ''}`;
}

interface QuotaChipProps {
  quota: QuotaInfo | null;
  onRefresh: () => void;
}

/** Coding Plan usage, colored as it gets close to the limit. */
export default function QuotaChip({ quota, onRefresh }: QuotaChipProps) {
  if (!quota) {
    return null;
  }
  if (quota.error) {
    return (
      <button
        type="button"
        className="chip quota-error"
        title={quota.error}
        aria-label={`Quota unavailable: ${quota.error}`}
        onClick={onRefresh}
      >
        quota unavailable
      </button>
    );
  }

  const fiveHour = quota.windows.find((window) => window.span === 'fiveHour');
  const weekly = quota.windows.find((window) => window.span === 'weekly');
  const fiveValue = fiveHour ? percentage(fiveHour) : null;
  const weekValue = weekly ? percentage(weekly) : null;

  if (fiveValue === null && weekValue === null) {
    return (
      <button type="button" className="chip" title="Refresh quota" aria-label="Refresh quota" onClick={onRefresh}>
        quota
      </button>
    );
  }

  const worst = Math.max(fiveValue ?? 0, weekValue ?? 0);
  const tone = worst > 90 ? 'quota-error' : worst >= 70 ? 'quota-warning' : '';
  const text = `5h ${formatPercentage(fiveValue)} · wk ${formatPercentage(weekValue)}`;
  const checked = new Date(quota.checkedAt);
  const tooltip = [
    windowLine('5-hour window', fiveHour, fiveValue),
    windowLine('Weekly window', weekly, weekValue),
    Number.isNaN(checked.getTime()) ? null : `Checked ${checked.toLocaleString()}`,
  ]
    .filter(Boolean)
    .join('\n');

  return (
    <button
      type="button"
      className={`chip ${tone}`.trim()}
      title={tooltip}
      aria-label={tooltip || 'Quota'}
      onClick={onRefresh}
    >
      {text}
    </button>
  );
}
