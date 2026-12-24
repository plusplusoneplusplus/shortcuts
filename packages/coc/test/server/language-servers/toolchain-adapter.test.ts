/**
 * Discovery for presets CoC does not bundle: PATH first, then the toolchain's
 * own install folders, then "not installed" with an install hint.
 */

import { languageServerPreset } from '@plusplusoneplusplus/coc-native';
import { describe, it, expect } from 'vitest';
import { prepareDefinitionForRoot } from './prepared-definition';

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
