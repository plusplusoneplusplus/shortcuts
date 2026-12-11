/**
 * Session manager behavior: one session per workspace, browser editing
 * session, definition, and project root; reference-counted release; bounded
 * live sessions; replacement on configuration change; and full teardown on
 * workspace removal and shutdown.
 *
 * Config is written through the real repository so the change events are the
 * ones production emits. Sessions are real `LanguageServerSession` objects
 * unless a case needs to observe disposal, and none of them spawn a process
 * until something sends a request.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LanguageServerManager } from '../../../src/server/language-servers/manager';
import type { SessionClosedEvent } from '../../../src/server/language-servers/manager';
import { LanguageServerSession } from '../../../src/server/language-servers/session';
import type { LanguageServerSessionOptions } from '../../../src/server/language-servers/session';
import {
    getLanguageServerConfigPath,
    writeLanguageServerConfig,
} from '../../../src/server/language-servers/repository';
import type { PrepareDefinitionDeps } from '../../../src/server/language-servers/adapters';
import {
    CLANGD_PRESET,
    COC_SYMBOLS_PRESET,
    PYTHON_PRESET,
    RUST_PRESET,
    TYPESCRIPT_PRESET,
} from '../../../src/server/language-servers/presets';
import { symbolIndexDatabasePath } from '../../../src/server/language-servers/symbols-adapter';
import type { LanguageServerDefinition } from '../../../src/server/language-servers/types';
import { safeRm } from '../../helpers/safe-rm';

const FIXTURE_SERVER = path.join(__dirname, 'fixtures', 'echo-language-server.mjs');

const managers: LanguageServerManager[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
    await Promise.all(managers.splice(0).map((manager) => manager.dispose()));
    for (const dir of tempDirs.splice(0)) {
        await safeRm(dir);
    }
});

function tempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function echoDefinition(overrides: Partial<LanguageServerDefinition> = {}): LanguageServerDefinition {
    return {
        id: 'echo',
        displayName: 'Echo Test Server',
        languageIds: ['plaintext'],
        filePatterns: ['**/*.txt'],
        command: process.execPath,
        args: [FIXTURE_SERVER],
        rootMarkers: ['package.json'],
        ...overrides,
    };
}

interface Harness {
    manager: LanguageServerManager;
    dataDir: string;
    workspaceRoot: string;
    created: LanguageServerSessionOptions[];
    disposed: string[];
    closed: SessionClosedEvent[];
    setConfig: (definitions: LanguageServerDefinition[]) => void;
}

function createHarness(
    definitions: LanguageServerDefinition[] = [echoDefinition()],
    options: {
        maxSessions?: number | (() => number);
        maxSessionsPerWorkspace?: number | (() => number);
        exists?: (candidate: string) => boolean;
        prepareDeps?: PrepareDefinitionDeps;
        /** Holds a session's teardown open, by the order dispose was called. */
        disposeGate?: (callIndex: number) => Promise<void> | void;
    } = {},
): Harness {
    const dataDir = tempDir('coc-lsp-manager-data-');
    const workspaceRoot = tempDir('coc-lsp-manager-repo-');
    fs.writeFileSync(path.join(workspaceRoot, 'notes.txt'), '');
    const created: LanguageServerSessionOptions[] = [];
    const disposed: string[] = [];
    const closed: SessionClosedEvent[] = [];
    const workspaceId = 'ws-a';

    const write = (defs: LanguageServerDefinition[]): void => {
        const result = writeLanguageServerConfig(dataDir, workspaceId, { definitions: defs });
        expect(result.ok).toBe(true);
    };
    write(definitions);

    let disposeCalls = 0;
    const manager = new LanguageServerManager({
        dataDir,
        maxSessions: options.maxSessions,
        maxSessionsPerWorkspace: options.maxSessionsPerWorkspace,
        exists: options.exists,
        prepareDeps: options.prepareDeps,
        createSession: (sessionOptions) => {
            created.push(sessionOptions);
            const session = new LanguageServerSession(sessionOptions);
            const originalDispose = session.dispose.bind(session);
            session.dispose = async (): Promise<void> => {
                disposed.push(sessionOptions.definition.id);
                await options.disposeGate?.(disposeCalls++);
                await originalDispose();
            };
            return session;
        },
    });
    managers.push(manager);
    manager.onSessionClosed((event) => closed.push(event));

    return { manager, dataDir, workspaceRoot, created, disposed, closed, setConfig: write };
}

function acquireTxt(
    harness: Harness,
    editingSessionId: string,
    relativePath = 'src/notes.txt',
    workspaceId = 'ws-a',
): ReturnType<LanguageServerManager['acquire']> {
    return harness.manager.acquire({
        workspaceId,
        workspaceRoot: harness.workspaceRoot,
        editingSessionId,
        relativePath,
    });
}

