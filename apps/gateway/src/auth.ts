import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export type AuthMode = 'local' | 'password';
export type AuthAudience = 'local' | 'web' | 'cli';
export type AuthVia = 'local' | 'cookie' | 'bearer';

export interface AuthContext {
  readonly mode: AuthMode;
  readonly aud: AuthAudience;
  readonly via: AuthVia;
}

export type AuthVariables = { auth: AuthContext };

export interface AuthConfig {
  readonly mode: AuthMode;
  readonly secret?: string;
  readonly passwordHash?: string;
  readonly tokenTtlSeconds: number;
  readonly cookieSecure: boolean;
  readonly cookieName: string;
}

export interface IssuedToken {
  readonly token: string;
  /** Unix epoch seconds, matching the JWT `exp` claim. */
  readonly expiresAt: number;
}

export interface AuthService {
  readonly mode: AuthMode;
  readonly cookieName: string;
  readonly cookieSecure: boolean;
  readonly tokenTtlSeconds: number;
  authenticate(headers: Headers): AuthContext | null;
  verifyPassword(password: string): boolean;
  issueToken(aud: 'web' | 'cli'): IssuedToken;
}

export class AuthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthConfigError';
  }
}

const DEFAULT_COOKIE_NAME = 'marvis_session';
const DEFAULT_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const MIN_SECRET_BYTES = 32;
const SCRYPT_OPTIONS = { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LENGTH = 32;
const CLOCK_SKEW_SECONDS = 60;

export function authConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const mode = env.AUTH_MODE ?? 'local';
  if (mode !== 'local' && mode !== 'password') {
    throw new AuthConfigError('AUTH_MODE must be "local" or "password"');
  }

  const tokenTtlSeconds = readPositiveInt(env.AUTH_TOKEN_TTL_SECONDS, DEFAULT_TOKEN_TTL_SECONDS);
  const cookieSecure = env.AUTH_COOKIE_SECURE !== 'false';
  const cookieName = env.AUTH_COOKIE_NAME?.trim() || DEFAULT_COOKIE_NAME;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(cookieName)) {
    throw new AuthConfigError('AUTH_COOKIE_NAME must be a short cookie-safe name');
  }

  if (mode === 'local') {
    return { mode, tokenTtlSeconds, cookieSecure, cookieName };
  }

  const secret = env.AUTH_SECRET ?? '';
  if (Buffer.byteLength(secret, 'utf8') < MIN_SECRET_BYTES) {
    throw new AuthConfigError(`AUTH_SECRET must be at least ${MIN_SECRET_BYTES} bytes`);
  }
  const passwordHash = env.AUTH_PASSWORD_HASH ?? '';
  if (!isPasswordHash(passwordHash)) {
    throw new AuthConfigError('AUTH_PASSWORD_HASH must be a scrypt hash');
  }

  return { mode, secret, passwordHash, tokenTtlSeconds, cookieSecure, cookieName };
}

export function createAuthService(config: AuthConfig): AuthService {
  if (config.mode === 'password') {
    if (
      config.secret === undefined ||
      Buffer.byteLength(config.secret, 'utf8') < MIN_SECRET_BYTES
    ) {
      throw new AuthConfigError(`AUTH_SECRET must be at least ${MIN_SECRET_BYTES} bytes`);
    }
    if (config.passwordHash === undefined || !isPasswordHash(config.passwordHash)) {
      throw new AuthConfigError('AUTH_PASSWORD_HASH must be a scrypt hash');
    }
  }

  const secret = config.secret;
  const passwordHash = config.passwordHash;

  return {
    mode: config.mode,
    cookieName: config.cookieName,
    cookieSecure: config.cookieSecure,
    tokenTtlSeconds: config.tokenTtlSeconds,

    authenticate(headers: Headers): AuthContext | null {
      if (config.mode === 'local') {
        return { mode: 'local', aud: 'local', via: 'local' };
      }
      if (secret === undefined) {
        return null;
      }

      const bearer = readBearer(headers);
      if (bearer !== null) {
        const payload = verifyToken(bearer, secret, 'cli');
        return payload === null ? null : { mode: 'password', aud: 'cli', via: 'bearer' };
      }

      const cookie = readCookie(headers, config.cookieName);
      if (cookie === null) {
        return null;
      }
      const payload = verifyToken(cookie, secret, 'web');
      return payload === null ? null : { mode: 'password', aud: 'web', via: 'cookie' };
    },

    verifyPassword(password: string): boolean {
      if (config.mode !== 'password' || passwordHash === undefined) {
        return false;
      }
      return verifyPasswordHash(password, passwordHash);
    },

    issueToken(aud: 'web' | 'cli'): IssuedToken {
      if (config.mode !== 'password' || secret === undefined) {
        throw new AuthConfigError('tokens are only available in password mode');
      }
      return issueToken(aud, secret, config.tokenTtlSeconds);
    },
  };
}

