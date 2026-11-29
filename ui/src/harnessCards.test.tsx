import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { Offer } from '../../src/chat/protocol';
import type { SubagentEntry } from './store';
import AttachmentChip from './components/AttachmentChip';
import HookLine from './components/HookLine';
import OffersCard from './components/OffersCard';
import SubagentCard from './components/SubagentCard';
import UserMessageView from './components/UserMessageView';
import WatchChip from './components/WatchChip';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

function agent(overrides: Partial<SubagentEntry> = {}): SubagentEntry {
  return {
    agentId: 'a1',
    name: 'reviewer',
    prompt: 'Check the diff for bugs',
    wait: false,
    status: 'running',
    text: '',
    reasoning: '',
    calls: [],
    ...overrides,
  };
}

function bugOffer(overrides: Partial<Offer> = {}): Offer {
  return {
    id: 'o1',
    kind: 'bug',
    title: 'Null dereference in parse()',
    detail: 'parse() reads options.name without checking that options exists.',
    suggestion: 'const name = options?.name;',
    path: 'src/parse.ts',
    line: 42,
    confidence: 0.82,
    createdAt: 1,
    ...overrides,
  };
}

afterEach(cleanup);

describe('SubagentCard', () => {
  it('shows a running agent collapsed, with the background badge and a spinner', () => {
    const { container } = render(<SubagentCard agent={agent()} onOpenFile={vi.fn()} />);
    expect(screen.getByText('Sub-agent · reviewer')).toBeTruthy();
    expect(screen.getByText('in the background')).toBeTruthy();
    expect(container.querySelector('.codicon-loading')).not.toBeNull();
    expect(container.querySelector('.subagent-body')).toBeNull();
    expect(screen.queryByText('Check the diff for bugs')).toBeNull();
  });

  it('marks an agent the reply waited for', () => {
    render(<SubagentCard agent={agent({ wait: true })} onOpenFile={vi.fn()} />);
    expect(screen.getByText('waits for it')).toBeTruthy();
  });

  it('expands on click to the prompt, the transcript and the tool calls', () => {
    const onOpenFile = vi.fn();
    const { container } = render(
      <SubagentCard
        agent={agent({
          text: 'Looking at **the file**.',
          reasoning: 'I should read it first.',
          calls: [
            {
              id: 'c1',
              name: 'read_file',
              args: '{"path":"src/a.ts"}',
              status: 'done',
              result: 'contents',
              details: { path: 'src/a.ts', line: 3 },
            },
          ],
        })}
        onOpenFile={onOpenFile}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Sub-agent · reviewer/ }));
    expect(screen.getByText('Check the diff for bugs')).toBeTruthy();
    expect(screen.getByText('the file')).toBeTruthy();
    expect(container.querySelectorAll('.tool-card')).toHaveLength(1);
    fireEvent.click(container.querySelector('.tool-card .file-link') as HTMLElement);
    expect(onOpenFile).toHaveBeenCalledWith('src/a.ts', 3);

    // Reasoning stays collapsed until asked for.
    expect(screen.queryByText('I should read it first.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Thinking' }));
    expect(screen.getByText('I should read it first.')).toBeTruthy();
  });

  it('opens the report by itself once the agent is done, and shows errors', () => {
    const { rerender } = render(<SubagentCard agent={agent()} onOpenFile={vi.fn()} />);
    expect(screen.queryByText('Found one issue')).toBeNull();

    rerender(<SubagentCard agent={agent({ status: 'done', report: 'Found **one** issue' })} onOpenFile={vi.fn()} />);
    expect(screen.getByText('one')).toBeTruthy();
    expect(document.querySelector('.subagent-report')).not.toBeNull();
    expect(document.querySelector('.subagent-done .codicon-pass')).not.toBeNull();

    rerender(<SubagentCard agent={agent({ status: 'error', error: 'model refused' })} onOpenFile={vi.fn()} />);
    expect(screen.getByRole('alert').textContent).toContain('model refused');
    expect(document.querySelector('.subagent-error .codicon-error')).not.toBeNull();

    rerender(<SubagentCard agent={agent({ status: 'cancelled' })} onOpenFile={vi.fn()} />);
    expect(document.querySelector('.subagent-cancelled .codicon-circle-slash')).not.toBeNull();
  });
});

