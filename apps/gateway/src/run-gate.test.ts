import { describe, expect, it } from 'vitest';
import { RunGate } from './run-gate.js';

describe('RunGate', () => {
  it('lets different sessions run one at a time', async () => {
    const gate = new RunGate();
    const releaseA = await gate.enter('a');
    expect(releaseA).not.toBeNull();

    let enteredB = false;
    const releaseBPromise = gate.enter('b');
    expect(releaseBPromise).not.toBeNull();
    void releaseBPromise?.then(() => {
      enteredB = true;
    });

    await Promise.resolve();
    expect(enteredB).toBe(false);

    releaseA?.();
    const releaseB = await releaseBPromise;
    expect(enteredB).toBe(true);
    releaseB?.();
  });

  it('returns null while the same session is queued or running', async () => {
    const gate = new RunGate();
    const release = await gate.enter('a');

    expect(gate.isBusy('a')).toBe(true);
    expect(gate.enter('a')).toBeNull();

    release?.();
    expect(gate.isBusy('a')).toBe(false);
    const again = await gate.enter('a');
    expect(again).not.toBeNull();
    again?.();
  });

  it('ignores a double release and keeps the tail moving', async () => {
    const gate = new RunGate();
    const release = await gate.enter('a');
    release?.();
    release?.();

    const releaseB = await gate.enter('b');
    expect(releaseB).not.toBeNull();
    releaseB?.();
  });
});
