import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        globals: true,
        environment: 'node',
        include: ['test/**/*.test.ts'],
        globalSetup: ['test/setup.ts'],
        server: {
            deps: {
                // Keep workspace CommonJS imports and barrel requires in one Node module cache.
                external: [/[/\\]coc-workflow[/\\]dist[/\\]/, /[/\\]coc-core[/\\]dist[/\\]/],
            },
        },
        coverage: {
            provider: 'v8',
            reporter: ['text', 'html', 'lcov', 'cobertura'],
            reportsDirectory: './coverage',
            include: ['src/**/*.ts'],
            exclude: ['src/**/*.d.ts', 'src/**/index.ts']
        },
        testTimeout: 30000,
        hookTimeout: 30000,
        // See packages/coc/vitest.config.ts — forks isolate native-addon
        // teardown to avoid worker-thread native-addon crashes.
        pool: 'forks',
    }
});
