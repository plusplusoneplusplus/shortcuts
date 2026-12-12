import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        environment: 'node',
        include: ['test/**/*.test.ts'],
        globalSetup: ['test/setup.ts'],
        server: {
            deps: {
                // One Node module cache for coc-core, so setLogger() in a test
                // reaches the logger the adapters import.
                external: [/[/\\]coc-core[/\\]dist[/\\]/],
            },
        },
        coverage: {
            provider: 'v8',
            reporter: ['text', 'html', 'lcov', 'cobertura'],
            reportsDirectory: './coverage',
            include: ['src/**/*.ts'],
            exclude: ['src/**/*.d.ts', 'src/**/index.ts'],
        },
        testTimeout: 30000,
        // Native-addon teardown is safest in forked workers (same as forge/coc).
        pool: 'forks',
    },
});
