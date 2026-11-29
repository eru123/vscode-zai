import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ToolCallRecord } from '../../src/chat/types';
import ToolCard from './components/ToolCard';

const base: ToolCallRecord = {
  id: 'call-1',
  name: 'read_file',
  args: JSON.stringify({ path: 'src/app.ts' }),
  status: 'running',
};

afterEach(cleanup);

describe('ToolCard', () => {
  it('renders running, done and error states', () => {
    const onOpenFile = vi.fn();
    const { container, rerender } = render(<ToolCard call={{ ...base, status: 'running' }} onOpenFile={onOpenFile} />);
    expect(container.querySelector('.codicon-loading')).not.toBeNull();
    rerender(<ToolCard call={{ ...base, status: 'done', result: 'contents' }} onOpenFile={onOpenFile} />);
    expect(container.querySelector('.codicon-check')).not.toBeNull();
    rerender(<ToolCard call={{ ...base, status: 'error', result: 'missing' }} onOpenFile={onOpenFile} />);
    expect(container.querySelector('.codicon-error')).not.toBeNull();
    expect(container.querySelector('.tool-status-error')).not.toBeNull();
  });

  it('summarizes the args and opens file links from details', () => {
    const onOpenFile = vi.fn();
    render(
      <ToolCard
        call={{
          ...base,
          status: 'done',
          result: 'ok',
          details: { path: 'src/a.ts', line: 12, files: ['src/a.ts', 'src/b.ts'] },
        }}
        onOpenFile={onOpenFile}
      />,
    );
    expect(screen.getByText('src/app.ts')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /src\/a\.ts/ }));
    expect(onOpenFile).toHaveBeenCalledWith('src/a.ts', 12);
    fireEvent.click(screen.getByRole('button', { name: /src\/b\.ts/ }));
    expect(onOpenFile).toHaveBeenCalledWith('src/b.ts', undefined);
  });

  it('renders added and removed diff lines', () => {
    const { container } = render(
      <ToolCard
        call={{ ...base, status: 'done', details: { diff: '+ added\n- removed\n  context' } }}
        onOpenFile={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /read_file/ }));
    expect(container.querySelector('.diff-line.added')?.textContent).toContain('+ added');
    expect(container.querySelector('.diff-line.removed')?.textContent).toContain('- removed');
    expect(container.querySelectorAll('.diff-line')).toHaveLength(3);
  });

  it('expands to pretty-print args and previews a long result', () => {
    const long = 'x'.repeat(1000);
    render(<ToolCard call={{ ...base, status: 'done', result: long }} onOpenFile={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /read_file/ }));
    expect(screen.getByText('Show more')).toBeTruthy();
    fireEvent.click(screen.getByText('Show more'));
    expect(screen.getByText('Show less')).toBeTruthy();
    expect(screen.getByText(long)).toBeTruthy();
  });
});
