import { defineConfig } from 'vitest/config';
import fs from 'fs';
import path from 'path';
import { resolveMaxWorkers } from './vitest.workers';

// Local-time formatting tests assert fixed strings; zone-specific tests set TZ themselves.
process.env.TZ = 'UTC';

// Array form (not an object) because one entry has to be a RegExp: tests
// module-mock MonacoFileEditor through its old home,
// `features/repo-detail/explorer/MonacoFileEditor`, using relative specifiers.
// The implementation lives in `shared/file-viewer/MonacoFileEditor`, so without
// this collapse the legacy specifier and the shared one would be two module ids
// and `vi.mock` on the old path would not cover anything rendering through the
// shared viewer. Order is preserved.
const resolveAlias = [
    {
        find: /^.*\/features\/repo-detail\/explorer\/MonacoFileEditor$/,
        replacement: path.resolve(__dirname, 'src/react/shared/file-viewer/MonacoFileEditor'),
    },
    // Redirect open-color to its CJS .js file to avoid the Node ≥ 24
    // ERR_IMPORT_ATTRIBUTE_MISSING error (@excalidraw/excalidraw imports the
    // package's JSON main without an import attribute).
    { find: 'open-color', replacement: path.resolve(__dirname, '../../node_modules/open-color/open-color.js') },
    { find: '@plusplusoneplusplus/coc/agents/testing', replacement: path.resolve(__dirname, '../coc/src/agents/testing/index.ts') },
    { find: /^@plusplusoneplusplus\/coc\/agents$/, replacement: path.resolve(__dirname, '../coc/src/agents/index.ts') },
    { find: '@plusplusoneplusplus/coc-api/mock', replacement: path.resolve(__dirname, '../coc-api/src/mock/index.ts') },
    { find: '@plusplusoneplusplus/coc-api', replacement: path.resolve(__dirname, '../coc-api/src/index.ts') },
    { find: '@plusplusoneplusplus/tiptap-kit/mermaid', replacement: path.resolve(__dirname, 'src/shared/mermaidLoader.ts') },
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
