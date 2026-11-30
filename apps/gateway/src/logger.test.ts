import { describe, expect, it } from 'vitest';
import { createLogger, messageLogger, resolveLogLevel } from './logger.js';

function captureStream(): { lines: string[]; write: (line: string) => void } {
  const lines: string[] = [];
  return { lines, write: (line) => lines.push(line) };
}

describe('resolveLogLevel', () => {
  it('prefers an explicit LOG_LEVEL', () => {
    expect(resolveLogLevel({ LOG_LEVEL: 'debug', NODE_ENV: 'test' })).toBe('debug');
  });

  it('silences logs in tests and defaults to info elsewhere', () => {
    expect(resolveLogLevel({ NODE_ENV: 'test' })).toBe('silent');
    expect(resolveLogLevel({ NODE_ENV: 'production' })).toBe('info');
    expect(resolveLogLevel({ LOG_LEVEL: '   ' })).toBe('info');
  });
});

describe('createLogger', () => {
  it('writes structured JSON with the base fields', () => {
    const stream = captureStream();
    const logger = createLogger({ level: 'info', destination: stream });
    logger.info({ request_id: 'req-1', status: 200 }, 'request');

    expect(stream.lines).toHaveLength(1);
    const entry = JSON.parse(stream.lines[0] ?? '{}');
    expect(entry).toMatchObject({
      level: 30,
      service: 'marvis-gateway',
      request_id: 'req-1',
      status: 200,
      msg: 'request',
    });
  });

  it('redacts nested secrets and drops error config / request details', () => {
    const stream = captureStream();
    const logger = createLogger({ level: 'info', destination: stream });
    const err = Object.assign(new Error('boom'), {
      authorization: 'Bearer abc',
      config: { headers: { authorization: 'Bearer SECRET-config' } },
      request: { body: 'token-value-body' },
    });
    logger.error(
      {
        password: 'hunter2',
        token: 'token-value-xyz',
        AUTH_SECRET: 'secret',
        nested: { password: 'hunter2', token: 'token-value-xyz' },
        deep: { a: { b: { c: { cookie: 'session-secret' } } } },
        err,
      },
      'request failed',
    );

    const raw = stream.lines.join('');
    expect(raw).not.toContain('hunter2');
    expect(raw).not.toContain('Bearer abc');
    expect(raw).not.toContain('SECRET-config');
    expect(raw).not.toContain('token-value-xyz');
    expect(raw).not.toContain('token-value-body');
    expect(raw).not.toContain('session-secret');
    expect(raw).not.toContain('"AUTH_SECRET":"secret"');
    expect(raw).not.toContain('"config"');
    expect(raw).toContain('[redacted]');
    expect(raw).toContain('boom');
  });
});

describe('messageLogger', () => {
  it('adapts message-only loggers to structured fields', () => {
    const calls: Array<[string, Record<string, unknown>, string | undefined]> = [];
    const logger = {
      debug: () => {},
      info: () => {},
      warn: (fields: Record<string, unknown>, message?: string) =>
        calls.push(['warn', fields, message]),
      error: (fields: Record<string, unknown>, message?: string) =>
        calls.push(['error', fields, message]),
    };

    const adapter = messageLogger(logger);
    adapter.warn('budget_usage_missing count=1');
    adapter.error('turn_runner_failed turn=t1');

    expect(calls).toEqual([
      ['warn', {}, 'budget_usage_missing count=1'],
      ['error', {}, 'turn_runner_failed turn=t1'],
    ]);
  });
});
