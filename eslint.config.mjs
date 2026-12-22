import tsParser from '@typescript-eslint/parser';
import tsPlugin from '@typescript-eslint/eslint-plugin';

// Files that were converted to non-blocking request-path handling. Synchronous
// I/O regressions in them are blocked by the rules below.
const NON_BLOCKING_REQUEST_IO_FILES = [
    'packages/coc/src/server/repos/tree-service.ts',
    'packages/coc/src/server/core/api-handler.ts',
    'packages/coc/src/server/workspaces/server-fs.ts',
    'packages/coc/src/server/git/github-remote.ts',
];

// Dashboard code whose text has moved to src/i18n/locales. New text there goes in the language files too.
const TRANSLATED_DASHBOARD_FILES = [
    'packages/coc-dashboard/src/react/admin/**/*.{ts,tsx}',
    'packages/coc-dashboard/src/react/features/chat/**/*.{ts,tsx}',
    'packages/coc-dashboard/src/react/features/git/**/*.{ts,tsx}',
    'packages/coc-dashboard/src/react/features/projects-shell/**/*.{ts,tsx}',
    'packages/coc-dashboard/src/react/features/pull-requests/**/*.{ts,tsx}',
    'packages/coc-dashboard/src/react/features/repo-detail/**/*.{ts,tsx}',
    'packages/coc-dashboard/src/react/features/repo-settings/**/*.{ts,tsx}',
    'packages/coc-dashboard/src/react/repos/**/*.{ts,tsx}',
];
const UI_TEXT_MESSAGE = "Text people read belongs in src/i18n/locales/<language>/<area>.json. Use tr('area.key') or <Tr>.";

export default [
    {
        ignores: ['**/out/**', '**/dist/**', '**/*.d.ts'],
    },
    {
        files: ['**/*.ts', '**/*.tsx', '**/*.mts', '**/*.cts'],
        languageOptions: {
            parser: tsParser,
            ecmaVersion: 2022,
            sourceType: 'module',
        },
        plugins: {
            '@typescript-eslint': tsPlugin,
        },
        rules: {
            '@typescript-eslint/naming-convention': 'warn',
            curly: 'warn',
            eqeqeq: 'warn',
            'no-throw-literal': 'warn',
            semi: 'off',
        },
    },
    {
        files: NON_BLOCKING_REQUEST_IO_FILES,
        rules: {
            'no-restricted-syntax': [
                'error',
                {
                    selector: 'CallExpression[callee.property.name=/Sync$/]',
                    message:
                        'Synchronous I/O is banned in this converted RPC request-path file (non-blocking-request-io guard). Use fs.promises.* or execAsync/execFileAsync from packages/coc-core/src/platform/exec-utils.ts.',
                },
                {
                    selector: 'CallExpression[callee.name=/^(exec|execFile|spawn|fork)Sync$/]',
                    message:
                        'Synchronous child_process is banned in this converted RPC request-path file (non-blocking-request-io guard). Use execAsync/execFileAsync from packages/coc-core/src/platform/exec-utils.ts.',
                },
                {
                    selector:
                        'CallExpression[callee.name=/^(readFile|writeFile|appendFile|exists|stat|lstat|readdir|mkdir|rm|rmdir|unlink|readlink|realpath|copyFile|access|open|truncate|chmod|chown|rename|symlink|link)Sync$/]',
                    message:
                        'Synchronous fs is banned in this converted RPC request-path file (non-blocking-request-io guard). Use fs.promises.* instead.',
                },
            ],
        },
    },
    {
        files: TRANSLATED_DASHBOARD_FILES,
        rules: {
            'no-restricted-syntax': [
                'error',
                { selector: 'JSXText[value=/[A-Za-z]{2}/]', message: UI_TEXT_MESSAGE },
                {
                    selector: 'JSXAttribute[name.name=/^(title|placeholder|aria-label|alt|label|hint|description|name)$/] > Literal[value=/[A-Z][a-z]/]',
                    message: UI_TEXT_MESSAGE,
                },
            ],
        },
    },
];
