import { languageServerPreset, type LanguageServerDefinition } from '@plusplusoneplusplus/coc-native';
import { describe, expect, it } from 'vitest';
import * as path from 'path';
import { prepareDefinitionForRoot } from './prepared-definition';

const NODE = path.join(path.sep, 'usr', 'bin', 'node');

/** Absolute path in the shape of the current platform. */
function abs(...segments: string[]): string {
    return path.resolve(path.sep, ...segments);
}

/** Fake filesystem: an existence check over a fixed set of files. */
function fakeFs(files: Record<string, unknown>) {
    const present = new Set(Object.keys(files));
    return {
        exists: (candidate: string) => present.has(candidate),
        readJson: (file: string) => files[file],
        nodePath: NODE,
    };
}

function preset(overrides: Partial<LanguageServerDefinition> = {}): LanguageServerDefinition {
    return { ...languageServerPreset('typescript'), ...overrides };
}

const workspaceRoot = abs('repos', 'app');
const workspaceCli = path.join(workspaceRoot, 'node_modules', 'typescript-language-server', 'lib', 'cli.mjs');
const workspaceTsManifest = path.join(workspaceRoot, 'node_modules', 'typescript', 'package.json');
const workspaceTsserver = path.join(workspaceRoot, 'node_modules', 'typescript', 'lib', 'tsserver.js');

describe('prepareDefinitionForRoot', () => {
    const fs = fakeFs({
        [workspaceCli]: undefined,
        [workspaceTsManifest]: { version: '5.9.2' },
        [workspaceTsserver]: undefined,
    });
    const deps = { ...fs, resolveBundled: () => undefined };

    it('resolves the TypeScript preset and reports the runtime without host paths', () => {
        const prepared = prepareDefinitionForRoot(preset(), workspaceRoot, deps);

        expect(prepared.definition.command).toBe(NODE);
        expect(prepared.runtimeLabel).toBe('Server: workspace · TypeScript 5.9.2: workspace');
        expect(prepared.commandLabel).toBe('typescript-language-server');
        expect(prepared.notes).toEqual([]);
    });

    it('leaves a preset the user repointed at another executable untouched', () => {
        const repointed = preset({ command: '/opt/tools/tsls', args: ['--stdio'] });
        const prepared = prepareDefinitionForRoot(repointed, workspaceRoot, deps);

        expect(prepared.definition).toBe(repointed);
        expect(prepared.runtimeLabel).toBeUndefined();
    });

    it('claims nothing for a custom definition that borrows the preset command', () => {
        const custom: LanguageServerDefinition = {
            ...preset(),
            id: 'my-typescript',
            builtIn: false,
        };
        const prepared = prepareDefinitionForRoot(custom, workspaceRoot, deps);

        expect(prepared.definition).toBe(custom);
        expect(prepared.runtimeLabel).toBeUndefined();
    });
});
