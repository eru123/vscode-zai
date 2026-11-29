import type { ChatMode } from '../../../src/chat/session';
import type { IndexStatus, QuotaInfo } from '../../../src/chat/types';
import IndexChip from './IndexChip';
import QuotaChip from './QuotaChip';
import WatchChip from './WatchChip';

interface HeaderProps {
  mode: ChatMode;
  model: string;
  models: string[];
  quota: QuotaInfo | null;
  index: IndexStatus | null;
  /** The background reviewer's switch; undefined hides the chip. */
  watch: boolean | undefined;
  watching: number | undefined;
  historyOpen: boolean;
  onToggleHistory: () => void;
  onMode: (mode: ChatMode) => void;
  onModel: (model: string) => void;
  onRefreshQuota: () => void;
  onRebuildIndex: () => void;
  onToggleWatch: (enabled: boolean) => void;
}

export default function Header({
  mode,
  model,
  models,
  quota,
  index,
  watch,
  watching,
  historyOpen,
  onToggleHistory,
  onMode,
  onModel,
  onRefreshQuota,
  onRebuildIndex,
  onToggleWatch,
}: HeaderProps) {
  const options = model && !models.includes(model) ? [model, ...models] : models;
  return (
    <header className="header">
      <div className="header-row">
        <span className="brand">
          <i className="codicon codicon-sparkle" aria-hidden="true" />
          <span>ZAI</span>
        </span>
        <span className="spacer" />
        <QuotaChip quota={quota} onRefresh={onRefreshQuota} />
        <IndexChip index={index} onRebuild={onRebuildIndex} />
        <WatchChip watch={watch} watching={watching} onToggle={onToggleWatch} />
        <button
          type="button"
          className="icon-button"
          aria-label="Chat history"
          title="Chat history"
          aria-expanded={historyOpen}
          onClick={onToggleHistory}
        >
          <i className="codicon codicon-history" aria-hidden="true" />
        </button>
      </div>
      <div className="header-row">
        <div className="segmented" role="group" aria-label="Assistant mode">
          <button type="button" aria-pressed={mode === 'ask'} onClick={() => onMode('ask')}>
            Ask
          </button>
          <button type="button" aria-pressed={mode === 'agent'} onClick={() => onMode('agent')}>
            Agent
          </button>
        </div>
        <select
          className="model-select"
          aria-label="Model"
          value={model}
          onChange={(event) => onModel(event.target.value)}
        >
          {options.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      </div>
    </header>
  );
}
