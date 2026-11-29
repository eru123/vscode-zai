import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import Composer, { endsWithMention } from './components/Composer';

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
    onMode: vi.fn(),
    onModel: vi.fn(),
    onToggleMenu: vi.fn(),
    onCloseMenus: vi.fn(),
  };
  const props: Props = {
    value: '',
    busy: false,
    attachments: [],
    customCommands: [],
    mode: 'ask',
    model: 'glm-5.3',
    models: ['glm-5.3', 'glm-5.4'],
    openMenu: null,
    ...mocks,
    ...overrides,
  };
  const view = render(<Composer {...props} />);
  return { ...mocks, ...view };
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
    const stop = screen.getByLabelText('Stop generating');
    expect(stop.querySelector('.codicon-debug-stop')).not.toBeNull();
    fireEvent.click(stop);
    expect(mocks.onStop).toHaveBeenCalledTimes(1);
    expect(mocks.onSend).not.toHaveBeenCalled();
  });

  it('mutes the send button while the composer is empty, and lights it with text', () => {
    setup();
    const idle = screen.getByLabelText('Send message') as HTMLButtonElement;
    expect(idle.disabled).toBe(true);
    expect(idle.querySelector('.codicon-arrow-up')).not.toBeNull();
    expect(idle.className).toContain('idle');
    cleanup();

    setup({ value: 'hi' });
    const ready = screen.getByLabelText('Send message') as HTMLButtonElement;
    expect(ready.disabled).toBe(false);
    expect(ready.className).not.toContain('idle');
  });

  it('sends with attachments only', () => {
    const mocks = setup({ attachments: [{ kind: 'file', label: 'a.ts', path: '/ws/a.ts' }] });
    const send = screen.getByLabelText('Send message') as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    expect(mocks.onSend).toHaveBeenCalledWith('', [{ kind: 'file', label: 'a.ts', path: '/ws/a.ts' }]);
  });

  it('adds a diagnostics chip from the toolbar and a file from the attach button', () => {
    const mocks = setup();
    const diagnostics = screen.getByRole('button', { name: 'Attach current diagnostics' });
    expect(diagnostics.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(diagnostics);
    expect(mocks.onAddAttachment).toHaveBeenCalledWith({ kind: 'diagnostics', label: 'Problems' });
    fireEvent.click(screen.getByRole('button', { name: 'Add file' }));
    expect(mocks.onPickFile).toHaveBeenCalledTimes(1);
  });

  it('removes the diagnostics chip again when pressed twice', () => {
    const mocks = setup({ attachments: [{ kind: 'diagnostics', label: 'Problems' }] });
    const diagnostics = screen.getByRole('button', { name: 'Attach current diagnostics' });
    expect(diagnostics.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(diagnostics);
    expect(mocks.onRemoveAttachment).toHaveBeenCalledWith(0);
    expect(mocks.onAddAttachment).not.toHaveBeenCalled();
  });

  it('offers a dashed "+ Selection" chip only when a selection exists and none is attached', () => {
    const none = setup();
    expect(screen.queryByRole('button', { name: 'Add selection' })).toBeNull();
    none.rerender(
      <Composer
        value=""
        busy={false}
        attachments={[]}
        customCommands={[]}
        mode="ask"
        model="glm-5.3"
        models={[]}
        openMenu={null}
        selectionAvailable
        onChange={none.onChange}
        onSend={none.onSend}
        onStop={none.onStop}
        onNewSession={none.onNewSession}
        onAddAttachment={none.onAddAttachment}
        onRemoveAttachment={none.onRemoveAttachment}
        onPickFile={none.onPickFile}
        onMode={none.onMode}
        onModel={none.onModel}
        onToggleMenu={none.onToggleMenu}
        onCloseMenus={none.onCloseMenus}
      />,
    );
    const add = screen.getByRole('button', { name: 'Add selection' });
    expect(add.textContent).toContain('+ Selection');
    fireEvent.click(add);
    expect(none.onAddAttachment).toHaveBeenCalledWith({ kind: 'selection', label: 'Selection' });
    cleanup();

    setup({ selectionAvailable: true, attachments: [{ kind: 'selection', label: 'Selection' }] });
    expect(screen.queryByRole('button', { name: 'Add selection' })).toBeNull();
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

  it('asks for a file when "@" opens a word, and drops the "@" from the text', () => {
    const mocks = setup();
    fireEvent.change(screen.getByRole('textbox', { name: 'Message ZAI' }), { target: { value: 'look at @' } });
    expect(mocks.onPickFile).toHaveBeenCalledTimes(1);
    expect(mocks.onChange).toHaveBeenLastCalledWith('look at ');
    cleanup();

    const midWord = setup();
    fireEvent.change(screen.getByRole('textbox', { name: 'Message ZAI' }), { target: { value: 'me@example' } });
    expect(midWord.onPickFile).not.toHaveBeenCalled();
    expect(midWord.onChange).toHaveBeenLastCalledWith('me@example');
  });

  it('detects an "@" that starts a word', () => {
    expect(endsWithMention('@')).toBe(true);
    expect(endsWithMention('see @')).toBe(true);
    expect(endsWithMention('a@')).toBe(false);
    expect(endsWithMention('')).toBe(false);
    expect(endsWithMention('@ foo')).toBe(false);
  });

  it('opens the mode menu and sends setMode', () => {
    const mocks = setup({ openMenu: 'mode' });
    expect(screen.getByRole('button', { name: 'Mode: Ask' }).getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Ask mode' }));
    expect(mocks.onMode).toHaveBeenCalledWith('ask');
    expect(mocks.onCloseMenus).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Agent mode' }));
    expect(mocks.onMode).toHaveBeenLastCalledWith('agent');
    expect(screen.getByRole('menuitem', { name: 'Ask mode' }).querySelector('.codicon-check')).not.toBeNull();
  });

  it('toggles the mode and model menus through the shared menu state', () => {
    const mocks = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Mode: Ask' }));
    expect(mocks.onToggleMenu).toHaveBeenLastCalledWith('mode');
    fireEvent.click(screen.getByRole('button', { name: 'Model: glm-5.3' }));
    expect(mocks.onToggleMenu).toHaveBeenLastCalledWith('model');
  });

  it('opens the model menu and sends setModel', () => {
    const mocks = setup({ openMenu: 'model', model: 'glm-5.4' });
    const menu = screen.getByRole('menu', { name: 'Model' });
    const options = within(menu).getAllByRole('menuitem');
    expect(options.map((option) => option.textContent)).toEqual(['glm-5.3', 'glm-5.4']);
    expect(within(menu).getByRole('menuitem', { name: 'glm-5.4' }).querySelector('.codicon-check')).not.toBeNull();
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'glm-5.3' }));
    expect(mocks.onModel).toHaveBeenCalledWith('glm-5.3');
    expect(mocks.onCloseMenus).toHaveBeenCalled();
  });

  it('draws the footer slot under the card', () => {
    setup({ footer: <div className="composer-footer">5h 60%</div> });
    expect(screen.getByText('5h 60%')).toBeTruthy();
    expect(document.querySelector('.composer-card .composer-footer')).toBeNull();
  });
});
