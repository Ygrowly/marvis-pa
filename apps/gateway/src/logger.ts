import pino, { type DestinationStream } from 'pino';

/** Structured logger boundary; tests can supply a fake that records fields. */
export interface Logger {
  debug(fields: Record<string, unknown>, message?: string): void;
  info(fields: Record<string, unknown>, message?: string): void;
  warn(fields: Record<string, unknown>, message?: string): void;
  error(fields: Record<string, unknown>, message?: string): void;
}

/**
 * Only metadata is ever logged, but error objects can still carry request
 * headers or config values; redact them so one careless `err` cannot leak.
 * Wildcards cover nested objects up to four levels (e.g. err.config.headers).
 */
const SECRET_KEYS = ['password', 'token', 'authorization', 'cookie'];
const REDACT_PATHS = [
  ...SECRET_KEYS,
  ...SECRET_KEYS.flatMap((key) => [1, 2, 3, 4].map((depth) => `${'*.'.repeat(depth)}${key}`)),
  'AUTH_SECRET',
  'AUTH_PASSWORD_HASH',
  '*.AUTH_SECRET',
  '*.AUTH_PASSWORD_HASH',
];

const MAX_CAUSE_DEPTH = 3;

/**
 * Allowlist error fields. pino's std serializer copies every enumerable
 * property, so an HTTP client error would dump `config.headers.authorization`
 * or the request body; those never belong in a log.
 */
function serializeError(value: unknown, depth = 0): unknown {
  if (!(value instanceof Error)) {
    return value;
  }
  const serialized: Record<string, unknown> = {
    type: value.name,
    message: value.message,
    stack: value.stack,
  };
  const code = (value as { code?: unknown }).code;
  if (typeof code === 'string' || typeof code === 'number') {
    serialized.code = code;
  }
  const cause = (value as { cause?: unknown }).cause;
  if (depth < MAX_CAUSE_DEPTH && cause instanceof Error) {
    serialized.cause = serializeError(cause, depth + 1);
  }
  return serialized;
}

/** Tests default to silence; production defaults to info. */
export function resolveLogLevel(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.LOG_LEVEL?.trim();
  if (explicit !== undefined && explicit.length > 0) {
    return explicit;
  }
  return env.NODE_ENV === 'test' ? 'silent' : 'info';
}

export function createLogger(
  options: { level?: string; destination?: DestinationStream } = {},
): Logger {
  const instance = pino(
    {
      level: options.level ?? resolveLogLevel(),
      base: { service: 'marvis-gateway', version: '0.0.0' },
      redact: { paths: REDACT_PATHS, censor: '[redacted]' },
      serializers: { err: serializeError },
    },
    options.destination,
  );

  const write =
    (level: 'debug' | 'info' | 'warn' | 'error') =>
    (fields: Record<string, unknown>, message?: string): void => {
      if (message === undefined) {
        instance[level](fields);
      } else {
        instance[level](fields, message);
      }
    };

  return {
    debug: write('debug'),
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
  };
}

/** Budget / turn-runner loggers take a plain message; adapt to structured fields. */
export function messageLogger(logger: Logger): {
  warn(message: string): void;
  error(message: string): void;
} {
  return {
    warn: (message) => logger.warn({}, message),
    error: (message) => logger.error({}, message),
  };
}
