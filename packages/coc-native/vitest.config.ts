import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
    resolve: {
        alias: {
            'browser-helpers': fileURLToPath(new URL('../coc-shared/src/coc', import.meta.url)),
            ...Object.fromEntries(['chat-reference','canvas-reference','remote-proxy','ralph','chat-style-prompts','thread-result-report','sentinel-job-review-instructions','contracts/common'].map(name => [
                `browser-reference/${name}`, fileURLToPath(new URL(`../coc-shared/src/coc/${name}.ts`, import.meta.url)),
            ])),
            ...Object.fromEntries(['agent-checklist','ask-user-textarea','chat-folder-validation','task-kinds','restart-resume','residual-tasks','tool-activity-status','sandbox-closed','prompt-delivery'].map(name => [
                `browser-runtime/${name}`, fileURLToPath(new URL(`../coc-shared/src/coc/${name}.ts`, import.meta.url)),
            ])),
            '@plusplusoneplusplus/coc-shared/path-utils':
                fileURLToPath(new URL('../coc-shared/src/path-utils.ts', import.meta.url)),
            '@plusplusoneplusplus/coc-core/errors/error-codes':
                fileURLToPath(new URL('../coc-core/src/errors/generated-codes.ts', import.meta.url)),
            'browser-editor-anchor': fileURLToPath(new URL('../coc-shared/src/editor/anchor.ts', import.meta.url)),
            'browser-editor-parsing': fileURLToPath(new URL('../coc-shared/src/editor/parsing/markdown-parser.ts', import.meta.url)),
            'browser-text-matching': fileURLToPath(new URL('../coc-shared/src/utils/text-matching.ts', import.meta.url)),
            ...Object.fromEntries(['origin-id', 'repo-identity', 'normalize-url', 'pull-request-detection'].map(name => [
                `@plusplusoneplusplus/coc-shared/git/${name}`,
                fileURLToPath(new URL(`../coc-shared/src/git/${name}.ts`, import.meta.url)),
            ])),
            '@plusplusoneplusplus/coc-shared/models/model-reasoning':
                fileURLToPath(new URL('../coc-shared/src/models/model-reasoning.ts', import.meta.url)),
            ...Object.fromEntries(['chat/visible-prompt-text', 'sse', 'history-paging'].map(name => [
                `@plusplusoneplusplus/coc-shared/${name}`,
                fileURLToPath(new URL(`../coc-shared/src/${name}.ts`, import.meta.url)),
            ])),
            '@plusplusoneplusplus/coc-shared/coc': fileURLToPath(
                new URL('../coc-shared/src/coc/pull-request-url.ts', import.meta.url),
            ),
            'browser-pull-request-sort': fileURLToPath(
                new URL('../coc-shared/src/coc/pull-request-sort.ts', import.meta.url),
            ),
        },
    },
    test: {
        globals: true,
        environment: 'node',
        include: ['test/**/*.test.ts'],
        testTimeout: 60000,
        hookTimeout: 60000,
    },
});
