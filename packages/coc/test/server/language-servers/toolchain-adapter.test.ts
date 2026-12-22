/**
 * Presets CoC does not bundle carry an install hint when nothing is found.
 */

import { languageServerPreset } from '@plusplusoneplusplus/coc-native';
import { describe, it, expect } from 'vitest';
import { prepareDefinitionForRoot } from '../../../src/server/language-servers/adapters';

const nothingOnPath = () => undefined;

describe('prepareDefinitionForRoot', () => {
    it('applies the resolved executable and carries the install hint', () => {
        const prepared = prepareDefinitionForRoot(languageServerPreset('go'), '/repo', {
            platform: 'linux',
            env: {},
            homeDir: '/home/someone',
            resolveOnPath: nothingOnPath,
            isExecutable: () => false,
        });
        expect(prepared.definition.command).toBe('gopls');
        expect(prepared.commandLabel).toBe('gopls');
        expect(prepared.recoveryCommand).toBe('go install golang.org/x/tools/gopls@latest');
        expect(prepared.runtimeLabel).toBe('Server: not installed');
    });
});
