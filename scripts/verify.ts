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
        { label: 'smoke', args: ['smoke'] },
      ]
    : []),
];

const results: Array<{ label: string; ms: number; status: number }> = [];
let exitCode = 0;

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
    exitCode = status;
    break;
  }
}

if (exitCode === 0) {
  console.log(`\nverify:${mode} PASS`);
}
printSummary();
process.exitCode = exitCode;

function printSummary(): void {
  for (const result of results) {
    console.log(
      `  ${result.label.padEnd(10)} ${(result.ms / 1000).toFixed(1)}s  exit ${result.status}`,
    );
  }
}

function pnpmInvocation(args: readonly string[]): { command: string; args: string[] } {
  const execPath = process.env.npm_execpath;
  // pnpm exports its JS entrypoint here. A shell wrapper cannot run under
  // process.execPath, so fall back to the package-manager command instead.
  if (execPath !== undefined && /\.(?:cjs|mjs|js)$/i.test(execPath)) {
    return { command: process.execPath, args: [execPath, ...args] };
  }
  // Standalone pnpm is a native executable; spawn it directly.
  if (execPath !== undefined && !/\.(?:cmd|bat|ps1)$/i.test(execPath)) {
    return { command: execPath, args: [...args] };
  }
  if (process.platform === 'win32') {
    return {
      command: process.env.ComSpec ?? 'cmd.exe',
      args: ['/d', '/s', '/c', 'pnpm', ...args],
    };
  }
  return { command: 'pnpm', args: [...args] };
}
