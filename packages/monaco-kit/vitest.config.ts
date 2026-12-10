import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        environment: 'jsdom',
        setupFiles: ['test/setup.ts'],
        include: ['test/**/*.test.ts', 'test/**/*.test.tsx'],
        // The language tests import the full monaco-editor API in beforeAll.
        // A cold transform of that bundle can take more than the default 10s
        // on Windows runners, so give hooks room instead of timing out.
        hookTimeout: 60_000,
    },
});
