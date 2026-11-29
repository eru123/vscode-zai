import Menu, { MenuItem } from './Menu';

interface MoreMenuProps {
  /** The background reviewer's switch; undefined hides the row until the host says. */
  watch: boolean | undefined;
  /** How many dirty files the reviewer has queued, shown as the row's detail. */
  watching: number | undefined;
  onToggleWatch: (enabled: boolean) => void;
  onRebuildIndex: () => void;
  onOpenSettings: () => void;
  onClose: () => void;
}

/** The "…" menu: the reviewer's switch, a re-index, and the extension's settings. */
export default function MoreMenu({ watch, watching, onToggleWatch, onRebuildIndex, onOpenSettings, onClose }: MoreMenuProps) {
  return (
    <Menu onClose={onClose} label="More actions" className="more-menu">
      {watch !== undefined && (
        <MenuItem
          checked={watch}
          label="Watch mode"
          detail={watch && watching !== undefined ? `${watching} file${watching === 1 ? '' : 's'}` : undefined}
          ariaLabel={`Watch mode ${watch ? 'on' : 'off'}`}
          onSelect={() => {
            onToggleWatch(!watch);
            onClose();
          }}
        />
      )}
      <MenuItem
        icon="codicon-refresh"
        label="Re-index workspace"
        onSelect={() => {
          onRebuildIndex();
          onClose();
        }}
      />
      <div className="menu-separator" />
      <MenuItem
        icon="codicon-settings-gear"
        label="Settings"
        onSelect={() => {
          onOpenSettings();
          onClose();
        }}
      />
    </Menu>
  );
}
