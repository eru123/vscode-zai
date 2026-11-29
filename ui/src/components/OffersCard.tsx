import { useState } from 'react';
import type { Offer } from '../../../src/chat/protocol';

const KIND_LABEL: Record<Offer['kind'], string> = {
  bug: 'bug',
  improvement: 'improvement',
  test: 'test',
  next_step: 'next step',
  diagnostic: 'diagnostic',
};

/** Confidence arrives as 0..1; a host that already sends percent still reads right. */
function confidencePercent(confidence: number): number {
  const value = confidence <= 1 ? confidence * 100 : confidence;
  return Math.round(Math.max(0, Math.min(100, value)));
}

interface OffersCardProps {
  offers: Offer[];
  onApply: (id: string) => void;
  onDismiss: (id: string) => void;
  onDismissAll: () => void;
  onOpenFile: (path: string, line?: number) => void;
}

/** What the background reviewer has to offer, newest first, each applicable or dismissible. */
export default function OffersCard({ offers, onApply, onDismiss, onDismissAll, onOpenFile }: OffersCardProps) {
  if (offers.length === 0) {
    return null;
  }
  return (
    <section className="offers-card" aria-label="Suggestions">
      <div className="offers-header">
        <i className="codicon codicon-lightbulb" aria-hidden="true" />
        <span>Suggestions · {offers.length}</span>
        <button type="button" className="text-button offers-clear" onClick={onDismissAll}>
          Clear
        </button>
      </div>
      <ul className="offer-list">
        {offers.map((offer) => (
          <OfferItem key={offer.id} offer={offer} onApply={onApply} onDismiss={onDismiss} onOpenFile={onOpenFile} />
        ))}
      </ul>
    </section>
  );
}

interface OfferItemProps {
  offer: Offer;
  onApply: (id: string) => void;
  onDismiss: (id: string) => void;
  onOpenFile: (path: string, line?: number) => void;
}

function OfferItem({ offer, onApply, onDismiss, onOpenFile }: OfferItemProps) {
  const [expanded, setExpanded] = useState(false);
  const confidence = confidencePercent(offer.confidence);
  // Narrowed once here; the narrowing of a property access would not reach the click handler below.
  const path = offer.path;
  const line = offer.line;
  return (
    <li className="offer" data-kind={offer.kind}>
      <div className="offer-head">
        <span className={`offer-kind offer-kind-${offer.kind}`}>{KIND_LABEL[offer.kind]}</span>
        <span className="offer-title">{offer.title}</span>
        <span className="offer-confidence" title={`Confidence ${confidence}%`}>
          {confidence}%
        </span>
        <button
          type="button"
          className="icon-button offer-dismiss"
          aria-label="Dismiss suggestion"
          title="Dismiss"
          onClick={() => onDismiss(offer.id)}
        >
          <i className="codicon codicon-close" aria-hidden="true" />
        </button>
      </div>
      <button
        type="button"
        className={`offer-detail${expanded ? ' expanded' : ''}`}
        aria-expanded={expanded}
        aria-label="Toggle suggestion detail"
        onClick={() => setExpanded((value) => !value)}
      >
        {offer.detail}
      </button>
      {expanded && offer.suggestion && <pre className="offer-suggestion">{offer.suggestion}</pre>}
      <div className="offer-actions">
        {path && (
          <button type="button" className="file-link offer-path" title={path} onClick={() => onOpenFile(path, line)}>
            <i className="codicon codicon-file-code" aria-hidden="true" />
            <span>
              {path}
              {line !== undefined ? `:${line}` : ''}
            </span>
          </button>
        )}
        <button type="button" className="primary-button offer-apply" onClick={() => onApply(offer.id)}>
          Apply in chat
        </button>
      </div>
    </li>
  );
}
