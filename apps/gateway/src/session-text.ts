/** Text blocks from a dsh `user/message` or `assistant/message` payload. */
export function readTextBlocks(value: unknown): string[] {
  if (typeof value !== 'object' || value === null) {
    return [];
  }

  const data = value as Record<string, unknown>;
  const nested =
    typeof data.message === 'object' && data.message !== null
      ? (data.message as Record<string, unknown>).content
      : undefined;
  const content = Array.isArray(data.content) ? data.content : nested;
  if (!Array.isArray(content)) {
    return [];
  }

  const texts: string[] = [];
  for (const block of content) {
    if (typeof block !== 'object' || block === null) {
      continue;
    }
    const record = block as Record<string, unknown>;
    if (record.type === 'text' && typeof record.text === 'string' && record.text.length > 0) {
      texts.push(record.text);
    }
  }
  return texts;
}

/** True unless dsh marked the message as injected runtime context. */
export function isUserAuthored(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return true;
  }
  const source = (value as Record<string, unknown>).source;
  if (typeof source !== 'object' || source === null) {
    return true;
  }
  const kind = (source as Record<string, unknown>).kind;
  return kind === undefined || kind === 'user';
}

/** First non-empty text block; used for the session-title fallback. */
export function readMessageText(value: unknown): string | null {
  for (const text of readTextBlocks(value)) {
    if (text.trim().length > 0) {
      return text;
    }
  }
  return null;
}

/** All text blocks joined with newlines; used for transcript history. */
export function readFullMessageText(value: unknown): string | null {
  const texts = readTextBlocks(value).filter((text) => text.trim().length > 0);
  return texts.length === 0 ? null : texts.join('\n');
}
