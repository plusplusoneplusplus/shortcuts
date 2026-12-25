/**
 * What looks after the projects on a coc-server without a Node server (`COC_SERVER_WITHOUT_NODE`): the
 * usage of a project with a thread here and one on another such server, notifications of both, the
 * daily archiving and the reminders. That the parts asked of Node work as Node's do is tested with
 * coc-server in front of one (`rust-front-notifications`, `rust-front-project-upkeep`). Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { ChatService, ProjectService, RemoteServerKind, SandboxService, ServerService } from '@plusplusoneplusplus/coc-api';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { mutateRepoGroup } from '../../src/server/workspaces/repo-group-workspace';
import { addChat } from './front-chats';
import { overHttp, type Stream } from './front-streams';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const URL_APP = 'https://github.com/o/app';
const DAY = 24 * 60 * 60 * 1000;
const until = <T>(check: () => T | Promise<T>, timeout = 30_000) => vi.waitFor(check, { timeout, interval: 100 });

interface Notice { projectId: string; chatId: string; kind: string; title: string; body: string; threadId?: string }

describe.skipIf(why !== undefined)(`Projects looked after without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let here: RustFront;
    let far: RustFront;
    let farId: string;
    let project: string;
    let store: SqliteProcessStore;
    let watch: Stream;

    const client = <T extends Parameters<typeof createClient>[0]>(service: T, front = here) =>
        createClient(service, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));
    const notices = () => watch.sent.filter(line => line.includes('"notification"'))
        .map(line => (JSON.parse(line.slice(line.indexOf('{'))) as { notification: Notice }).notification);
    /** The project's thread `id` as it is listed, once its chat is done. */
    const listed = (id: string) => until(async () => {
        const { threads } = await client(SandboxService).listSandboxThreads({ projectId: project });
        const found = threads.find(one => one.id === id)!;
        expect(found).toMatchObject({ error: '', chatStatus: 'completed' });
        return { id, chat: found.chatId, workspace: found.workspaceId };
    });
    /** A sandbox of the other server that is a thread of the project, stored as `like` is: what a thread takes along to start there is still Node's to say. */
    const threadThere = async (title: string, like: string) => {
        const { serverIdentity } = JSON.parse(fs.readFileSync(path.join(here.dataDir, 'server-identity.json'), 'utf8')) as { serverIdentity: string };
        const { sandbox } = await client(SandboxService, far).createSandbox({
            title, requestId: 'there', repos: [{ url: URL_APP }], origin: { server: serverIdentity, project }, firstChat: { content: title, provider: 'copilot' },
        });
        const db = new NativeDatabase(path.join(here.dataDir, 'processes.db'));
        try {
            const [{ json }] = db.prepare("SELECT json FROM documents WHERE collection = 'remote-project-chats' AND id = ?").all(like) as { json: string }[];
            const link = { ...JSON.parse(json) as object, id: 'there', serverId: farId, sandboxId: sandbox!.id, workspaceId: `sandbox-${sandbox!.id}`, processId: `queue_first-${sandbox!.id}`, title };
            db.prepare("INSERT INTO documents (collection, workspace_id, id, json, updated_at) SELECT collection, workspace_id, 'there', ?, updated_at FROM documents WHERE collection = 'remote-project-chats' AND id = ?").run(JSON.stringify(link), like);
        } finally {
            db.close();
        }
        await until(async () => expect((await client(SandboxService, far).getSandbox({ id: sandbox!.id })).sandbox?.chats).toMatchObject([{ status: 'completed' }]));
        // Its server was heard.
        await until(async () => expect((await client(SandboxService).listSandboxThreads({ projectId: project })).threads.find(one => one.id === 'there')!.baseUrl).toBe(far.url));
        return listed('there');
    };

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-care-')));
        const app = path.join(dir, 'app');
        const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });
        git('init', '-q', '-b', 'main', app);
        git('-C', app, 'commit', '-q', '--allow-empty', '-m', 'one');
        const start = (name: string) => {
            const home = path.join(dir, name, 'home');
            // A server says who it is together with the dashboard it serves.
            const dashboard = path.join(dir, name, 'server/spa/client/dist');
            for (const folder of [home, dashboard]) {fs.mkdirSync(folder, { recursive: true });}
            for (const file of ['bundle.css', 'bundle.js']) {fs.writeFileSync(path.join(dashboard, file), '');}
            git('config', '--file', path.join(home, '.gitconfig'), `url.${app.replace(/\\/g, '/')}.insteadOf`, URL_APP);
            return startWithoutNode(path.join(dir, name), 'ws', {}, 'sandboxes:\n  hostEnabled: true\n  prewarm: false\n  minFreeGb: 0\nchat:\n  resolvedThreadArchive:\n    enabled: true\n    days: 7\n');
        };
        [here, far] = await Promise.all([start('here'), start('far')]);
        store = new SqliteProcessStore({ dbPath: path.join(here.dataDir, 'processes.db') });
        farId = (await client(ServerService).createRemoteServer({ kind: RemoteServerKind.URL, label: 'Far box', address: far.url })).server!.id;
        project = (await client(ProjectService).createProject({ name: 'Care' })).project!.id;
        await mutateRepoGroup(here.dataDir, project, file => ({ ...file, remoteRepos: [{ url: URL_APP }], notifications: { threads: true } }));
        watch = await overHttp(here.url, 'json', { subscriptions: [{ id: 'n', notifications: {} }] }, false);
        await until(() => expect(watch.sent.length).toBeGreaterThan(0));
    }, 120_000);

    afterAll(async () => {
        watch?.close();
        store?.close();
        await Promise.all([here?.close(), far?.close()]);
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    // The jobs first run a minute after the start, during the other tests.
    it('archives old resolved threads and brings back those set aside', async () => {
        const old = new Date(Date.now() - 30 * DAY);
        const chats = { [`old-${project}`]: { resolved: true, at: old.toISOString() }, [`later-${project}`]: { resolved: false, at: old.toISOString(), remindAt: old.toISOString() } };
        for (const id of Object.keys(chats)) {await addChat(store, id, project, { status: 'completed', startTime: old, endTime: old, lastEventAt: old, title: id });}
        await mutateRepoGroup(here.dataDir, project, file => ({ ...file, threadMarks: chats }));
        const [gone, back] = Object.keys(chats);
        await until(async () => {
            expect((await store.getProcess(gone))?.archived).toBe(true);
            expect(notices()).toContainEqual(expect.objectContaining({ projectId: project, chatId: back, kind: 'needs_input' }));
        }, 90_000);
        expect((await store.getProcess(back))?.archived).not.toBe(true);
    }, 100_000);

    it('tells when a chat of the project ends a turn or asks, here and on another server', async () => {
        const { chat } = await client(ChatService).createChat({ repoId: project, text: 'hello there', model: { provider: 'copilot' } });
        await until(() => expect(notices()).toContainEqual(expect.objectContaining({ chatId: chat!.id, body: 'echo: hello there' })));
        await mutateRepoGroup(here.dataDir, project, file => ({ ...file, orchestratorProcessId: chat!.id }));
        await client(ChatService).sendMessage({ chatId: chat!.id, workspaceId: project, text: 'and again' });
        await until(() => expect(notices()).toContainEqual(expect.objectContaining({ chatId: chat!.id, kind: 'project_chat', threadId: chat!.id, body: 'echo: and again' })));

        await mutateRepoGroup(here.dataDir, project, file => ({ ...file, runOn: { serverId: 'local' } }));
        const made = await client(SandboxService).createSandboxThread({ projectId: project, content: 'hello box', title: 'Box' });
        const box = await listed(made.thread!.id);
        await until(() => expect(notices()).toContainEqual(expect.objectContaining({ chatId: box.chat, kind: 'thread', threadId: `sandbox:${box.id}` })));
        const card = { questions: [{ question: 'Which branch?', type: 'text' }] };
        await client(ChatService).sendMessage({ chatId: box.chat, workspaceId: box.workspace, text: `call tool ask_user ${JSON.stringify(card)}` });
        await until(() => expect(notices()).toContainEqual(expect.objectContaining({ chatId: box.chat, kind: 'needs_input', body: 'Which branch?' })));

        const there = await threadThere('Far', box.id);
        await client(ChatService, far).sendMessage({ chatId: there.chat, workspaceId: there.workspace, text: 'once more' });
        await until(async () => {
            // An open page reads the threads again as they change, which tells of the chat.
            await client(SandboxService).listSandboxThreads({ projectId: project });
            expect(notices()).toContainEqual(expect.objectContaining({ chatId: there.chat, kind: 'thread', threadId: `sandbox:${there.id}` }));
        });
    }, 120_000);

    it('counts what the project used, and names a server that is away', async () => {
        const usage = () => client(ProjectService).getProjectUsage({ projectId: project });
        const { threads } = await client(SandboxService).listSandboxThreads({ projectId: project });
        const all = await usage();
        expect(all.uncountedServers).toEqual([]);
        const rows = all.threads.map(row => ({ link: row.linkId, server: row.serverLabel, main: row.projectChat, used: row.usage!.totalTokens > 0n }));
        expect(rows).toHaveLength(3);
        expect(rows).toEqual(expect.arrayContaining([
            { link: '', server: '', main: true, used: true },
            { link: threads.find(one => one.serverId !== farId)!.id, server: '', main: false, used: true },
            { link: threads.find(one => one.serverId === farId)!.id, server: 'Far box', main: false, used: true },
        ]));
        expect(all.total!.totalTokens).toBe(all.threads.reduce((sum, row) => sum + row.usage!.totalTokens, 0n));

        await far.kill();
        await until(async () => expect((await usage()).uncountedServers).toEqual(['Far box']));
        expect((await usage()).threads).toHaveLength(2);
        expect(here.log().split('\n').filter(line => line.includes('missing without Node: the') && !line.includes('dreams-idle'))).toEqual([]);
    }, 60_000);
});
