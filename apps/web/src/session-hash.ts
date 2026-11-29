/** Session id stored in `location.hash` so a refresh can reopen the chat. */
export function readSessionHash(hash: string): string | null {
  const match = /^#session=(.+)$/.exec(hash);
  if (match?.[1] === undefined) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

export function sessionHash(sessionId: string | null): string {
  return sessionId === null ? '' : `#session=${encodeURIComponent(sessionId)}`;
}
