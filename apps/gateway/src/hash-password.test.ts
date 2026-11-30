import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { verifyPasswordHash } from './auth.js';

const script = path.join(import.meta.dirname, 'hash-password.ts');

function hashFromStdin(input: Buffer): string {
  const result = spawnSync(process.execPath, ['--import', 'tsx', script], {
    input,
    encoding: 'utf8',
  });
  expect(result.status).toBe(0);
  return result.stdout.trim();
}

describe('hash-password script', () => {
  it('hashes the password it reads from stdin', () => {
    const hash = hashFromStdin(Buffer.from('correct horse\n'));
    expect(hash).toMatch(/^scrypt\$/);
    expect(verifyPasswordHash('correct horse', hash)).toBe(true);
  });

  it('ignores the BOM Windows PowerShell adds when piping a string', () => {
    // PS 5.1 pipes UTF-8 with a BOM and CRLF; hashing the BOM would make every
    // generated hash fail to match the password the user typed.
    const hash = hashFromStdin(Buffer.from('\uFEFFcorrect horse\r\n'));
    expect(verifyPasswordHash('correct horse', hash)).toBe(true);
  });
});
