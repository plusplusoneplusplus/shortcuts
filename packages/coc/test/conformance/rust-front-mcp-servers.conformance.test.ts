/**
 * A repo's MCP servers must be the same whichever way a call comes: straight to
 * coc-server, or through its Node server (`?node`), as from a phone. The files
 * that are saved must match too; the snapshot keeps the answers. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ExtensionService, ProjectService } from '@plusplusoneplusplus/coc-api';
import { expectLogged, loggedAnswer } from './answer-log';
import { oneServiceAnswer, sameServiceAnswer } from './front-parity';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();
const KIND = 'EXTENSION_KIND_MCP_SERVER';

interface Server { name: string; enabled?: boolean; description?: string; mcp?: Record<string, unknown> }
interface Listed { extensions?: Server[]; mcpSources?: { scope: string; servers?: Server[]; error?: string }[]; mcpPolicy?: Record<string, unknown>; mcpMembersError?: string; code?: string; message?: string }

describe.skipIf(why !== undefined)(`Rust front MCP servers${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let dir: string;
    let global: string;
    let repo: string;
    let member: string;
    let project: string;
    let remote: http.Server;
    let remoteUrl: string;

    const own = (name: string) => path.join(dir, name, '.vscode', 'mcp.json');
    const read = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : undefined;
    const write = (file: string, content: unknown) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    };
    let log: string[] = [];
    const keep = (method: string, request: object, status: number, body: unknown) => log.push(loggedAnswer(`${method} ${JSON.stringify(request)}`, status, JSON.stringify(body), {
        [remoteUrl]: 'REMOTE', [process.execPath]: 'NODE', [front.dataDir]: 'DATA', [dir]: 'DIR', [project]: 'PROJECT', [repo]: 'REPO', [member]: 'MEMBER',
    }));
    beforeEach(() => { log = []; });
    // Paths and errors read differently on Windows.
    afterEach(() => expectLogged(log));
    async function same<T>(method: string, request: object): Promise<T> {
        const answer = await sameServiceAnswer<T>(front.url, ExtensionService, method, request);
        keep(method, request, 200, answer);
        return answer;
    }
    const list = (repoId: string, more: object = {}) => same<Listed>('listExtensions', { kinds: [KIND], repoId, refresh: true, ...more });
    const get = (repoId: string, name: string) => same<{ extension?: Server; code?: string }>('getExtension', { id: `mcp:${name}`, repoId });
    /** Runs a change through Node, then straight from the same start; the answers and every file must match. */
    async function change(method: string, request: object): Promise<{ code?: string; message?: string; extension?: { mcpPolicy?: object } }> {
        const files = [global, own('repo'), own('member'), path.join(front.dataDir, 'repos', repo, 'preferences.json')];
        const before = files.map(read);
        const run = async (node: boolean) => {
            const { status, body, byFront } = await oneServiceAnswer(front.url, ExtensionService, method, request, node);
            expect(byFront, `${method} ${JSON.stringify(request)}`).toBe(!node);
            return { status, body, files: files.map(read) };
        };
        const fromNode = await run(true);
        files.forEach((file, i) => {
            if (before[i] === undefined) {fs.rmSync(file, { force: true });} else if (read(file) !== before[i]) {fs.writeFileSync(file, before[i]!);}
        });
        expect(await run(false), `${method} ${JSON.stringify(request)}`).toEqual(fromNode);
        keep(method, request, fromNode.status, fromNode.body);
        return fromNode.body as object;
    }
    const install = (name: string, mcp: object, more: object = {}, repoId = repo) => change('installExtension', { kind: KIND, repoId, extension: { name, mcp, ...more } });
    const update = (name: string, updateMask: string, extension: object, repoId = repo) => change('updateExtension', { repoId, updateMask, extension: { id: `mcp:${name}`, ...extension } });
    const policy = (updateMask: string, mcpPolicy: object, repoId = repo) => change('updateExtension', { repoId, updateMask, extension: { kind: KIND, mcpPolicy } });

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-mcp-')));
        const home = path.join(dir, 'home');
        global = path.join(home, '.copilot', 'mcp-config.json');
        for (const name of ['home', 'repo', 'member']) {fs.mkdirSync(path.join(dir, name));}
        remote = http.createServer((_, res) => res.writeHead(401).end());
        await new Promise<void>(resolve => { remote.listen(0, '127.0.0.1', resolve); });
        remoteUrl = `http://127.0.0.1:${(remote.address() as AddressInfo).port}/mcp`;
        front = await startRustFront('127.0.0.1', {
            COC_SERVICE_OWNER_EXTENSION_SERVICE: 'server', COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_SETTINGS: 'server',
            HOME: home, USERPROFILE: home,
        });
        const projects = createClient(ProjectService, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));
        repo = (await projects.createRepo({ rootPath: path.join(dir, 'repo'), name: 'repo' })).repo!.id;
        member = (await projects.createRepo({ rootPath: path.join(dir, 'member'), name: 'member' })).repo!.id;
        project = (await projects.createProject({ name: 'both', repoIds: [repo, member] })).project!.id;
    }, 90_000);

    afterAll(async () => {
        await front?.close();
        remote?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('list the servers of a repo and of a project, and read one', async () => {
        expect((await list(repo)).extensions).toBeUndefined();
        write(global, { mcpServers: {
            github: { type: 'http', url: remoteUrl, headers: { A: 'secret' }, description: 'GitHub' }, shared: { command: 'global' }, 7: { command: 'seven' },
        } });
        write(own('repo'), { inputs: [], servers: {
            shared: { command: './run', args: ['--x', 'y'], env: { TOKEN: 'secret', B: '' }, description: 'Mine', toolScope: 'readonly' },
            off: { command: 'x', enabled: false }, broken: 3, odd: { type: 'ws', url: 'x' }, same: { command: 'npx', args: ['same'] },
        } });
        write(own('member'), { servers: { same: { command: 'npx', args: ['same'] }, shared: { command: 'other' }, only: { type: 'sse', url: remoteUrl } } });
        const listed = await list(repo);
        expect(listed.extensions!.map(s => [s.name, s.enabled === true, s.description])).toEqual([
            ['7', true, undefined], ['github', true, 'GitHub'], ['shared', true, 'Mine'], ['off', false, undefined], ['same', true, undefined],
        ]);
        const both = await list(project);
        expect(both.extensions!.find(s => s.name === 'shared')!.mcp).toMatchObject({ source: 'member', member: { workspaceId: repo }, conflicts: [{ workspaceId: member }] });
        expect(both.mcpSources!.map(s => s.scope)).toEqual(['global', 'workspace', 'member', 'member']);
        expect(JSON.stringify([listed, both])).not.toContain('secret');

        for (const name of ['shared', 'github', '7', 'off', 'odd', 'broken', 'gone']) {await get(repo, name);}
        expect((await get(repo, 'shared')).extension!.mcp).toMatchObject({ args: ['--x', 'y'], envKeys: ['TOKEN', 'B'], toolScope: 'readonly' });
        expect((await get(project, 'only')).extension!.mcp).toMatchObject({ source: 'member', member: { workspaceId: member } });
        for (const id of ['', 'unknown']) {
            expect(await list(id)).toHaveProperty('code');
            expect(await get(id, 'shared')).toHaveProperty('code');
        }
    }, 60_000);

    it('list what connecting to the servers gives', async () => {
        const server = path.join(dir, 'server.mjs');
        write(server, `import * as readline from 'readline';
readline.createInterface({ input: process.stdin }).on('line', line => {
    const { id, method } = JSON.parse(line);
    if (id === undefined) return;
    const result = method === 'initialize' ? { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
        : { tools: [{ name: 'z', description: 'Zed', inputSchema: { type: 'object', properties: { b: { type: 'string' }, a: { type: 'number' } } } }, { name: 'plain' }] };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
});
`);
        write(global, { mcpServers: { github: { type: 'http', url: remoteUrl } } });
        write(own('repo'), { servers: { fixture: { command: process.execPath, args: [server] }, missing: { command: path.join(dir, 'no-such-command') } } });
        await list(repo, { discoverTools: true }); // The state of a remote server is known from the first connection on.
        const found = (await list(repo, { discoverTools: true })).extensions!;
        const of = (name: string) => found.find(s => s.name === name)!.mcp;
        expect(of('fixture')).toMatchObject({ discoveryStatus: 'ok', serverName: 'fixture', tools: [{ name: 'z', description: 'Zed' }, { name: 'plain' }] });
        expect(of('missing')).toMatchObject({ discoveryStatus: 'error' });
        expect(of('github')).toMatchObject({ discoveryStatus: 'error', status: 'auth' });
    }, 90_000);

    it('add, change, move and remove a server', async () => {
        write(global, { other: [1, { b: 1, a: 2 }], mcpServers: { github: { type: 'http', url: remoteUrl } } });
        write(own('repo'), '{"inputs":[],"servers":{"docs":{"command":"docs","env":{"B":"1"},"x":1.50}}}');
        for (const [name, mcp, more] of [
            ['lint', { transport: 'stdio', command: ' lint ', args: ['a'], env: { K: 'é' }, toolScope: 'allowlist' }, { description: 'Lint' }],
            [' web ', { transport: 'http', url: 'https://example.com', source: 'global', toolScope: 'all', args: ['no'] }],
            ['docs', { transport: 'stdio', command: 'x' }], ['github', { transport: 'stdio', command: 'x' }],
            ['', { transport: 'stdio', command: 'x' }], ['a', { transport: 'ws' }], ['a', { transport: 'stdio', command: ' ' }],
            ['a', { transport: 'sse' }], ['a', { transport: 'stdio', command: 'x', source: 'member' }], ['a', { toolScope: 'x' }],
        ] as [string, object, object?][]) {await install(name, mcp, more);}
        await change('installExtension', { kind: KIND, repoId: repo });
        await install('a', { transport: 'stdio', command: 'x' }, {}, 'unknown');
        expect(JSON.parse(read(own('repo'))!).servers.lint).toEqual({ command: ' lint ', args: ['a'], env: { K: 'é' }, description: 'Lint', toolScope: 'allowlist' });

        await update('docs', 'description,mcp.args,mcp.env', { description: 'Docs', mcp: { args: ['--y'], env: { B: '2', C: '3' } } });
        await update('docs', 'enabled', { enabled: false });
        await update('docs', 'enabled,mcp.toolScope', { enabled: true, mcp: { toolScope: 'readonly' } });
        await update('docs', 'mcp.source', { mcp: { source: 'global' } });
        await update('docs', 'mcp.source,description', { description: '', mcp: { source: 'global' } });
        await update('docs', 'mcp.source', { mcp: { source: 'workspace' } });
        await update('docs', 'mcp.source', { mcp: { source: 'elsewhere' } });
        await update('docs', 'mcp.url', { mcp: { url: 'x' } });
        await update('docs', 'mcp.toolScope', {});
        await update('docs', '', {});
        await update('gone', 'description', {});
        expect(JSON.parse(read(own('repo'))!).servers.docs).toEqual({ command: 'docs', env: { B: '2', C: '3' }, x: 1.5, description: '', args: ['--y'], toolScope: 'readonly' });
        await list(repo);

        // Defined by a member: only its own repo's settings change it.
        expect(await update('docs', 'description', {}, project)).toMatchObject({ code: 'failed_precondition' });
        expect(await change('deleteExtension', { id: 'mcp:docs', repoId: project })).toMatchObject({ code: 'failed_precondition' });
        expect(await update('github', 'description', { description: 'Everywhere' }, project)).toHaveProperty('extension');
        expect(JSON.parse(read(global)!).mcpServers.github.description).toBe('Everywhere');
        await update('github', 'description', { description: '' }, project);
        for (const name of ['docs', 'web', 'gone']) {await change('deleteExtension', { id: `mcp:${name}`, repoId: repo });}
        await change('deleteExtension', { id: 'mcp:lint' });
        expect(JSON.parse(read(global)!)).toEqual({ other: [1, { b: 1, a: 2 }], mcpServers: { github: { type: 'http', url: remoteUrl, description: '' } } });
    }, 60_000);

    it('never save over a config file that cannot be read', async () => {
        for (const text of ['{ // mine\n"servers":{"a":{"command":"x"}}}', '[]', '{"servers":[]}']) {
            write(own('repo'), text);
            expect(await install('new', { transport: 'stdio', command: 'x' })).toMatchObject({ code: 'failed_precondition' });
            expect(read(own('repo'))).toBe(text);
        }
        write(own('repo'), { servers: {} });
    }, 60_000);

    it('change which servers and tools are on', async () => {
        write(own('repo'), { servers: { docs: { command: 'docs' }, lint: { command: 'lint' } } });
        const [servers, tools] = ['mcpPolicy.enabledServers', 'mcpPolicy.enabledTools'];
        await policy(servers, { serversRestricted: true, enabledServers: ['docs'] });
        const listed = await list(repo);
        expect(listed.extensions!.find(s => s.name === 'lint')!.mcp).toMatchObject({ status: 'off' });
        expect((await list(project)).extensions!.map(s => s.name)).not.toContain('lint');
        expect((await list(member)).mcpPolicy).toEqual({});
        await policy(tools, { toolsRestricted: true, enabledTools: { docs: { names: ['read', ''] } } });
        expect((await list(repo)).mcpPolicy).toEqual({ serversRestricted: true, enabledServers: ['docs'], toolsRestricted: true, enabledTools: { docs: { names: ['read'] } } });
        await policy(servers, { serversRestricted: true });
        await policy(`${servers},${tools}`, {});
        expect((await list(repo)).mcpPolicy).toEqual({});
        await policy('description', {});
        await policy('', {});
        await policy(servers, {}, 'unknown');
    }, 60_000);
});
