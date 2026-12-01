import path from 'node:path';
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { AuthConfigError, authConfigFromEnv, createAuthService, isLoopbackHost } from './auth.js';
import { BackupRunner } from './backup.js';
import { openGatewayDatabase } from './db.js';
import { createHarness, resolveDshHome } from './harness.js';
import { createLogger } from './logger.js';
import { SqliteMemoryRepository } from './memory-store.js';
import { indexTurnEvents, reconcileSessionIndex } from './session-index.js';
import { resolveDataDir, resolveDbPath, SqliteSessionRepository } from './session-store.js';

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
const logger = createLogger();

let auth: ReturnType<typeof createAuthService>;
try {
  auth = createAuthService(authConfigFromEnv());
} catch (error) {
  const message = error instanceof AuthConfigError ? error.message : String(error);
  logger.error({ err: error }, `invalid auth configuration: ${message}`);
  process.exit(1);
}

if (auth.mode === 'local' && !isLoopbackHost(hostname)) {
  logger.error(
    { hostname },
    `AUTH_MODE=local refuses to bind ${hostname}; use AUTH_MODE=password with AUTH_SECRET / AUTH_PASSWORD_HASH`,
  );
  process.exit(1);
}

const db = openGatewayDatabase(resolveDbPath());
const sessions = new SqliteSessionRepository(db);
const memory = new SqliteMemoryRepository(db);
const indexed = await reconcileSessionIndex(sessions, resolveDshHome());
if (indexed.scanned > 0 || indexed.archived > 0 || indexed.skipped > 0) {
  logger.info({ ...indexed }, 'session index reconciled');
}

const harness = createHarness();
const backup = new BackupRunner({
  dataDir: resolveDataDir(),
  dbPath: resolveDbPath(),
  dshHome: resolveDshHome(),
  logger,
});
const app = createApp({
  harness,
  sessions,
  memory,
  auth,
  logger,
  onTurnEvents: (sessionId, events) => indexTurnEvents(sessions, sessionId, events),
  backupStatus: () => backup.getStatus(),
});

const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
  logger.info({ hostname, port: info.port }, 'marvis gateway listening');
});
backup.start();

let shuttingDown = false;
const shutdown = (signal: string) => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  backup.stop();

  server.close(async () => {
    await harness.close().catch(() => {});
    await sessions.close().catch(() => {});
    process.exit(0);
  });
};

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => shutdown(signal));
}
