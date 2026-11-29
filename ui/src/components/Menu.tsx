import { useEffect, useRef, type ReactNode } from 'react';

interface MenuProps {
  /** Closes the menu; called on Escape, on an outside press, and by the caller after an action. */
  onClose: () => void;
  /** Which side of its anchor the menu hangs from. */
  align?: 'left' | 'right';
  /** Accessible name for the menu container. */
  label: string;
  className?: string;
  children: ReactNode;
}

/**
 * A small popover anchored under the header: closes on Escape, on a press
 * anywhere outside it, and on window blur. Items are the children; an item
 * that performs an action calls `onClose` itself so nothing stays open.
 */
export default function Menu({ onClose, align = 'right', label, className, children }: MenuProps) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      // A text field inside the menu (a rename box) handles its own Escape.
      const target = event.target as HTMLElement | null;
      if (target && ref.current?.contains(target) && target.closest('input, textarea')) {
        return;
      }
      event.stopPropagation();
      onClose();
    };
    // Capture phase, so a press that lands on a button under the menu still closes it
    // only when it is outside; the menu's own buttons stop nothing. The trigger
    // itself is left alone so its click can toggle the menu closed instead of
    // closing on the press and reopening on the click.
    const onPointer = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (ref.current && target && !ref.current.contains(target)) {
        const element = target instanceof Element ? target : null;
        if (element?.closest('[aria-haspopup="menu"][aria-expanded="true"]')) {
          return;
        }
        onClose();
      }
    };
    const onBlur = () => onClose();
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('mousedown', onPointer, true);
    document.addEventListener('touchstart', onPointer, true);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('mousedown', onPointer, true);
      document.removeEventListener('touchstart', onPointer, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [onClose]);

  return (
    <div
      ref={ref}
      className={`menu${align === 'left' ? ' menu-left' : ''}${className ? ` ${className}` : ''}`}
      role="menu"
      aria-label={label}
    >
      {children}
    </div>
  );
}

interface MenuItemProps {
  icon?: string;
  /** A leading check mark instead of an icon, for toggle rows. */
  checked?: boolean;
  label: string;
  /** Muted detail on the right of the row. */
  detail?: string;
  onSelect: () => void;
  disabled?: boolean;
  /** Extra context for assistive technology, e.g. what the row acts on. */
  ariaLabel?: string;
}

/** One row of a menu: an icon (or check), a label, and an optional detail on the right. */
export function MenuItem({ icon, checked, label, detail, onSelect, disabled = false, ariaLabel }: MenuItemProps) {
  return (
    <button
      type="button"
      role="menuitem"
      className="menu-item"
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onSelect()}
    >
      {checked !== undefined ? (
        <i className={`codicon ${checked ? 'codicon-check' : 'codicon-blank'}`} aria-hidden="true" />
      ) : icon ? (
        <i className={`codicon ${icon}`} aria-hidden="true" />
      ) : null}
      <span className="menu-item-label">{label}</span>
      {detail && <span className="menu-item-detail">{detail}</span>}
    </button>
  );
}

/** A non-interactive heading inside a menu. */
export function MenuHeading({ children }: { children: ReactNode }) {
  return <div className="menu-heading">{children}</div>;
}
