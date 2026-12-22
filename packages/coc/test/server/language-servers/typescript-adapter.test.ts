import { languageServerPreset, type LanguageServerDefinition } from '@plusplusoneplusplus/coc-native';
import { afterEach, describe, expect, it } from 'vitest';
import * as nodeFs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { prepareDefinitionForRoot } from '../../../src/server/language-servers/adapters';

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

describe('prepareDefinitionForRoot priming', () => {
    const roots: string[] = [];

    afterEach(() => {
        for (const dir of roots.splice(0)) {
            nodeFs.rmSync(dir, { recursive: true, force: true });
        }
    });

    function projectRoot(files: Record<string, string>): string {
        const dir = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'coc-lsp-prepare-prime-'));
        roots.push(dir);
        for (const [relative, contents] of Object.entries(files)) {
            const target = path.join(dir, relative);
            nodeFs.mkdirSync(path.dirname(target), { recursive: true });
            nodeFs.writeFileSync(target, contents, 'utf-8');
        }
        return dir;
    }

    it('gives the TypeScript preset a priming document from its own project root', () => {
        // tsserver answers `workspace/symbol` only from the project holding an
        // open file, so a session with nothing open needs one of its own.
        const root = projectRoot({ 'Component.tsx': 'export const Component = () => null;\n' });
        const prepared = prepareDefinitionForRoot(preset(), root, { resolveBundled: () => undefined });

        expect(prepared.primeDocument?.()).toEqual({
            uri: pathToFileURL(path.join(root, 'Component.tsx')).href,
            languageId: 'typescriptreact',
            text: 'export const Component = () => null;\n',
        });
    });
});
