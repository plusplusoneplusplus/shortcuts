import { languageServerPreset, type LanguageServerDefinition } from '@plusplusoneplusplus/coc-native';
import { describe, expect, it } from 'vitest';
import { prepareDefinitionForRoot } from '../../../src/server/language-servers/adapters';

function preset(overrides: Partial<LanguageServerDefinition> = {}): LanguageServerDefinition {
    return { ...languageServerPreset('python'), ...overrides };
}

describe('prepareDefinitionForRoot', () => {
    it('claims the built-in preset and exposes only safe runtime labels', () => {
        const bundled = '/private/host/node_modules/pyright/langserver.index.js';
        const prepared = prepareDefinitionForRoot(preset(), '/repos/app', {
            exists: () => false,
            nodePath: '/private/host/node',
            resolveBundled: () => bundled,
            resolveOnPath: () => undefined,
        });

        expect(prepared.definition.command).toBe('/private/host/node');
        expect(prepared.runtimeLabel).toBe('Server: packaged with CoC');
        expect(prepared.commandLabel).toBe('pyright-langserver');
        expect(JSON.stringify({
            runtimeLabel: prepared.runtimeLabel,
            commandLabel: prepared.commandLabel,
        })).not.toContain('/private/host');
    });
});
