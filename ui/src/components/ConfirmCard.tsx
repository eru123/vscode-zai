import type { ConfirmRequest } from '../store';

interface ConfirmCardProps {
  request: ConfirmRequest;
  onReply: (id: string, ok: boolean) => void;
}

export default function ConfirmCard({ request, onReply }: ConfirmCardProps) {
  return (
    <section className="pending-card confirm-card" aria-label="Confirmation required">
      <div className="pending-card-title">
        <i className="codicon codicon-shield" aria-hidden="true" />
        <span>{request.message}</span>
      </div>
      <div className="confirm-actions">
        <button type="button" className="primary-button" onClick={() => onReply(request.id, true)}>
          <i className="codicon codicon-check" aria-hidden="true" />
          Allow
        </button>
        <button type="button" className="secondary-button" onClick={() => onReply(request.id, false)}>
          <i className="codicon codicon-close" aria-hidden="true" />
          Deny
        </button>
      </div>
    </section>
  );
}
