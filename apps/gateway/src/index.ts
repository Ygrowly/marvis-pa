import path from 'node:path';
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { AuthConfigError, authConfigFromEnv, createAuthService, isLoopbackHost } from './auth.js';
import { BackupRunner } from './backup.js';
import { SqliteCoachGoalsRepository } from './coach-goals-store.js';
import { openGatewayDatabase } from './db.js';
import { EveningReviewProvider, MorningPlanProvider } from './dispatch-providers.js';
import { SqliteDispatchRepository } from './dispatch-store.js';
import { ensureEvalSeedSets } from './eval-seed.js';
import { SqliteEvalRepository } from './eval-store.js';
import { createHarness, resolveDshHome } from './harness.js';
import { SqliteIssueRepository } from './issue-store.js';
import { createLogger, messageLogger } from './logger.js';
import { MasteryCheckService } from './mastery-check.js';
import { masteryModelsFromEnv } from './mastery-model.js';
import { SqliteMasteryRepository } from './mastery-store.js';
import { extractModelFromEnv } from './memory-extract-model.js';
import { SqliteExtractRunRepository } from './memory-extract-runs.js';
import { MemoryExtractService } from './memory-extract-service.js';
import { MemoryInjectService } from './memory-inject.js';
import { SqliteMemoryRepository } from './memory-store.js';
import { ProactiveScheduler } from './proactive-scheduler.js';
import { SqliteProactiveRepository } from './proactive-store.js';
import { WeeklyReviewProvider } from './review-providers.js';
import { SqliteReviewRepository } from './review-store.js';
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
const mastery = new SqliteMasteryRepository(db);
const coach = new SqliteCoachGoalsRepository(db);
const evalRepo = new SqliteEvalRepository(db);
const seeded = await ensureEvalSeedSets(evalRepo);
if (seeded.created > 0) {
  logger.info({ created: seeded.created }, 'eval seed sets created');
}
const extractModel = extractModelFromEnv(process.env);
const extract =
  extractModel === null
    ? undefined
    : new MemoryExtractService({
        dshHome: resolveDshHome(),
        memory,
        runs: new SqliteExtractRunRepository(db),
        model: extractModel,
        sessions,
        logger: messageLogger(logger),
      });
if (extract === undefined) {
  logger.info({}, 'memory extraction disabled: no provider key');
}
const masteryModels = masteryModelsFromEnv(process.env);
const masteryCheck =
  masteryModels === null
    ? undefined
    : new MasteryCheckService({
        mastery,
        generator: masteryModels.generator,
        judge: masteryModels.judge,
        logger: messageLogger(logger),
      });
if (masteryCheck === undefined) {
  logger.info({}, 'mastery model calls disabled: no provider key');
}
const inject = new MemoryInjectService({ memory, logger: messageLogger(logger) });
const proactive = new SqliteProactiveRepository(db);
const dispatch = new SqliteDispatchRepository(db);
const reviews = new SqliteReviewRepository(db, dispatch);
const issues = new SqliteIssueRepository(db, dispatch);
const seededAuthorizations = proactive.seedDefaultAuthorizations();
if (seededAuthorizations > 0) {
  logger.info({ created: seededAuthorizations }, 'proactive authorizations seeded');
}
// Declared before the scheduler calls proactiveTickMs(); a later const would
// hit the temporal dead zone on gateway startup.
const DEFAULT_PROACTIVE_TICK_MS = 30_000;

const scheduler = new ProactiveScheduler({
  store: proactive,
  providers: {
    morning_plan: new MorningPlanProvider(dispatch),
    evening_review: new EveningReviewProvider(dispatch),
    weekly_review: new WeeklyReviewProvider(reviews),
  },
  logger,
  tickMs: proactiveTickMs(),
});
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
  mastery,
  coach,
  eval: evalRepo,
  proactive,
  dispatch,
  reviews,
  issues,
  ...(masteryCheck === undefined ? {} : { masteryCheck }),
  inject,
  ...(extract === undefined ? {} : { extract }),
  auth,
  logger,
  onTurnEvents: (sessionId, events) => indexTurnEvents(sessions, sessionId, events),
  backupStatus: () => backup.getStatus(),
});

const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
  logger.info({ hostname, port: info.port }, 'marvis gateway listening');
  // Only tick once the listener is up; a failed bind must not leave timers behind.
  scheduler.start();
});
backup.start();

// Catch-up runs after listening so a slow model never delays readiness.
if (extract !== undefined) {
  void extract
    .catchUp()
    .then((result) => {
      if (result.scanned > 0) {
        logger.info({ ...result }, 'memory extract catch-up');
      }
    })
    .catch((error) => {
      logger.warn({ err: error }, 'memory extract catch-up failed');
    });
}

let shuttingDown = false;
const shutdown = (signal: string) => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  backup.stop();
  scheduler.stop();

  server.close(async () => {
    await harness.close().catch(() => {});
    await sessions.close().catch(() => {});
    process.exit(0);
  });
};

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => shutdown(signal));
}

function proactiveTickMs(): number {
  const raw = process.env.MARVIS_PROACTIVE_TICK_MS?.trim();
  if (raw === undefined || raw.length === 0) {
    return DEFAULT_PROACTIVE_TICK_MS;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1_000) {
    logger.warn({ value: raw }, 'invalid MARVIS_PROACTIVE_TICK_MS; using default');
    return DEFAULT_PROACTIVE_TICK_MS;
  }
  return value;
}
