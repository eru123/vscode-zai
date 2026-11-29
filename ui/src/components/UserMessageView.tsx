import type { UserMessage } from '../../../src/chat/session';
import AttachmentChip from './AttachmentChip';

export default function UserMessageView({ message }: { message: UserMessage }) {
  return (
    <article className="message user" aria-label="Your message">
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
