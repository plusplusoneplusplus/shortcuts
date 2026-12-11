/**
 * File matching, deterministic server selection, language-id resolution, and
 * project-root discovery for language-server definitions.
 */

import { describe, it, expect } from 'vitest';
import * as path from 'path';
import {
    bestMatchingPattern,
    fileExtension,
    matchesPattern,
    normalizeRelativePath,
} from '../../../src/server/language-servers/file-match';
import {
    definitionMatchesFile,
    resolveLanguageId,
    resolveServerRoot,
    selectDefinitionForFile,
    selectDefinitionsForFile,
    selectDefinitionsForWorkspace,
} from '../../../src/server/language-servers/selection';
import {
    CLANGD_PRESET,
    COC_SYMBOLS_PRESET,
    PYTHON_PRESET,
    RUST_PRESET,
    TYPESCRIPT_PRESET,
    TOOLCHAIN_PRESETS,
    mergeWithBuiltIns,
} from '../../../src/server/language-servers/presets';

const TOOLCHAIN_IDS = TOOLCHAIN_PRESETS.map((preset) => preset.id);
import type { LanguageServerDefinition } from '../../../src/server/language-servers/types';

function definition(overrides: Partial<LanguageServerDefinition>): LanguageServerDefinition {
    return {
        id: 'test',
        displayName: 'Test',
        languageIds: ['plaintext'],
        filePatterns: ['**/*.txt'],
        command: 'test-language-server',
        args: [],
        rootMarkers: [],
        ...overrides,
    };
}

describe('normalizeRelativePath', () => {
    it.each([
        ['src\\app\\main.ts', 'src/app/main.ts'],
        ['./src/main.ts', 'src/main.ts'],
        ['/src/main.ts', 'src/main.ts'],
        ['src//app///main.ts', 'src/app/main.ts'],
        ['main.ts', 'main.ts'],
    ])('normalizes %s', (input, expected) => {
        expect(normalizeRelativePath(input)).toBe(expected);
    });

    it('preserves Windows spelling until the owning filesystem confirms identity', () => {
        expect(normalizeRelativePath('SRC.\\SHARED.TXT. ', 'win32')).toBe('SRC./SHARED.TXT. ');
    });

    it('preserves Windows traversal segments for containment checks', () => {
        expect(normalizeRelativePath('src/nested/../../secrets', 'win32')).toBe('src/nested/../../secrets');
    });

    it('preserves case and trailing characters on POSIX', () => {
        expect(normalizeRelativePath('SRC./SHARED.TXT. ', 'linux')).toBe('SRC./SHARED.TXT. ');
    });
});

describe('fileExtension', () => {
    it.each([
        ['src/main.TS', '.ts'],
        ['src\\main.tsx', '.tsx'],
        ['src/.gitignore', ''],
        ['src/Makefile', ''],
        ['a/b.test.ts', '.ts'],
    ])('reads the extension of %s', (input, expected) => {
        expect(fileExtension(input)).toBe(expected);
    });
});

describe('matchesPattern', () => {
    it('matches a nested path with a double star', () => {
        expect(matchesPattern('**/*.ts', 'src/deep/main.ts')).toBe(true);
    });

    it('matches a root-level file with a double star', () => {
        expect(matchesPattern('**/*.ts', 'main.ts')).toBe(true);
    });

    it('does not let a single star cross a directory boundary', () => {
        expect(matchesPattern('*.ts', 'src/main.ts')).toBe(false);
        expect(matchesPattern('*.ts', 'main.ts')).toBe(true);
    });

    it('supports brace alternation', () => {
        expect(matchesPattern('**/*.{ts,tsx}', 'src/App.tsx')).toBe(true);
        expect(matchesPattern('**/*.{ts,tsx}', 'src/App.css')).toBe(false);
    });

    it('treats dots as literal characters', () => {
        expect(matchesPattern('**/*.ts', 'srcXts')).toBe(false);
    });

    it('matches Windows-style paths', () => {
        expect(matchesPattern('**/*.ts', 'src\\deep\\main.ts')).toBe(true);
    });

    it('matches a directory-scoped pattern', () => {
        expect(matchesPattern('packages/**/*.ts', 'packages/coc/src/main.ts')).toBe(true);
        expect(matchesPattern('packages/**/*.ts', 'other/src/main.ts')).toBe(false);
    });
});

describe('bestMatchingPattern', () => {
    it('prefers the more specific pattern', () => {
        expect(bestMatchingPattern(['**/*.ts', '**/*.test.ts'], 'src/a.test.ts')).toBe('**/*.test.ts');
    });

    it('returns undefined when nothing matches', () => {
        expect(bestMatchingPattern(['**/*.ts'], 'src/a.css')).toBeUndefined();
    });
});