describe('LanguageServerManager selection', () => {
    it('offers built-ins lazily for new and stale disabled workspaces without rewriting config', () => {
        const dataDir = tempDir('coc-lsp-default-data-');
        const workspaceRoot = tempDir('coc-lsp-default-repo-');
        const manager = new LanguageServerManager({ dataDir });
        managers.push(manager);
        expect(manager.size).toBe(0);
        for (const workspaceId of ['new', 'existing']) {
            const configPath = getLanguageServerConfigPath(dataDir, workspaceId);
            if (workspaceId === 'existing') {
                fs.mkdirSync(path.dirname(configPath), { recursive: true });
                fs.writeFileSync(configPath, JSON.stringify({ enabled: false, definitions: [
                    { ...PYTHON_PRESET, enabled: false, settings: { python: { pythonPath: 'my-python' } } },
                ] }));
            }
            const before = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : undefined;
            for (const [relativePath, ids] of [
                ['src/main.ts', ['typescript']], ['src/main.py', ['python']],
                ['src/main.rs', ['rust']], ['src/main.cpp', ['clangd', 'coc-symbols']],
            ] as const) {
                const result = manager.acquireAll({ workspaceId, workspaceRoot, editingSessionId: 'browser', relativePath });
                expect(result.ok).toBe(true);
                if (result.ok) {
                    expect(result.handles.map(handle => handle.definition.id)).toEqual(ids);
                    result.handles.forEach(handle => handle.release());
                }
            }
            expect(fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : undefined).toBe(before);
        }
    });

    it('reports an explicit missing-runtime error for a configured built-in without opt-in', async () => {
        const harness = createHarness([{ ...RUST_PRESET, command: path.join(tempDir('coc-missing-runtime-'), 'rust-analyzer') }]);
        const result = acquireTxt(harness, 'browser', 'src/main.rs');
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        await expect(result.handle.session.start()).rejects.toThrow();
        expect(result.handle.session.getState()).toMatchObject({ status: 'unavailable' });
        expect(result.handle.session.getState().detail).toContain('Executable not found');
        result.handle.release();
    });

    it('starts one session for a document and reports the resolved definition', () => {
        const harness = createHarness();
        const result = acquireTxt(harness, 'browser-1');
        expect(result.ok).toBe(true);
        if (!result.ok) {
            return;
        }
        expect(result.handle.definition.id).toBe('echo');
        expect(result.handle.languageId).toBe('plaintext');
        expect(result.handle.rootPath).toBe(path.resolve(harness.workspaceRoot));
        expect(harness.manager.size).toBe(1);
    });

    it('reports no definition when nothing claims the file', () => {
        const harness = createHarness();
        const result = acquireTxt(harness, 'browser-1', 'src/main.unknown');
        expect(result.ok).toBe(false);
        if (result.ok) {
            return;
        }
        expect(result.reason).toBe('no-definition');
    });

    it('resolves the language id from the definition extension map', () => {
        const harness = createHarness([
            echoDefinition({
                filePatterns: ['**/*.{txt,md}'],
                languageIds: ['plaintext', 'markdown'],
                extensionLanguageIds: { '.md': 'markdown' },
            }),
        ]);
        const result = acquireTxt(harness, 'browser-1', 'docs/readme.md');
        expect(result.ok).toBe(true);
        if (!result.ok) {
            return;
        }
        expect(result.handle.languageId).toBe('markdown');
    });

    it('acquires every matching definition in priority order', () => {
        const harness = createHarness([
            echoDefinition({ id: 'fallback', priority: 10 }),
            echoDefinition({ id: 'semantic', priority: 100 }),
        ]);

        const result = harness.manager.acquireAll({
            workspaceId: 'ws-a',
            workspaceRoot: harness.workspaceRoot,
            editingSessionId: 'browser-1',
            relativePath: 'src/notes.txt',
        });

        expect(result.ok).toBe(true);
        if (!result.ok) {
            return;
        }
        expect(result.handles.map(({ definition }) => definition.id)).toEqual(['semantic', 'fallback']);
        expect(harness.manager.size).toBe(2);
        result.handles.forEach(({ release }) => release());
    });
});

describe('LanguageServerManager workspace acquire', () => {
    it('acquires detected definitions without naming a document', () => {
        // The palette detects languages from files without an open buffer.
        const harness = createHarness([
            echoDefinition({ id: 'fallback', priority: 10, filePatterns: ['**/*.fallback'] }),
            echoDefinition({ id: 'semantic', priority: 100, filePatterns: ['**/*.semantic'] }),
        ]);

        fs.writeFileSync(path.join(harness.workspaceRoot, 'a.fallback'), '');
        fs.writeFileSync(path.join(harness.workspaceRoot, 'a.semantic'), '');
        const result = harness.manager.acquireWorkspace({
            workspaceId: 'ws-a',
            workspaceRoot: harness.workspaceRoot,
            editingSessionId: 'browser-1',
        });

        expect(result.ok).toBe(true);
        if (!result.ok) {
            return;
        }
        // Custom file patterns participate in workspace discovery.
        const ids = result.handles.map(({ definition }) => definition.id);
        expect(ids).toContain('semantic');
        expect(ids.indexOf('semantic')).toBeLessThan(ids.indexOf('fallback'));
        // Rooted at the workspace, not at some file's directory.
        expect(result.handles[0].rootPath).toBe(path.resolve(harness.workspaceRoot));
        result.handles.forEach(({ release }) => release());
        expect(ids).toEqual(['semantic', 'fallback']);
        expect(harness.manager.size).toBe(ids.length);
        fs.writeFileSync(path.join(harness.workspaceRoot, 'new.py'), '');
        const later = harness.manager.acquireWorkspace({ workspaceId: 'ws-a', workspaceRoot: harness.workspaceRoot, editingSessionId: 'browser-1' });
        expect(later.ok).toBe(true);
        if (later.ok) {
            expect(later.handles.map(handle => handle.definition.id)).toEqual(['python', 'semantic', 'fallback']);
            later.handles.forEach(handle => handle.release());
        }
    });

    it('shares a session with an open document rather than starting a second', () => {
        const harness = createHarness();
        const document = acquireTxt(harness, 'browser-1');
        const workspace = harness.manager.acquireWorkspace({
            workspaceId: 'ws-a',
            workspaceRoot: harness.workspaceRoot,
            editingSessionId: 'browser-1',
        });
        expect(document.ok && workspace.ok).toBe(true);
        if (!document.ok || !workspace.ok) {
            return;
        }
        const echoHandle = workspace.handles.find(({ definition }) => definition.id === 'echo');
        expect(echoHandle?.session).toBe(document.handle.session);
        document.handle.release();
        workspace.handles.forEach(({ release }) => release());
    });

    it('reports no definition for an empty workspace symbol query', () => {
        const harness = createHarness();
        fs.unlinkSync(path.join(harness.workspaceRoot, 'notes.txt'));
        const result = harness.manager.acquireWorkspace({ workspaceId: 'ws-a', workspaceRoot: harness.workspaceRoot, editingSessionId: 'browser' });
        expect(result).toMatchObject({ ok: false, reason: 'no-definition' });
    });

    it('never starts a server that opts out of workspace symbols', () => {
        const harness = createHarness([echoDefinition({ workspaceSymbols: false })]);
        const result = harness.manager.acquireWorkspace({ workspaceId: 'ws-a', workspaceRoot: harness.workspaceRoot, editingSessionId: 'browser' });
        expect(result).toMatchObject({ ok: false, reason: 'no-definition' });
        expect(harness.created).toHaveLength(0);
    });

    it('still serves an opted-out server to an open document', () => {
        const harness = createHarness([echoDefinition({ workspaceSymbols: false })]);
        const document = acquireTxt(harness, 'browser-1');
        expect(document.ok).toBe(true);
        if (document.ok) {
            document.handle.release();
        }
    });

    it('releases everything it did acquire when one definition hits the cap', () => {
        const harness = createHarness([
            echoDefinition({ id: 'one', priority: 100 }),
            echoDefinition({ id: 'two', priority: 50 }),
        ], { maxSessionsPerWorkspace: 1 });

        const result = harness.manager.acquireWorkspace({
            workspaceId: 'ws-a',
            workspaceRoot: harness.workspaceRoot,
            editingSessionId: 'browser-1',
        });

        expect(result.ok).toBe(false);
        if (!result.ok) {
            expect(result.reason).toBe('capacity');
        }
        // No half-acquired session is left referenced and holding a process.
        expect(harness.manager.size).toBeLessThanOrEqual(1);
    });
});

