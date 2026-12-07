import { describe, expect, it } from 'vitest';
import {
  type PreflightInput,
  parseMajor,
  requiredMajorFromEngines,
  runPreflight,
} from './verify-preflight.js';

function input(overrides: Partial<PreflightInput> = {}): PreflightInput {
  return {
    nodeVersion: '24.22.3',
    npmExecPath: undefined,
    requiredNodeMajor: 24,
    probePathPnpm: () => ({ status: 0 }),
    fileExists: () => true,
    ...overrides,
  };
}

describe('runPreflight', () => {
  it('passes when the executor, PATH pnpm, and Node version are all valid', () => {
    expect(runPreflight(input({ npmExecPath: 'C:/pnpm/dist/pnpm.js' }))).toEqual({ ok: true });
  });

  it('reports an npm_execpath that points to a missing file', () => {
    const result = runPreflight(
      input({
        npmExecPath: 'C:/missing/node_modules/corepack/dist/pnpm.js',
        fileExists: () => false,
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.problems.join('\n')).toContain('npm_execpath points to a missing file');
    }
  });

  it('reports a PATH pnpm that does not run', () => {
    const result = runPreflight(
      input({
        probePathPnpm: () => ({
          status: 1,
          stderr: "Error: Cannot find module 'C:/workbuddy/22.22.2-6/corepack/dist/pnpm.js'",
        }),
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.problems.join('\n')).toContain('the pnpm resolved from PATH does not run');
      expect(result.problems.join('\n')).toContain('22.22.2-6');
    }
  });

  it('reports a Node version below engines.node', () => {
    const result = runPreflight(input({ nodeVersion: '22.21.1' }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.problems.join('\n')).toContain('below the required major 24');
    }
  });

  it('skips the existence check for a native pnpm executable', () => {
    const result = runPreflight(
      input({ npmExecPath: 'C:/tools/pnpm.exe', fileExists: () => false }),
    );
    expect(result).toEqual({ ok: true });
  });

  it('reports a probe that fails to spawn', () => {
    const result = runPreflight(
      input({
        probePathPnpm: () => ({ status: null, error: { message: 'spawn pnpm ENOENT' } }),
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.problems.join('\n')).toContain('spawn pnpm ENOENT');
    }
  });

  it('does not print OEM-encoded stderr as mojibake', () => {
    const result = runPreflight(
      input({
        probePathPnpm: () => ({
          status: 1,
          stderr: "'pnpm' \uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD",
        }),
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const message = result.problems.join('\n');
      expect(message).toContain('stderr not decodable (OEM code page)');
      expect(message).not.toContain('\uFFFD');
    }
  });
});

describe('version helpers', () => {
  it('parses majors from engine ranges and node versions', () => {
    expect(parseMajor('v24.22.3')).toBe(24);
    expect(parseMajor('24.22.3')).toBe(24);
    expect(parseMajor('not-a-version')).toBeNull();
    expect(requiredMajorFromEngines('>=24.22.3')).toBe(24);
    expect(requiredMajorFromEngines('>=22.12.0 <25')).toBe(22);
    expect(requiredMajorFromEngines(undefined)).toBeNull();
  });
});
