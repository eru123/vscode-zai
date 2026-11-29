export interface SseEvent {
  event?: string;
  id?: string;
  data: string;
}

/** One SSE block (its lines separated by \n) into an event, or nothing when it carries no data. */
function parseBlock(block: string): SseEvent | undefined {
  const data: string[] = [];
  let event: string | undefined;
  let id: string | undefined;
  for (const line of block.split('\n')) {
    // Empty lines and comment lines (": keep-alive") carry nothing.
    if (!line || line.startsWith(':')) {
      continue;
    }
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    if (field === 'data') {
      data.push(value);
    } else if (field === 'event') {
      event = value;
    } else if (field === 'id') {
      id = value;
    }
  }
  return data.length > 0 ? { event, id, data: data.join('\n') } : undefined;
}

/**
 * Feeds a Server-Sent Events stream in as it arrives and hands back the
 * events that became complete. Chunks may end anywhere, including inside
 * the blank line that terminates an event.
 */
export class SseParser {
  private buffer = '';

  push(chunk: string): SseEvent[] {
    this.buffer += chunk.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const events: SseEvent[] = [];
    let at: number;
    while ((at = this.buffer.indexOf('\n\n')) !== -1) {
      const block = this.buffer.slice(0, at);
      this.buffer = this.buffer.slice(at + 2);
      const parsed = parseBlock(block);
      if (parsed) {
        events.push(parsed);
      }
    }
    return events;
  }

  /** The trailing event, if the stream ended without a closing blank line. */
  flush(): SseEvent | undefined {
    const rest = this.buffer;
    this.buffer = '';
    return rest.trim() ? parseBlock(rest) : undefined;
  }
}