describe('LanguageServerManager session identity', () => {
    it('reuses one session for two documents in the same editing session', () => {
        const harness = createHarness();
        const first = acquireTxt(harness, 'browser-1', 'a.txt');
        const second = acquireTxt(harness, 'browser-1', 'b.txt');
        expect(first.ok && second.ok).toBe(true);
        if (!first.ok || !second.ok) {
            return;
        }
        expect(second.handle.session).toBe(first.handle.session);
        expect(harness.manager.size).toBe(1);
        expect(harness.created).toHaveLength(1);
    });

    it('isolates sessions across separate browser editing sessions', () => {
        const harness = createHarness();
        const first = acquireTxt(harness, 'browser-1');
        const second = acquireTxt(harness, 'browser-2');
        expect(first.ok && second.ok).toBe(true);
        if (!first.ok || !second.ok) {
            return;
        }
        expect(second.handle.session).not.toBe(first.handle.session);
        expect(second.handle.key).not.toBe(first.handle.key);
        expect(harness.manager.size).toBe(2);
    });

    it('hands the symbol index the database for the workspace being acquired', () => {
        const binary = path.join(path.sep, 'opt', 'coc', 'coc-symbols-lsp');
        const harness = createHarness([{ ...COC_SYMBOLS_PRESET, priority: 200 }], {
            prepareDeps: { resolveSymbolsLspBinary: () => binary },
        });
        const result = harness.manager.acquire({
            workspaceId: 'ws-a',
            workspaceRoot: harness.workspaceRoot,
            editingSessionId: 'browser-1',
            relativePath: 'src/main.cpp',
        });

        expect(result.ok).toBe(true);
        expect(harness.created).toHaveLength(1);
        expect(harness.created[0].definition.command).toBe(binary);
        expect(harness.created[0].definition.args).toEqual([
            '--database',
            symbolIndexDatabasePath(harness.dataDir, 'ws-a'),
        ]);
        // The host path is what the manager spawns, never what it labels.
        expect(harness.created[0].commandLabel).toBe('coc-symbols-lsp');
    });

    it('shares a workspace-scoped definition across browser editing sessions', () => {
        const harness = createHarness([{ ...CLANGD_PRESET }], {
            prepareDeps: {
                resolveOnPath: () => undefined,
                isExecutable: () => false,
                readDir: () => [],
            },
        });
        const first = harness.manager.acquire({
            workspaceId: 'ws-a',
            workspaceRoot: harness.workspaceRoot,
            editingSessionId: 'browser-1',
            relativePath: 'src/one.cpp',
        });
        const second = harness.manager.acquire({
            workspaceId: 'ws-a',
            workspaceRoot: harness.workspaceRoot,
            editingSessionId: 'browser-2',
            relativePath: 'src/two.cpp',
        });

        expect(first.ok && second.ok).toBe(true);
        if (!first.ok || !second.ok) {
            return;
        }
        expect(second.handle.session).toBe(first.handle.session);
        expect(second.handle.key).toBe(first.handle.key);
        expect(harness.created).toHaveLength(1);
    });

    it('isolates the same document across editing sessions for a workspace-scoped definition', () => {
        const definition = echoDefinition({ sessionScope: 'workspace' });
        const harness = createHarness([definition]);
        const first = acquireTxt(harness, 'browser-1', 'src/shared.txt');
        const second = acquireTxt(harness, 'browser-2', `src${path.sep}shared.txt`);

        expect(first.ok && second.ok).toBe(true);
        if (!first.ok || !second.ok) {
            return;
        }
        expect(second.handle.session).not.toBe(first.handle.session);
        expect(second.handle.key).not.toBe(first.handle.key);
        expect(harness.created).toHaveLength(2);
    });

    it('reuses a workspace-scoped session after the conflicting document is released', () => {
        const definition = echoDefinition({ sessionScope: 'workspace' });
        const harness = createHarness([definition]);
        const first = acquireTxt(harness, 'browser-1', 'src/shared.txt');
        expect(first.ok).toBe(true);
        if (!first.ok) {
            return;
        }
        first.handle.release();

        const second = acquireTxt(harness, 'browser-2', 'src/shared.txt');
        expect(second.ok).toBe(true);
        if (!second.ok) {
            return;
        }
        expect(second.handle.session).toBe(first.handle.session);
        expect(harness.created).toHaveLength(1);
    });

    it('keeps unresolved spelling aliases as distinct documents on every platform', () => {
        // Aliases need filesystem proof from /file-identity; the manager never
        // folds case or trailing dots/spaces lexically, even on Windows.
        const definition = echoDefinition({ sessionScope: 'workspace' });
        const harness = createHarness([definition]);
        const first = acquireTxt(harness, 'browser-1', 'src/shared.txt');
        const second = acquireTxt(harness, 'browser-2', 'SRC/shared.txt');

        expect(first.ok && second.ok).toBe(true);
        if (!first.ok || !second.ok) {
            return;
        }
        expect(second.handle.session).toBe(first.handle.session);
    });

    it('gives each project root its own session within one editing session', () => {
        const harness = createHarness([echoDefinition()], {
            exists: (candidate) => candidate.includes(`packages${path.sep}app${path.sep}package.json`),
        });
        const outer = acquireTxt(harness, 'browser-1', 'notes.txt');
        const inner = acquireTxt(harness, 'browser-1', 'packages/app/notes.txt');
        expect(outer.ok && inner.ok).toBe(true);
        if (!outer.ok || !inner.ok) {
            return;
        }
        expect(inner.handle.rootPath).toBe(path.join(path.resolve(harness.workspaceRoot), 'packages', 'app'));
        expect(inner.handle.session).not.toBe(outer.handle.session);
        expect(harness.manager.size).toBe(2);
    });

    it('reuses one Rust session across Cargo workspace crates and isolates a standalone crate', () => {
        const harness = createHarness([{ ...RUST_PRESET }], {
            prepareDeps: {
                runRustupWhich: () => undefined,
                resolveOnPath: () => undefined,
            },
        });

        const cargoWorkspace = path.join(harness.workspaceRoot, 'rust-workspace');
        const firstCrate = path.join(cargoWorkspace, 'crates', 'first');
        const secondCrate = path.join(cargoWorkspace, 'crates', 'second');
        const standalone = path.join(harness.workspaceRoot, 'standalone');
        for (const directory of [firstCrate, secondCrate, standalone]) {
            fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
            fs.writeFileSync(path.join(directory, 'Cargo.toml'), '[package]\nname = "fixture"\n');
        }
        fs.writeFileSync(path.join(cargoWorkspace, 'Cargo.toml'), '[workspace]\nmembers = ["crates/*"]\n');

        const first = harness.manager.acquire({
            workspaceId: 'ws-a',
            workspaceRoot: harness.workspaceRoot,
            editingSessionId: 'browser-1',
            relativePath: 'rust-workspace/crates/first/src/lib.rs',
        });
        const second = harness.manager.acquire({
            workspaceId: 'ws-a',
            workspaceRoot: harness.workspaceRoot,
            editingSessionId: 'browser-1',
            relativePath: 'rust-workspace\\crates\\second\\src\\lib.rs',
        });
        const separate = harness.manager.acquire({
            workspaceId: 'ws-a',
            workspaceRoot: harness.workspaceRoot,
            editingSessionId: 'browser-1',
            relativePath: 'standalone/src/lib.rs',
        });

        expect(first.ok && second.ok && separate.ok).toBe(true);
        if (!first.ok || !second.ok || !separate.ok) {
            return;
        }
        expect(first.handle.rootPath).toBe(cargoWorkspace);
        expect(second.handle.rootPath).toBe(cargoWorkspace);
        expect(second.handle.session).toBe(first.handle.session);
        expect(separate.handle.rootPath).toBe(standalone);
        expect(separate.handle.session).not.toBe(first.handle.session);
        expect(harness.manager.size).toBe(2);
        expect(harness.manager.listStates('ws-a').map(state => state.projectRoot).sort()).toEqual([
            'rust-workspace',
            'standalone',
        ]);
    });

    it('shares Python sessions within a project and isolates nested projects', () => {
        const harness = createHarness([{ ...PYTHON_PRESET }], {
            prepareDeps: {
                resolveBundled: () => '/coc/pyright/langserver.index.js',
                nodePath: '/node',
                realpath: candidate => candidate,
                isExecutable: () => false,
            },
        });
        const firstProject = path.join(harness.workspaceRoot, 'services', 'first');
        const secondProject = path.join(harness.workspaceRoot, 'services', 'second');
        fs.mkdirSync(path.join(firstProject, 'src'), { recursive: true });
        fs.mkdirSync(path.join(secondProject, 'src'), { recursive: true });
        fs.writeFileSync(path.join(firstProject, 'pyproject.toml'), '');
        fs.writeFileSync(path.join(secondProject, 'requirements.txt'), '');

        const first = harness.manager.acquire({
            workspaceId: 'ws-a',
            workspaceRoot: harness.workspaceRoot,
            editingSessionId: 'browser-1',
            relativePath: 'services/first/src/main.py',
        });
        const same = harness.manager.acquire({
            workspaceId: 'ws-a',
            workspaceRoot: harness.workspaceRoot,
            editingSessionId: 'browser-1',
            relativePath: 'services/first/src/helpers.py',
        });
        const separate = harness.manager.acquire({
            workspaceId: 'ws-a',
            workspaceRoot: harness.workspaceRoot,
            editingSessionId: 'browser-1',
            relativePath: 'services/second/src/main.py',
        });

        expect(first.ok && same.ok && separate.ok).toBe(true);
        if (!first.ok || !same.ok || !separate.ok) {
            return;
        }
        expect(first.handle.rootPath).toBe(firstProject);
        expect(same.handle.session).toBe(first.handle.session);
        expect(separate.handle.rootPath).toBe(secondProject);
        expect(separate.handle.session).not.toBe(first.handle.session);
    });

    it('keeps workspaces apart even when the relative path matches', () => {
        const harness = createHarness();
        const other = tempDir('coc-lsp-manager-repo-b-');
        writeLanguageServerConfig(harness.dataDir, 'ws-b', {
            definitions: [echoDefinition()],
        });
        const first = acquireTxt(harness, 'browser-1', 'src/notes.txt', 'ws-a');
        const second = harness.manager.acquire({
            workspaceId: 'ws-b',
            workspaceRoot: other,
            editingSessionId: 'browser-1',
            relativePath: 'src/notes.txt',
        });
        expect(first.ok && second.ok).toBe(true);
        if (!first.ok || !second.ok) {
            return;
        }
        expect(second.handle.session).not.toBe(first.handle.session);
        expect(harness.manager.listStates('ws-b')).toHaveLength(1);
        expect(harness.manager.listStates('ws-a')).toHaveLength(1);
    });
});