export function createLocalAuthService(): AuthService {
  return createAuthService({
    mode: 'local',
    tokenTtlSeconds: DEFAULT_TOKEN_TTL_SECONDS,
    cookieSecure: false,
    cookieName: DEFAULT_COOKIE_NAME,
  });
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, KEY_LENGTH, SCRYPT_OPTIONS);
  return `scrypt$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

export function verifyPasswordHash(password: string, encoded: string): boolean {
  const parts = encoded.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  try {
    const salt = Buffer.from(parts[1] ?? '', 'base64url');
    const expected = Buffer.from(parts[2] ?? '', 'base64url');
    if (salt.length === 0 || expected.length === 0) {
      return false;
    }
    const actual = scryptSync(password, salt, expected.length, SCRYPT_OPTIONS);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function isPasswordHash(value: string): boolean {
  const parts = value.split('$');
  return (
    parts.length === 3 &&
    parts[0] === 'scrypt' &&
    (parts[1]?.length ?? 0) > 0 &&
    (parts[2]?.length ?? 0) > 0
  );
}

/** `AUTH_MODE=local` must never be exposed beyond the loopback interface. */
export function isLoopbackHost(value: string): boolean {
  const host = value
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || host.startsWith('127.');
}

export function readCookie(headers: Headers, name: string): string | null {
  const raw = headers.get('cookie');
  if (raw === null) {
    return null;
  }
  for (const part of raw.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) {
      continue;
    }
    if (part.slice(0, separator).trim() !== name) {
      continue;
    }
    try {
      return decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

function readBearer(headers: Headers): string | null {
  const header = headers.get('authorization');
  if (header === null) {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match?.[1]?.trim() || null;
}

interface TokenPayload {
  readonly sub: 'owner';
  readonly aud: 'web' | 'cli';
  readonly iat: number;
  readonly exp: number;
}

function issueToken(aud: 'web' | 'cli', secret: string, ttlSeconds: number): IssuedToken {
  const now = Math.floor(Date.now() / 1000);
  const payload: TokenPayload = {
    sub: 'owner',
    aud,
    iat: now,
    exp: now + ttlSeconds,
  };
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64url(JSON.stringify(payload));
  const data = `${header}.${body}`;
  const signature = createHmac('sha256', secret).update(data).digest('base64url');
  return { token: `${data}.${signature}`, expiresAt: payload.exp };
}

function verifyToken(
  token: string,
  secret: string,
  expectedAudience: 'web' | 'cli',
): TokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return null;
  }
  const [headerPart, bodyPart, signaturePart] = parts;
  if (!headerPart || !bodyPart || !signaturePart) {
    return null;
  }

  const expected = createHmac('sha256', secret).update(`${headerPart}.${bodyPart}`).digest();
  let actual: Buffer;
  try {
    actual = Buffer.from(signaturePart, 'base64url');
  } catch {
    return null;
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return null;
  }

  try {
    const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8')) as {
      alg?: unknown;
    };
    if (header.alg !== 'HS256') {
      return null;
    }
    const payload = JSON.parse(Buffer.from(bodyPart, 'base64url').toString('utf8')) as {
      sub?: unknown;
      aud?: unknown;
      iat?: unknown;
      exp?: unknown;
    };
    const now = Math.floor(Date.now() / 1000);
    if (
      payload.sub !== 'owner' ||
      payload.aud !== expectedAudience ||
      typeof payload.iat !== 'number' ||
      typeof payload.exp !== 'number' ||
      payload.iat > now + CLOCK_SKEW_SECONDS ||
      payload.exp <= now
    ) {
      return null;
    }
    return {
      sub: 'owner',
      aud: expectedAudience,
      iat: payload.iat,
      exp: payload.exp,
    };
  } catch {
    return null;
  }
}

function base64url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function readPositiveInt(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}
