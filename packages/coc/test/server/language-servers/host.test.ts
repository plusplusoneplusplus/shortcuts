/**
 * The native language-server host through its Node wrapper, against real
 * fixture processes: which sessions serve a document, their limits, their
 * lifecycle, the answers a server gets from the client, and the document
 * that primes a TypeScript project. The browser protocol itself is covered
 * over a real socket by `ws-bridge.test.ts`.
 */

import { languageServerConfigPath, languageServerPreset, type LanguageServerDefinition } from '@plusplusoneplusplus/coc-native';
import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { afterEach, describe, expect, it } from 'vitest';
import { browserDocumentUri, echoDefinition, FIXTURE_SERVER, HostClient, HostHarness, waitFor, type Message } from './host-harness';

const WS = 'ws-a';
let harness: HostHarness;

afterEach(() => harness?.dispose());

function start(
    definitions: LanguageServerDefinition[] = [echoDefinition()],
    options: ConstructorParameters<typeof HostHarness>[0] = {},
): { root: string; connect: (editingSessionId?: string) => HostClient } {
    harness = new HostHarness(options);
    harness.configure(WS, definitions);
    const root = harness.tempDir();
    fs.writeFileSync(path.join(root, 'notes.txt'), '');
    return { root, connect: (editingSessionId) => harness.connect(WS, root, editingSessionId) };
}

const ids = (attached: Message[]): string[] => attached.map((m) => m.definitionId);
const sessions = async (workspaceId?: string): Promise<number> => (await harness.host.listStates(workspaceId)).length;
/** A process that starts and dies, for definitions whose server does not matter. */
const dying = { command: process.execPath, args: ['-e', 'process.exit(3)'] };

describe('selection', () => {
    it('offers built-ins for new and stale disabled workspaces without rewriting config', async () => {
        const { root } = start([]);
        const stale = languageServerConfigPath(harness.dataDir, 'stale');
        fs.mkdirSync(path.dirname(stale), { recursive: true });
        const saved = JSON.stringify({ enabled: false, definitions: [{ ...languageServerPreset('rust'), ...dying, enabled: false }] });
        fs.writeFileSync(stale, saved);

        for (const workspaceId of ['new', 'stale']) {
            const client = harness.connect(workspaceId, root);
            expect(ids(await client.tryAttach('src/main.cpp'))).toEqual(['clangd', 'coc-symbols']);
            expect(ids(await client.tryAttach('src/main.rs'))).toEqual(['rust']);
        }
        expect(fs.existsSync(languageServerConfigPath(harness.dataDir, 'new'))).toBe(false);
        expect(fs.readFileSync(stale, 'utf8')).toBe(saved);
    });

    it('resolves the language id from the definition extension map', async () => {
        const { connect } = start([echoDefinition({
            filePatterns: ['**/*.{txt,note}'],
            languageIds: ['plaintext', 'markdown'],
            extensionLanguageIds: { '.note': 'markdown' },
        })]);
        const client = connect();
        expect((await client.attach('docs/a.note')).languageId).toBe('markdown');
        expect((await client.attach('docs/a.txt')).languageId).toBe('plaintext');
    });

    it('detects a workspace’s languages by its files, in priority order', async () => {
        const { root, connect } = start([
            echoDefinition({ id: 'fallback', priority: 10, filePatterns: ['**/*.fallback'] }),
            echoDefinition({ id: 'semantic', priority: 100, filePatterns: ['**/*.semantic'] }),
        ]);
        const client = connect();
        expect((await client.tryAttach())[0]).toMatchObject({ type: 'lsp-unavailable', reason: 'no-definition' });

        fs.writeFileSync(path.join(root, 'a.fallback'), '');
        fs.writeFileSync(path.join(root, 'a.semantic'), '');
        expect(ids(await client.tryAttach())).toEqual(['semantic', 'fallback']);
    });

    it('keeps a server that opts out of workspace symbols for documents only', async () => {
        const { connect } = start([echoDefinition({ workspaceSymbols: false })]);
        const client = connect();
        expect((await client.tryAttach())[0]).toMatchObject({ type: 'lsp-unavailable', reason: 'no-definition' });
        expect((await client.attach('notes.txt')).definitionId).toBe('echo');
    });
});

