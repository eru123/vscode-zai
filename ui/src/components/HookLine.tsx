import type { HookEvent } from '../store';

const STATUS_ICON: Record<HookEvent['status'], string> = {
  running: 'codicon-loading codicon-modifier-spin',
  allowed: 'codicon-check',
  blocked: 'codicon-circle-slash',
  failed: 'codicon-error',
};

interface HookLineProps {
  hooks: HookEvent[];
}

/**
 * The hooks that ran during this turn, one compact line each, newest first.
 * The detail (a hook's message or the reason it blocked) is the tooltip.
 */
export default function HookLine({ hooks }: HookLineProps) {
  if (hooks.length === 0) {
    return null;
  }
  return (
    <div className="hook-lines" role="status" aria-label="Hooks">
      {hooks.map((hook) => (
        <div key={hook.id} className={`hook-line hook-${hook.status}`} title={hook.detail}>
          <i className={`codicon ${STATUS_ICON[hook.status]}`} aria-hidden="true" />
          <span>{`hook ${hook.event} · ${hook.status}`}</span>
        </div>
      ))}
    </div>
  );
}
