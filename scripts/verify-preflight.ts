import { existsSync } from 'node:fs';

export type ProbeResult = {
  readonly status: number | null;
  readonly error?: { readonly message: string };
  readonly stderr?: string | null;
};

export type PreflightInput = {
  readonly nodeVersion: string;
  readonly npmExecPath: string | undefined;
  readonly requiredNodeMajor: number | null;
  /** Runs `pnpm --version` through the shell that package scripts will use. */
  readonly probePathPnpm: () => ProbeResult;
  readonly fileExists?: (path: string) => boolean;
};

export type PreflightResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly problems: readonly string[] };

export function runPreflight(input: PreflightInput): PreflightResult {
  const problems: string[] = [];
  const fileExists = input.fileExists ?? existsSync;

  if (
    input.npmExecPath !== undefined &&
    /\.(?:cjs|mjs|js)$/iu.test(input.npmExecPath) &&
    !fileExists(input.npmExecPath)
  ) {
    problems.push(`npm_execpath points to a missing file: ${input.npmExecPath}`);
  }

  const currentMajor = parseMajor(input.nodeVersion);
  if (
    input.requiredNodeMajor !== null &&
    currentMajor !== null &&
    currentMajor < input.requiredNodeMajor
  ) {
    problems.push(
      `Node ${input.nodeVersion} is below the required major ${input.requiredNodeMajor} (package.json engines.node)`,
    );
  }

  const probe = input.probePathPnpm();
  if (probe.error !== undefined || probe.status !== 0) {
    const stderr = firstErrorLine(probe.stderr);
    const detail =
      probe.error?.message ?? `exit ${probe.status ?? 'null'}${stderr === '' ? '' : `: ${stderr}`}`;
    problems.push(
      `the pnpm resolved from PATH does not run (${detail}); package scripts call pnpm recursively, so the PATH pnpm must work`,
    );
  }

  return problems.length === 0 ? { ok: true } : { ok: false, problems };
}

function firstErrorLine(stderr: string | null | undefined): string {
  const lines = (stderr ?? '')
    .trim()
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  // cmd.exe emits OEM-encoded text for localized errors; decoding it as UTF-8
  // produces replacement characters. Prefer lines that survived decoding.
  const readable = lines.filter((line) => !line.includes('�'));
  const errorLine = readable.find((line) => line.includes('Error:'));
  if (errorLine !== undefined) {
    return errorLine;
  }
  if (readable.length > 0) {
    return readable[0] ?? '';
  }
  return lines.length > 0 ? 'stderr not decodable (OEM code page)' : '';
}

export function parseMajor(version: string): number | null {
  const match = /^v?(\d+)\./u.exec(version.trim());
  return match === null ? null : Number(match[1]);
}

export function requiredMajorFromEngines(nodeRange: string | undefined): number | null {
  if (nodeRange === undefined) {
    return null;
  }
  const match = /(\d+)/u.exec(nodeRange);
  return match === null ? null : Number(match[1]);
}
