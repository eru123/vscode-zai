import type { ChatMode } from '../../../src/chat/session';
import Menu, { MenuItem } from './Menu';

interface ModeMenuProps {
  mode: ChatMode;
  onSelect: (mode: ChatMode) => void;
  onClose: () => void;
}

const LABEL: Record<ChatMode, string> = { ask: 'Ask', agent: 'Agent' };
const DETAIL: Record<ChatMode, string> = { ask: 'Answers only', agent: 'Can edit files' };

/** The two-item menu behind the composer's mode button. */
export default function ModeMenu({ mode, onSelect, onClose }: ModeMenuProps) {
  return (
    <Menu onClose={onClose} label="Assistant mode" className="composer-menu">
      {(['ask', 'agent'] as const).map((value) => (
        <MenuItem
          key={value}
          checked={mode === value}
          label={LABEL[value]}
          detail={DETAIL[value]}
          ariaLabel={`${LABEL[value]} mode`}
          onSelect={() => {
            onSelect(value);
            onClose();
          }}
        />
      ))}
    </Menu>
  );
}
