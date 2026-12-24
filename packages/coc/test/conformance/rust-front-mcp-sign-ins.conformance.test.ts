/**
 * Signing in to an MCP server must be the same whoever keeps the sign-ins: this
 * process (default), or coc-server (COC_STORE_OWNER_MCP_SIGN_INS=server). Both
 * read the same config files, ask the scripted Copilot tool, and get the same
 * scripted Teams sign-in; what the tool was told must match too. This test
 * process stands in for the Node server. Nothing leaves this machine.
 */
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { createClient, ConnectError, createRouterTransport, type Client } from '@connectrpc/connect';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { InternalChannelClient, McpOauthManager } from '@plusplusoneplusplus/coc-native';
import { createCocClient, createCocTransport, ExtensionService, McpAuthStatus, type McpAuthRequest } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { CopilotCliClient } from '../../src/agents/copilot-cli/client';
import { agentLaunch } from '../../src/agents/server-agent-catalog';
import { loadDefaultMcpConfig, loadWorkspaceMcpConfig, type ISDKService } from '../../src/agents';
import { setFrontSecret } from '../../src/server/front';
import { createFrontEventHandler } from '../../src/server/front-events';
import { mcpSignInFrontRegistration } from '../../src/server/mcp-oauth/front-mcp-sign-ins';
import { createMcpOauthOps, type McpOauthOpsContext } from '../../src/server/mcp-oauth/mcp-oauth-ops';
import { pendingSignIn, type PendingSignIns } from '../../src/server/mcp-oauth/pending-sign-ins';
import { createMcpAuthRpcs } from '../../src/server/rpc/mcp-auth';
import { builtCocServer, rustFrontUnavailable } from './targets';

const why = rustFrontUnavailable();
const COPILOT = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/copilot/fake-cli.cjs');
const CHILD = path.resolve(__dirname, '../fixtures/codex-remote/front-child.cjs');
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const TEAMS_URL = 'https://teams.example/tenants/11111111-1111-4111-8111-111111111111/mcp';
const url = (name: string) => `https://${name}.example/mcp`;
const { COMPLETED, FAILED, PENDING } = McpAuthStatus;

type Owner = 'node' | 'server';
type Rpc = Client<typeof ExtensionService>;

