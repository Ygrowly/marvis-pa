import path from 'node:path';
import { restoreBackup } from '../apps/gateway/src/backup.js';
import { resolveDshHome } from '../apps/gateway/src/harness.js';
import { resolveDataDir, resolveDbPath } from '../apps/gateway/src/session-store.js';

// Same repo-root .env convenience as the gateway; the real environment wins.
try {
  process.loadEnvFile(path.resolve(import.meta.dirname, '../.env'));
} catch {
  // No .env is the normal case.
}

const args = process.argv.slice(2);
const archive = args.find((arg) => !arg.startsWith('--'));
const confirmed = args.includes('--yes');
const forced = args.includes('--force');

if (archive === undefined || !confirmed) {
  console.error('usage: pnpm restore <backup.tar.gz> --yes [--force]');
  console.error('  stop the gateway first; --force skips the running-gateway probe');
  process.exit(1);
}

if (!forced && (await gatewayResponding())) {
  console.error('gateway is responding on its health endpoint; stop it before restoring');
  console.error('pass --force only when you are sure no process is writing the data directory');
  process.exit(1);
}

try {
  const result = await restoreBackup(path.resolve(archive), {
    dataDir: resolveDataDir(),
    dbPath: resolveDbPath(),
    dshHome: resolveDshHome(),
  });
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(`restore failed: ${error instanceof Error ? error.message : String(error)}`);
  console.error(
    `recovery: check ${path.join(resolveDataDir(), 'backups')} for pre-restore archives`,
  );
  console.error('recovery: files renamed during the swap keep a .pre-restore-<timestamp> suffix');
  process.exit(1);
}

async function gatewayResponding(): Promise<boolean> {
  const host =
    process.env.HOST === undefined || process.env.HOST === '0.0.0.0'
      ? '127.0.0.1'
      : process.env.HOST;
  const port = process.env.PORT ?? '8787';
  try {
    // Any HTTP response means a process owns the port, even a 503 from a
    // gateway whose database is unhealthy.
    await fetch(`http://${host}:${port}/api/v1/health`, {
      signal: AbortSignal.timeout(1000),
    });
    return true;
  } catch {
    return false;
  }
}
