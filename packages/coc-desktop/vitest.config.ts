import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
    resolve: {
        alias: {
            '@plusplusoneplusplus/coc/browser-control': path.resolve(__dirname, '../coc/src/browser-control/index.ts'),
            '@plusplusoneplusplus/coc-native/browser': path.resolve(__dirname, '../coc-native/src/browser/index.ts'),
            '@plusplusoneplusplus/coc-api': path.resolve(__dirname, '../coc-api/src/index.ts'),
        },
    },
    test: {
        globals: false,
        // Only run our own unit tests — never the forked server-entry, which
        // pulls in the full coc runtime + native modules.
        include: ['test/**/*.test.ts'],
    },
});
