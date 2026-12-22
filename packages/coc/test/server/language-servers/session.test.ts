/**
 * Process lifecycle for a language-server session: spawn from a structured
 * command vector, the initialize handshake, the concise status set, restart
 * backoff after a crash, and disposal after the idle interval.
 *
 * Every case runs against the real non-TypeScript fixture process, so a pass
 * here proves the lifecycle carries no language-specific behavior.
 */

import { type LanguageServerDefinition } from '@plusplusoneplusplus/coc-native';
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { LanguageServerSession } from '../../../src/server/language-servers/session';
import type { LanguageServerSessionState } from '@plusplusoneplusplus/coc-native';
import { safeRm } from '../../helpers/safe-rm';

const FIXTURE_SERVER = path.join(__dirname, 'fixtures', 'echo-language-server.mjs');

const sessions: LanguageServerSession[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
    await Promise.all(sessions.splice(0).map((session) => session.dispose()));
    for (const dir of tempDirs.splice(0)) {
        await safeRm(dir);
    }
});

function tempRoot(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-lsp-session-'));
    tempDirs.push(dir);
    return dir;
}

function fixtureDefinition(overrides: Partial<LanguageServerDefinition> = {}): LanguageServerDefinition {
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

function createSession(
    definition: LanguageServerDefinition,
    options: Partial<ConstructorParameters<typeof LanguageServerSession>[0]> = {},
): { session: LanguageServerSession; states: LanguageServerSessionState[]; errors: Error[] } {
    const states: LanguageServerSessionState[] = [];
    const errors: Error[] = [];
    const session = new LanguageServerSession({
        definition,
        rootPath: options.rootPath ?? tempRoot(),
        requestTimeoutMs: 5_000,
        startTimeoutMs: 5_000,
        ...options,
        onStateChange: (state) => states.push(state),
        onError: (error) => errors.push(error),
    });
    sessions.push(session);
    return { session, states, errors };
}

/** Polls until `check` holds, so tests never depend on a fixed sleep. */
async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
        if (Date.now() > deadline) {
            throw new Error('Timed out waiting for condition');
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

describe('LanguageServerSession startup', () => {
    it('spawns the definition command and completes the initialize handshake', async () => {
        const root = tempRoot();
        const { session, states } = createSession(
            fixtureDefinition({ initializationOptions: { flavor: 'generic' } }),
            { rootPath: root },
        );
        expect(session.status).toBe('disabled');

        await session.start();

        expect(session.status).toBe('ready');
        expect(session.isReady).toBe(true);
        expect(session.getState().serverName).toBe('echo-language-server');
        expect(session.getState().serverVersion).toBe('1.0.0');
        expect(session.getState().capabilities?.hoverProvider).toBe(true);
        expect(states.map((state) => state.status)).toEqual(['starting', 'ready']);
    });

    it('sends the resolved root as a file URI and forwards initializationOptions', async () => {
        const root = tempRoot();
        const { session } = createSession(fixtureDefinition({ initializationOptions: { flavor: 'generic' } }), {
            rootPath: root,
        });
        await session.start();

        const init = await session.sendRequest<{
            params: {
                rootUri: string;
                workspaceFolders: { uri: string; name: string }[];
                initializationOptions: unknown;
            };
            cwd: string;
        }>('getInit');

        const expectedUri = pathToFileURL(path.resolve(root)).href;
        expect(init.params.rootUri).toBe(expectedUri);
        expect(init.params.workspaceFolders).toEqual([{ uri: expectedUri, name: path.basename(root) }]);
        expect(init.params.initializationOptions).toEqual({ flavor: 'generic' });
        // The process runs in the project root, not CoC's working directory.
        expect(fs.realpathSync(init.cwd)).toBe(fs.realpathSync(root));
    });

    it('is idempotent: concurrent starts share one process', async () => {
        const { session, states } = createSession(fixtureDefinition());
        await Promise.all([session.start(), session.start(), session.start()]);
        expect(session.status).toBe('ready');
        expect(states.filter((state) => state.status === 'starting')).toHaveLength(1);
    });

    it('reports unavailable, not failed, when the executable is missing', async () => {
        const { session } = createSession(
            fixtureDefinition({ command: 'coc-language-server-that-does-not-exist', args: [] }),
            { startTimeoutMs: 2_000 },
        );
        await expect(session.start()).rejects.toThrow();
        await waitFor(() => session.status !== 'starting');
        expect(session.status).toBe('unavailable');
        expect(session.getState().detail).toContain('coc-language-server-that-does-not-exist');
    });

    it('fails when the process starts but never answers initialize', async () => {
        // A process that reads stdin forever and writes nothing back.
        const root = tempRoot();
        const { session } = createSession(
            fixtureDefinition({ command: process.execPath, args: ['-e', 'process.stdin.resume()'] }),
            { rootPath: root, startTimeoutMs: 250 },
        );
        await expect(session.start()).rejects.toThrow();
        expect(session.status).toBe('timeout');
        expect(session.getState().detail).toMatch(/initialization timed out/);
        // A failed handshake must not leave a process holding the workspace.
        expect(() => fs.rmSync(root, { recursive: true, force: true })).not.toThrow();
    });

    it('reports initialization stderr without exposing absolute paths or environment values', async () => {
        const privatePath = path.join(tempRoot(), 'secret', 'toolchain');
        const { session } = createSession(
            fixtureDefinition({
                command: process.execPath,
                args: ['-e', `console.error(${JSON.stringify(`failed at ${privatePath} TOKEN=private`)}); process.exit(2)`],
            }),
            { startTimeoutMs: 1_000 },
        );

        await expect(session.start()).rejects.toThrow();
        expect(session.getState().detail).toContain('failed at [path]');
        expect(session.getState().detail).toContain('[environment value]');
        expect(session.getState().detail).not.toContain(privatePath);
        expect(session.getState().detail).not.toContain('private');
    });

    it('recovers after a missing Rust component is installed and Retry is used', async () => {
        const root = tempRoot();
        const installed = path.join(root, 'installed');
        const script = [
            `if (!require('fs').existsSync(${JSON.stringify(installed)})) {`,
            'console.error("rust-analyzer is not installed for the active toolchain");',
            'process.exit(1);',
            '} else {',
            `import(${JSON.stringify(pathToFileURL(FIXTURE_SERVER).href)});`,
            '}',
        ].join('');
        let discoveries = 0;
        const definition = fixtureDefinition({ command: process.execPath, args: ['-e', script] });
        const { session } = createSession(
            definition,
            {
                rootPath: root,
                unavailableDetail: 'rust-analyzer is not installed for the active toolchain',
                recoveryCommand: 'rustup component add rust-analyzer',
                prepareForStart: () => {
                    discoveries++;
                    return {
                        definition,
                        unavailableDetail: 'rust-analyzer is not installed for the active toolchain',
                        recoveryCommand: 'rustup component add rust-analyzer',
                    };
                },
            },
        );

        await expect(session.start()).rejects.toThrow();
        expect(session.getState()).toMatchObject({
            status: 'unavailable',
            recoveryCommand: 'rustup component add rust-analyzer',
        });

        fs.writeFileSync(installed, '');
        await session.restart();
        expect(session.status).toBe('ready');
        expect(session.getState().detail).toBeUndefined();
        expect(discoveries).toBe(2);
    });
});

describe('LanguageServerSession requests and notifications', () => {
    it('starts the server on demand for the first request', async () => {
        const { session } = createSession(fixtureDefinition());
        await expect(session.sendRequest('echo', { hello: 'world' })).resolves.toEqual({ hello: 'world' });
        expect(session.status).toBe('ready');
    });

    it('reports false for a notification sent while nothing is running', () => {
        const { session } = createSession(fixtureDefinition());
        expect(session.sendNotification('textDocument/didOpen', {})).toBe(false);
    });
});

describe('LanguageServerSession crash recovery', () => {
    it('restarts a crashed server while a reference is held and replays through onReady', async () => {
        const { session } = createSession(fixtureDefinition(), { restartBackoffMs: 10, maxRestarts: 3 });
        const readyCount: number[] = [];
        session.onReady(() => readyCount.push(Date.now()));
        const release = session.attach();
        await session.start();
        expect(readyCount).toHaveLength(1);

        session.sendNotification('crash');

        await waitFor(() => session.status === 'ready' && readyCount.length === 2);
        expect(session.getState().restarts).toBe(0);
        await expect(session.sendRequest('echo', { after: 'restart' })).resolves.toEqual({ after: 'restart' });
        release();
    });

    it('reports every state transition to onStateChange subscribers', async () => {
        // `starting`, `reconnecting` and `failed` have no handler of their own,
        // so without this subscription an editor status display could only ever
        // show `ready`.
        const { session } = createSession(fixtureDefinition());
        const seen: string[] = [];
        const unsubscribe = session.onStateChange((state) => seen.push(state.status));

        await session.start();
        expect(seen).toEqual(['starting', 'ready']);
        // The connection is live by the time `ready` is announced, so a
        // subscriber may send on it from the notification it just received.
        expect(session.isReady).toBe(true);

        await session.restart();
        expect(seen).toEqual(['starting', 'ready', 'disabled', 'starting', 'ready']);

        unsubscribe();
        await session.stop();
        expect(seen).toHaveLength(5);
    });

    it('keeps reporting state to the remaining subscribers when one throws', async () => {
        const { session, errors } = createSession(fixtureDefinition());
        session.onStateChange(() => { throw new Error('status display exploded'); });
        const seen: string[] = [];
        session.onStateChange((state) => seen.push(state.status));

        await session.start();

        expect(seen).toEqual(['starting', 'ready']);
        expect(errors.map((error) => error.message)).toContain('status display exploded');
    });
});

describe('LanguageServerSession reference counting and disposal', () => {
    it('keeps the process while referenced and stops it after the idle interval', async () => {
        const { session } = createSession(fixtureDefinition(), { idleTimeoutMs: 20 });
        const releaseA = session.attach();
        const releaseB = session.attach();
        await session.start();
        expect(session.referenceCount).toBe(2);

        releaseA();
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(session.status).toBe('ready');

        releaseB();
        await waitFor(() => session.status === 'disabled');
        expect(session.getState().detail).toMatch(/idle/i);
    });

    it('cancels a pending idle stop when a new reference arrives', async () => {
        const { session } = createSession(fixtureDefinition(), { idleTimeoutMs: 30 });
        const release = session.attach();
        await session.start();
        release();
        const second = session.attach();

        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(session.status).toBe('ready');
        second();
    });

    it('releasing the same reference twice does not double-decrement', async () => {
        const { session } = createSession(fixtureDefinition(), { idleTimeoutMs: 10_000 });
        const release = session.attach();
        session.attach();
        release();
        release();
        expect(session.referenceCount).toBe(1);
    });

    it('dispose stops the process, rejects pending work, and refuses to restart', async () => {
        const { session } = createSession(fixtureDefinition());
        await session.start();
        const pending = session.sendRequest('slow', {}).catch((error: Error) => error);
        await waitFor(() => session.getState().status === 'ready');

        await session.dispose();

        await expect(pending).resolves.toBeInstanceOf(Error);
        expect(session.isDisposed).toBe(true);
        expect(session.status).toBe('disabled');
        await expect(session.start()).rejects.toThrow(/disposed/);
    });

    it('keeps the new process alive when the previous one exits late after a restart', async () => {
        // Regression: the exit handler was shared across processes, so the old
        // child's `exit` disposed the connection its successor already owned.
        const { session } = createSession(fixtureDefinition());
        await session.start();
        await session.restart();
        await session.restart();

        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(session.status).toBe('ready');
        await expect(session.sendRequest('echo', { alive: true })).resolves.toEqual({ alive: true });
    });

    it('a request arriving while restart() is stopping the old process waits for the new one', async () => {
        // Regression: `stop()` clears the connection before it awaits the old
        // process's shutdown, so a request landing in that window launched a
        // second process of its own. `stop()` then finished by marking the
        // session `disabled` on top of that live process, and the browser —
        // which treats `disabled` as "not attached" — sat on "connecting…".
        const { session } = createSession(fixtureDefinition());
        const release = session.attach();
        await session.start();
        const seen: string[] = [];
        session.onStateChange((state) => seen.push(state.status));

        const restarting = session.restart();
        const reply = session.sendRequest('echo', { during: 'restart' });
        await restarting;

        await expect(reply).resolves.toEqual({ during: 'restart' });
        expect(session.status).toBe('ready');
        expect(session.getState().generation).toBe(2);
        expect(seen).toEqual(['disabled', 'starting', 'ready']);
        release();
    });
});

describe('LanguageServerSession priming', () => {
    const PRIME_URI = 'file:///prime/project/main.ts';

    function primingSession(uri = PRIME_URI) {
        let resolved = 0;
        const created = createSession(fixtureDefinition(), {
            primeDocument: () => {
                resolved++;
                return { uri, languageId: 'typescript', text: 'export {};\n' };
            },
        });
        return { ...created, resolveCount: () => resolved };
    }

    function openDocuments(session: LanguageServerSession): Promise<string[]> {
        return session.sendRequest<string[]>('getOpenDocuments');
    }

    it('opens the priming document before a workspace-scoped request', async () => {
        // Regression: `workspace/symbol` against a workspace nobody had opened
        // a file in reached a server with no project loaded, so Go To All
        // reported "No symbols found" for every query.
        const { session } = primingSession();
        await session.start();
        expect(await openDocuments(session)).toEqual([]);

        await session.sendRequest('workspace/symbol', { query: 'anything' });

        expect(await openDocuments(session)).toEqual([PRIME_URI]);
    });

    it('leaves requests that name their own document unprimed', async () => {
        const { session } = primingSession();
        await session.start();

        await session.sendRequest('echo', { query: 'anything' });

        expect(await openDocuments(session)).toEqual([]);
    });

    it('re-primes after a restart, because the new process knows no documents', async () => {
        const { session } = primingSession();
        await session.start();
        await session.sendRequest('workspace/symbol', { query: 'anything' });
        await session.restart();
        expect(await openDocuments(session)).toEqual([]);

        await session.sendRequest('workspace/symbol', { query: 'anything' });

        expect(await openDocuments(session)).toEqual([PRIME_URI]);
    });

    it('stays unprimed when the session has no priming document', async () => {
        const { session } = createSession(fixtureDefinition());
        await session.start();

        await session.sendRequest('workspace/symbol', { query: 'anything' });

        expect(await openDocuments(session)).toEqual([]);
    });
});
