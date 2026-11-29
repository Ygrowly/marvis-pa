import { describe, expect, it } from 'vitest';
import {
  parseEventData,
  readEventData,
  readEventNumber,
  readEventString,
  readTurnStatus,
} from './events';

describe('gateway event helpers', () => {
  it('parses JSON object payloads and rejects other shapes', () => {
    expect(parseEventData('{"turn_id":"turn-1"}')).toEqual({ turn_id: 'turn-1' });
    expect(parseEventData('[]')).toBeNull();
    expect(parseEventData('null')).toBeNull();
    expect(parseEventData('not json')).toBeNull();
    expect(parseEventData(undefined)).toBeNull();
  });

  it('reads fields from a MessageEvent', () => {
    const event = { data: '{"text":"hello","used":3}' } as MessageEvent;
    const data = readEventData(event);
    expect(readEventString(data, 'text')).toBe('hello');
    expect(readEventNumber(data, 'used')).toBe(3);
    expect(readEventString(data, 'missing')).toBeNull();
    expect(readEventNumber(null, 'used')).toBeNull();
  });

  it('accepts only terminal turn statuses', () => {
    expect(readTurnStatus({ status: 'ok' })).toBe('ok');
    expect(readTurnStatus({ status: 'budget' })).toBe('budget');
    expect(readTurnStatus({ status: 'error' })).toBe('error');
    expect(readTurnStatus({ status: 'cancelled' })).toBe('cancelled');
    expect(readTurnStatus({ status: 'running' })).toBeNull();
    expect(readTurnStatus(null)).toBeNull();
  });
});
