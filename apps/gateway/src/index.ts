import path from 'node:path';
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { createHarness } from './harness.js';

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

const harness = createHarness();
const app = createApp({ harness });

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

  server.close(() => {
    void harness
      .close()
      .catch(() => {})
      .finally(() => process.exit(0));
  });
};

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => shutdown(signal));
}