describe('session identity', () => {
    it('shares one session within an editing session, documents and workspace alike', async () => {
        const { connect } = start();
        const client = connect();
        const first = await client.attach('a.txt');
        expect((await client.attach('b.txt')).sessionKey).toBe(first.sessionKey);
        expect((await client.attach()).sessionKey).toBe(first.sessionKey);
        expect((await connect('browser-2').attach('a.txt')).sessionKey).not.toBe(first.sessionKey);
        expect(await sessions()).toBe(2);
    });

    it('shares a workspace-scoped session until two editing sessions open one document', async () => {
        const { connect } = start([echoDefinition({ sessionScope: 'workspace' })]);
        const [one, two] = [connect('browser-1'), connect('browser-2')];
        const shared = await one.attach('src/shared.txt');
        expect((await two.attach('src/other.txt')).sessionKey).toBe(shared.sessionKey);
        const conflicting = await two.attach('src/shared.txt');
        expect(conflicting.sessionKey).not.toBe(shared.sessionKey);

        two.detach(conflicting);
        one.detach(shared);
        expect((await two.attach('src/shared.txt')).sessionKey).toBe(shared.sessionKey);
    });

    it('gives each project root its own session', async () => {
        const { root, connect } = start();
        fs.mkdirSync(path.join(root, 'packages', 'app'), { recursive: true });
        fs.writeFileSync(path.join(root, 'packages', 'app', 'package.json'), '{}');
        const client = connect();
        await client.attach('notes.txt');
        await client.attach('packages/app/notes.txt');
        expect((await harness.host.listStates(WS)).map((s) => s.projectRoot).sort()).toEqual(['.', 'packages/app']);
    });

    it('roots Rust at the Cargo workspace and Python at the project', async () => {
        const { root, connect } = start([]);
        const files: Record<string, string> = {
            'cargo/Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
            'cargo/crates/one/Cargo.toml': '[package]\nname = "one"\n',
            'cargo/crates/two/Cargo.toml': '[package]\nname = "two"\n',
            'alone/Cargo.toml': '[package]\nname = "alone"\n',
            'py/one/pyproject.toml': '',
            'py/two/requirements.txt': '',
        };
        for (const [file, text] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
            fs.writeFileSync(path.join(root, file), text);
        }
        const client = connect();
        for (const file of [
            'cargo/crates/one/src/lib.rs', 'cargo/crates/two/src/lib.rs', 'alone/src/lib.rs',
            'py/one/src/main.py', 'py/one/src/helpers.py', 'py/two/main.py',
        ]) {
            await client.attach(file);
        }
        expect((await harness.host.listStates(WS)).map((s) => s.projectRoot).sort()).toEqual(['alone', 'cargo', 'py/one', 'py/two']);
    });
});

