interface WatchChipProps {
  /** Undefined until the host says whether the background reviewer is on; then the chip is hidden. */
  watch: boolean | undefined;
  /** How many dirty files the reviewer has queued. */
  watching: number | undefined;
  onToggle: (enabled: boolean) => void;
}

/** The background reviewer's switch, next to the quota and index chips. */
export default function WatchChip({ watch, watching, onToggle }: WatchChipProps) {
  if (watch === undefined) {
    return null;
  }
  const tooltip = watch
    ? `Background reviewer: watching ${watching ?? 0} files for bugs and improvements`
    : 'Background reviewer: off. Click to watch your edits for bugs and improvements.';
  return (
    <button
      type="button"
      className={`chip watch-chip${watch ? ' watch-on' : ''}`}
      title={tooltip}
      aria-label={tooltip}
      aria-pressed={watch}
      onClick={() => onToggle(!watch)}
    >
      <i className={`codicon ${watch ? 'codicon-eye' : 'codicon-eye-closed'}`} aria-hidden="true" />
      {watch ? 'Watch on' : 'Watch off'}
    </button>
  );
}
