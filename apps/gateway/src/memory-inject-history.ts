import { type ExtractLogEvent, readExtractSession } from './memory-extract-events.js';
import type { InjectedMemoryBlock } from './memory-inject.js';
import { SessionLogNotFoundError } from './session-history.js';
import { readFullMessageText } from './session-text.js';

/**
 * Old injection blocks from one session log.
 *
 * The gateway plans replacements; the plugin verifies the seq is still on the
 * live surface before rewriting it. Reading the log (rather than keeping a
 * gateway-side map) keeps the reconstruction correct after a restart.
 */

/** A long session should not produce an unbounded directive. */
export const MAX_INJECTED_BLOCKS = 20;

export async function readInjectedBlocks(
  dshHome: string,
  sessionId: string,
): Promise<InjectedMemoryBlock[]> {
  let session: Awaited<ReturnType<typeof readExtractSession>>;
  try {
    session = await readExtractSession(dshHome, sessionId);
  } catch (error) {
    if (error instanceof SessionLogNotFoundError) {
      return [];
    }
    throw error;
  }

  // A replaced block stays in the append-only log but is no longer on the
  // surface. Drop it here so the directive does not re-plan dead blocks every
  // turn and the newest-live-block cap cannot be crowded out by replacements.
  const live = liveSurfaceSeqs(session.events);
  const blocks: InjectedMemoryBlock[] = [];
  for (const event of session.events) {
    if (
      event.type !== 'user/message' ||
      !live.has(event.seq) ||
      !isMemoryInjectMessage(event.data)
    ) {
      continue;
    }
    const text = readFullMessageText(event.data);
    if (text === null) {
      continue;
    }
    blocks.push({ messageId: event.data.id, seq: event.seq, text });
  }
  return blocks.slice(-MAX_INJECTED_BLOCKS);
}

/**
 * Replay the core surface fold far enough to know which seqs are live.
 *
 * A replace op shadows the *surface slice* between its start and end nodes
 * (`nodes.indexOf` + `splice`), not the numeric seq interval: after a
 * multi-node replacement the surface is no longer seq-monotonic. Copying the
 * core rule here avoids treating a later live block as shadowed (or a dead
 * one as live) when compaction-basic rewrites a range.
 */
function liveSurfaceSeqs(events: readonly ExtractLogEvent[]): Set<number> {
  const nodes: number[] = [];
  for (const event of events) {
    const op = event.surfaceOp;
    if (op === 'append') {
      nodes.push(event.seq);
      continue;
    }
    if (typeof op !== 'object' || op === null) {
      continue;
    }
    const record = op as Record<string, unknown>;
    if (record.op !== 'replace') {
      continue;
    }
    const start = record.startSeq;
    const end = record.endSeq;
    if (!isSeq(start) || !isSeq(end) || start >= event.seq || end >= event.seq) {
      nodes.push(event.seq);
      continue;
    }
    const startIdx = nodes.indexOf(start);
    const endIdx = nodes.indexOf(end);
    if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) {
      // A corrupt log must not make us hide blocks that are still live; keep
      // the replacement node and let the plugin revalidate the target.
      nodes.push(event.seq);
      continue;
    }
    nodes.splice(startIdx, endIdx - startIdx + 1, event.seq);
  }
  return new Set(nodes);
}

function isSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

interface MemoryInjectMessage {
  readonly id: string;
  readonly source: { readonly kind: 'memory-inject' };
}

function isMemoryInjectMessage(value: unknown): value is MemoryInjectMessage {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string' || record.id.length === 0) {
    return false;
  }
  const source = record.source;
  return (
    typeof source === 'object' &&
    source !== null &&
    (source as Record<string, unknown>).kind === 'memory-inject'
  );
}