describe('capacity', () => {
    it('bounds one workspace at 8 sessions and the host at 24 by default', async () => {
        const { root } = start([]);
        for (const workspaceId of ['one', 'two', 'three', 'four']) {
            harness.configure(workspaceId, [echoDefinition(dying)]);
        }
        const attach = async (workspaceId: string, session: string): Promise<Message> =>
            (await harness.connect(workspaceId, root, session).tryAttach('a.txt'))[0];
        for (const workspaceId of ['one', 'two', 'three']) {
            for (let index = 0; index < 8; index++) {
                expect((await attach(workspaceId, `browser-${index}`)).type).toBe('lsp-attached');
            }
            expect(await attach(workspaceId, 'ninth')).toMatchObject({
                reason: 'capacity', detail: 'This repo is already running 8 language servers.',
            });
        }
        expect(await attach('four', 'browser')).toMatchObject({ type: 'lsp-unavailable', reason: 'capacity' });
        expect(await sessions()).toBe(24);
    });

    it('makes room by closing the least recently used session no document holds', async () => {
        const { connect } = start([echoDefinition()], { maxSessions: 2 });
        const one = connect('browser-1');
        const held = await one.attach('a.txt');
        const alsoHeld = await one.attach('b.txt');
        await connect('browser-2').attach('a.txt');
        const three = connect('browser-3');
        expect((await three.tryAttach('a.txt'))[0]).toMatchObject({ reason: 'capacity' });

        one.detach(held);
        one.detach(held);
        expect((await three.tryAttach('a.txt'))[0]).toMatchObject({ reason: 'capacity' });
        one.detach(alsoHeld);
        expect((await three.tryAttach('a.txt'))[0].type).toBe('lsp-attached');
        expect(await sessions()).toBe(2);
    });

    it('reads the limits live and never trims what runs', async () => {
        let [total, perWorkspace] = [1, 8];
        const { connect } = start([echoDefinition()], { maxSessions: () => total, maxSessionsPerWorkspace: () => perWorkspace });
        await connect('browser-1').attach('a.txt');
        expect((await connect('browser-2').tryAttach('a.txt'))[0]).toMatchObject({ reason: 'capacity' });
        total = 5;
        expect((await connect('browser-2').tryAttach('a.txt'))[0].type).toBe('lsp-attached');
        perWorkspace = 1;
        expect((await connect('browser-3').tryAttach('a.txt'))[0]).toMatchObject({ reason: 'capacity' });
        expect(await sessions()).toBe(2);
    });

    it('applies a definition’s own limit per workspace', async () => {
        const { root, connect } = start([echoDefinition({ maxSessions: 1 })]);
        harness.configure('ws-b', [echoDefinition({ maxSessions: 1 })]);
        await connect('browser-1').attach('a.txt');
        expect((await connect('browser-2').tryAttach('a.txt'))[0]).toMatchObject({ reason: 'capacity' });
        expect((await harness.connect('ws-b', root).tryAttach('a.txt'))[0].type).toBe('lsp-attached');
    });

    it('holds nothing when one of several definitions does not fit', async () => {
        const { connect } = start([echoDefinition({ id: 'one', priority: 100 }), echoDefinition({ id: 'two', priority: 50 })], { maxSessionsPerWorkspace: 1 });
        const client = connect();
        expect((await client.tryAttach('a.txt'))[0]).toMatchObject({ reason: 'capacity' });
        expect(await sessions()).toBeLessThanOrEqual(1);
    });
});

describe('configuration changes', () => {
    it('replaces only the sessions whose definition changed', async () => {
        const { root, connect } = start([echoDefinition(), echoDefinition({ id: 'log', filePatterns: ['**/*.log'] })]);
        harness.configure('ws-b', [echoDefinition()]);
        const client = connect();
        const changed = await client.attach('a.txt');
        const kept = await client.attach('a.log');
        await harness.connect('ws-b', root).attach('a.txt');

        harness.configure(WS, [
            echoDefinition({ args: [FIXTURE_SERVER, '--verbose'] }),
            echoDefinition({ id: 'log', filePatterns: ['**/*.log'] }),
            echoDefinition({ id: 'other', filePatterns: ['**/*.other'] }),
        ]);
        await harness.host.configChanged(WS);

        expect(client.received.filter((m) => m.type === 'lsp-detached')).toEqual([
            { type: 'lsp-detached', attachmentId: changed.attachmentId, reason: 'config-changed' },
        ]);
        expect((await harness.host.listStates(WS)).map((s) => s.definitionId)).toEqual(['log']);
        expect(await sessions('ws-b')).toBe(1);
        expect(kept.definitionId).toBe('log');
    });

    it('closes the session of a removed definition', async () => {
        const { connect } = start();
        const client = connect();
        await client.attach('a.txt');
        harness.configure(WS, []);
        await harness.host.configChanged(WS);
        expect(await sessions()).toBe(0);
        expect((await client.tryAttach('a.txt'))[0]).toMatchObject({ reason: 'no-definition' });
    });
});

