/**
 * N-API boundary tests for the language-server runtime adapters.
 *
 * `rust/core/tests/language_server_runtimes.rs` pins the Rust core against
 * the TypeScript it replaced, both path flavours. This replays this host's
 * flavour of the same golden through the wrapper, so the crossing is checked
 * as callers see it: probes answered by the caller's callbacks in the same
 * order, an exception from one rethrown, `undefined` options, `null` values,
 * and the caller's definition kept when nothing changes.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { languageServerPreset } from '../src/language-servers';
import * as runtimes from '../src/language-server-runtimes';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    fs.readFileSync(
        path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'language_server_runtimes', 'golden.json'),
        'utf8',
    ),
);

const flavour = process.platform === 'win32' ? 'win32' : 'posix';
const win32 = process.platform === 'win32';

/** The generator's fake host: every probe answered from `fake` and logged. */
function fakeDeps(fake: any, inject: string[], calls: string[][]): Record<string, unknown> {
    const log = (...entry: string[]) => calls.push(entry);
    const fns: Record<string, (...args: any[]) => unknown> = {
        exists: (candidate: string) => {
            log('exists', candidate);
            if ((fake.existsThrows ?? []).includes(candidate)) throw new Error('EACCES');
            const list: string[] = fake.exists ?? [];
            return fake.existsCaseInsensitive
                ? list.some((entry) => entry.toLowerCase() === candidate.toLowerCase())
                : list.includes(candidate);
        },
        readJson: (file: string) => {
            log('readJson', file);
            if ((fake.readJsonThrows ?? []).includes(file)) throw new Error('EIO');
            return (fake.json ?? {})[file];
        },
        readFile: (file: string) => {
            log('readFile', file);
            if ((fake.readFileThrows ?? []).includes(file)) throw new Error('EACCES');
            return (fake.files ?? {})[file];
        },
        isExecutable: (candidate: string) => {
            log('isExecutable', candidate);
            return (fake.executables ?? []).includes(candidate);
        },
        realpath: (candidate: string) => {
            log('realpath', candidate);
            if (fake.realpathMissing) return undefined;
            for (const [search, replacement] of fake.realpath ?? []) {
                if (candidate.includes(search)) return candidate.replace(search, replacement);
            }
            return candidate;
        },
        readDir: (directory: string) => {
            log('readDir', directory);
            const entries = (fake.dirs ?? {})[directory];
            if (!entries) throw new Error('ENOENT');
            return entries;
        },
        resolveBundled: (specifier: string) => {
            log('resolveBundled', specifier);
            return (fake.bundled ?? {})[specifier];
        },
        resolveSymbolsLspBinary: () => {
            log('resolveSymbolsLspBinary');
            return fake.symbolsBinary ?? undefined;
        },
        resolveOnPath: (command: string) => {
            log('resolveOnPath', command);
            return (fake.onPath ?? {})[command];
        },
        runRustupWhich: (rootPath: string, timeoutMs: number) => {
            log('runRustupWhich', rootPath, String(timeoutMs));
            return fake.rustupWhich ?? undefined;
        },
        isRustupProxy: (candidate: string) => {
            log('isRustupProxy', candidate);
            return !!fake.rustupProxy;
        },
    };
    return Object.fromEntries(inject.map((name) => [name, fns[name]]));
}

/** Terraform's managed install came after the golden, so where its server is looked for differs. */
function comparable(calls: string[][]): string[][] {
    return calls.filter(([probe, file]) => probe !== 'isExecutable' || !file.includes('terraform-ls'));
}

function depsOf(entry: any, calls: string[][]): any {
    const deps: any = { ...entry.deps, ...fakeDeps(entry.fake, entry.inject, calls) };
    if (deps.pathApi === 'win32') deps.pathApi = path.win32;
    if (deps.pathApi === 'posix') deps.pathApi = path.posix;
    return deps;
}

