import { describe, expect, it } from 'vitest';
import { masteryModelsFromEnv } from './mastery-model.js';

describe('masteryModelsFromEnv', () => {
  it('returns null when no provider key is configured', () => {
    expect(masteryModelsFromEnv({})).toBeNull();
  });

  it('reuses the extract provider key and defaults the judge to the generator', () => {
    const models = masteryModelsFromEnv({ OPENCODE_API_KEY: 'key' });
    expect(models?.generator.name).toBe('deepseek-v4.1-flash');
    expect(models?.judge.name).toBe('deepseek-v4.1-flash');
    expect(models?.generator).not.toBe(models?.judge);
  });

  it('allows a different judge model', () => {
    const models = masteryModelsFromEnv({
      OPENCODE_API_KEY: 'key',
      MARVIS_MASTERY_MODEL: 'generator-model',
      MARVIS_MASTERY_JUDGE_MODEL: 'judge-model',
    });
    expect(models?.generator.name).toBe('generator-model');
    expect(models?.judge.name).toBe('judge-model');
  });

  it('prefers mastery-specific settings over extract settings', () => {
    const models = masteryModelsFromEnv({
      MARVIS_EXTRACT_API_KEY: 'extract-key',
      MARVIS_MASTERY_API_KEY: 'mastery-key',
      MARVIS_EXTRACT_MODEL: 'extract-model',
      MARVIS_MASTERY_MODEL: 'mastery-model',
    });
    expect(models?.generator.name).toBe('mastery-model');
    expect(models?.judge.name).toBe('mastery-model');
  });
});