describe('starting a server', () => {
    it('spawns it in the project root and completes the handshake', async () => {
        const { root, connect } = start([echoDefinition({ initializationOptions: { flavor: 'generic' } })]);
        const client = connect();
        const attached = await client.attach('notes.txt');
        const state = await client.status(attached, 'ready');
        expect(state).toMatchObject({ serverName: 'echo-language-server', serverVersion: '1.0.0', capabilities: { hoverProvider: true }, generation: 1, restarts: 0 });
        expect(client.states(attached).map((s) => s.status).filter((s) => s !== 'disabled')).toEqual(['starting', 'ready']);

        const init = await client.request<{ params: Record<string, any>; cwd: string }>(attached, 'getInit');
        expect(init.params.initializationOptions).toEqual({ flavor: 'generic' });
        expect(init.params.workspaceFolders).toHaveLength(1);
        expect(init.params.workspaceFolders[0].name).toBe(path.basename(root));
        expect(init.params.capabilities.workspace.semanticTokens).toEqual({ refreshSupport: true });
        expect(fs.realpathSync.native(init.cwd)).toBe(root);
    });

    it('reports a missing executable as unavailable, without host paths', async () => {
        const { root, connect } = start([echoDefinition({ command: 'coc-missing-language-server', args: [] })]);
        const client = connect();
        const state = await client.status(await client.attach('notes.txt'), 'unavailable');
        expect(state.detail).toContain('Executable not found: coc-missing-language-server');
        expect(JSON.stringify(state)).not.toContain(root);
    });

    it('times out a server that never answers initialize', async () => {
        const { connect } = start([echoDefinition({ args: ['-e', 'process.stdin.resume()'] })], { startTimeoutMs: 250 });
        const client = connect();
        const state = await client.status(await client.attach('notes.txt'), 'timeout');
        expect(state).toMatchObject({ generation: 0, detail: expect.stringMatching(/initialization timed out/) });
    });

    it('reports startup stderr without paths or environment values, and recovers on retry', async () => {
        const { root, connect } = start();
        const installed = path.join(root, 'installed');
        const script = `if (!require('fs').existsSync(${JSON.stringify(installed)})) {`
            + `console.error(${JSON.stringify(`failed at ${path.join(harness.dataDir, 'secret')} TOKEN=private`)}); process.exit(1);`
            + `} else { import(${JSON.stringify(pathToFileURL(FIXTURE_SERVER).href)}); }`;
        harness.configure(WS, [echoDefinition({ args: ['-e', script] })]);
        const client = connect();
        const attached = await client.attach('notes.txt');
        await waitFor(() => client.states(attached).some((s) => s.detail?.includes('failed at')), 'the startup error');
        const failed = client.states(attached).find((s) => s.detail?.includes('failed at'))!;
        expect(failed.detail).toContain('failed at [path]');
        expect(failed.detail).toContain('[environment value]');
        expect(failed.detail).not.toContain('private');

        fs.writeFileSync(installed, '');
        const [{ sessionId }] = await harness.host.listStates(WS);
        expect(await harness.host.retry(WS, sessionId)).toBe(true);
        expect(client.state(attached).status).toBe('ready');
        expect(client.state(attached).detail).toBeUndefined();
        expect(await harness.host.retry('ws-other', sessionId)).toBe(false);
    });
});