describe('HookLine', () => {
  it('renders nothing without hooks', () => {
    const { container } = render(<HookLine hooks={[]} />);
    expect(container.firstChild).toBeNull();
  });

  it('renders one line per hook, colored by status, with the detail as tooltip', () => {
    const { container } = render(
      <HookLine
        hooks={[
          { id: 2, event: 'PreToolUse', status: 'blocked', detail: 'rm -rf is denied' },
          { id: 1, event: 'PostToolUse', status: 'allowed' },
        ]}
      />,
    );
    expect(screen.getByText('hook PreToolUse · blocked')).toBeTruthy();
    expect(screen.getByText('hook PostToolUse · allowed')).toBeTruthy();
    expect(container.querySelector('.hook-blocked')).not.toBeNull();
    expect(container.querySelector('.hook-allowed')).not.toBeNull();
    expect(screen.getByText('hook PreToolUse · blocked').closest('.hook-line')?.getAttribute('title')).toBe(
      'rm -rf is denied',
    );
  });
});

describe('OffersCard', () => {
  it('renders nothing without offers', () => {
    const { container } = render(
      <OffersCard offers={[]} onApply={vi.fn()} onDismiss={vi.fn()} onDismissAll={vi.fn()} onOpenFile={vi.fn()} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('renders a bug offer with its kind, confidence and path, and applies it', () => {
    const onApply = vi.fn();
    const onOpenFile = vi.fn();
    const { container } = render(
      <OffersCard offers={[bugOffer()]} onApply={onApply} onDismiss={vi.fn()} onDismissAll={vi.fn()} onOpenFile={onOpenFile} />,
    );
    expect(screen.getByText('Suggestions · 1')).toBeTruthy();
    expect(screen.getByText('bug')).toBeTruthy();
    expect(container.querySelector('.offer-kind-bug')).not.toBeNull();
    expect(screen.getByText('Null dereference in parse()')).toBeTruthy();
    expect(screen.getByText('82%')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /src\/parse\.ts:42/ }));
    expect(onOpenFile).toHaveBeenCalledWith('src/parse.ts', 42);

    fireEvent.click(screen.getByRole('button', { name: 'Apply in chat' }));
    expect(onApply).toHaveBeenCalledWith('o1');
  });

  it('dismisses one offer or all of them', () => {
    const onDismiss = vi.fn();
    const onDismissAll = vi.fn();
    render(
      <OffersCard
        offers={[bugOffer(), bugOffer({ id: 'o2', kind: 'improvement', title: 'Use a Set' })]}
        onApply={vi.fn()}
        onDismiss={onDismiss}
        onDismissAll={onDismissAll}
        onOpenFile={vi.fn()}
      />,
    );
    expect(screen.getByText('Suggestions · 2')).toBeTruthy();
    expect(screen.getByText('improvement')).toBeTruthy();

    const first = screen.getByText('Null dereference in parse()').closest('li') as HTMLElement;
    fireEvent.click(within(first).getByRole('button', { name: 'Dismiss suggestion' }));
    expect(onDismiss).toHaveBeenCalledWith('o1');
    expect(onDismiss).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(onDismissAll).toHaveBeenCalledTimes(1);
  });

  it('expands a clamped detail and shows the suggestion', () => {
    render(
      <OffersCard offers={[bugOffer()]} onApply={vi.fn()} onDismiss={vi.fn()} onDismissAll={vi.fn()} onOpenFile={vi.fn()} />,
    );
    expect(screen.queryByText('const name = options?.name;')).toBeNull();
    const detail = screen.getByRole('button', { name: 'Toggle suggestion detail' });
    expect(detail.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(detail);
    expect(detail.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('const name = options?.name;')).toBeTruthy();
  });
});

describe('WatchChip', () => {
  it('renders nothing until the host says whether the reviewer is on', () => {
    const { container } = render(<WatchChip watch={undefined} watching={undefined} onToggle={vi.fn()} />);
    expect(container.firstChild).toBeNull();
  });

  it('toggles on click and names the file count', () => {
    const onToggle = vi.fn();
    const { rerender } = render(<WatchChip watch watching={undefined} onToggle={onToggle} />);
    const chip = screen.getByRole('button', { name: /Background reviewer: watching 0 files/ });
    expect(chip.textContent).toContain('Watch on');
    expect(chip.querySelector('.codicon-eye')).not.toBeNull();
    fireEvent.click(chip);
    expect(onToggle).toHaveBeenCalledWith(false);

    rerender(<WatchChip watch={false} watching={5} onToggle={onToggle} />);
    const off = screen.getByRole('button', { name: /Background reviewer: off/ });
    expect(off.textContent).toContain('Watch off');
    expect(off.querySelector('.codicon-eye-closed')).not.toBeNull();
    fireEvent.click(off);
    expect(onToggle).toHaveBeenCalledWith(true);
  });

  it('reports the number of files being watched', () => {
    render(<WatchChip watch watching={3} onToggle={vi.fn()} />);
    expect(screen.getByRole('button').getAttribute('title')).toBe(
      'Background reviewer: watching 3 files for bugs and improvements',
    );
  });
});

describe('UserMessageView origin labels', () => {
  it('labels a sub-agent report and a system message, nothing for the user', () => {
    const base = { id: 'm1', text: 'hello', attachments: [], createdAt: 1 };
    const { rerender } = render(<UserMessageView message={{ ...base, role: 'user' }} />);
    expect(screen.queryByText('Sub-agent report')).toBeNull();
    expect(screen.queryByText('System')).toBeNull();

    rerender(<UserMessageView message={{ ...base, role: 'user', origin: 'subagent' }} />);
    expect(screen.getByText('Sub-agent report')).toBeTruthy();
    expect(document.querySelector('.message-origin .codicon-organization')).not.toBeNull();

    rerender(<UserMessageView message={{ ...base, role: 'user', origin: 'system' }} />);
    expect(screen.getByText('System')).toBeTruthy();
    expect(document.querySelector('.message-origin .codicon-info')).not.toBeNull();
    expect(screen.queryByText('Sub-agent report')).toBeNull();
  });
});

describe('AttachmentChip image thumbnails', () => {
  it('prefers the preview data URL over a descriptive content', () => {
    const preview = `${PNG}#preview`;
    const { container } = render(
      <AttachmentChip
        attachment={{ kind: 'file', label: 'shot.png', path: '/ws/shot.png', preview, content: 'A screenshot of the error' }}
      />,
    );
    const image = container.querySelector('img') as HTMLImageElement;
    expect(image.getAttribute('src')).toBe(preview);
    expect(container.querySelector('.message-attachment')?.getAttribute('title')).toBe('A screenshot of the error');
  });

  it('falls back to a data URL in content', () => {
    const { container } = render(
      <AttachmentChip attachment={{ kind: 'file', label: 'shot.png', path: '/ws/shot.png', content: PNG }} />,
    );
    expect(container.querySelector('img')?.getAttribute('src')).toBe(PNG);
    expect(container.querySelector('.message-attachment')?.getAttribute('title')).toBe('/ws/shot.png');
  });

  it('keeps the icon for a text attachment', () => {
    const { container } = render(<AttachmentChip attachment={{ kind: 'file', label: 'a.ts', path: '/ws/a.ts' }} />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('.codicon-file')).not.toBeNull();
  });
});
