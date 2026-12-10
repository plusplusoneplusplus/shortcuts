import { defineConfig } from 'vitest/config';

// Tests cover src/core only: plain TypeScript with no React Native imports.
export default defineConfig({
  test: { include: ['test/**/*.test.ts'], environment: 'node' },
});
