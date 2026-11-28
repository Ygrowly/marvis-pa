import type { SessionEventLike } from './budget.js';

/** A frame derived from one dsh session event, before the bus assigns an id. */
export interface MappedEvent {
  readonly event: string;
  readonly data: Record<string, unknown>;
}

/**
 * Translate the dsh event vocabulary into the small SSE contract clients see.
 * Unknown event types are dropped: forwarding every internal record would make
 * the wire format a copy of the dsh log.
 */
export function mapSessionEvent(
  turnId: string,
  sessionId: string,
  event: SessionEventLike,
): MappedEvent | null {
  const data = isRecord(event.data) ? event.data : {};

  switch (event.type) {
    case 'turn/start':
      return {
        event: 'turn.start',
        data: { turn_id: turnId, session_id: sessionId, turn: numberOr(data.turn) },
      };
    case 'step/start':
      return { event: 'step.start', data: { turn_id: turnId, step: numberOr(data.step) } };
    case 'step/end':
      return { event: 'step.end', data: { turn_id: turnId, step: numberOr(data.step) } };
    case 'assistant/message': {
      const message = isRecord(data.message) ? data.message : undefined;
      return {
        event: 'message.done',
        data: {
          turn_id: turnId,
          step: numberOr(data.step),
          text: message === undefined ? '' : messageText(message),
          message,
        },
      };
    }
    case 'tool/call':
      return {
        event: 'tool.call',
        data: {
          turn_id: turnId,
          step: numberOr(data.step),
          call_id: stringOr(data.callId),
          name: stringOr(data.name),
          arguments: stringOr(data.arguments),
        },
      };
    case 'tool/result': {
      const message = isRecord(data.message) ? data.message : {};
      return {
        event: 'tool.result',
        data: {
          turn_id: turnId,
          step: numberOr(data.step),
          call_id: stringOr(message.toolCallId) ?? stringOr(data.callId),
          is_error: message.isError === true,
          content: Array.isArray(message.content) ? message.content : [],
        },
      };
    }
    case 'session/title':
      return {
        event: 'session.title',
        data: { turn_id: turnId, title: stringOr(data.title) },
      };
    default:
      return null;
  }
}

/**
 * True when the turn ended because the user cancelled it. budget-guard uses
 * `agent.cancel({kind:'user'})`, which dsh records as `aborted` + `user`.
 */
export function userCancelled(events: readonly SessionEventLike[]): boolean {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== 'turn/end' || !isRecord(event.data)) {
      continue;
    }
    const reason = event.data.reason;
    if (!isRecord(reason) || reason.kind !== 'aborted' || !isRecord(reason.reason)) {
      return false;
    }
    return reason.reason.kind === 'user';
  }
  return false;
}

function messageText(message: Record<string, unknown>): string {
  const content = message.content;
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .filter(
      (block): block is { type: 'text'; text: string } =>
        isRecord(block) && block.type === 'text' && typeof block.text === 'string',
    )
    .map((block) => block.text)
    .join('');
}

function stringOr(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function numberOr(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