describe('a running server', () => {
    async function ready(definition = echoDefinition(), options = {}): Promise<{ client: HostClient; attached: Message; root: string }> {
        const { root, connect } = start([definition], options);
        const client = connect();
        const attached = await client.attach('notes.txt');
        await client.status(attached, 'ready');
        return { client, attached, root };
    }

    it('restarts after a crash with a new generation', async () => {
        const { client, attached } = await ready();
        client.notify(attached, 'crash');
        await client.status(attached, 'reconnecting');
        const state = await client.status(attached, 'ready');
        expect(state).toMatchObject({ generation: 2, restarts: 0 });
        expect(await client.request(attached, 'echo', { after: 'restart' })).toEqual({ after: 'restart' });
    });

    it('serves a request that arrives while the server restarts', async () => {
        const { client, attached } = await ready();
        const [{ sessionId }] = await harness.host.listStates(WS);
        const restarted = harness.host.retry(WS, sessionId);
        const reply = client.request(attached, 'echo', { during: 'restart' });
        expect(await restarted).toBe(true);
        expect(await reply).toEqual({ during: 'restart' });
        expect(client.state(attached)).toMatchObject({ status: 'ready', generation: 2 });
    });

    it('stops when idle, unless a document attaches again in time', async () => {
        const { client, attached } = await ready(echoDefinition(), { idleTimeoutMs: 200 });
        client.detach(attached);
        const again = await client.attach('notes.txt');
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect((await harness.host.listStates())[0].status).toBe('ready');

        client.detach(again);
        await waitFor(async () => (await harness.host.listStates())[0].status === 'disabled', 'the idle stop');
        expect((await harness.host.listStates())[0].detail).toMatch(/idle/i);
    });

    it('does not time out a request while the server is indexing', async () => {
        const { client, attached } = await ready(echoDefinition(), { requestTimeoutMs: 150 });
        expect(await client.request(attached, 'indexing', { delayMs: 500 })).toEqual({ indexed: true });
        expect((await client.exchange(attached, 'slow')).error).toBeDefined();
    });

    it('asks a document request again while the server gives up on it', async () => {
        const { client, attached } = await ready();
        expect(await client.request(attached, 'textDocument/hover', { key: 'modified', times: 2 })).toEqual({ asked: 3 });
        // ServerCancelled too.
        expect(await client.request(attached, 'textDocument/hover', { key: 'cancelled', times: 1, code: -32802 })).toEqual({ asked: 2 });
        // Five times again at most, then the browser hears why.
        expect((await client.exchange(attached, 'textDocument/hover', { key: 'stuck', times: 6 })).error).toMatchObject({ message: 'content modified' });
        // A request that may change something is never sent twice.
        expect((await client.exchange(attached, 'busy', { key: 'custom', times: 1 })).error).toMatchObject({ message: 'content modified' });
    });

    it('drops a request that is cancelled while it waits to be asked again', async () => {
        const { client, attached } = await ready();
        const id = 'request-waiting';
        client.send({ type: 'lsp-request', attachmentId: attached.attachmentId, id, method: 'textDocument/hover', params: { key: 'waiting', times: 1 } });
        await new Promise((resolve) => setTimeout(resolve, 100));
        client.send({ type: 'lsp-cancel', attachmentId: attached.attachmentId, id });
        const answer = await client.next((m) => m.type === 'lsp-response' && m.id === id, 'the cancelled answer');
        expect(answer.error).toMatchObject({ code: 'cancelled' });
        // The waiting request was never sent again.
        await new Promise((resolve) => setTimeout(resolve, 800));
        expect(await client.request(attached, 'textDocument/hover', { key: 'waiting', times: 1 })).toEqual({ asked: 2 });
    });

    it('answers the questions a server asks its client', async () => {
        const { client, attached, root } = await ready(echoDefinition({ settings: { echo: { level: 'verbose' } } }));
        const ask = (method: string, params?: unknown): Promise<{ value: any; error: { code: number } | null }> =>
            client.request(attached, 'ask', { method, params });

        expect(await ask('workspace/configuration', { items: [{ section: 'echo.level' }, { section: 'nope' }] }))
            .toEqual({ value: ['verbose', null], error: null });
        expect((await ask('workspace/workspaceFolders')).value).toEqual([expect.objectContaining({ name: path.basename(root) })]);
        expect((await ask('window/showDocument', { takeFocus: true })).error).toMatchObject({ code: -32601 });

        await ask('client/registerCapability', { registrations: [{ id: 'watch', method: 'workspace/didChangeWatchedFiles' }] });
        expect((await harness.host.listStates())[0]).toMatchObject({ dynamicRegistrations: [{ id: 'watch' }] });
        const [{ sessionId }] = await harness.host.listStates(WS);
        await harness.host.retry(WS, sessionId);
        expect((await harness.host.listStates())[0]).toMatchObject({ dynamicRegistrations: [] });
    });

    it('tells a server that asked about files changed on disk', async () => {
        const { client, attached, root } = await ready();
        const changes = (): Promise<{ uri: string; type: number }[]> => client.request(attached, 'getFileChanges');
        const change = async (file: string, type: number): Promise<void> => {
            const uri = browserDocumentUri(WS, file);
            await waitFor(async () => (await changes()).some((c) => c.uri === uri && c.type === type), `${file} ${type}`);
        };
        await client.request(attached, 'ask', {
            method: 'client/registerCapability',
            params: {
                registrations: [{
                    id: 'watch',
                    method: 'workspace/didChangeWatchedFiles',
                    registerOptions: { watchers: [{ globPattern: '**/*.txt' }] },
                }],
            },
        });
        // Watching starts in the background: write until the server hears of it.
        let writes = 0;
        await waitFor(async () => {
            fs.writeFileSync(path.join(root, 'notes.txt'), `write ${writes++}`);
            await new Promise((resolve) => setTimeout(resolve, 500));
            return (await changes()).length > 0;
        }, 'the first change');
        await change('notes.txt', 2);

        fs.mkdirSync(path.join(root, 'sub'));
        fs.writeFileSync(path.join(root, 'sub', 'new.txt'), '');
        fs.writeFileSync(path.join(root, 'sub', 'new.log'), '');
        await change('sub/new.txt', 1);
        fs.rmSync(path.join(root, 'sub'), { recursive: true });
        await change('sub/new.txt', 3);
        expect((await changes()).some((c) => c.uri.endsWith('.log'))).toBe(false);
    });
});

