import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: [
      'apps/**/*.test.{ts,tsx}',
      'packages/**/*.test.{ts,tsx}',
      'plugins/**/*.test.{ts,tsx}',
    ],
    setupFiles: ['./apps/web/src/test-setup.ts'],
  },
});
