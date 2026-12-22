/**
 * Runtime preparation for the bundled symbol index server: which executable
 * runs, which index it opens, and what stays out of a browser payload.
 */

import { languageServerPreset, type LanguageServerDefinition } from '@plusplusoneplusplus/coc-native';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { resolveLanguageServerDefinitionRoot } from '@plusplusoneplusplus/coc-native';
import { prepareDefinitionForRoot } from './prepared-definition';
import {
    symbolIndexDatabasePath,
} from '@plusplusoneplusplus/coc-native';

const BINARY = path.join('/opt', 'coc', 'coc-symbols-lsp.linux-x64-gnu');
const DATA_DIR = path.join('/var', 'coc-data');
const WORKSPACE_ID = 'repo-42';

function preset(overrides: Partial<LanguageServerDefinition> = {}): LanguageServerDefinition {
    return { ...languageServerPreset('coc-symbols'), ...overrides };
}

function deps(overrides: Record<string, unknown> = {}) {
    return {
        dataDir: DATA_DIR,
        workspaceId: WORKSPACE_ID,
        resolveSymbolsLspBinary: () => BINARY,
        ...overrides,
    };
}

describe('prepareDefinitionForRoot for the symbol index', () => {
    it('applies the bundled runtime and labels the command by name only', () => {
        const prepared = prepareDefinitionForRoot(preset(), '/work/repo', deps());

        expect(prepared.definition.command).toBe(BINARY);
        expect(prepared.definition.args).toEqual([
            '--database',
            symbolIndexDatabasePath(DATA_DIR, WORKSPACE_ID),
        ]);
        expect(prepared.commandLabel).toBe('coc-symbols-lsp');
        expect(prepared.runtimeLabel).toBe('Server: bundled with CoC');
    });
});

describe('resolveLanguageServerDefinitionRoot for the symbol index', () => {
    it('always resolves the workspace root, so one index serves the whole repo', () => {
        const workspaceRoot = path.resolve('/work/repo');
        const root = resolveLanguageServerDefinitionRoot(
            preset(),
            workspaceRoot,
            path.join('nested', 'deep', 'main.cpp'),
            { ...deps(), exists: () => true },
        );

        expect(root).toBe(workspaceRoot);
    });
});