/** Calls the wrapper the way the TypeScript was called, shaped as the golden recorded it. */
function run(entry: any, deps: any): unknown {
    const a = entry.args;
    const r = runtimes;
    switch (entry.fn) {
        case 'resolveTypeScriptRuntime':
            return r.resolveTypeScriptRuntime(a.definition, a.rootPath, deps);
        case 'applyTypeScriptRuntime': {
            const definition: any = { ...languageServerPreset('typescript') };
            if ('options' in a) definition.initializationOptions = a.options;
            else delete definition.initializationOptions;
            const applied = r.applyTypeScriptRuntime(definition, {
                command: 'node', args: ['x'], server: 'bundled', typescript: 'bundled', tsserverPath: a.tsserverPath, label: 'l', notes: [],
            });
            return applied.initializationOptions === definition.initializationOptions ? null : applied.initializationOptions;
        }
        case 'isAtLeast':
            return r.isAtLeast(a.version, a.minimum);
        case 'resolvePythonRuntime':
            return r.resolvePythonRuntime(a.definition, a.rootPath, deps);
        case 'resolvePythonInterpreter':
            return r.resolvePythonInterpreter(a.rootPath, deps);
        case 'applyPythonRuntime': {
            const definition: any = { ...languageServerPreset('python') };
            if ('settings' in a) definition.settings = a.settings;
            else delete definition.settings;
            const applied = r.applyPythonRuntime(definition, { command: 'node', args: ['s'], origin: 'bundled', label: 'l' }, a.rootPath, deps);
            return applied.settings === definition.settings ? null : applied.settings;
        }
        case 'resolvePythonServerRoot':
            return r.resolvePythonServerRoot(a.definition, a.workspaceRoot, a.relativePath, deps);
        case 'resolveRustRuntime':
            return r.resolveRustRuntime(a.definition, a.rootPath, deps);
        case 'resolveRustServerRoot':
            return r.resolveRustServerRoot(a.definition, a.workspaceRoot, a.relativePath, deps);
        case 'findExecutableOnPath':
            return r.findExecutableOnPath(a.command, deps);
        case 'resolveClangdRuntime':
            return r.resolveClangdRuntime(a.definition, deps);
        case 'clangdInstallCommand':
            return r.clangdInstallCommand(a.platform);
        case 'resolveClangdServerRoot':
            return r.resolveClangdServerRoot(languageServerPreset('clangd'), a.workspaceRoot, a.relativePath, deps);
        case 'resolveSymbolsRuntime':
            return r.resolveSymbolsRuntime(a.definition, deps);
        case 'symbolIndexDatabasePath':
            return r.symbolIndexDatabasePath(a.dataDir, a.workspaceId);
        case 'claimsToolchain':
            return r.claimsToolchain(a.definition);
        case 'resolveToolchainRuntime':
            return r.resolveToolchainRuntime(a.definition, deps);
        case 'npmEntryPoint':
            return r.npmEntryPoint(a.shim, a.npmPackage, a.binName, a.pathApi === 'win32' ? path.win32 : path.posix, deps.readFile);
        case 'managedServerRoot':
            return r.managedServerRoot(a.dataDir, a.definitionId);
        case 'managedServerDirs':
            return r.managedServerDirs(a.dataDir, a.definitionId);
        case 'buildInstallCommand': {
            const command = r.buildInstallCommand(a.definitionId, a.root, deps);
            return command && {
                command: command.command,
                args: command.args,
                envAdd: Object.entries(command.env).filter(([key, value]) => deps.env[key] !== value),
            };
        }
        case 'installableDefinitionIds':
            // Java came after the golden, and depends on this machine's JDKs.
            return r.installableDefinitionIds(deps).filter((id) => !['java', 'terraform', 'typescript', 'python'].includes(id));
        case 'prepareDefinitionForRoot':
            return r.prepareLanguageServerRuntime(a.definition, a.rootPath, deps) ?? null;
        case 'resolveDefinitionRoot':
            return r.resolveLanguageServerDefinitionRoot(a.definition, a.workspaceRoot, a.relativePath, deps);
        case 'installFailureMessage':
            return r.languageServerInstallFailureMessage(a.code, a.output);
        case 'planInstall': {
            const plan: any = r.planLanguageServerInstall(a.dataDir, a.definitionId, deps);
            return { kind: plan.kind, message: plan.message };
        }
        case 'normalizeConfig':
            return r.normalizeLanguageServerConfig(JSON.parse(a.parsedText), a.filePath);
        case 'validateConfigWrite':
            return r.validateLanguageServerConfigForWrite({ definitions: a.definitions, searchPaths: a.searchPaths, disabled: a.disabled });
        case 'validateDisabledIds':
            return r.validateDisabledIds(JSON.parse(a.rawText));
        case 'describeExternalSourceFailure':
            return r.describeExternalSourceFailure(a.reason);
        case 'externalSemanticTokensRequest': {
            const { content, ...state } = a;
            return r.externalSemanticTokensRequest(state, content) ?? null;
        }
        default:
            throw new Error(`golden names an unknown function ${entry.fn}`);
    }
}

/** Config cases depend on the host's search-path rules, which `process.platform` picks. */
const cases = (golden.cases as any[]).filter(
    (entry) => entry.flavour === flavour && (entry.args?.win32 === undefined || entry.args.win32 === win32),
);

describe('language server runtimes capability', () => {
    it('loads', () => {
        expect(typeof runtimes.loadNativeLanguageServerRuntimes().languageServerRuntime).toBe('function');
    });

    it('has a golden for this host', () => {
        expect(cases.length).toBeGreaterThan(1000);
    });
});

describe('golden replay through the wrapper', () => {
    // The golden was recorded with a fixed cwd; the wrapper passes `process.cwd()`,
    // which relative PATH entries resolve against.
    beforeAll(() => {
        vi.spyOn(process, 'cwd').mockReturnValue((golden as any).flavours[flavour].cwd);
    });
    afterAll(() => {
        vi.restoreAllMocks();
    });

    for (const fn of [...new Set(cases.map((entry) => entry.fn as string))]) {
        it(fn, () => {
            for (const entry of cases.filter((c) => c.fn === fn)) {
                const calls: string[][] = [];
                const deps = depsOf(entry, calls);
                const label = `${fn} ${JSON.stringify(entry.args)}`;
                if (entry.expected.thrown !== undefined) {
                    expect(() => run(entry, deps), label).toThrow(entry.expected.thrown);
                } else {
                    const value = run(entry, deps);
                    expect(JSON.stringify(value ?? null), label).toBe(JSON.stringify(entry.expected.value));
                }
                if (!['installFailureMessage', 'planInstall', 'installableDefinitionIds'].includes(fn)) {
                    expect(comparable(calls), `probes of ${label}`).toEqual(comparable(entry.calls));
                }
            }
        });
    }
});

describe('defaults', () => {
    it('answers unasked probes natively', () => {
        // No PATH entry exists, so nothing is found and nothing is spawned.
        expect(runtimes.findExecutableOnPath('coc-no-such-tool', { env: { PATH: path.join(__dirname, 'no-such-dir') } })).toBeUndefined();
        expect(runtimes.resolvePythonInterpreter(path.join(__dirname, 'no-such-project'))).toBeUndefined();
    });

    it('resolves its own packages when the caller names no resolver', () => {
        const runtime = runtimes.resolveTypeScriptRuntime(languageServerPreset('typescript'), path.join(__dirname, 'no-such-project'));
        expect(runtime.label).toMatch(/^Server: /);
    });
});
