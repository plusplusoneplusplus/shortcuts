import { configDefaults, defineConfig } from 'vitest/config';
import path from 'path';
import { resolveMaxWorkers } from './vitest.workers';

const resolveAlias = [
    // Redirect open-color to its CJS .js file to avoid the Node ≥ 24
    // ERR_IMPORT_ATTRIBUTE_MISSING error. The open-color package sets
    // "main": "open-color.json", but @excalidraw/excalidraw imports it
    // as `import OpenColor from "open-color"` with no `with { type: "json" }`
    // attribute. open-color.js (module.exports) is resolved by Vite via
    // CJS→ESM interop and works on all Node versions.
    { find: 'open-color', replacement: path.resolve(__dirname, '../../node_modules/open-color/open-color.js') },
    { find: '@plusplusoneplusplus/coc-server', replacement: path.resolve(__dirname, 'src/server/index.ts') },
    { find: '@plusplusoneplusplus/coc-api', replacement: path.resolve(__dirname, '../coc-api/src/index.ts') },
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
    // The full CoC suite emits tens of thousands of console lines from
    // passing tests; suppress them by default so local broad validation
    // stays comfortably under outer command timeouts.
    silent: process.env.VITEST_VERBOSE_LOGS !== '1',
    setupFiles: ['test/setup.ts'],
    globalSetup: ['test/global-setup.ts'],
    testTimeout: 60000,
    hookTimeout: 60000,
    // Use child_process forks instead of worker_threads so native-addon
    // teardown happens on process exit instead of shared worker teardown.
    pool: 'forks' as const,
    // The worker ceiling is a memory limit, not a CPU one: see
    // resolveMaxWorkers() in ./vitest.workers.ts for the per-OS numbers and
    // why macOS is the only platform that has to stay at 2.
    minWorkers: 1,
    maxWorkers: resolveMaxWorkers(),
};

export default defineConfig({
    resolve: {
        alias: resolveAlias,
    },
    test: {
        ...commonTestOptions,
        coverage: {
            provider: 'v8',
            // 'json' produces coverage-final.json (istanbul format) which is required to
            // merge coverage across CI shards via `nyc report --temp-dir`. Without it,
            // sharded coverage runs only emit lcov.info per shard, which cannot be
            // accurately merged.
            reporter: ['text', 'html', 'lcov', 'cobertura', 'json'],
            reportsDirectory: './coverage',
            include: ['src/**/*.ts'],
            // src/agents is tested by the agents project in forge-test.
            exclude: ['src/**/*.d.ts', 'src/**/index.ts', 'src/agents/**']
        },
        projects: [
            {
                resolve: {
                    alias: resolveAlias,
                },
                test: {
                    ...commonTestOptions,
                    name: 'node',
                    environment: 'node',
                    include: ['test/**/*.test.ts', 'test/**/*.test.tsx'],
                    exclude: [...configDefaults.exclude, 'test/agents/**'],
                },
            },
            // The agent providers (src/agents) test against their real modules:
            // no test/setup.ts, whose module mocks stub the agent registry for
            // the rest of the server. CI runs this project in the forge-test
            // job on every OS and leaves it out of the coc-test shards.
            {
                test: {
                    name: 'agents',
                    globals: true,
                    environment: 'node',
                    include: ['test/agents/**/*.test.ts'],
                    silent: commonTestOptions.silent,
                    testTimeout: 30000,
                    hookTimeout: 30000,
                    pool: 'forks' as const,
                    minWorkers: 1,
                    maxWorkers: resolveMaxWorkers(),
                    dangerouslyIgnoreUnhandledErrors: true,
                },
            },
        ],
    }
});
