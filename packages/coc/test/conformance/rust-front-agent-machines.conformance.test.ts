/**
 * What an agent gets from the tools for the machines, repos and threads of its
 * project with coc-server running them and with Node running them: the same
 * answers about this server and about a second one, which is reached over the
 * event channel. The agent is a Freehand chat on coc-native's mock ACP agent.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
    ChatService, createCocClient, createCocTransport, ProjectService, RemoteServerKind, Role, SandboxService, SandboxState, ServerService,
} from '@plusplusoneplusplus/coc-api';
import { getOrCreateServerIdentity } from '@plusplusoneplusplus/coc-native';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const MOCK = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/acp_turn/mock-agent.mjs');
const why = process.platform === 'win32' ? 'the fake freehand is a script, not an executable, on Windows' : rustFrontUnavailable();
const URL_APP = 'https://github.com/o/app';
const URL_LIB = 'https://github.com/o/lib';
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });
/** What each owner answered, with ids, times and sizes taken out. */
const answered = new Map<string, unknown[]>();

describe.skipIf(why !== undefined).each(['node', 'server'])(`agent tools for machines run by %s${why ? ` [skipped: ${why}]` : ''}`, owner => {
    let dir: string;
    let here: RustFront;
    let far: RustFront;
    let farId: string;
    let project: string;
    /** Ids made along the way, and what the comparison calls them. */
    const made: [id: string, name: string][] = [];

    const clients = (front: RustFront) => {
        const transport = createCocTransport({ baseUrl: front.url });
        return {
            chats: createCocClient(ChatService, transport), projects: createCocClient(ProjectService, transport),
            sandboxes: createCocClient(SandboxService, transport), servers: createCocClient(ServerService, transport),
        };
    };
    const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 30_000, interval: 200 });

    /** A chat whose agent calls the tools it is told to. */
    async function agent(where: { repoId?: string; projectId?: string }) {
        const { chats } = clients(here);
        const chat = (await chats.createChat({ ...where, text: 'COCLIST', title: 'Agent', model: { provider: 'freehand' } })).chat!.id;
        const workspaceId = where.projectId ?? where.repoId!;
        let turns = 0;
        const answer = async () => {
            turns++;
            return until(async () => {
                const { messages } = await chats.listMessages({ chatId: chat, workspaceId, pageSize: 200 });
                const replies = messages.filter(message => message.role === Role.ASSISTANT)
                    .map(message => message.parts.map(part => part.kind.case === 'text' ? part.kind.value : '').join(''));
                expect(replies[turns - 1]).toMatch(/\{/);
                return JSON.parse(replies[turns - 1].replace(/^[^{]*/, '')).result;
            });
        };
        const tools = (await answer()).tools.map((tool: { name: string }) => tool.name) as string[];
        made.push([chat, '<chat>']);
        const call = async (name: string, args: object, compared = true) => {
            await chats.sendMessage({ chatId: chat, text: `COCTOOL ${name} ${JSON.stringify(args)}`, workspaceId });
            const { content } = await answer();
            const text: string = content[0].text;
            if (compared) {answered.set(owner, [...answered.get(owner) ?? [], JSON.parse(made.reduce((all, [id, to]) => all.replaceAll(id, to), JSON.stringify({ name, args, text }))
                .replace(/(coc\/[\w-]+)-[0-9a-f]{8}/g, '$1-<hash>').replace(/(batchId|questionIds)(\\":\[?\\")[\w-]+/g, '$1$2<id>')
                .replace(/(freeGb|cacheGb|total|available|loadAvg1m|sizeGb)(\\":)[\d.]+/g, '$1$20').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>'))]);}
            return JSON.parse(text);
        };
        return { chat, tools, call };
    }

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-agent-machines-')));
        made.push([dir, '<dir>']);
        const bare = path.join(dir, 'app.git');
        git('init', '-q', '--bare', '-b', 'main', bare);
        const repo = path.join(dir, 'app');
        git('clone', '-q', bare, repo);
        git('-C', repo, 'checkout', '-q', '-b', 'main');
        fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
        git('-C', repo, 'add', '-A');
        git('-C', repo, 'commit', '-q', '-m', 'one');
        git('-C', repo, 'push', '-q', '-u', 'origin', 'main');
        git('-C', repo, 'commit', '-q', '--allow-empty', '-m', 'two');
        for (const folder of ['plain', 'lib', 'fresh']) {fs.mkdirSync(path.join(dir, folder));}
        const gitconfig = path.join(dir, 'gitconfig');
        fs.writeFileSync(gitconfig, `[url "${bare}"]\n\tinsteadOf = ${URL_APP}\n\tinsteadOf = ${URL_LIB}\n`);
        const freehand = path.join(dir, 'freehand');
        fs.writeFileSync(freehand, `#!/bin/sh\n[ "$1" = models ] && echo mock-1 && exit\nexec "${process.execPath}" "${MOCK}" "$@"\n`, { mode: 0o755 });

        const start = async (name: string, env: Record<string, string>) => {
            const data = path.join(dir, name);
            fs.mkdirSync(data);
            fs.writeFileSync(path.join(data, 'config.yaml'), 'defaultProvider: freehand\nfreehand:\n  enabled: true\nskills:\n  autoUpdate: false\n  defaultSkills: []\n'
                + 'sandboxes:\n  hostEnabled: true\n  prewarm: false\n  minFreeGb: 0\n  diskWarningMinFreeGb: 1\n');
            return startRustFront('127.0.0.1', {
                GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1', COC_FREEHAND_PATH: freehand, FREEHAND_HOME: path.join(dir, 'home'), ...env,
            }, false, data);
        };
        far = await start('far', { COC_STORE_OWNER_SQLITE: 'server' });
        here = await start('here', {
            COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_AGENT_TOOLS: owner, COC_STORE_OWNER_SANDBOXES: owner,
            COC_STORE_OWNER_REMOTE_SERVERS: owner, COC_STORE_OWNER_PEER_CHANNEL: owner,
        });
        const there = clients(far);
        await there.projects.createRepo({ id: 'ws-far', rootPath: repo, name: 'far app' });
        const farProject = (await there.projects.createProject({ name: 'Far project', repoIds: ['ws-far'] })).project!.id;
        const own = clients(here);
        await own.projects.createRepo({ id: 'ws-app', rootPath: repo, name: 'app' });
        await own.projects.createRepo({ id: 'ws-plain', rootPath: path.join(dir, 'plain'), name: 'plain' });
        await own.projects.createRepo({ id: 'ws-gone', rootPath: path.join(dir, 'fresh'), name: 'gone' });
        fs.rmdirSync(path.join(dir, 'fresh'));
        farId = (await own.servers.createRemoteServer({ kind: RemoteServerKind.URL, label: 'Far box', address: far.url })).server!.id;
        project = (await own.projects.createProject({ name: 'Machines', repoIds: ['ws-app'], runServerId: farId })).project!.id;
        made.push([getOrCreateServerIdentity(path.join(dir, 'far')), '<far identity>'], [farId, '<far>'], [farProject, '<far project>'], [project, '<project>'], [os.hostname(), '<host>']);
    }, 180_000);
    afterAll(async () => {
        await Promise.all([here?.close(), far?.close()]);
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('lists the servers and repos, here and on the other server', async () => {
        const { tools, call } = await agent({ projectId: project });
        expect(tools).toEqual(expect.arrayContaining(['list_remote_servers', 'update_remote_server', 'manage_sandbox', 'list_workspaces', 'add_project_repo']));
        // A new server is linked to within 15 s.
        await until(async () => expect((await call('list_remote_servers', {}, false)).servers[1].sandboxes).toBeDefined());

        const { servers } = await call('list_remote_servers', {});
        expect(servers).toEqual([
            expect.objectContaining({ id: 'local', kind: 'local', connection: 'online', sandboxes: expect.objectContaining({ state: 'ok' }) }),
            expect.objectContaining({ id: farId, name: 'Far box', connection: 'online', projectDefault: true, sandboxes: expect.objectContaining({ state: 'ok', machine: expect.anything() }) }),
        ]);

        const listed = await call('list_workspaces', {});
        expect(listed.servers).toEqual([{ server: 'local', serverKind: 'local', online: true }, { server: 'Far box', serverKind: 'url', online: true }]);
        const gitOf = (id: string) => listed.workspaces.find((row: { id: string }) => row.id === id)?.git;
        expect(gitOf('ws-app')).toEqual({ state: 'clean', branch: 'main', ahead: 1, behind: 0 });
        expect(gitOf('ws-plain')).toEqual({ state: 'non-git' });
        expect(gitOf('ws-gone')).toEqual({ state: 'unavailable' });
        expect(gitOf(`remote:${farId}:ws-far`)).toEqual({ state: 'clean', branch: 'main', ahead: 1, behind: 0 });
        await call('list_workspaces', { query: 'far project' });
        await call('list_workspaces', { source: 'dashboard' });
        await call('list_projects', {});

        await call('update_remote_server', { server: farId, action: 'reconnect' });
        await call('update_remote_server', { server: 'none', action: 'reconnect' });
        await call('update_remote_server', { server: farId, action: 'explode' });

        // Adding what CoC has needs no card; a new repo does.
        expect(await call('add_project_repo', { workspaceId: 'plain', description: 'Notes' })).toMatchObject({ status: 'added' });
        const saved = (await clients(here).projects.getProject({ id: project })).project!;
        expect(saved.repos.find(repo => repo.id === 'ws-plain')).toMatchObject({ description: 'Notes' });
        await call('add_project_repo', { workspaceId: 'ws-plain' });
        await call('add_project_repo', { workspaceId: `remote:${farId}:ws-far` });
        await call('add_project_repo', { path: path.join(dir, 'nowhere') });
        await call('add_project_repo', { path: dir });
        expect(await call('add_project_repo', { url: URL_LIB })).toMatchObject({ status: 'posted' });
        expect(await call('add_project_repo', { url: URL_LIB })).toMatchObject({ error: expect.stringContaining('already waiting') });
    }, 180_000);

    it('lists, closes and deletes the sandboxes of both servers', async () => {
        const { call } = await agent({ projectId: project });
        for (const [server, front] of [['local', here], [farId, far]] as const) {
            const { sandboxes } = clients(front);
            const ready = async (title: string) => {
                const { sandbox } = await sandboxes.createSandbox({ title, repos: [{ url: URL_APP }], origin: { server: 'srv', project: 'p' } });
                made.push([sandbox!.id, `<${title}>`]);
                return until(async () => {
                    const now = (await sandboxes.getSandbox({ id: sandbox!.id })).sandbox!;
                    expect(now.state).toBe(SandboxState.READY);
                    return now;
                });
            };
            const kept = await ready('Kept');
            const dropped = await ready('Dropped');
            expect((await call('manage_sandbox', { action: 'list', server })).sandboxes).toHaveLength(2);
            expect(await call('manage_sandbox', { action: 'close', server, sandbox: kept.id })).toMatchObject({ sandbox: { state: 'parked' } });

            fs.writeFileSync(path.join(dropped.repoDetails[0].path, 'new.txt'), 'work');
            expect(await call('manage_sandbox', { action: 'delete', server, sandbox: dropped.id }))
                .toMatchObject({ blockers: { repos: [{ name: 'app', uncommitted: true }] }, refused: expect.stringContaining('force: true') });
            expect(await call('manage_sandbox', { action: 'delete', server, sandbox: dropped.id, force: true })).toMatchObject({ sandbox: { state: 'removed' } });
            expect((await call('manage_sandbox', { action: 'list', server })).sandboxes).toHaveLength(1);
            expect(await call('manage_sandbox', { action: 'close', server, sandbox: 'none' })).toMatchObject({ error: expect.any(String) });
            await call('manage_sandbox', { action: 'delete', server });
        }
        await call('manage_sandbox', { action: 'list', server: 'nowhere' });
        await call('manage_sandbox', { action: 'explode' });
    }, 180_000);

    it('checks out another repo in the sandbox of a chat', async () => {
        const { sandboxes } = clients(here);
        const { sandbox } = await sandboxes.createSandbox({ title: 'Work', repos: [{ url: URL_APP }], available: [{ url: URL_LIB, readOnly: true }], origin: { server: 'srv' } });
        made.push([sandbox!.id, '<Work>']);
        await until(async () => expect((await sandboxes.getSandbox({ id: sandbox!.id })).sandbox!.state).toBe(SandboxState.READY));
        const { tools, call } = await agent({ repoId: `sandbox-${sandbox!.id}` });
        expect(tools).toContain('add_sandbox_repo');
        expect(await call('add_sandbox_repo', { repo: 'lib' })).toMatchObject({ name: 'lib', added: true, readOnly: true });
        expect((await sandboxes.getSandbox({ id: sandbox!.id })).sandbox!.repos).toEqual(['app', 'lib']);
    }, 120_000);

    it('a thread asks to be resolved, and takes it back', async () => {
        const { tools, call } = await agent({ repoId: project });
        expect(tools).toContain('set_thread_resolved');
        expect(await call('set_thread_resolved', {})).toMatchObject({ resolved: 'pending' });
        expect(await call('set_thread_resolved', { resolved: false })).toMatchObject({ resolved: 'cancelled' });
    }, 60_000);

    it('shows the last known repos of a server that is gone', async () => {
        const { call } = await agent({ projectId: project });
        await call('list_workspaces', { query: 'far' });
        await far.close();
        const gone = await call('list_workspaces', { query: 'far' });
        expect(gone.servers[1]).toMatchObject({ server: 'Far box', online: false });
        expect(gone.workspaces).toEqual(expect.arrayContaining([expect.objectContaining({ id: `remote:${farId}:ws-far`, online: false, git: { state: 'offline' } })]));
    }, 60_000);

    it.runIf(owner === 'server')('and both owners answer the same', () => {
        expect(answered.get('server')).toEqual(answered.get('node'));
    });
});
