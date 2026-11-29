import type { UserMessage } from '../../../src/chat/session';
import AttachmentChip from './AttachmentChip';

/** Who wrote a message that is not the user's own, as a small label above the bubble. */
const ORIGIN: Record<'subagent' | 'system', { icon: string; label: string }> = {
  subagent: { icon: 'codicon-organization', label: 'Sub-agent report' },
  system: { icon: 'codicon-info', label: 'System' },
};

/** The user's turn: an origin label when it is not theirs, context chips, then the bubble. */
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
      {message.attachments.length > 0 && (
        <div className="message-attachments" aria-label="Attached context">
          {message.attachments.map((attachment, index) => (
            <AttachmentChip key={`${attachment.kind}-${attachment.label}-${index}`} attachment={attachment} />
          ))}
        </div>
      )}
      {message.text.length > 0 && <div className="user-bubble">{message.text}</div>}
    </article>
  );
}
