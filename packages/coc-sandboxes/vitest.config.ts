import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        environment: 'node',
        include: ['test/**/*.test.ts'],
        testTimeout: 30000,
        // Forge's Git runs on a native worker; forked workers tear it down safely.
        pool: 'forks',
    },
});
