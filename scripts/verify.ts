import { spawnSync } from 'node:child_process';

type Step = {
  readonly label: string;
  readonly args: readonly string[];
};

const full = process.argv.includes('--full');
const mode = full ? 'full' : 'fast';

const steps: Step[] = [
  { label: 'typecheck', args: ['typecheck'] },
  { label: 'lint', args: ['lint'] },
  { label: 'test', args: ['test'] },
  ...(full
    ? [
        { label: 'build', args: ['build'] },
        { label: 'smoke', args: ['exec', 'tsx', 'scripts/smoke.ts'] },
      ]
    : []),
];

const results: Array<{ label: string; ms: number; status: number }> = [];

console.log(`verify:${mode}`);
for (const step of steps) {
  const started = Date.now();
  console.log(`\n▶ pnpm ${step.args.join(' ')}`);
  const invocation = pnpmInvocation(step.args);
  const result = spawnSync(invocation.command, invocation.args, { stdio: 'inherit' });
  if (result.error !== undefined) {
    console.error(result.error.message);
  }
  const ms = Date.now() - started;
  const status = result.status ?? 1;
  results.push({ label: step.label, ms, status });
  if (status !== 0) {
    console.error(`\nverify:${mode} FAIL at ${step.label} (exit ${status})`);
    printSummary();
    process.exit(status);
  }
}

console.log(`\nverify:${mode} PASS`);
printSummary();

function printSummary(): void {
  for (const result of results) {
    console.log(
      `  ${result.label.padEnd(10)} ${(result.ms / 1000).toFixed(1)}s  exit ${result.status}`,
    );
  }
}

function pnpmInvocation(args: readonly string[]): { command: string; args: string[] } {
  const execPath = process.env.npm_execpath;
  if (execPath !== undefined && execPath.length > 0) {
    return { command: process.execPath, args: [execPath, ...args] };
  }
  if (process.platform === 'win32') {
    return {
      command: process.env.ComSpec ?? 'cmd.exe',
      args: ['/d', '/s', '/c', 'pnpm', ...args],
    };
  }
  return { command: 'pnpm', args: [...args] };
}