describe('LanguageServerManager capacity', () => {
    it('keeps the default 8-workspace and 24-host budgets with default-on built-ins', () => {
        const harness = createHarness([]);
        for (const workspaceId of ['one', 'two', 'three']) {
            for (let index = 0; index < 8; index++) {
                expect(harness.manager.acquire({ workspaceId, workspaceRoot: harness.workspaceRoot, editingSessionId: `browser-${index}`, relativePath: 'main.ts' }).ok).toBe(true);
            }
            expect(harness.manager.acquire({ workspaceId, workspaceRoot: harness.workspaceRoot, editingSessionId: 'ninth', relativePath: 'main.py' })).toMatchObject({ ok: false, reason: 'capacity' });
        }
        expect(harness.manager.size).toBe(24);
        expect(harness.manager.acquire({ workspaceId: 'four', workspaceRoot: harness.workspaceRoot, editingSessionId: 'browser', relativePath: 'main.rs' })).toMatchObject({ ok: false, reason: 'capacity' });
        expect(harness.closed).toEqual([]);
    });

    it('enforces the global cap and evicts only after a held session is released', () => {
        const harness = createHarness([echoDefinition()], { maxSessions: 3 });
        const first = acquireTxt(harness, 'browser-1');
        expect(first.ok).toBe(true);
        expect(acquireTxt(harness, 'browser-2').ok).toBe(true);
        expect(acquireTxt(harness, 'browser-3').ok).toBe(true);

        const blocked = acquireTxt(harness, 'browser-4');
        expect(blocked.ok).toBe(false);
        if (!first.ok || blocked.ok) {
            return;
        }
        expect(blocked.reason).toBe('capacity');
        expect(harness.manager.size).toBe(3);

        first.handle.release();
        expect(acquireTxt(harness, 'browser-4').ok).toBe(true);
        expect(harness.manager.size).toBe(3);
        expect(harness.closed.map((event) => event.editingSessionId)).toEqual(['browser-1']);
    });

    it('reads a raised global cap on the next acquire without restarting', () => {
        let maxSessions = 1;
        const harness = createHarness([echoDefinition()], { maxSessions: () => maxSessions });
        expect(acquireTxt(harness, 'browser-1').ok).toBe(true);
        expect(acquireTxt(harness, 'browser-2').ok).toBe(false);

        maxSessions = 2;

        expect(acquireTxt(harness, 'browser-2').ok).toBe(true);
        expect(harness.manager.size).toBe(2);
    });

    it('does not trim live sessions when the global cap is lowered', () => {
        let maxSessions = 2;
        const harness = createHarness([echoDefinition()], { maxSessions: () => maxSessions });
        expect(acquireTxt(harness, 'browser-1').ok).toBe(true);
        expect(acquireTxt(harness, 'browser-2').ok).toBe(true);

        maxSessions = 1;

        expect(harness.manager.size).toBe(2);
        expect(harness.closed).toEqual([]);
    });

    it('keeps one workspace from consuming another workspace’s capacity', () => {
        const harness = createHarness([echoDefinition()], {
            maxSessions: 4,
            maxSessionsPerWorkspace: 2,
        });
        const otherRoot = tempDir('coc-lsp-manager-capacity-repo-b-');
        writeLanguageServerConfig(harness.dataDir, 'ws-b', {
            definitions: [echoDefinition()],
        });

        expect(acquireTxt(harness, 'browser-a1').ok).toBe(true);
        expect(acquireTxt(harness, 'browser-a2').ok).toBe(true);
        expect(acquireTxt(harness, 'browser-a3')).toEqual({
            ok: false,
            reason: 'capacity',
            detail: 'This repo is already running 2 language servers.',
        });
        expect(harness.manager.acquire({
            workspaceId: 'ws-b',
            workspaceRoot: otherRoot,
            editingSessionId: 'browser-b1',
            relativePath: 'src/notes.txt',
        }).ok).toBe(true);
        expect(harness.manager.listStates('ws-a')).toHaveLength(2);
        expect(harness.manager.listStates('ws-b')).toHaveLength(1);
    });

    it('evicts only an unreferenced session from the workspace at its cap', () => {
        const harness = createHarness([echoDefinition()], {
            maxSessions: 4,
            maxSessionsPerWorkspace: 2,
        });
        const otherRoot = tempDir('coc-lsp-manager-victim-repo-b-');
        writeLanguageServerConfig(harness.dataDir, 'ws-b', {
            definitions: [echoDefinition()],
        });
        const firstA = acquireTxt(harness, 'browser-a1');
        expect(firstA.ok).toBe(true);
        expect(acquireTxt(harness, 'browser-a2').ok).toBe(true);
        expect(harness.manager.acquire({
            workspaceId: 'ws-b',
            workspaceRoot: otherRoot,
            editingSessionId: 'browser-b1',
            relativePath: 'src/notes.txt',
        }).ok).toBe(true);
        if (!firstA.ok) {
            return;
        }

        firstA.handle.release();
        expect(acquireTxt(harness, 'browser-a3').ok).toBe(true);

        expect(harness.closed).toEqual([
            expect.objectContaining({ workspaceId: 'ws-a', editingSessionId: 'browser-a1', reason: 'evicted' }),
        ]);
        expect(harness.manager.listStates('ws-b')).toHaveLength(1);
    });

    it('reads a changed workspace cap lazily without trimming live sessions', () => {
        let maxSessionsPerWorkspace = 1;
        const harness = createHarness([echoDefinition()], {
            maxSessions: 4,
            maxSessionsPerWorkspace: () => maxSessionsPerWorkspace,
        });
        expect(acquireTxt(harness, 'browser-1').ok).toBe(true);
        expect(acquireTxt(harness, 'browser-2').ok).toBe(false);

        maxSessionsPerWorkspace = 2;
        expect(acquireTxt(harness, 'browser-2').ok).toBe(true);

        maxSessionsPerWorkspace = 1;
        expect(harness.manager.size).toBe(2);
        expect(harness.closed).toEqual([]);
    });

    it('enforces a definition-specific session limit below the manager limit', () => {
        const harness = createHarness([echoDefinition({ maxSessions: 1 })], { maxSessions: 24 });
        const first = acquireTxt(harness, 'browser-1');
        expect(first.ok).toBe(true);
        const second = acquireTxt(harness, 'browser-2');
        expect(second.ok).toBe(false);
        if (!second.ok) {
            expect(second.reason).toBe('capacity');
        }
    });

    it('applies definition-specific limits independently per workspace', () => {
        const harness = createHarness([echoDefinition({ maxSessions: 1 })], { maxSessions: 24 });
        const otherRoot = tempDir('coc-lsp-manager-limit-repo-');
        writeLanguageServerConfig(harness.dataDir, 'ws-b', {
            definitions: [echoDefinition({ maxSessions: 1 })],
        });

        expect(acquireTxt(harness, 'browser-1').ok).toBe(true);
        expect(harness.manager.acquire({
            workspaceId: 'ws-b',
            workspaceRoot: otherRoot,
            editingSessionId: 'browser-1',
            relativePath: 'src/notes.txt',
        }).ok).toBe(true);
    });

    it('evicts the least recently used unreferenced session at the bound', () => {
        const harness = createHarness([echoDefinition()], { maxSessions: 2 });
        const first = acquireTxt(harness, 'browser-1');
        const second = acquireTxt(harness, 'browser-2');
        expect(first.ok && second.ok).toBe(true);
        if (!first.ok || !second.ok) {
            return;
        }
        first.handle.release();
        const third = acquireTxt(harness, 'browser-3');
        expect(third.ok).toBe(true);
        expect(harness.manager.size).toBe(2);
        expect(harness.closed.map((event) => event.reason)).toEqual(['evicted']);
        expect(harness.closed[0].editingSessionId).toBe('browser-1');
    });

    it('waits for an eviction still tearing down before shutdown resolves', async () => {
        // An eviction leaves the entry map before anything awaits its teardown,
        // so `dispose` is the only place that wait can happen. Without it CoC
        // shuts down while an evicted server is still holding its process and
        // its project root, which on Windows fails the next directory removal.
        let openTheGate = (): void => {};
        const gate = new Promise<void>((resolve) => { openTheGate = resolve; });
        const harness = createHarness([echoDefinition()], {
            maxSessions: 1,
            // Only the evicted session is held; shutdown's own close runs free.
            disposeGate: (callIndex) => (callIndex === 0 ? gate : undefined),
        });

        const first = acquireTxt(harness, 'browser-1');
        expect(first.ok).toBe(true);
        if (!first.ok) {
            return;
        }
        first.handle.release();
        expect(acquireTxt(harness, 'browser-2').ok).toBe(true);
        expect(harness.closed.map((event) => event.reason)).toEqual(['evicted']);

        let settled = false;
        const shutdown = harness.manager.dispose().then(() => { settled = true; });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(settled).toBe(false);

        openTheGate();
        await shutdown;
        expect(settled).toBe(true);
    });

    it('refuses a new session rather than evicting one a document still holds', () => {
        const harness = createHarness([echoDefinition()], { maxSessions: 1 });
        const first = acquireTxt(harness, 'browser-1');
        expect(first.ok).toBe(true);
        const second = acquireTxt(harness, 'browser-2');
        expect(second.ok).toBe(false);
        if (second.ok) {
            return;
        }
        expect(second.reason).toBe('capacity');
        expect(harness.manager.size).toBe(1);
    });

    it('frees capacity again once every view releases its handle', () => {
        const harness = createHarness([echoDefinition()], { maxSessions: 1 });
        const a = acquireTxt(harness, 'browser-1', 'a.txt');
        const b = acquireTxt(harness, 'browser-1', 'b.txt');
        expect(a.ok && b.ok).toBe(true);
        if (!a.ok || !b.ok) {
            return;
        }
        a.handle.release();
        expect(acquireTxt(harness, 'browser-2').ok).toBe(false);
        b.handle.release();
        expect(acquireTxt(harness, 'browser-2').ok).toBe(true);
    });

    it('ignores a repeated release so one view cannot free another view\'s reference', () => {
        const harness = createHarness([echoDefinition()], { maxSessions: 1 });
        const a = acquireTxt(harness, 'browser-1', 'a.txt');
        const b = acquireTxt(harness, 'browser-1', 'b.txt');
        expect(a.ok && b.ok).toBe(true);
        if (!a.ok || !b.ok) {
            return;
        }
        a.handle.release();
        a.handle.release();
        const blocked = acquireTxt(harness, 'browser-2');
        expect(blocked.ok).toBe(false);
        void b;
    });
});

