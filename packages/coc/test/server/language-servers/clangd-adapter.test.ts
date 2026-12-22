import { languageServerPreset, type LanguageServerDefinition } from '@plusplusoneplusplus/coc-native';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { prepareDefinitionForRoot } from '../../../src/server/language-servers/adapters';

function preset(overrides: Partial<LanguageServerDefinition> = {}): LanguageServerDefinition {
    return { ...languageServerPreset('clangd'), ...overrides };
}

describe('clangd adapter wiring', () => {
    it('prepares clangd while keeping host paths out of browser-safe labels', () => {
        const executable = path.resolve(path.sep, 'tools', 'clangd');
        const prepared = prepareDefinitionForRoot(preset(), path.resolve(path.sep, 'repo'), {
            resolveOnPath: () => executable,
        });

        expect(prepared.definition.command).toBe(executable);
        expect(prepared.runtimeLabel).toBe('Server: system PATH');
        expect(prepared.commandLabel).toBe('clangd');
        expect(JSON.stringify({
            runtimeLabel: prepared.runtimeLabel,
            commandLabel: prepared.commandLabel,
        })).not.toContain(executable);
    });

    it('prepares platform install guidance without exposing attempted host paths', () => {
        const prepared = prepareDefinitionForRoot(preset(), 'C:\\private\\repo', {
            platform: 'win32',
            env: { ProgramFiles: 'C:\\private\\Program Files' },
            resolveOnPath: () => undefined,
            isExecutable: () => false,
        });

        expect(prepared).toMatchObject({
            runtimeLabel: 'Server: unavailable',
            commandLabel: 'clangd',
            notes: ['Install with: winget install LLVM.LLVM'],
            recoveryCommand: 'winget install LLVM.LLVM',
        });
        expect(JSON.stringify(prepared.notes)).not.toContain('C:\\private');
    });

    it('preserves user-supplied fallback flags and compile database arguments', () => {
        const initializationOptions = {
            fallbackFlags: ['--driver-mode=cl', '/std:c++20', '/I<MSVC include>', '/DUNICODE'],
        };
        const prepared = prepareDefinitionForRoot(preset({
            args: ['--background-index=false', '--compile-commands-dir=/repo-data/build'],
            initializationOptions,
        }), path.resolve(path.sep, 'repo'), {
            resolveOnPath: () => path.resolve(path.sep, 'tools', 'clangd'),
        });

        expect(prepared.definition.args).toEqual([
            '--background-index=false',
            '--compile-commands-dir=/repo-data/build',
        ]);
        expect(prepared.definition.initializationOptions).toBe(initializationOptions);
    });
});
