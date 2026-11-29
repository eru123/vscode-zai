import type { UserMessage } from '../../../src/chat/session';
import AttachmentChip from './AttachmentChip';

/** Who wrote a message that is not the user's own, as a small label above the bubble. */
const ORIGIN: Record<'subagent' | 'system', { icon: string; label: string }> = {
  subagent: { icon: 'codicon-organization', label: 'Sub-agent report' },
  system: { icon: 'codicon-info', label: 'System' },
};

export default function UserMessageView({ message }: { message: UserMessage }) {
  const origin = message.origin && message.origin !== 'user' ? ORIGIN[message.origin] : undefined;
  return (
    <article className="message user" aria-label={origin ? origin.label : 'Your message'}>
      {origin && (
        <div className="message-origin">
          <i className={`codicon ${origin.icon}`} aria-hidden="true" />
          <span>{origin.label}</span>
        </div>
      )}
      {message.text.length > 0 && <div className="user-bubble">{message.text}</div>}
      {message.attachments.length > 0 && (
        <div className="message-attachments">
          {message.attachments.map((attachment, index) => (
            <AttachmentChip key={`${attachment.kind}-${attachment.label}-${index}`} attachment={attachment} />
          ))}
        </div>
      )}
    </article>
  );
}
