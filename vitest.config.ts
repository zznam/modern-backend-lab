import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    testTimeout: 15000,
    include: ['tests/**/*.test.{ts,js}'],
    coverage: { provider: 'v8', include: ['src/**/*.ts', 'public/**/*.js'], exclude: ['**/*.d.ts'], reporter: ['text-summary', 'json-summary', 'lcov'],
      // Just below what the tests cover with PostgreSQL and Redis running. Raise a number when coverage rises.
      thresholds: {
        'public/artifact-tools/**': { lines: 98, branches: 88 },
        'public/renderers/**': { lines: 99, branches: 88 },
        'src/01-runtime-systems/**': { lines: 91, branches: 75 },
        'src/02-api-security-db/**': { lines: 95, branches: 86 },
        'src/03-architecture-distributed/**': { lines: 88, branches: 76 },
        'src/04-devops-reliability/**': { lines: 86, branches: 79 },
        'src/05-advanced-systems/**': { lines: 99, branches: 95 },
        'src/experiments/**': { lines: 95, branches: 90 },
        'src/platform/**': { lines: 98.3, branches: 89.3 },
        'src/playground/**': { lines: 99, branches: 98 },
        'src/routes/**': { lines: 96, branches: 91 },
        'src/storage/**': { lines: 96.5, branches: 89 },
        'src/workbench/**': { lines: 99, branches: 95 },
      },
    },
  },
});
