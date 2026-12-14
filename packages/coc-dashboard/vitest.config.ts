import { defineConfig } from 'vitest/config';
import fs from 'fs';
import path from 'path';
import { resolveMaxWorkers } from './vitest.workers';

// Array form (not an object) because one entry has to be a RegExp: tests
// module-mock MonacoFileEditor through its old home,
// `features/repo-detail/explorer/MonacoFileEditor`, using relative specifiers.
// The implementation lives in `shared/file-viewer/MonacoFileEditor`, so without
// this collapse the legacy specifier and the shared one would be two module ids
// and `vi.mock` on the old path would not cover anything rendering through the
// shared viewer. Order is preserved, which the coc-connector subpath alias below
// depends on.
const resolveAlias = [
    {
        find: /^.*\/features\/repo-detail\/explorer\/MonacoFileEditor$/,
        replacement: path.resolve(__dirname, 'src/react/shared/file-viewer/MonacoFileEditor'),
    },
    // Redirect open-color to its CJS .js file to avoid the Node ≥ 24
    // ERR_IMPORT_ATTRIBUTE_MISSING error (@excalidraw/excalidraw imports the
    // package's JSON main without an import attribute).
    { find: 'open-color', replacement: path.resolve(__dirname, '../../node_modules/open-color/open-color.js') },
    { find: '@plusplusoneplusplus/coc-agent-sdk/testing', replacement: path.resolve(__dirname, '../coc-agent-sdk/src/testing/index.ts') },
    { find: '@plusplusoneplusplus/coc-api', replacement: path.resolve(__dirname, '../coc-api/src/index.ts') },
    { find: '@plusplusoneplusplus/coc-client', replacement: path.resolve(__dirname, '../coc-client/src/index.ts') },
    { find: '@plusplusoneplusplus/coc-api', replacement: path.resolve(__dirname, '../coc-api/src/index.ts') },
    // Subpath aliases must precede the bare package alias: Vite matches aliases
    // in order and treats a bare package name as a prefix of its subpaths.
    { find: '@plusplusoneplusplus/coc-connector/teams', replacement: path.resolve(__dirname, '../coc-connector/src/teams/index.ts') },
    { find: '@plusplusoneplusplus/coc-connector/whatsapp', replacement: path.resolve(__dirname, '../coc-connector/src/whatsapp/index.ts') },
    { find: '@plusplusoneplusplus/coc-connector', replacement: path.resolve(__dirname, '../coc-connector/src/index.ts') },
    { find: '@plusplusoneplusplus/coc-mcp-oauth', replacement: path.resolve(__dirname, '../coc-mcp-oauth/src/index.ts') },
    { find: '@plusplusoneplusplus/coc-git-providers', replacement: path.resolve(__dirname, '../coc-git-providers/src/index.ts') },
    { find: '@plusplusoneplusplus/coc-sandboxes', replacement: path.resolve(__dirname, '../coc-sandboxes/src/index.ts') },
    { find: '@plusplusoneplusplus/monaco-kit/workers', replacement: path.resolve(__dirname, '../monaco-kit/src/workers.ts') },
    { find: '@plusplusoneplusplus/monaco-kit', replacement: path.resolve(__dirname, '../monaco-kit/src/index.ts') },
];

const commonTestOptions = {
    globals: true,
    // The tiptap packages come built from npm. Run them through Vite like the
    // rest of the source so tests that mock @tiptap/* or tiptap-kit subpaths
    // reach the copies they import, and so they share one ProseMirror.
    server: { deps: { inline: [/@plusplusoneplusplus\/tiptap-/] } },
    silent: process.env.VITEST_VERBOSE_LOGS !== '1',
    // test/shims/*.ts: one module shim per API area (see test/setup.ts).
    setupFiles: ['test/setup.ts', ...fs.readdirSync(path.join(__dirname, 'test/shims')).filter(f => f.endsWith('.ts')).sort().map(f => `test/shims/${f}`)],
    globalSetup: ['test/global-setup.ts'],
    testTimeout: 60000,
    hookTimeout: 60000,
    pool: 'forks' as const,
    minWorkers: 1,
    maxWorkers: resolveMaxWorkers(),
};

export default defineConfig({
    resolve: { alias: resolveAlias },
    test: {
        ...commonTestOptions,
        coverage: {
            provider: 'v8',
            reporter: ['text', 'html', 'lcov', 'cobertura', 'json'],
            reportsDirectory: './coverage',
            include: ['src/**/*.ts', 'src/**/*.tsx'],
            exclude: ['src/**/*.d.ts', 'src/**/index.ts'],
        },
        projects: [
            {
                resolve: { alias: resolveAlias },
                test: {
                    ...commonTestOptions,
                    name: 'dashboard-node',
                    environment: 'node',
                    include: ['test/node/**/*.test.ts', 'test/node/**/*.test.tsx'],
                },
            },
            {
                resolve: { alias: resolveAlias },
                test: {
                    ...commonTestOptions,
                    name: 'dashboard',
                    environment: 'jsdom',
                    include: ['test/**/*.test.ts', 'test/**/*.test.tsx'],
                    exclude: ['test/node/**'],
                },
            },
        ],
    },
});