describe('selectDefinitionForFile', () => {
    it('returns the single matching definition', () => {
        const ts = definition({ id: 'ts', filePatterns: ['**/*.ts'] });
        expect(selectDefinitionForFile([ts], 'src/main.ts')?.id).toBe('ts');
    });

    describe('selectDefinitionsForFile', () => {
        it('returns every matching definition in preference order', () => {
            const low = definition({ id: 'low', filePatterns: ['**/*.ts'], priority: 1 });
            const narrow = definition({ id: 'narrow', filePatterns: ['**/*.spec.ts'], priority: 5 });
            const high = definition({ id: 'high', filePatterns: ['**/*.ts'], priority: 5 });
            const disabled = definition({ id: 'disabled', filePatterns: ['**/*.ts'], priority: 10 });

            expect(selectDefinitionsForFile([low, narrow, disabled, high], 'src/a.spec.ts').map(({ id }) => id))
                .toEqual(['disabled', 'narrow', 'high', 'low']);
        });
    });

    describe('selectDefinitionsForWorkspace', () => {
        it('takes every definition, in priority then id order', () => {
            const low = definition({ id: 'low', filePatterns: ['**/*.ts'], priority: 1 });
            const high = definition({ id: 'high', filePatterns: ['**/*.rs'], priority: 5 });
            const alsoHigh = definition({ id: 'a-high', filePatterns: ['**/*.py'], priority: 5 });
            const disabled = definition({ id: 'off', filePatterns: ['**/*.ts'], priority: 10 });

            expect(selectDefinitionsForWorkspace([low, high, disabled, alsoHigh]).map(({ id }) => id))
                .toEqual(['off', 'a-high', 'high', 'low']);
        });

        it('ignores file patterns entirely — a workspace query names no file', () => {
            const rust = definition({ id: 'rust', filePatterns: ['**/*.rs'] });
            expect(selectDefinitionsForWorkspace([rust]).map(({ id }) => id)).toEqual(['rust']);
            expect(selectDefinitionsForWorkspace([])).toEqual([]);
        });
    });

    it('returns undefined when no definition claims the file', () => {
        const ts = definition({ id: 'ts', filePatterns: ['**/*.ts'] });
        expect(selectDefinitionForFile([ts], 'README.md')).toBeUndefined();
    });

    it('selects by preference without enable flags', () => {
        const disabled = definition({ id: 'ts', filePatterns: ['**/*.ts'] });
        const enabled = definition({ id: 'other', filePatterns: ['**/*.ts'] });
        expect(selectDefinitionForFile([disabled, enabled], 'src/main.ts')?.id).toBe('other');
    });

    it('prefers the higher priority on overlapping patterns', () => {
        const low = definition({ id: 'low', filePatterns: ['**/*.ts'], priority: 1 });
        const high = definition({ id: 'high', filePatterns: ['**/*.ts'], priority: 5 });
        expect(selectDefinitionForFile([low, high], 'src/main.ts')?.id).toBe('high');
        expect(selectDefinitionForFile([high, low], 'src/main.ts')?.id).toBe('high');
    });

    it('prefers the more specific pattern at equal priority', () => {
        const broad = definition({ id: 'broad', filePatterns: ['**/*.ts'] });
        const narrow = definition({ id: 'narrow', filePatterns: ['**/*.spec.ts'] });
        expect(selectDefinitionForFile([broad, narrow], 'src/a.spec.ts')?.id).toBe('narrow');
    });

    it('breaks a full tie by id so selection does not depend on input order', () => {
        const a = definition({ id: 'aaa', filePatterns: ['**/*.ts'] });
        const b = definition({ id: 'bbb', filePatterns: ['**/*.ts'] });
        expect(selectDefinitionForFile([a, b], 'src/main.ts')?.id).toBe('aaa');
        expect(selectDefinitionForFile([b, a], 'src/main.ts')?.id).toBe('aaa');
    });
});

describe('resolveLanguageId', () => {
    it.each([
        ['src/main.ts', 'typescript'],
        ['src/App.tsx', 'typescriptreact'],
        ['src/main.js', 'javascript'],
        ['src/App.jsx', 'javascriptreact'],
        ['src/main.mts', 'typescript'],
        ['src\\App.tsx', 'typescriptreact'],
    ])('maps %s through the TypeScript preset', (file, expected) => {
        expect(resolveLanguageId(TYPESCRIPT_PRESET, file)).toBe(expected);
    });

    it('falls back to the first declared language id', () => {
        const def = definition({ languageIds: ['plaintext'], extensionLanguageIds: { '.txt': 'plaintext' } });
        expect(resolveLanguageId(def, 'notes.log')).toBe('plaintext');
    });
});

