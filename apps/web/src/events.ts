import { isTurnStatus, readNumber, readString, type TurnStatus } from '@marvis/shared';

/** Parse one SSE `data` field into the JSON object shape used by gateway events. */
export function parseEventData(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string') {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function readEventData(event: MessageEvent): Record<string, unknown> | null {
  return parseEventData(event.data);
}

export function readEventString(data: Record<string, unknown> | null, key: string): string | null {
  return data === null ? null : (readString(data, key) ?? null);
}

export function readEventNumber(data: Record<string, unknown> | null, key: string): number | null {
  return data === null ? null : (readNumber(data, key) ?? null);
}

export function readTurnStatus(data: Record<string, unknown> | null): TurnStatus | null {
  const value = readEventString(data, 'status');
  return isTurnStatus(value) ? value : null;
}
