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

/** Keep the URL shareable without adding a history entry per session switch. */
export function writeSessionHash(sessionId: string | null): void {
  const next = sessionHash(sessionId);
  if (window.location.hash === next) {
    return;
  }
  const { pathname, search } = window.location;
  window.history.replaceState(null, '', `${pathname}${search}${next}`);
}
