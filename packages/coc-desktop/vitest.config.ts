import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
    resolve: {
        alias: {
            '@plusplusoneplusplus/coc-native/browser': path.resolve(__dirname, '../coc-native/src/browser/index.ts'),
            '@plusplusoneplusplus/coc-client': path.resolve(__dirname, '../coc-client/src/index.ts'),
            '@plusplusoneplusplus/coc-api': path.resolve(__dirname, '../coc-api/src/index.ts'),
            '@plusplusoneplusplus/devtunnel': path.resolve(__dirname, '../devtunnel/src/index.ts'),
        },
    },
    test: {
        globals: false,
        // Only run our own unit tests — never the forked server-entry, which
        // pulls in the full coc runtime + native modules.
        include: ['test/**/*.test.ts'],
    },
});
