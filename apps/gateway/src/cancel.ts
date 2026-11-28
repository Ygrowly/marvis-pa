import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isSafeSessionId } from './ids.js';

export const CANCEL_VERSION = 1;
export const CANCEL_TTL_MS = 60_000;

/**
 * One user-cancel handoff, written by the gateway when `chat.cancel` targets a
 * running turn and read by budget-guard in the dsh process.
 *
 * The dsh SDK exposes no cancel RPC, so a file is the only cross-process
 * channel that does not patch the runtime. `turnId` prevents a stale request
 * from cancelling the next turn on the same session.
 */
export interface CancelDirective {
  readonly version: typeof CANCEL_VERSION;
  readonly sessionId: string;
  readonly turnId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export function resolveCancelDir(dshHome: string): string {
  return path.join(dshHome, 'cancel', 'directives');
}

/** Write via a same-directory temp file so the plugin never reads partial JSON. */
export function writeCancelDirective(
  cancelDir: string,
  input: { readonly sessionId: string; readonly turnId: string; readonly now: number },
): string {
  assertSafeName(input.sessionId, 'session');
  assertSafeName(input.turnId, 'turn');
  const directive: CancelDirective = {
    version: CANCEL_VERSION,
    sessionId: input.sessionId,
    turnId: input.turnId,
    issuedAt: input.now,
    expiresAt: input.now + CANCEL_TTL_MS,
  };

  mkdirSync(cancelDir, { recursive: true });
  const file = path.join(cancelDir, `${input.sessionId}.json`);
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(directive), 'utf8');
  try {
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  return file;
}

export function removeCancelDirective(cancelDir: string, sessionId: string): void {
  assertSafeName(sessionId, 'session');
  rmSync(path.join(cancelDir, `${sessionId}.json`), { force: true });
}

function assertSafeName(value: string, kind: 'session' | 'turn'): void {
  if (kind === 'session') {
    if (!isSafeSessionId(value)) {
      throw new Error('cancel: unsafe session id');
    }
    return;
  }
  if (!/^[A-Za-z0-9._:-]{1,200}$/.test(value)) {
    throw new Error('cancel: unsafe turn id');
  }
}