describe.skipIf(why !== undefined)(`Rust front MCP sign-ins${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let home: string;
    let front: ChildProcess | undefined;
    let server: http.Server;
    let store: SqliteProcessStore;
    let channel: InternalChannelClient;
    const clients = {} as Record<Owner, Rpc>;
    const signIns = {} as Record<Owner, PendingSignIns>;
    /** What each side asked of the rest of the Node server. */
    const did: Record<Owner, unknown[]> = { node: [], server: [] };
    /** The scripted Teams sign-in: which requests still run, and how a start fails. */
    const teams = { waiting: new Set<string>(), fails: false };
    let up = false;
    let declined = 0;
    const saved = { ...process.env };
    const signedInFile = () => path.join(dir, 'signed-in');
    const tokens = () => path.join(home, '.copilot', 'mcp-oauth-config');

    const log = (owner: Owner) => path.join(dir, `${owner}.log`);
    const lines = (owner: Owner) => fs.existsSync(log(owner)) ? fs.readFileSync(log(owner), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line.replace(UUID, '<id>')) as { method?: string; params?: Record<string, unknown> }) : [];
    /** What a tool was told, but how often its servers were looked at. */
    const told = (owner: Owner) => {
        const said = lines(owner).filter(line => !['connect', 'session.mcp.list', 'runtime.shutdown'].includes(line.method ?? ''));
        // Node starts the tool in the repo's folder; coc-server names the folder to the session.
        for (const { params } of said) {delete params?.workingDirectory;}
        return said;
    };

    const env = (owner: Owner) => ({ ...process.env, FAKE_COPILOT_LOG: log(owner), FAKE_COPILOT_SIGNED_IN: signedInFile() }) as Record<string, string>;
    const copilot = {
        isAvailable: async () => ({ available: true }),
        createClient: async () => new CopilotCliClient({ command: process.execPath, args: [COPILOT], env: env('node') }),
        catalogLaunch: async () => agentLaunch(process.execPath, [COPILOT], env('server')),
    } as unknown as ISDKService;

    /** What the ops of `owner` are wired to. */
    const context = (owner: Owner): McpOauthOpsContext => ({
        dataDir: path.join(dir, 'data'), manager: signIns[owner], aiService: copilot,
        startTeamsOAuth: async (serverUrl, of) => {
            did[owner].push(['start', serverUrl, of?.workspaceId]);
            if (teams.fails) {throw new Error('secret detail');}
            const requestId = 'teams-1';
            teams.waiting.add(requestId);
            await signIns[owner].addPending({ requestId, serverName: 'Microsoft Teams', serverUrl, authorizationUrl: 'https://login.example', workspaceId: of?.workspaceId });
            return { requestId, authorizationUrl: 'https://login.example' };
        },
        cancelTeamsOAuth: id => { if (teams.waiting.has(id)) {did[owner].push(['cancel', id]);} },
        isTeamsOAuthPending: id => teams.waiting.has(id),
        store: { emitProcessEvent: (id: string, event: unknown) => { did[owner].push([id, event]); } } as unknown as McpOauthOpsContext['store'],
        executeFollowUp: async (id, message) => {
            did[owner].push(['send', id, message]);
            if (message === 'cannot be sent') {throw new Error('no');}
        },
        resolveWorkspaceRoot: async id => (await store.getWorkspaces()).find(w => w.id === id)?.rootPath,
        resolveWorkspaceServer: async (id, name) => {
            const root = (await store.getWorkspaces()).find(w => w.id === id)!.rootPath;
            return loadWorkspaceMcpConfig(root).mcpServers[name] ?? loadDefaultMcpConfig().mcpServers[name];
        },
    });

    const shape = (request: McpAuthRequest | undefined) => request && {
        ...request, id: request.id.replace(/^(oauth-.*-)\d+$/, '$1<now>'), createdAt: request.createdAt > 0n, updatedAt: request.updatedAt >= request.createdAt,
    };
    /** The same answer or error from both. */
    async function both<T>(call: (client: Rpc, owner: Owner) => Promise<T>, compare: (answer: T) => unknown = answer => answer): Promise<Record<Owner, T | string>> {
        const before = declined;
        const run = async (owner: Owner) => call(clients[owner], owner).catch((error: unknown) => ConnectError.from(error).message);
        const answers = { server: await run('server'), node: await run('node') };
        expect(declined, 'answered by coc-server').toBe(before);
        const seen = (answer: T | string) => typeof answer === 'string' ? answer : compare(answer);
        expect(seen(answers.server)).toEqual(seen(answers.node));
        expect(did.server).toEqual(did.node);
        return answers;
    }
    const add = async (entry: Parameters<PendingSignIns['addPending']>[0]) => {
        for (const all of Object.values(signIns)) {await all.addPending(entry);}
    };
    const create = (serverName: string, repoId = 'repo', force = false) =>
        both(client => client.createMcpAuthRequest({ serverName, repoId, force }), answer => [answer.alreadyAuthenticated, shape(answer.request)]);

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-mcp-sign-ins-')));
        home = path.join(dir, 'home');
        const [dataDir, repo] = [path.join(dir, 'data'), path.join(dir, 'repo')];
        for (const folder of [dataDir, tokens(), path.join(repo, '.vscode')]) {fs.mkdirSync(folder, { recursive: true });}
        // No sign-in or config of this machine is read.
        Object.assign(process.env, { HOME: home, USERPROFILE: home, COPILOT_HOME: path.join(dir, 'copilot') });
        const http1 = (name: string) => ({ type: 'http', url: url(name) });
        fs.writeFileSync(path.join(home, '.copilot', 'mcp-config.json'), JSON.stringify({ mcpServers: {
            everywhere: { ...http1('everywhere'), tools: ['one'] }, cached: http1('cached'), 'Microsoft Teams': { type: 'http', url: TEAMS_URL },
        } }));
        fs.writeFileSync(path.join(repo, '.vscode', 'mcp.json'), JSON.stringify({ servers: {
            local: { command: 'true' }, ...Object.fromEntries(['mine', 'broken', 'refuses', 'silent', 'broker', 'asks'].map(name => [name, http1(name)])),
        } }));

        const answer = createFrontEventHandler([{ queries: {
            'mcp-sign-in': body => mcpSignInFrontRegistration({ mcpSignIns: context('server') }).queries!['mcp-sign-in'](body),
            'mcp-teams-sign-in': body => mcpSignInFrontRegistration({ mcpSignIns: context('server') }).queries!['mcp-teams-sign-in'](body),
            'mcp-sign-in-completed': body => mcpSignInFrontRegistration({ mcpSignIns: context('server') }).queries!['mcp-sign-in-completed'](body),
        } }]);
        server = http.createServer((req, res) => {
            if (answer(req, res)) {return;}
            if (req.url?.includes('McpAuthRequest')) {declined++;}
            res.writeHead(req.url === '/api/health' && up ? 200 : 404, { 'content-type': 'application/json' });
            res.end('{}');
        });
        await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
        const info = path.join(dir, 'front.json');
        front = spawn(builtCocServer(), ['--port', '0', '--node', process.execPath, '--entry', CHILD], {
            env: {
                ...process.env, FRONT_INFO_FILE: info, FRONT_NODE_PORT: String((server.address() as AddressInfo).port),
                COC_STORE_OWNER_MCP_SIGN_INS: 'server', COC_STORE_OWNER_SQLITE: 'server', COC_SERVICE_OWNER_EXTENSION_SERVICE: 'server',
            },
            stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        front.stderr!.on('data', chunk => { stderr += String(chunk); });
        const said = (text: string) => vi.waitFor(() => {
            if (!stderr.includes(text)) {throw new Error(`coc-server did not say "${text}": ${stderr}`);}
        }, { timeout: 60_000, interval: 50 });
        await said('[coc-server] listening on');
        await vi.waitFor(() => fs.readFileSync(info, 'utf8'), { timeout: 60_000, interval: 50 });
        const found = JSON.parse(fs.readFileSync(info, 'utf8')) as { port: number; secret: string };
        setFrontSecret(found.secret);
        channel = new InternalChannelClient(found);
        // As `coc serve` does before it opens the database.
        await channel.call('sqlite', 'open', { dataDir });
        up = true;
        await said('[coc-server] ready');

        store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        await store.registerWorkspace({ id: 'repo', name: 'repo', rootPath: repo });
        const call = <T>(op: string, body: object) => channel.call<T>('mcp_sign_ins', op, body);
        const one = async (entry: Promise<object | null>) => { const known = await entry; return known ? pendingSignIn(known) : undefined; };
        signIns.node = new McpOauthManager();
        signIns.server = {
            addPending: async input => pendingSignIn(await call<object>('add', input)),
            getPending: id => one(call('get', { id })),
            listPending: async filter => (await call<object[]>('list', filter ?? {})).map(pendingSignIn),
            resolve: (id, status, error) => one(call('resolve', { id, status, error })),
            remove: id => call('remove', { id }),
            clear: () => { void call('clear', {}); },
        };
        clients.server = createCocClient(ExtensionService, createCocTransport({ baseUrl: /\[coc-server\] listening on (http:\/\/\S+)/.exec(stderr)![1] }));
        clients.node = createClient(ExtensionService, createRouterTransport(router => {
            router.service(ExtensionService, createMcpAuthRpcs(createMcpOauthOps(context('node'))));
        }));
    }, 120_000);

    afterEach(async () => {
        fs.writeFileSync(signedInFile(), '');
        // Every tool that was started for a sign-in is stopped once it is over.
        for (const owner of ['node', 'server'] as const) {
            const started = lines(owner).filter(line => line.method === 'session.create').length;
            await vi.waitFor(() => expect(lines(owner).filter(line => line.method === 'session.detach')).toHaveLength(started), { timeout: 15_000, interval: 100 });
            for (const { id } of await signIns[owner].listPending()) {await signIns[owner].remove(id);}
            fs.rmSync(log(owner), { force: true });
            did[owner].length = 0;
        }
        fs.rmSync(signedInFile());
        teams.waiting.clear();
        teams.fails = false;
    }, 40_000);

    afterAll(async () => {
        setFrontSecret(undefined);
        if (front && front.exitCode === null) {
            const exited = new Promise(resolve => front!.once('exit', resolve));
            front.kill('SIGTERM');
            await exited;
        }
        server?.closeAllConnections();
        await new Promise(resolve => { server ? server.close(resolve) : resolve(undefined); });
        store?.close();
        process.env = saved;
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }, 60_000);

    it('lists and reads the requests, a chat\'s only for that chat', async () => {
        await add({ requestId: 'one', serverName: 's', serverUrl: url('s'), workspaceId: 'w', processId: 'c', authorizationUrl: 'https://login.example' });
        await add({ requestId: 'two', serverName: 's', serverUrl: url('s'), workspaceId: 'w' });
        for (const all of Object.values(signIns)) {await all.resolve('two', 'failed', 'denied');}
        const list = (filter: { status?: McpAuthStatus; repoId?: string; chatId?: string }) =>
            both(client => client.listMcpAuthRequests(filter), answer => answer.requests.map(shape));
        const ids = async (filter: Parameters<typeof list>[0]) => ((await list(filter)).server as { requests: McpAuthRequest[] }).requests.map(r => r.id).sort();
        expect(await ids({})).toEqual(['one', 'two']);
        expect(await ids({ status: PENDING })).toEqual(['one']);
        expect(await ids({ status: FAILED, repoId: 'w' })).toEqual(['two']);
        expect(await ids({ chatId: 'c' })).toEqual(['one']);
        expect(await ids({ repoId: 'x' })).toEqual([]);
        const get = (id: string, repoId = '', chatId = '') => both(client => client.getMcpAuthRequest({ id, repoId, chatId }), answer => shape(answer.request));
        expect((await get('one', 'w', 'c')).server).toMatchObject({ request: { chatId: 'c', authorizationUrl: 'https://login.example' } });
        await get('two');
        for (const [id, repoId, chatId] of [['one', 'w', ''], ['one', '', 'c'], ['one', 'w', 'x'], ['none', '', '']]) {
            expect((await get(id, repoId, chatId)).server).toBe('[not_found] Pending OAuth request not found');
        }
    });

    it('finishes a request, tells its chat and sends the message again', async () => {
        const update = (request: { id: string; status?: McpAuthStatus; error?: string; retry?: boolean; repoId?: string; chatId?: string }) =>
            both(client => client.updateMcpAuthRequest(request), answer => [answer.retryEnqueued, shape(answer.request)]);
        for (const [requestId, originalMessage] of [['a', 'hello'], ['b', 'cannot be sent'], ['c', undefined]] as const) {
            await add({ requestId, serverName: 's', serverUrl: url('s'), workspaceId: 'w', processId: 'chat', originalMessage });
        }
        expect((await update({ id: 'a', retry: true, repoId: 'w', chatId: 'other' })).server).toContain('not_found');
        expect((await update({ id: 'a', retry: true, repoId: 'w', chatId: 'chat' })).server).toMatchObject({ retryEnqueued: true, request: { status: COMPLETED } });
        expect(did.server).toContainEqual(['send', 'chat', 'hello']);
        expect((await update({ id: 'b', retry: true })).server).toMatchObject({ retryEnqueued: false, request: { status: COMPLETED } });
        expect((await update({ id: 'c', retry: true })).server).toMatchObject({ retryEnqueued: false });
        expect((await update({ id: 'c', status: FAILED, error: 'denied' })).server).toMatchObject({ request: { status: FAILED, error: 'denied' } });
        await update({ id: 'c', status: COMPLETED, error: 'ignored' });
        expect((await update({ id: 'c' })).server).toBe('[invalid_argument] status must be COMPLETED or FAILED');
        expect((await update({ id: 'c', status: PENDING })).server).toContain('invalid_argument');
        expect((await update({ id: 'none', status: COMPLETED })).server).toContain('not_found');
        const remove = (id: string, repoId = '', chatId = '') => both(client => client.deleteMcpAuthRequest({ id, repoId, chatId }));
        expect((await remove('a', 'w', 'other')).server).toContain('not_found');
        expect((await remove('a', 'w', 'chat')).server).toEqual(expect.not.stringContaining('not_found'));
        expect((await remove('a')).server).toContain('not_found');
    });

    it('starts a sign-in through Copilot and notices when it is done', async () => {
        const { server: started } = await create('mine');
        expect(started).toMatchObject({ alreadyAuthenticated: false, request: { serverName: 'mine', repoId: 'repo', authorizationUrl: 'https://sign-in.example/mine', status: PENDING } });
        expect(told('server')).toEqual(told('node'));
        expect(told('server').map(line => line.method)).toEqual(['session.create', 'session.mcp.oauth.login']);
        expect(lines('server').find(line => line.method === 'session.create')!.params!.workingDirectory).toBe(path.join(dir, 'repo'));
        const statuses = async () => Promise.all((['node', 'server'] as const).map(async owner => (await signIns[owner].listPending()).map(entry => [entry.serverUrl, entry.status])));
        expect(await statuses()).toEqual([[[url('mine'), 'pending']], [[url('mine'), 'pending']]]);
        fs.writeFileSync(signedInFile(), '');
        await vi.waitFor(async () => expect(await statuses()).toEqual([[[url('mine'), 'completed']], [[url('mine'), 'completed']]]), { timeout: 10_000, interval: 100 });
    }, 40_000);

    it('takes a server of the global config, and asks for a new sign-in', async () => {
        expect((await create('everywhere', '', true)).server).toMatchObject({ request: { authorizationUrl: 'https://sign-in.example/everywhere' } });
        expect(told('server')).toEqual(told('node'));
        expect(told('server')[1].params).toMatchObject({ serverName: 'everywhere', forceReauth: true });
    }, 40_000);

    it('needs no sign-in with a saved token, or when Copilot signed in by itself', async () => {
        const save = () => {
            fs.writeFileSync(path.join(tokens(), 'h.json'), JSON.stringify({ serverUrl: url('cached') }));
            fs.writeFileSync(path.join(tokens(), 'h.tokens.json'), JSON.stringify({ accessToken: 'fixture', expiresAt: Math.floor(Date.now() / 1000) + 3600 }));
        };
        save();
        expect((await create('cached')).server).toMatchObject({ alreadyAuthenticated: true });
        expect(told('server')).toEqual([]);
        // Each forgets the saved token first when a new sign-in is asked for.
        for (const owner of ['server', 'node'] as const) {
            save();
            expect((await clients[owner].createMcpAuthRequest({ serverName: 'cached', force: true })).request?.status).toBe(PENDING);
            expect(fs.readdirSync(tokens())).toEqual([]);
        }
        expect((await create('broker')).server).toMatchObject({ alreadyAuthenticated: true });
    }, 40_000);

    it('waits for one that only says that it needs a sign-in', async () => {
        expect((await create('asks')).server).toMatchObject({ request: { id: 'asked-1', authorizationUrl: '' } });
    }, 40_000);

    it('says why a sign-in cannot start', async () => {
        const errors: [name: string, repoId: string, error: string][] = [
            ['', 'repo', 'server_name is required'], ['mine', 'none', 'Workspace not found'], ['mine', '', 'MCP server "mine" not found in config'],
            ['nowhere', 'repo', 'not found in config'], ['local', 'repo', 'MCP server "local" is stdio; only HTTP/SSE servers use OAuth'],
            ['broken', 'repo', 'cannot start OAuth in state "failed"'], ['refuses', 'repo', 'OAuth login request failed: no sign-in here'],
            ['silent', 'repo', 'no valid token is cached'],
        ];
        for (const [name, repoId, error] of errors) {expect((await create(name, repoId)).server).toContain(error);}
        expect(await signIns.server.listPending()).toEqual([]);
    }, 40_000);

    it('signs in to Teams with CoC\'s own account, never through Copilot', async () => {
        expect((await create('Microsoft Teams')).server).toMatchObject({ request: { id: 'teams-1', authorizationUrl: 'https://login.example' } });
        expect(did.server).toEqual([['start', TEAMS_URL, 'repo']]);
        expect(told('server')).toEqual([]);
        const finish = (status: McpAuthStatus, retry = false, id = 'teams-1') => both(client => client.updateMcpAuthRequest({ id, status, retry }), answer => shape(answer.request));
        const waits = '[failed_precondition] Teams native sign-in has not completed';
        expect((await finish(COMPLETED)).server).toBe(waits);
        teams.waiting.clear();
        // Its flow ended, but left no account.
        expect((await finish(COMPLETED)).server).toBe(waits);
        expect((await finish(COMPLETED, true)).server).toBe(waits);
        teams.waiting.add('teams-1');
        expect((await finish(FAILED)).server).toMatchObject({ request: { status: FAILED } });
        await both(client => client.deleteMcpAuthRequest({ id: 'teams-1' }));
        expect(did.server.filter(what => (what as string[])[0] === 'cancel')).toHaveLength(2);
        teams.fails = true;
        expect((await create('Microsoft Teams', '', true)).server).toBe('[internal] Teams authentication failed');

        await add({ requestId: 'messaging', serverName: 'Teams messaging', serverUrl: 'teams-messaging' });
        expect((await finish(COMPLETED, false, 'messaging')).server).toBe(waits);
        for (const all of Object.values(signIns)) {await all.resolve('messaging', 'completed');}
        expect((await finish(COMPLETED, true, 'messaging')).server).toMatchObject({ request: { status: COMPLETED } });
    }, 40_000);
});