describe('definitionMatchesFile', () => {
    it('matches the file pattern', () => {
        const def = definition({ filePatterns: ['**/*.ts'] });
        expect(definitionMatchesFile(def, 'src/main.ts')).toBe(true);
    });
});

describe('resolveServerRoot', () => {
    const workspaceRoot = path.resolve(path.sep === '\\' ? 'C:\\ws' : '/ws');
    const def = definition({ rootMarkers: ['tsconfig.json', 'package.json'] });

    it('returns the nearest ancestor holding a marker', () => {
        const marker = path.join(workspaceRoot, 'packages', 'app', 'tsconfig.json');
        const root = resolveServerRoot(def, workspaceRoot, path.join('packages', 'app', 'src', 'main.ts'), c => c === marker);
        expect(root).toBe(path.join(workspaceRoot, 'packages', 'app'));
    });

    it('prefers the nearest marker over one higher up', () => {
        const near = path.join(workspaceRoot, 'packages', 'app', 'package.json');
        const far = path.join(workspaceRoot, 'package.json');
        const root = resolveServerRoot(def, workspaceRoot, path.join('packages', 'app', 'src', 'main.ts'), c => c === near || c === far);
        expect(root).toBe(path.join(workspaceRoot, 'packages', 'app'));
    });

    it('falls back to the workspace root when no marker exists', () => {
        expect(resolveServerRoot(def, workspaceRoot, path.join('src', 'main.ts'), () => false)).toBe(workspaceRoot);
    });

    it('never walks above the workspace root', () => {
        const root = resolveServerRoot(def, workspaceRoot, path.join('src', 'main.ts'), () => true);
        expect(root.startsWith(workspaceRoot)).toBe(true);
    });
});