describe('LanguageServerManager configuration changes', () => {
    it('replaces a session when its definition changes', async () => {
        const harness = createHarness();
        const first = acquireTxt(harness, 'browser-1');
        expect(first.ok).toBe(true);
        harness.setConfig([echoDefinition({ args: [FIXTURE_SERVER, '--verbose'] })]);
        await Promise.resolve();
        await Promise.resolve();
        expect(harness.closed.map((event) => event.reason)).toEqual(['config-changed']);
        expect(harness.disposed).toEqual(['echo']);
        expect(harness.manager.size).toBe(0);

        const second = acquireTxt(harness, 'browser-1');
        expect(second.ok).toBe(true);
        if (!second.ok || !first.ok) {
            return;
        }
        expect(second.handle.session).not.toBe(first.handle.session);
        expect(second.handle.definition.args).toEqual([FIXTURE_SERVER, '--verbose']);
    });

    it('keeps a running session when an unrelated definition is added', async () => {
        const harness = createHarness();
        const first = acquireTxt(harness, 'browser-1');
        expect(first.ok).toBe(true);
        harness.setConfig([
            echoDefinition(),
            echoDefinition({ id: 'other', filePatterns: ['**/*.log'] }),
        ]);
        await Promise.resolve();
        await Promise.resolve();
        expect(harness.closed).toHaveLength(0);
        expect(harness.manager.size).toBe(1);
    });

    it('closes a session when its custom definition is removed', async () => {
        const harness = createHarness();
        expect(acquireTxt(harness, 'browser-1').ok).toBe(true);
        harness.setConfig([]);
        await Promise.resolve();
        await Promise.resolve();
        expect(harness.manager.size).toBe(0);
        expect(harness.closed[0]?.reason).toBe('config-changed');
    });

    it('leaves another workspace alone when one workspace is reconfigured', async () => {
        const harness = createHarness();
        const other = tempDir('coc-lsp-manager-repo-c-');
        writeLanguageServerConfig(harness.dataDir, 'ws-b', {
            definitions: [echoDefinition()],
        });
        expect(acquireTxt(harness, 'browser-1').ok).toBe(true);
        const second = harness.manager.acquire({
            workspaceId: 'ws-b',
            workspaceRoot: other,
            editingSessionId: 'browser-1',
            relativePath: 'src/notes.txt',
        });
        expect(second.ok).toBe(true);
        harness.setConfig([echoDefinition({ args: [FIXTURE_SERVER, '--changed'] })]);
        await Promise.resolve();
        await Promise.resolve();
        expect(harness.manager.listStates('ws-a')).toHaveLength(0);
        expect(harness.manager.listStates('ws-b')).toHaveLength(1);
    });
});

