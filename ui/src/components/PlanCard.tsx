import type { PlanItem } from '../../../src/chat/types';

const STATUS_ICON: Record<PlanItem['status'], string> = {
  pending: 'codicon-circle-large-outline',
  in_progress: 'codicon-loading codicon-modifier-spin',
  done: 'codicon-check',
};

interface PlanCardProps {
  items: PlanItem[];
}

export default function PlanCard({ items }: PlanCardProps) {
  const done = items.filter((item) => item.status === 'done').length;
  return (
    <section className="plan-card" aria-label="Plan">
      <div className="plan-header">
        <i className="codicon codicon-checklist" aria-hidden="true" />
        <span>Plan</span>
        <span className="plan-count">
          {done}/{items.length}
        </span>
      </div>
      <ul className="plan-list">
        {items.map((item, index) => (
          <li key={`${index}-${item.text}`} className={`plan-item ${item.status}`}>
            <i className={`codicon ${STATUS_ICON[item.status]}`} aria-hidden="true" />
            <span className="plan-text">{item.text}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