describe('mergeWithBuiltIns', () => {
    it('exposes the built-in presets when nothing is configured', () => {
        expect(mergeWithBuiltIns([]).map(d => d.id)).toEqual([
            'typescript',
            'rust',
            'python',
            'clangd',
            'coc-symbols',
            ...TOOLCHAIN_IDS,
        ]);
    });

    it('ships toolchain presets without enable fields', () => {
        expect(TYPESCRIPT_PRESET).not.toHaveProperty('enabled');
        expect(RUST_PRESET).not.toHaveProperty('enabled');
        expect(PYTHON_PRESET).not.toHaveProperty('enabled');
        expect(CLANGD_PRESET).not.toHaveProperty('enabled');
    });

    it('ships the bundled symbol index without an enable field', () => {
        expect(COC_SYMBOLS_PRESET).not.toHaveProperty('enabled');
    });

    it('defines Rust defaults for fast diagnostics and macro expansion', () => {
        expect(RUST_PRESET).toMatchObject({
            languageIds: ['rust'],
            filePatterns: ['**/*.rs'],
            command: 'rust-analyzer',
            args: [],
            rootMarkers: ['Cargo.toml'],
            extensionLanguageIds: { '.rs': 'rust' },
            initializationOptions: {
                checkOnSave: false,
                cargo: { buildScripts: { enable: true } },
                procMacro: { enable: true },
            },
            builtIn: true,
        });
    });

    it('lets a workspace definition override the preset without losing built-in status', () => {
        const merged = mergeWithBuiltIns([definition({ id: 'typescript', command: 'my-tsserver' })]);
        const ts = merged.find(d => d.id === 'typescript');
        expect(ts).not.toHaveProperty('enabled');
        expect(ts?.command).toBe('my-tsserver');
        expect(ts?.builtIn).toBe(true);
    });

    it('appends custom definitions after the built-ins', () => {
        const merged = mergeWithBuiltIns([definition({ id: 'custom' })]);
        expect(merged.map(d => d.id)).toEqual([
            'typescript',
            'rust',
            'python',
            'clangd',
            'coc-symbols',
            ...TOOLCHAIN_IDS,
            'custom',
        ]);
        expect(merged.find(d => d.id === 'custom')?.builtIn).toBeUndefined();
    });

    it('routes a TypeScript file to the default preset', () => {
        const merged = mergeWithBuiltIns([{ ...TYPESCRIPT_PRESET }]);
        expect(selectDefinitionForFile(merged, 'src/App.tsx')?.id).toBe('typescript');
    });

    it('routes only Rust source files to the default Rust preset', () => {
        const merged = mergeWithBuiltIns([{ ...RUST_PRESET }]);
        expect(selectDefinitionForFile(merged, 'crates/app/src/main.rs')?.id).toBe('rust');
        expect(selectDefinitionForFile(merged, 'Cargo.toml')).toBeUndefined();
        expect(resolveLanguageId(RUST_PRESET, 'src/lib.rs')).toBe('rust');
    });

    it('defines and routes Python source and stub files but not notebooks', () => {
        expect(PYTHON_PRESET).toMatchObject({
            displayName: 'Python',
            languageIds: ['python'],
            command: 'pyright-langserver',
            args: ['--stdio'],
            rootMarkers: ['pyrightconfig.json', 'pyproject.toml', 'setup.cfg', 'setup.py', 'requirements.txt'],
            extensionLanguageIds: { '.py': 'python', '.pyi': 'python', '.pyw': 'python' },
            priority: 100,
            settings: {
                python: {
                    analysis: {
                        typeCheckingMode: 'basic',
                        diagnosticMode: 'openFilesOnly',
                    },
                },
            },
            builtIn: true,
        });
        const merged = mergeWithBuiltIns([{ ...PYTHON_PRESET }]);
        for (const file of ['src/main.py', 'src/types.pyi', 'src/window.pyw']) {
            expect(selectDefinitionForFile(merged, file)?.id).toBe('python');
            expect(resolveLanguageId(PYTHON_PRESET, file)).toBe('python');
        }
        expect(selectDefinitionForFile(merged, 'notebook.ipynb')).toBeUndefined();
    });

    it('defines and routes the clangd C-family preset without broad root markers', () => {
        expect(CLANGD_PRESET).toMatchObject({
            id: 'clangd',
            displayName: 'C / C++ (clangd)',
            languageIds: ['c', 'cpp', 'objective-c', 'objective-cpp', 'cuda'],
            command: 'clangd',
            args: ['--background-index=false'],
            rootMarkers: ['compile_commands.json', '.clangd', 'compile_flags.txt'],
            priority: 100,
            sessionScope: 'workspace',
            maxSessions: 4,
            requestTimeoutMs: 120_000,
            idleTimeoutMs: 30 * 60_000,
            builtIn: true,
        });
        expect(CLANGD_PRESET.rootMarkers).not.toContain('.git');
        expect(CLANGD_PRESET.rootMarkers).not.toContain('CMakeLists.txt');
        expect(CLANGD_PRESET.args).not.toContain('--offset-encoding=utf-8');

        const merged = mergeWithBuiltIns([{ ...CLANGD_PRESET }]);
        for (const [file, languageId] of [
            ['src/main.c', 'c'],
            ['src/main.cpp', 'cpp'],
            ['include/widget.h', 'cpp'],
            ['src/kernel.cu', 'cuda'],
            ['src/view.m', 'objective-c'],
            ['src/view.mm', 'objective-cpp'],
        ] as const) {
            expect(selectDefinitionForFile(merged, file)?.id).toBe('clangd');
            expect(resolveLanguageId(CLANGD_PRESET, file)).toBe(languageId);
        }
    });

    it('claims clangd\'s C-family files for the symbol index at a lower priority', () => {
        expect(COC_SYMBOLS_PRESET).toMatchObject({
            id: 'coc-symbols',
            displayName: 'C / C++ (symbol index)',
            command: 'coc-symbols-lsp',
            args: [],
            rootMarkers: [],
            priority: 50,
            sessionScope: 'workspace',
            maxSessions: 2,
            builtIn: true,
        });
        expect(COC_SYMBOLS_PRESET.filePatterns).toEqual(CLANGD_PRESET.filePatterns);
        expect(COC_SYMBOLS_PRESET.languageIds).toEqual(CLANGD_PRESET.languageIds);
        expect(COC_SYMBOLS_PRESET.priority ?? 0).toBeLessThan(CLANGD_PRESET.priority ?? 0);
    });

    it('prefers clangd over the symbol index by default', () => {
        const both = mergeWithBuiltIns([{ ...CLANGD_PRESET }]);
        expect(selectDefinitionForFile(both, 'src/main.cpp')?.id).toBe('clangd');

        const indexOnly = mergeWithBuiltIns([]);
        expect(selectDefinitionForFile(indexOnly, 'src/main.cpp')?.id).toBe('clangd');
        expect(selectDefinitionForFile(indexOnly, 'src/main.ts')?.id).toBe('typescript');
    });
});
