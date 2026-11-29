import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { QuotaInfo } from '../../src/chat/types';
import Footer from './components/Footer';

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

describe('Footer', () => {
  it('renders nothing on the left when quota is null or has no windows', () => {
    const { container, rerender } = render(<Footer quota={null} indexReady={false} composerEmpty turnActive={false} />);
    expect(container.querySelector('.footer-meters')).toBeNull();
    rerender(<Footer quota={{ scope: 'personal', windows: [], checkedAt: new Date().toISOString() }} indexReady={false} composerEmpty turnActive={false} />);
    expect(container.querySelector('.footer-meters')).toBeNull();
  });

  it('reports a quota error with its reason, and refreshes on click', () => {
    const onRefresh = vi.fn();
    const { container } = render(
      <Footer quota={quota(10, 20, 'plan not found')} indexReady={false} composerEmpty turnActive={false} onRefresh={onRefresh} />,
    );
    const meters = container.querySelector('.footer-meters') as HTMLElement;
    expect(meters.tagName).toBe('BUTTON');
    expect(screen.getByText('quota unavailable')).toBeTruthy();
    expect(screen.getByText('quota unavailable').getAttribute('title')).toBe('plan not found');
    expect(container.querySelector('.meter-track')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Coding Plan usage/ }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('makes the meters a refresh button when a handler is given', () => {
    const onRefresh = vi.fn();
    const { container } = render(<Footer quota={quota(10, 20)} indexReady={false} composerEmpty turnActive={false} onRefresh={onRefresh} />);
    fireEvent.click(container.querySelector('.footer-meters') as HTMLElement);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('draws a meter per window with its rounded percentage', () => {
    const { container } = render(<Footer quota={quota(60, 88)} indexReady={false} composerEmpty turnActive={false} />);
    const meters = container.querySelectorAll('.meter');
    expect(meters).toHaveLength(2);
    expect(meters[0]?.textContent).toBe('5h60%');
    expect(meters[1]?.textContent).toBe('Week88%');
    expect(meters[1]?.querySelector('.meter-fill')?.getAttribute('style')).toContain('width: 88%');
  });

  it('derives the percentage from used/limit when the host sends no percentage', () => {
    const derived: QuotaInfo = {
      scope: 'personal',
      windows: [{ span: 'weekly', unit: 'tokens', used: 25, limit: 200 }],
      checkedAt: new Date().toISOString(),
    };
    const { container } = render(<Footer quota={derived} indexReady={false} composerEmpty turnActive={false} />);
    expect(container.querySelectorAll('.meter')).toHaveLength(1);
    expect(container.querySelector('.meter')?.textContent).toBe('Week13%');
  });

  it('colors each meter by its own threshold', () => {
    const { container } = render(<Footer quota={quota(62, 88)} indexReady={false} composerEmpty turnActive={false} />);
    const meters = container.querySelectorAll('.meter');
    expect(meters[0]?.className).not.toContain('meter-warning');
    expect(meters[1]?.className).toContain('meter-warning');
    expect(meters[1]?.className).not.toContain('meter-danger');
  });

  it('uses the danger tone above 90% and the warning tone from 75%', () => {
    const { container, rerender } = render(<Footer quota={quota(75, 14)} indexReady={false} composerEmpty turnActive={false} />);
    expect(container.querySelector('.meter')?.className).toContain('meter-warning');
    rerender(<Footer quota={quota(91, 14)} indexReady={false} composerEmpty turnActive={false} />);
    expect(container.querySelector('.meter')?.className).toContain('meter-danger');
    rerender(<Footer quota={quota(74.9, 14)} indexReady={false} composerEmpty turnActive={false} />);
    expect(container.querySelector('.meter')?.className).not.toContain('meter-warning');
  });

  it('shows the keyboard hint, or "Index ready" when the index is fresh and nothing is going on', () => {
    const { rerender } = render(<Footer quota={null} indexReady composerEmpty={false} turnActive={false} />);
    expect(screen.getByText(/send.*newline/)).toBeTruthy();
    expect(screen.queryByText('Index ready')).toBeNull();

    rerender(<Footer quota={null} indexReady composerEmpty turnActive={false} />);
    expect(screen.getByText('Index ready')).toBeTruthy();
    expect(screen.queryByText(/send.*newline/)).toBeNull();

    rerender(<Footer quota={null} indexReady composerEmpty turnActive />);
    expect(screen.getByText(/send.*newline/)).toBeTruthy();
  });
});
