/**
 * ExtensionService's language server calls and its list of canvas extensions
 * must be the same whichever way a call comes: straight to coc-server, or
 * through its Node server (`?node`), as from a phone. The files that are saved
 * must match too; a snapshot keeps the answers of the saves. The sessions run in one of the two
 * servers (COC_STORE_OWNER_LANGUAGE_SERVERS) and are shared by both; editors
 * must see the same wherever they run. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { JsonObject } from '@bufbuild/protobuf';
import { ExtensionService, ProjectService, SettingService } from '@plusplusoneplusplus/coc-api';
import { createRepoGroup, languageServerConfigPath } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { expectLogged, loggedAnswer } from './answer-log';
import { oneServiceAnswer, sameServiceAnswer } from './front-parity';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();

const ECHO_SERVER = path.join(__dirname, '../server/language-servers/fixtures/echo-language-server.mjs');

interface Session { id: string; definitionId: string; status: string; lastAttemptAt?: string }
interface Answer { languageServers?: JsonObject & { installable: string[]; sessions?: Session[] }; code?: string; message?: string }
interface Extensions { extensions?: { id: string }[]; code?: string }

/** Answers of two restarts differ in when they ran. */
const untimed = (body: unknown) => JSON.parse(JSON.stringify(body).replace(/"lastAttemptAt":"[^"]+"/g, '"lastAttemptAt":"then"')) as Answer;

/** What editors saw, by the server that ran the sessions. */
const seen: Record<string, unknown> = {};

describe.skipIf(why !== undefined).each(['node', 'server'])(`Rust front extensions, language servers in %s${why ? ` [skipped: ${why}]` : ''}`, owner => {
    let front: RustFront;
    let dir: string;
    let home: string;
    let repoId: string;
    let root: string;
    const sockets: WebSocket[] = [];
    const saves: string[] = [];

    const same = <T = Answer>(method: string, request: object) => sameServiceAnswer<T>(front.url, ExtensionService, method, request);
    const one = async (method: string, request: object, node: boolean) => {
        const { status, body, byFront } = await oneServiceAnswer(front.url, ExtensionService, method, request, node);
        expect(byFront).toBe(!node);
        return { status, body: body as Answer };
    };
    const get = async (id = repoId) => (await same('getLanguageServers', { repoId: id })).languageServers!;
    /** Runs a change through Node, then straight from the same start; the answers and the saved files must match. */
    async function save(request: JsonObject): Promise<Answer> {
        const file = languageServerConfigPath(front.dataDir, repoId);
        const read = () => fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : undefined;
        const before = read();
        const fromNode = await one('updateLanguageServers', { repoId, ...request }, true);
        const saved = read();
        if (before === undefined) {fs.rmSync(file, { force: true });} else {fs.writeFileSync(file, before);}
        const fromRust = await one('updateLanguageServers', { repoId, ...request }, false);
        expect(fromRust).toEqual(fromNode);
        expect(JSON.stringify(fromRust.body)).toBe(JSON.stringify(fromNode.body));
        expect(read()).toBe(saved);
        const { status, body: { languageServers, details, ...error } } = fromRust;
        // A detail's encoded bytes hold this machine's paths; what they say is in `debug`.
        const said = (details as { debug: JsonObject }[] | undefined)?.map(detail => detail.debug);
        // Without what depends on the tools this machine has, and on CoC's presets.
        const { definitions, searchPaths, disabled, warnings } = languageServers ?? {};
        saves.push(loggedAnswer(JSON.stringify(request), status, JSON.stringify({ ...error, details: said, definitions, searchPaths, disabled, warnings }), { [process.execPath]: 'NODE', [ECHO_SERVER]: 'ECHO' }));
        return fromRust.body;
    }
    async function sessions(check: (sessions: Session[]) => boolean): Promise<Session[]> {
        for (const deadline = Date.now() + 20_000; ;) {
            const { body } = await one('getLanguageServers', { repoId }, true);
            const found = body.languageServers!.sessions ?? [];
            if (check(found)) {return found;}
            if (Date.now() > deadline) {throw new Error(`sessions: ${JSON.stringify(found)}`);}
            await new Promise(resolve => setTimeout(resolve, 50));
        }
    }
    /** Opens a file in an editor, which starts its language server. */
    async function open(file: string): Promise<void> {
        fs.writeFileSync(path.join(root, file), 'x\n');
        const socket = new WebSocket(`${front.url.replace('http', 'ws')}/ws/language-server?workspaceId=${encodeURIComponent(repoId)}&editingSessionId=${file}`);
        sockets.push(socket);
        await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
        socket.send(JSON.stringify({ type: 'lsp-attach', requestId: file, path: file }));
    }
    const fixture = (over: JsonObject = {}): JsonObject => ({
        id: 'fixture', displayName: 'Fixture', languageIds: ['fixture'], filePatterns: ['**/*.fixture'],
        command: process.execPath, args: [ECHO_SERVER], rootMarkers: [], ...over,
    });

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-extensions-')));
        [home, root] = [path.join(dir, 'home'), path.join(dir, 'repo')];
        const bin = path.join(dir, 'bin');
        for (const folder of [home, root, bin]) {fs.mkdirSync(folder, { recursive: true });}
        // A package manager that installs the echo server, or fails when told to.
        fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh
[ -e "${home}/npm-fails" ] && { echo "npm error offline" >&2; exit 7; }
root="$3"; mkdir -p "$root/node_modules/.bin"
printf '#!/bin/sh\\nexec "${process.execPath}" "${ECHO_SERVER}"\\n' > "$root/node_modules/.bin/yaml-language-server"
chmod +x "$root/node_modules/.bin/yaml-language-server"
`, { mode: 0o755 });
        front = await startRustFront('127.0.0.1', {
            COC_SERVICE_OWNER_EXTENSION_SERVICE: 'server', COC_STORE_OWNER_LANGUAGE_SERVERS: owner, HOME: home, USERPROFILE: home,
            PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        });
        const projects = createClient(ProjectService, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));
        repoId = (await projects.createRepo({ rootPath: root, name: 'extensions' })).repo!.id;
    }, 90_000);

    afterAll(async () => {
        for (const socket of sockets) {socket.close();}
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('read and save a configuration', async () => {
        expect(await get()).toMatchObject({ status: 'missing' });
        await get('unknown');
        expect(await same('getLanguageServers', {})).toMatchObject({ message: 'repo_id is required' });

        const definition = fixture({
            settings: { z: { b: 1, a: [{ d: null, c: 1.5 }] }, 10: 'ten', y: 'é "x"', 9: true, a: {} },
            initializationOptions: { second: 2, first: [] },
        });
        const saved = await save({ languageServers: { definitions: [definition], searchPaths: ['~/bin'], disabled: ['rust', 'nope'] } });
        expect(Object.keys((saved.languageServers!.definitions as JsonObject[])[0].settings!)).toEqual(['9', '10', 'z', 'y', 'a']);
        await get();
        await save({ languageServers: { disabled: ['go'] }, updateMask: 'disabled' });
        await save({ languageServers: { searchPaths: ['/opt/x'], disabled: ['rust'] }, updateMask: 'searchPaths' });
        await save({ updateMask: 'definitions' });
        await save({ languageServers: { definitions: [definition, fixture({ id: 'go', command: 'my-gopls' })] }, updateMask: 'definitions,disabled' });

        const refused = await save({ languageServers: { definitions: [{ id: 'BAD ID' }, {}], searchPaths: ['relative'], disabled: ['a b'] } });
        expect(refused).toMatchObject({ code: 'invalid_argument', message: 'Invalid language-server configuration' });
        for (const request of [{ updateMask: 'status,sessions' }, { updateMask: 'status', repoId: '' }, { repoId: '' }]) {
            expect(await save(request)).toHaveProperty('code', 'invalid_argument');
        }
        await get();

        fs.writeFileSync(languageServerConfigPath(front.dataDir, repoId), '{nope');
        expect(await get()).toMatchObject({ status: 'invalid' });
        await save({ languageServers: { disabled: ['go'] }, updateMask: 'disabled' });
        await save({});
        expectLogged(saves);
    }, 60_000);

    it('keep every change made at the same time', async () => {
        await one('updateLanguageServers', { repoId, languageServers: { definitions: [fixture()] } }, true);
        const changes = [
            { languageServers: { searchPaths: ['/opt/a'] }, updateMask: 'searchPaths' }, { languageServers: { disabled: ['go'] }, updateMask: 'disabled' },
        ];
        await Promise.all(changes.map((change, i) => one('updateLanguageServers', { repoId, ...change }, i === 0)));
        expect(await get()).toMatchObject({ definitions: [{ id: 'fixture' }], searchPaths: ['/opt/a'], disabled: ['go'] });
    }, 60_000);

    it('show and restart sessions, and stop those whose definition changed', async () => {
        await save({ languageServers: { definitions: [fixture({ command: 'no-such-language-server' })] } });
        await open('a.fixture');
        const [{ id }] = await sessions(all => ['unavailable', 'failed'].includes(all[0]?.status));
        expect((await get()).sessions).toHaveLength(1);

        const restarts = [await one('retryLanguageServer', { repoId, sessionId: id }, true), await one('retryLanguageServer', { repoId, sessionId: id }, false)];
        expect(untimed(restarts[1])).toEqual(untimed(restarts[0]));
        expect(await same('retryLanguageServer', { repoId, sessionId: 'gone' })).toMatchObject({ code: 'not_found' });
        expect(await same('retryLanguageServer', { repoId })).toMatchObject({ message: 'sessionId is required' });
        expect(await same('retryLanguageServer', { sessionId: id })).toMatchObject({ message: 'repo_id is required' });

        await one('updateLanguageServers', { repoId, languageServers: { definitions: [fixture()] } }, false);
        await sessions(all => all.length === 0); // Stopped, as the editor opens it again.
        await open('b.fixture');
        await sessions(all => all[0]?.status === 'ready');
        expect((await get()).sessions).toMatchObject([{ definitionId: 'fixture', status: 'ready' }]);
    }, 60_000);

    it.skipIf(process.platform === 'win32')('install a server and start the sessions that waited for it', async () => {
        for (const request of [{ repoId, definitionId: 'no-such-server' }, { repoId }, { definitionId: 'yaml' }]) {
            expect(await same('installLanguageServer', request)).toHaveProperty('code', 'invalid_argument');
        }
        await open('a.yaml');
        await sessions(all => all.some(s => s.definitionId === 'yaml' && s.status !== 'starting'));
        expect((await get()).installable).toContain('yaml');

        fs.writeFileSync(path.join(home, 'npm-fails'), '');
        const failures = [await one('installLanguageServer', { repoId, definitionId: 'yaml' }, true), await one('installLanguageServer', { repoId, definitionId: 'yaml' }, false)];
        expect(failures[1]).toEqual(failures[0]);
        expect(failures[1].body).toMatchObject({ code: 'internal' });
        fs.rmSync(path.join(home, 'npm-fails'));

        const { body } = await one('installLanguageServer', { repoId, definitionId: 'yaml' }, false);
        expect(body.languageServers!.sessions).toContainEqual(expect.objectContaining({ definitionId: 'yaml', status: 'ready' }));
        // Nothing is restarted now: the server runs.
        expect(await one('installLanguageServer', { repoId, definitionId: 'yaml' }, true)).toEqual({ status: 200, body });
    }, 60_000);

    it('serve editors the same, whichever server lets them in', async () => {
        await one('updateLanguageServers', { repoId, languageServers: { definitions: [fixture()] } }, false);
        fs.writeFileSync(path.join(root, 'c.fixture'), 'x\n');
        /** Sends each message once the one before was answered; answers all that came, without its random parts. */
        const talk = async (origin: string, query: string, ...messages: [JsonObject, string][]) => {
            const socket = new WebSocket(`${front.url.replace('http', 'ws')}/ws/language-server?${query}`, { origin });
            sockets.push(socket);
            const got: JsonObject[] = [];
            const closed = new Promise<object>(resolve => { socket.once('close', (code, reason) => resolve({ code, reason: String(reason) })); });
            socket.on('message', data => { got.push(JSON.parse(String(data))); });
            await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
            for (const [message, answer] of messages) {
                const attachmentId = got.find(m => m.type === 'lsp-attached')?.attachmentId;
                socket.send(JSON.stringify({ attachmentId, ...message }));
                await expect.poll(() => got.some(m => JSON.stringify(m).includes(answer)), { timeout: 20_000 }).toBe(true);
            }
            const end = messages.length ? undefined : await closed;
            socket.close();
            const names = new Map<string, string>();
            const text = JSON.stringify(got.filter(m => m.type !== 'lsp-status' && m.type !== 'lsp-notification'))
                .replaceAll(repoId, 'repo').replaceAll(path.basename(dir), 'dir').replace(/\b(first|other)\b/g, 'tab')
                .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, id => names.get(id) ?? names.set(id, `id${names.size}`).get(id)!)
                .replace(/"lastAttemptAt":"[^"]+"/g, '"lastAttemptAt":"then"');
            return { got: JSON.parse(text), end };
        };
        const editor = `workspaceId=${encodeURIComponent(repoId)}&editingSessionId=`;
        // coc-server leaves the second spelling of a loopback origin to Node.
        const [here, handedOn] = ['http://localhost:3000', 'http://LOCALHOST:3000'];
        const talks = [];
        for (const [tab, origin] of Object.entries({ first: here, other: handedOn })) {
            talks.push([
                await talk(origin, editor + tab,
                    [{ type: 'ping' }, 'pong'],
                    [{ type: 'lsp-attach', requestId: 'r', path: 'c.fixture' }, '"complete":true'],
                    [{ type: 'lsp-request', id: 'one', method: 'echo', params: { a: ['é'] } }, '"id":"one"'],
                    [{ type: 'lsp-request', id: 'two', method: 'fail' }, '"id":"two"'],
                    [{ type: 'lsp-attach', requestId: 'out', path: '../c.fixture' }, '"requestId":"out"']),
                await talk(origin, 'editingSessionId=x'),
                await talk(origin, 'workspaceId=none&editingSessionId=x'),
            ]);
        }
        expect(talks[1]).toEqual(talks[0]);
        expect(JSON.stringify(talks[0])).toContain('"é"');
        seen[owner] = talks[0];
        if (seen.node && seen.server) {expect(seen.server).toEqual(seen.node);}
        await expect(talk('http://evil.example', editor)).rejects.toThrow('403');
    }, 60_000);

    it('list canvas extensions', async () => {
        const extension = (folder: string, name: string, manifest?: string) => {
            fs.mkdirSync(path.join(folder, name), { recursive: true });
            fs.writeFileSync(path.join(folder, name, 'extension.mjs'), 'throw new Error("never run");\n');
            if (manifest !== undefined) {fs.writeFileSync(path.join(folder, name, 'package.json'), manifest);}
        };
        extension(path.join(root, '.github/extensions'), 'beta', '{"description":" Shows beta "}');
        extension(path.join(root, '.github/extensions'), 'alpha', '{broken');
        fs.mkdirSync(path.join(root, '.github/extensions/empty'));
        extension(path.join(home, '.copilot/extensions'), 'mine');
        const list = async (id: string) => (await same<Extensions>('listExtensions', { kinds: ['EXTENSION_KIND_CANVAS_EXTENSION'], repoId: id })).extensions?.map(e => e.id);
        const enable = async (enabled: boolean) => {
            const request = { scope: { kind: 'SETTING_SCOPE_KIND_SERVER' }, values: { 'canvasExtensions.enabled': enabled } };
            expect(await oneServiceAnswer(front.url, SettingService, 'updateSettings', request)).toMatchObject({ status: 200 });
        };

        await enable(false);
        expect(await list(repoId)).toBeUndefined();
        await enable(true);
        const own = ['alpha', 'beta'].map(name => `canvas-extension:${repoId}:${name}`);
        expect(await list(repoId)).toEqual([...own, 'canvas-extension:global:mine']);
        expect(await list('unknown')).toEqual(['canvas-extension:global:mine']);
        expect(await same<Extensions>('listExtensions', { kinds: ['EXTENSION_KIND_CANVAS_EXTENSION'] })).toMatchObject({ code: 'invalid_argument' });

        const store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        try {
            const group = await createRepoGroup(front.dataDir, store, { name: 'group', members: [repoId] });
            expect(await list(group.id)).toEqual([...own, 'canvas-extension:global:mine']);
        } finally {
            store.close();
        }
    }, 60_000);
});
