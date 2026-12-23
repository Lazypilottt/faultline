import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['{packages,adapters}/*/test/**/*.test.ts', 'site/test/**/*.test.ts'],
          exclude: ['**/*.docker.test.ts', '**/node_modules/**'],
          testTimeout: 60_000,
        },
      },
      {
        // These start real clusters. They need a local Docker daemon.
        test: {
          name: 'docker',
          include: ['packages/*/test/**/*.docker.test.ts'],
          testTimeout: 300_000,
          hookTimeout: 300_000,
          maxWorkers: 3,
        },
      },
    ],
  },
});
