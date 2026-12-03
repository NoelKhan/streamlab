import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // every test file drops and recreates the schema in the shared test database
    fileParallelism: false,
    testTimeout: 20000,
    hookTimeout: 30000,
  },
});
