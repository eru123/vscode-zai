import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import Composer from './components/Composer';

type Props = ComponentProps<typeof Composer>;

function setup(overrides: Partial<Props> = {}) {
  const mocks = {
    onChange: vi.fn(),
    onSend: vi.fn(),
    onStop: vi.fn(),
    onNewSession: vi.fn(),
    onAddAttachment: vi.fn(),
    onRemoveAttachment: vi.fn(),
    onPickFile: vi.fn(),
  };
  const props: Props = {
    value: '',
    busy: false,
    attachments: [],
    customCommands: [],
    ...mocks,
    ...overrides,
  };
  render(<Composer {...props} />);
  return mocks;
}

afterEach(cleanup);

describe('Composer', () => {
  it('shows the slash popup on "/" and filters by prefix', () => {
    setup({ value: '/' });
    expect(screen.getByRole('listbox', { name: 'Slash commands' })).toBeTruthy();
    expect(screen.getByText('/new')).toBeTruthy();
    expect(screen.getByText('/help')).toBeTruthy();
    cleanup();

    setup({ value: '/mo' });
    expect(screen.queryByText('/new')).toBeNull();
    expect(screen.getByText('/model')).toBeTruthy();
    expect(screen.getByText('/mode')).toBeTruthy();
    expect(screen.queryByText('/help')).toBeNull();
  });

  it('includes custom commands from the host', () => {
    setup({ value: '/', customCommands: ['deploy', 'test-plan'] });
    expect(screen.getByText('/deploy')).toBeTruthy();
    expect(screen.getByText('/test-plan')).toBeTruthy();
  });

  it('picks a slash command with Enter', () => {
    const mocks = setup({ value: '/he' });
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message ZAI' }), { key: 'Enter' });
    expect(mocks.onSend).toHaveBeenCalledWith('/help', []);
    expect(mocks.onChange).toHaveBeenCalledWith('');
  });

  it('starts a new chat locally for /new', () => {
    const mocks = setup({ value: '/new' });
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message ZAI' }), { key: 'Enter' });
    expect(mocks.onNewSession).toHaveBeenCalledTimes(1);
    expect(mocks.onSend).not.toHaveBeenCalled();
  });

  it('sends on Enter but not on Shift+Enter', () => {
    const mocks = setup({ value: 'hello' });
    const textarea = screen.getByRole('textbox', { name: 'Message ZAI' });
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true });
    expect(mocks.onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(mocks.onSend).toHaveBeenCalledWith('hello', []);
    expect(mocks.onChange).toHaveBeenCalledWith('');
  });

  it('turns the send button into Stop while busy', () => {
    const mocks = setup({ value: 'hello', busy: true });
    fireEvent.click(screen.getByLabelText('Stop generating'));
    expect(mocks.onStop).toHaveBeenCalledTimes(1);
    expect(mocks.onSend).not.toHaveBeenCalled();
  });

  it('adds selection and diagnostics attachments', () => {
    const mocks = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Attach current selection' }));
    expect(mocks.onAddAttachment).toHaveBeenCalledWith({ kind: 'selection', label: 'Selection' });
    fireEvent.click(screen.getByRole('button', { name: 'Attach current diagnostics' }));
    expect(mocks.onAddAttachment).toHaveBeenCalledWith({ kind: 'diagnostics', label: 'Problems' });
    fireEvent.click(screen.getByRole('button', { name: 'Add file' }));
    expect(mocks.onPickFile).toHaveBeenCalledTimes(1);
  });

  it('removes an attachment chip locally through its ×', () => {
    const mocks = setup({
      attachments: [
        { kind: 'file', label: 'a.ts', path: '/ws/a.ts' },
        { kind: 'selection', label: 'Selection' },
      ],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Remove a.ts' }));
    expect(mocks.onRemoveAttachment).toHaveBeenCalledWith(0);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Selection' }));
    expect(mocks.onRemoveAttachment).toHaveBeenLastCalledWith(1);
  });
});
