/**
 * N-API boundary tests for language-server definitions.
 *
 * `rust/core/tests/language_servers.rs` pins the Rust core against the
 * TypeScript it replaced. This replays the same golden through the wrapper,
 * so the crossing (JSON text both ways, `undefined` options, indexes mapped
 * back to the caller's objects, the injected `exists` probe, the spread
 * environment) is checked as callers see it.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    DETECTION_EXCLUDED_DIRECTORIES,
    DETECTION_MAX_DEPTH,
    DETECTION_MAX_ENTRIES,
    MAX_SEARCH_PATHS,
    MAX_SEARCH_PATH_LENGTH,
    bestMatchingPattern,
    buildLanguageServerEnv,
    builtInLanguageServerDefinitions,
    definitionMatchesFile,
    detectWorkspaceLanguages,
    fileExtension,
    languageServerPreset,
    loadNativeLanguageServers,
    matchesPattern,
    mergeWithBuiltIns,
    normalizeRelativePath,
    patternSpecificity,
    resolveLanguageId,
    resolveServerRoot,
    selectDefinitionForFile,
    selectDefinitionsForFile,
    selectDefinitionsForWorkspace,
    toolchainLanguageServerPresets,
    validateLanguageServerDefinition,
    validateLanguageServerDefinitions,
    validateSearchPaths,
    type LanguageServerDefinition,
} from '../src/language-servers';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'language_servers', 'golden.json'), 'utf8'),
);

const parse = (text: string | null): unknown => (text === null ? undefined : JSON.parse(text));

describe('language servers capability', () => {
    it('loads', () => {
        expect(typeof loadNativeLanguageServers().matchesLanguageServerPattern).toBe('function');
    });
});

describe('file matching', () => {
    it('normalizes paths and reads extensions', () => {
        for (const row of golden.normalize) expect(normalizeRelativePath(row.input), row.input).toBe(row.out);
        for (const row of golden.extension) expect(fileExtension(row.input), row.input).toBe(row.out);
    });

    it('matches patterns', () => {
        for (const row of golden.match) {
            expect(matchesPattern(row.pattern, row.path), `${row.pattern} ${row.path}`).toBe(row.out);
        }
        for (const row of golden.specificity) expect(patternSpecificity(row.pattern)).toBe(row.out);
        for (const row of golden.best) {
            expect(bestMatchingPattern(row.patterns, row.path)).toBe(row.out ?? undefined);
            expect(definitionMatchesFile({ filePatterns: row.patterns }, row.path)).toBe(row.out !== null);
        }
    });
});

describe('selection', () => {
    it('returns the caller\'s own objects in preference order', () => {
        for (const row of golden.selectFile) {
            const definitions = row.candidates.map((candidate: any) => ({ ...candidate }));
            const selected = selectDefinitionsForFile(definitions, row.path);
            expect(selected.map((d) => definitions.indexOf(d))).toEqual(row.out);
            expect(selectDefinitionForFile(definitions, row.path)).toBe(selected[0]);
        }
        for (const row of golden.selectWorkspace) {
            const definitions = row.candidates.map((candidate: any) => ({ ...candidate }));
            expect(selectDefinitionsForWorkspace(definitions).map((d) => definitions.indexOf(d))).toEqual(row.out);
        }
    });

    it('resolves language ids', () => {
        for (const row of golden.languageId) {
            const out = resolveLanguageId({ languageIds: row.languageIds, extensionLanguageIds: row.extensionLanguageIds }, row.path);
            expect(out).toBe(row.out ?? undefined);
        }
    });

    it.skipIf(process.platform === 'win32')('walks to the nearest server root through an injected probe', () => {
        // A relative workspace root resolves against the cwd the golden was
        // recorded in; the Rust replay covers it with that cwd.
        for (const row of golden.serverRoot.filter((r: any) => path.isAbsolute(r.root))) {
            const probes: string[] = [];
            const out = resolveServerRoot({ rootMarkers: row.markers }, row.root, row.rel, (candidate) => {
                probes.push(candidate);
                return row.existing.includes(candidate);
            });
            expect(out).toBe(row.out);
            expect(probes).toEqual(row.probes);
        }
    });

    it('checks root markers on disk without a probe', () => {
        const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-lsp-root-')));
        try {
            fs.mkdirSync(path.join(root, 'packages', 'app', 'src'), { recursive: true });
            fs.writeFileSync(path.join(root, 'packages', 'app', 'package.json'), '{}');
            const definition = { rootMarkers: ['tsconfig.json', 'package.json'] };
            expect(resolveServerRoot(definition, root, 'packages/app/src/main.ts')).toBe(path.join(root, 'packages', 'app'));
            expect(resolveServerRoot(definition, root, 'other/main.ts')).toBe(root);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('presets', () => {
    it('ships the same built-ins', () => {
        expect(JSON.stringify(builtInLanguageServerDefinitions())).toBe(golden.builtIns);
        expect(toolchainLanguageServerPresets().map((preset) => preset.id)).toEqual(golden.toolchainIds);
        expect(languageServerPreset('rust').command).toBe('rust-analyzer');
        expect(() => languageServerPreset('nope')).toThrow('Unknown language-server preset "nope"');
    });

    it('layers workspace definitions over them', () => {
        for (const row of golden.merge) {
            expect(JSON.stringify(mergeWithBuiltIns(JSON.parse(row.configured)))).toBe(row.out);
        }
    });
});

describe('validation', () => {
    it('validates definitions like the schema did', () => {
        for (const row of golden.validate) {
            expect(JSON.stringify(validateLanguageServerDefinition(parse(row.input))), row.input).toBe(row.out);
        }
        for (const row of golden.validateList) {
            expect(JSON.stringify(validateLanguageServerDefinitions(parse(row.input))), row.input).toBe(row.out);
        }
    });

    it('reads undefined as not an object', () => {
        expect(validateLanguageServerDefinition(undefined)).toEqual({
            ok: false,
            errors: [{ field: '', message: 'Definition must be a JSON object' }],
        });
    });
});

describe('search paths', () => {
    it('validates for each platform', () => {
        expect(MAX_SEARCH_PATHS).toBe(golden.maxSearchPaths);
        expect(MAX_SEARCH_PATH_LENGTH).toBe(golden.maxSearchPathLength);
        for (const row of golden.validateSearchPaths) {
            expect(JSON.stringify(validateSearchPaths(parse(row.input), { platform: row.platform }))).toBe(row.out);
        }
    });

    it('builds the server environment', () => {
        for (const row of golden.buildEnv) {
            const out = buildLanguageServerEnv(row.paths ?? undefined, { platform: row.platform, env: row.env, homeDir: row.homeDir });
            expect(out === undefined ? null : out).toEqual(row.out);
            if (out) expect(Object.keys(out)).toEqual(Object.keys(row.out));
        }
    });
});

describe('detection', () => {
    it('keeps the same limits', () => {
        expect(DETECTION_EXCLUDED_DIRECTORIES).toEqual(golden.detectionExcluded);
        expect(DETECTION_MAX_DEPTH).toBe(golden.detectionMaxDepth);
        expect(DETECTION_MAX_ENTRIES).toBe(golden.detectionMaxEntries);
        expect(loadNativeLanguageServers().languageServerDetectionLimits()).toEqual({
            excludedDirectories: golden.detectionExcluded,
            maxDepth: golden.detectionMaxDepth,
            maxEntries: golden.detectionMaxEntries,
        });
    });

    it('detects the same languages in temp trees', () => {
        for (const scenario of golden.detection) {
            const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-lsp-detect-')));
            try {
                const ws = path.join(temp, 'ws');
                fs.mkdirSync(ws);
                const definitions: LanguageServerDefinition[] | undefined = scenario.options?.definitions;
                if (definitions?.some((d) => d.id === 'up')) fs.writeFileSync(path.join(temp, 'outside'), '');
                for (const dir of scenario.dirs ?? []) fs.mkdirSync(path.join(ws, dir), { recursive: true });
                for (const file of scenario.files) {
                    fs.mkdirSync(path.dirname(path.join(ws, file)), { recursive: true });
                    fs.writeFileSync(path.join(ws, file), '');
                }
                const target = scenario.root ? path.join(ws, scenario.root) : ws;
                expect(detectWorkspaceLanguages(target, scenario.options ?? {}), scenario.name).toEqual(scenario.out);
            } finally {
                fs.rmSync(temp, { recursive: true, force: true });
            }
        }
    });
});