describe('a C# server CoC installed', () => {
    // The fake server is a shell script, which only POSIX runs without a shell.
    it.skipIf(process.platform === 'win32')('asks it for the diagnostics it never sends', async () => {
        harness = new HostHarness();
        const root = harness.tempDir();
        fs.writeFileSync(path.join(root, 'App.csproj'), '');
        fs.writeFileSync(path.join(root, 'Program.cs'), '');
        const server = path.join(harness.dataDir, 'language-servers', 'csharp', 'bin', 'roslyn-language-server');
        const script = path.resolve(__dirname, '../../../../coc-native/test/fixtures/lsp/pull-diagnostics-server.cjs');
        fs.mkdirSync(path.dirname(server), { recursive: true });
        fs.writeFileSync(server, `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`, { mode: 0o755 });

        const client = harness.connect(WS, root);
        const attached = (await client.tryAttach('Program.cs')).find((m) => m.definitionId === 'csharp')!;
        await client.status(attached, 'ready');
        const uri = browserDocumentUri(WS, 'Program.cs');
        client.notify(attached, 'textDocument/didOpen', {
            textDocument: { uri, languageId: 'csharp', version: 1, text: 'broken' },
        });
        const published = await client.next((m) => m.method === 'textDocument/publishDiagnostics', 'diagnostics');
        expect(published.params).toMatchObject({ uri, diagnostics: [{ message: 'broken' }] });
    });
});

describe('priming a TypeScript project', () => {
    it('opens a project file for a workspace query only while no editor document is open', async () => {
        const { root, connect } = start([]);
        // A preset is primed only while it runs its own command, which the
        // project can supply: the fixture stands in for its language server.
        const server = path.join(root, 'node_modules', 'typescript-language-server', 'lib');
        fs.mkdirSync(server, { recursive: true });
        fs.copyFileSync(FIXTURE_SERVER, path.join(server, 'cli.mjs'));
        fs.writeFileSync(path.join(root, 'tsconfig.json'), '{}');
        fs.writeFileSync(path.join(root, 'main.ts'), 'export {};\n');
        const client = connect();
        const attached = (await client.tryAttach()).find((m) => m.definitionId === 'typescript')!;
        await client.status(attached, 'ready');
        const open = (): Promise<string[]> => client.request(attached, 'getOpenDocuments');
        const query = (): Promise<unknown> => client.request(attached, 'workspace/symbol', { query: 'x' });
        const [prime, editor] = ['main.ts', 'editing.ts'].map((file) => pathToFileURL(path.join(root, file)).href);

        await client.request(attached, 'echo', {});
        expect(await open()).toEqual([]);
        await query();
        await query();
        expect(await open()).toEqual([prime]);

        client.notify(attached, 'textDocument/didOpen', { textDocument: { uri: browserDocumentUri(WS, 'editing.ts'), languageId: 'typescript', version: 1, text: '' } });
        await query();
        expect(await open()).toEqual([editor]);
        client.notify(attached, 'textDocument/didClose', { textDocument: { uri: browserDocumentUri(WS, 'editing.ts') } });
        await query();
        expect(await open()).toEqual([prime]);
    });
});