describe('LanguageServerManager teardown', () => {
    it('drops every session of a removed workspace and keeps the others', async () => {
        const harness = createHarness();
        const other = tempDir('coc-lsp-manager-repo-d-');
        writeLanguageServerConfig(harness.dataDir, 'ws-b', {
            definitions: [echoDefinition()],
        });
        acquireTxt(harness, 'browser-1');
        acquireTxt(harness, 'browser-2');
        harness.manager.acquire({
            workspaceId: 'ws-b',
            workspaceRoot: other,
            editingSessionId: 'browser-1',
            relativePath: 'src/notes.txt',
        });
        await harness.manager.disposeWorkspace('ws-a');
        expect(harness.manager.size).toBe(1);
        expect(harness.closed.map((event) => event.reason)).toEqual([
            'workspace-removed',
            'workspace-removed',
        ]);
        expect(harness.manager.listStates('ws-b')).toHaveLength(1);
    });

    it('drops only the sessions of one browser editing session', async () => {
        const harness = createHarness();
        acquireTxt(harness, 'browser-1');
        acquireTxt(harness, 'browser-2');
        await harness.manager.disposeEditingSession('ws-a', 'browser-1');
        const remaining = harness.manager.listStates('ws-a');
        expect(remaining).toHaveLength(1);
        expect(harness.closed).toHaveLength(1);
    });

    it('keeps a workspace-scoped session while another editing session still uses it', async () => {
        const harness = createHarness([echoDefinition({ sessionScope: 'workspace' })]);
        const first = acquireTxt(harness, 'browser-1', 'src/first.txt');
        const second = acquireTxt(harness, 'browser-2', 'src/second.txt');
        expect(first.ok && second.ok).toBe(true);

        await harness.manager.disposeEditingSession('ws-a', 'browser-1');

        expect(harness.manager.size).toBe(1);
        expect(harness.closed).toHaveLength(0);
        await harness.manager.disposeEditingSession('ws-a', 'browser-2');
        expect(harness.manager.size).toBe(1);
        expect(harness.closed).toHaveLength(0);
        expect(first.ok && first.handle.session.referenceCount).toBe(0);
    });

    it('disposes every session and stops listening for config changes on shutdown', async () => {
        const harness = createHarness();
        acquireTxt(harness, 'browser-1');
        acquireTxt(harness, 'browser-2');
        await harness.manager.dispose();
        expect(harness.manager.size).toBe(0);
        expect(harness.disposed).toEqual(['echo', 'echo']);

        harness.setConfig([echoDefinition({ args: [FIXTURE_SERVER, '--after-shutdown'] })]);
        await Promise.resolve();
        await Promise.resolve();
        expect(harness.manager.size).toBe(0);
        const afterShutdown = acquireTxt(harness, 'browser-3');
        expect(afterShutdown.ok).toBe(false);
    });
});

