import { useEffect } from 'react';
import type { Notice } from '../store';

const ICONS: Record<Notice['level'], string> = {
  info: 'codicon-info',
  warning: 'codicon-warning',
  error: 'codicon-error',
};

interface NoticeListProps {
  notices: Notice[];
  onDismiss: (id: number) => void;
}

export default function NoticeList({ notices, onDismiss }: NoticeListProps) {
  if (notices.length === 0) {
    return null;
  }
  return (
    <div className="notice-stack" role="region" aria-label="Notifications">
      {notices.map((notice) => (
        <NoticeItem key={notice.id} notice={notice} onDismiss={onDismiss} />
      ))}
    </div>
  );
}

function NoticeItem({ notice, onDismiss }: { notice: Notice; onDismiss: (id: number) => void }) {
  useEffect(() => {
    const timer = window.setTimeout(() => onDismiss(notice.id), notice.level === 'error' ? 15000 : 8000);
    return () => window.clearTimeout(timer);
    // The dismiss callback is stable in App; keeping it out of the deps means
    // unrelated re-renders cannot restart the countdown.
  }, [notice.id, notice.level]);

  return (
    <div className={`notice ${notice.level}`} role={notice.level === 'error' ? 'alert' : 'status'}>
      <i className={`codicon ${ICONS[notice.level]}`} aria-hidden="true" />
      <span className="notice-message">{notice.message}</span>
      <button
        type="button"
        className="icon-button"
        aria-label="Dismiss notification"
        title="Dismiss"
        onClick={() => onDismiss(notice.id)}
      >
        <i className="codicon codicon-close" aria-hidden="true" />
      </button>
    </div>
  );
}
