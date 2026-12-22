import { languageServerPreset, type LanguageServerDefinition } from '@plusplusoneplusplus/coc-native';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { prepareDefinitionForRoot } from '../../../src/server/language-servers/adapters';

const rootPath = path.resolve(path.sep, 'repos', 'rust-app');
const rustupAnalyzer = path.resolve(
    path.sep,
    'home',
    'user',
    '.rustup',
    'toolchains',
    'stable-x86_64-unknown-linux-gnu',
    'bin',
    'rust-analyzer',
);

function preset(overrides: Partial<LanguageServerDefinition> = {}): LanguageServerDefinition {
    return { ...languageServerPreset('rust'), ...overrides };
}

describe('prepareDefinitionForRoot with Rust', () => {
    it('prepares the built-in Rust preset without exposing the resolved host path', () => {
        const prepared = prepareDefinitionForRoot(preset(), rootPath, {
            runRustupWhich: () => rustupAnalyzer,
            resolveOnPath: () => undefined,
        });

        expect(prepared.definition.command).toBe(rustupAnalyzer);
        expect(prepared.runtimeLabel).toBe('Server: rustup (stable)');
        expect(prepared.commandLabel).toBe('rust-analyzer');
        expect(prepared.notes).toEqual([]);
        expect(JSON.stringify({
            runtimeLabel: prepared.runtimeLabel,
            commandLabel: prepared.commandLabel,
            notes: prepared.notes,
        })).not.toContain(rustupAnalyzer);
    });
});