describe('LanguageServerManager live process', () => {
    it('serves a request through the session it handed out and stops it on dispose', async () => {
        const harness = createHarness();
        const result = acquireTxt(harness, 'browser-1');
        expect(result.ok).toBe(true);
        if (!result.ok) {
            return;
        }
        const echoed = await result.handle.session.sendRequest<{ value: string }>('echo', { value: 'hi' });
        expect(echoed.value).toBe('hi');
        expect(result.handle.session.isReady).toBe(true);
        expect(harness.manager.listStates('ws-a')[0].status).toBe('ready');

        await harness.manager.dispose();
        expect(result.handle.session.isDisposed).toBe(true);
    });
});

describe('LanguageServerManager runtime preparation', () => {
    const nodePath = path.join(path.sep, 'usr', 'bin', 'node');

    /** A fake host where the workspace has both the server and TypeScript. */
    function typescriptDeps(workspaceRoot: string): PrepareDefinitionDeps {
        const root = path.resolve(workspaceRoot);
        const cli = path.join(root, 'node_modules', 'typescript-language-server', 'lib', 'cli.mjs');
        const manifest = path.join(root, 'node_modules', 'typescript', 'package.json');
        const tsserver = path.join(root, 'node_modules', 'typescript', 'lib', 'tsserver.js');
        const present = new Set([cli, manifest, tsserver]);
        return {
            exists: (candidate) => present.has(candidate),
            readJson: (file) => (file === manifest ? { version: '5.9.2' } : undefined),
            resolveBundled: () => undefined,
            nodePath,
        };
    }

    it('hands the session the resolved TypeScript runtime instead of the bare command', () => {
        const workspaceRoot = tempDir('coc-lsp-ts-repo-');
        const harness = createHarness([{ ...TYPESCRIPT_PRESET }], {
            prepareDeps: typescriptDeps(workspaceRoot),
        });
        const result = harness.manager.acquire({
            workspaceId: 'ws-a',
            workspaceRoot,
            editingSessionId: 'browser-1',
            relativePath: 'src/index.ts',
        });

        expect(result.ok).toBe(true);
        const sessionOptions = harness.created[0];
        expect(sessionOptions.definition.command).toBe(nodePath);
        expect(sessionOptions.definition.args[0]).toContain('typescript-language-server');
        expect(sessionOptions.definition.initializationOptions).toEqual({
            tsserver: { path: path.join(path.resolve(workspaceRoot), 'node_modules', 'typescript', 'lib', 'tsserver.js') },
        });
        expect(sessionOptions.runtimeLabel).toBe('Server: workspace \u00b7 TypeScript 5.9.2: workspace');
        expect(sessionOptions.commandLabel).toBe('typescript-language-server');
        // The state a browser may see names the toolchain, never a host path.
        const state = harness.manager.listStates()[0];
        expect(state.runtime).toBe('Server: workspace \u00b7 TypeScript 5.9.2: workspace');
        expect(JSON.stringify(state)).not.toContain('node_modules');
    });

    it('forwards Rust install guidance without exposing a host path', () => {
        const harness = createHarness([{ ...RUST_PRESET }], {
            prepareDeps: {
                runRustupWhich: () => undefined,
                resolveOnPath: () => undefined,
            },
        });
        const result = harness.manager.acquire({
            workspaceId: 'ws-a',
            workspaceRoot: harness.workspaceRoot,
            editingSessionId: 'browser-1',
            relativePath: 'src/lib.rs',
        });

        expect(result.ok).toBe(true);
        expect(harness.created[0]).toMatchObject({
            commandLabel: 'rust-analyzer',
            runtimeLabel: 'Server: unavailable',
            unavailableDetail: 'Install with: rustup component add rust-analyzer',
        });
        expect(JSON.stringify(harness.manager.listStates())).not.toContain(harness.workspaceRoot);
    });

    it('applies definition request and idle timeouts to the session', () => {
        const harness = createHarness([{ ...CLANGD_PRESET }], {
            prepareDeps: {
                resolveOnPath: () => undefined,
                isExecutable: () => false,
                readDir: () => [],
            },
        });
        const result = harness.manager.acquire({
            workspaceId: 'ws-a',
            workspaceRoot: harness.workspaceRoot,
            editingSessionId: 'browser-1',
            relativePath: 'src/main.cpp',
        });

        expect(result.ok).toBe(true);
        expect(harness.created[0].requestTimeoutMs).toBe(120_000);
        expect(harness.created[0].idleTimeoutMs).toBe(30 * 60_000);
    });

    it('leaves a non-TypeScript definition exactly as configured', () => {
        const harness = createHarness();
        acquireTxt(harness, 'browser-1');

        const sessionOptions = harness.created[0];
        expect(sessionOptions.definition.command).toBe(process.execPath);
        expect(sessionOptions.definition.args).toEqual([FIXTURE_SERVER]);
        expect(sessionOptions.runtimeLabel).toBeUndefined();
        expect(sessionOptions.commandLabel).toBeUndefined();
        expect(sessionOptions.unavailableDetail).toBeUndefined();
    });
});
