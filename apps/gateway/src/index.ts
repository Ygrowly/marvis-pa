import path from 'node:path';
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { AuthConfigError, authConfigFromEnv, createAuthService, isLoopbackHost } from './auth.js';
import { createHarness, resolveDshHome } from './harness.js';
import { indexTurnEvents, reconcileSessionIndex } from './session-index.js';
import { resolveDbPath, SqliteSessionRepository } from './session-store.js';

// A repo-root .env is convenient for local keys; the real environment wins.
try {
  process.loadEnvFile(path.resolve(import.meta.dirname, '../../../.env'));
} catch {
  // No .env is the normal case.
}

// pnpm runs package scripts inside apps/gateway; dsh and its tools must share
// one workspace root, otherwise file_read resolves against the package dir.
process.env.MARVIS_WORKSPACE ??= path.resolve(import.meta.dirname, '../../..');

const port = Number(process.env.PORT ?? 8787);
const hostname = process.env.HOST ?? '127.0.0.1';

let auth: ReturnType<typeof createAuthService>;
try {
  auth = createAuthService(authConfigFromEnv());
} catch (error) {
  const message = error instanceof AuthConfigError ? error.message : String(error);
  console.error(`invalid auth configuration: ${message}`);
  process.exit(1);
}

if (auth.mode === 'local' && !isLoopbackHost(hostname)) {
  console.error(
    `AUTH_MODE=local refuses to bind ${hostname}; use AUTH_MODE=password with AUTH_SECRET / AUTH_PASSWORD_HASH`,
  );
  process.exit(1);
}

const sessions = new SqliteSessionRepository(resolveDbPath());
const indexed = await reconcileSessionIndex(sessions, resolveDshHome());
if (indexed.scanned > 0 || indexed.archived > 0 || indexed.skipped > 0) {
  console.log(
    `session index: ${indexed.scanned} scanned, ${indexed.archived} archived, ${indexed.skipped} skipped`,
  );
}

const harness = createHarness();
const app = createApp({
  harness,
  sessions,
  auth,
  onTurnEvents: (sessionId, events) => indexTurnEvents(sessions, sessionId, events),
});

const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
  console.log(`marvis gateway: http://${hostname}:${info.port}`);
});

let shuttingDown = false;
const shutdown = (signal: string) => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.log(`received ${signal}, shutting down`);

  server.close(async () => {
    await harness.close().catch(() => {});
    await sessions.close().catch(() => {});
    process.exit(0);
  });
};

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => shutdown(signal));
}
