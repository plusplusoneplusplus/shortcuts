import path from 'node:path';
import { defineConfig } from 'vitest/config';

// Tests cover src/core only: plain TypeScript and React hooks with no React Native imports.
export default defineConfig({
  resolve: {
    alias: { '@plusplusoneplusplus/coc-client': path.resolve(import.meta.dirname, '../coc-client/src/index.ts') },
  },
  test: { include: ['test/**/*.test.ts'], environment: 'node' },
});
