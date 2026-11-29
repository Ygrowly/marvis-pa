import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AuthConfigError,
  authConfigFromEnv,
  createAuthService,
  createLocalAuthService,
  hashPassword,
  isLoopbackHost,
  isPasswordHash,
  verifyPasswordHash,
} from './auth.js';

const PASSWORD = 'correct horse battery staple';
const PASSWORD_HASH = hashPassword(PASSWORD);
const SECRET = 's'.repeat(40);

function passwordService() {
  return createAuthService({
    mode: 'password',
    secret: SECRET,
    passwordHash: PASSWORD_HASH,
    tokenTtlSeconds: 60,
    cookieSecure: false,
    cookieName: 'marvis_session',
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('password hashing', () => {
  it('verifies the right password and rejects the wrong one', () => {
    expect(isPasswordHash(PASSWORD_HASH)).toBe(true);
    expect(verifyPasswordHash(PASSWORD, PASSWORD_HASH)).toBe(true);
    expect(verifyPasswordHash('wrong', PASSWORD_HASH)).toBe(false);
  });

  it('rejects malformed hashes without throwing', () => {
    for (const value of ['', 'scrypt$', 'scrypt$a$b$c', 'bcrypt$a$b']) {
      expect(isPasswordHash(value)).toBe(false);
      expect(verifyPasswordHash(PASSWORD, value)).toBe(false);
    }
  });
});

describe('auth configuration', () => {
  it('defaults to local mode', () => {
    expect(authConfigFromEnv({})).toMatchObject({ mode: 'local' });
  });

  it('requires a long secret and a scrypt hash in password mode', () => {
    expect(() => authConfigFromEnv({ AUTH_MODE: 'password' })).toThrow(AuthConfigError);
    expect(() =>
      authConfigFromEnv({
        AUTH_MODE: 'password',
        AUTH_SECRET: 'short',
        AUTH_PASSWORD_HASH: PASSWORD_HASH,
      }),
    ).toThrow(AuthConfigError);
    expect(() =>
      authConfigFromEnv({
        AUTH_MODE: 'password',
        AUTH_SECRET: SECRET,
        AUTH_PASSWORD_HASH: 'not-a-hash',
      }),
    ).toThrow(AuthConfigError);

    expect(
      authConfigFromEnv({
        AUTH_MODE: 'password',
        AUTH_SECRET: SECRET,
        AUTH_PASSWORD_HASH: PASSWORD_HASH,
      }),
    ).toMatchObject({
      mode: 'password',
      secret: SECRET,
      passwordHash: PASSWORD_HASH,
    });
  });

  it('rejects unknown modes', () => {
    expect(() => authConfigFromEnv({ AUTH_MODE: 'none' })).toThrow(AuthConfigError);
    expect(() => authConfigFromEnv({ AUTH_MODE: 'local', AUTH_COOKIE_NAME: 'bad;name' })).toThrow(
      AuthConfigError,
    );
  });

  it('recognizes loopback hosts', () => {
    for (const host of ['127.0.0.1', '127.1.2.3', 'localhost', '::1', '[::1]']) {
      expect(isLoopbackHost(host)).toBe(true);
    }
    for (const host of ['0.0.0.0', '192.168.1.10', 'example.com']) {
      expect(isLoopbackHost(host)).toBe(false);
    }
  });
});

describe('auth service', () => {
  it('allows every request in local mode without a token', () => {
    const auth = createLocalAuthService();
    expect(auth.authenticate(new Headers())).toEqual({
      mode: 'local',
      aud: 'local',
      via: 'local',
    });
    expect(auth.verifyPassword('anything')).toBe(false);
  });

  it('verifies passwords and issues usable audience-scoped tokens', () => {
    const auth = passwordService();
    expect(auth.verifyPassword(PASSWORD)).toBe(true);
    expect(auth.verifyPassword('wrong')).toBe(false);

    const web = auth.issueToken('web');
    expect(auth.authenticate(new Headers({ cookie: `${auth.cookieName}=${web.token}` }))).toEqual({
      mode: 'password',
      aud: 'web',
      via: 'cookie',
    });

    const cli = auth.issueToken('cli');
    expect(auth.authenticate(new Headers({ authorization: `Bearer ${cli.token}` }))).toEqual({
      mode: 'password',
      aud: 'cli',
      via: 'bearer',
    });
  });

  it('rejects tampered, wrong-audience, and missing tokens', () => {
    const auth = passwordService();
    const web = auth.issueToken('web');
    const cli = auth.issueToken('cli');
    const [header, body, signature] = web.token.split('.');
    if (header === undefined || body === undefined || signature === undefined) {
      throw new Error('issued token is not a JWT');
    }
    // Flip a payload bit; flipping the last base64url char can decode to the
    // same bytes because padding bits are ignored.
    const tamperedBody = `${body[0] === 'A' ? 'B' : 'A'}${body.slice(1)}`;
    const tampered = `${header}.${tamperedBody}.${signature}`;

    expect(auth.authenticate(new Headers({ cookie: `${auth.cookieName}=${tampered}` }))).toBeNull();
    expect(
      auth.authenticate(new Headers({ cookie: `${auth.cookieName}=${cli.token}` })),
    ).toBeNull();
    expect(auth.authenticate(new Headers())).toBeNull();
  });

  it('rejects expired tokens', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
    const auth = passwordService();
    const token = auth.issueToken('web').token;
    vi.advanceTimersByTime(61_000);

    expect(auth.authenticate(new Headers({ cookie: `${auth.cookieName}=${token}` }))).toBeNull();
  });

  it('refuses token operations in local mode', () => {
    const auth = createLocalAuthService();
    expect(() => auth.issueToken('web')).toThrow(AuthConfigError);
  });
});
