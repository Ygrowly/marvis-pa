/**
 * Runs are globally serialized: one run at a time spends the shared daily budget.
 *
 * Different sessions queue behind a global tail; a second request for a
 * session that is already queued or running is rejected instead so the caller
 * gets 409 `session_busy` instead of silently waiting in line twice.
 */
export class RunGate {
  private readonly busy = new Set<string>();
  private tail: Promise<void> = Promise.resolve();

  isBusy(sessionId: string): boolean {
    return this.busy.has(sessionId);
  }

  /** Returns null when the session already has a queued or running request. */
  enter(sessionId: string): Promise<() => void> | null {
    if (this.busy.has(sessionId)) {
      return null;
    }
    this.busy.add(sessionId);

    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const prior = this.tail;
    this.tail = prior.then(() => gate);

    return prior.then(() => {
      let closed = false;
      return () => {
        if (closed) {
          return;
        }
        closed = true;
        open();
        this.busy.delete(sessionId);
      };
    });
  }
}
