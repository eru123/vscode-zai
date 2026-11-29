import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { QuotaInfo } from '../../src/chat/types';
import IndexChip from './components/IndexChip';
import QuotaChip from './components/QuotaChip';

function quota(fiveHour: number, weekly: number, error?: string): QuotaInfo {
  return {
    scope: 'personal',
    windows: [
      {
        span: 'fiveHour',
        unit: 'credits',
        percentage: fiveHour,
        resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      { span: 'weekly', unit: 'credits', percentage: weekly },
    ],
    checkedAt: new Date().toISOString(),
    ...(error ? { error } : {}),
  };
}

afterEach(cleanup);

describe('QuotaChip', () => {
  it('renders nothing when quota is null', () => {
    const { container } = render(<QuotaChip quota={null} onRefresh={vi.fn()} />);
    expect(container.firstChild).toBeNull();
  });

  it('formats both windows and colors by threshold', () => {
    const { container, rerender } = render(<QuotaChip quota={quota(62, 14)} onRefresh={vi.fn()} />);
    expect(container.textContent).toContain('5h 62% · wk 14%');
    expect(container.querySelector('.quota-warning')).toBeNull();

    rerender(<QuotaChip quota={quota(75, 14)} onRefresh={vi.fn()} />);
    expect(container.querySelector('.quota-warning')).not.toBeNull();

    rerender(<QuotaChip quota={quota(95, 14)} onRefresh={vi.fn()} />);
    expect(container.querySelector('.quota-error')).not.toBeNull();
  });

  it('refreshes quota on click', () => {
    const onRefresh = vi.fn();
    render(<QuotaChip quota={quota(10, 10)} onRefresh={onRefresh} />);
    fireEvent.click(screen.getByRole('button'));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('reports quota errors', () => {
    render(<QuotaChip quota={quota(0, 0, 'plan not found')} onRefresh={vi.fn()} />);
    expect(screen.getByText('quota unavailable')).toBeTruthy();
    expect(screen.getByRole('button').getAttribute('title')).toContain('plan not found');
  });
});

describe('IndexChip', () => {
  it('shows the file count when ready and rebuilds on click', () => {
    const onRebuild = vi.fn();
    render(<IndexChip index={{ state: 'ready', semantic: false, files: 1234 }} onRebuild={onRebuild} />);
    expect(screen.getByText(/Index ready/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button'));
    expect(onRebuild).toHaveBeenCalledTimes(1);
  });

  it('does not rebuild while indexing', () => {
    const onRebuild = vi.fn();
    render(<IndexChip index={{ state: 'indexing', semantic: false }} onRebuild={onRebuild} />);
    fireEvent.click(screen.getByRole('button'));
    expect(onRebuild).not.toHaveBeenCalled();
  });
});
