/**
 * A project with runOn = this computer ('local') starts each chat in its own
 * sandbox on this server, through the same SandboxService remote projects use,
 * even with hosting for other servers switched off.
 *
 * Real Git against local bare repos; the local queue is a stub so the queued
 * chat body is visible.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { LOCAL_SANDBOX_SERVER_ID } from '@plusplusoneplusplus/coc-shared/coc';
import { createRouter } from '../../../src/server/shared/router';
import { registerRemoteProjectChatRoutes } from '../helpers/sandbox-rest-routes';
import { CanvasStore } from '../../../src/server/canvas/canvas-store';
import { artifactsFolderSettings, moveArtifactsFolder, sandboxMatchesCopyPattern as matchesCopyPattern } from '@plusplusoneplusplus/coc-native';
import { queueFirstChatOnce } from '../../../src/server/sandboxes/first-chat';
import { SandboxService, type SandboxGitRunner } from '../../../src/server/sandboxes/sandbox-service';
import { LOCAL_SANDBOX_LABEL, RemoteProjectChats, projectCopySource } from '../../../src/server/sandboxes/remote-project-chats';
import { createRepoGroup, readRepoGroup, updateRepoGroup } from '../../../src/server/workspaces/repo-group-workspace';
import type { Route } from '../../../src/server/types';
import { createMockProcessStore, type MockProcessStore } from '../helpers/mock-process-store';
import { TaskQueueManager, type CreateTaskInput } from '@plusplusoneplusplus/forge';
import { THREAD_RESULT_PREFIX } from '@plusplusoneplusplus/coc-shared/coc';
import type { QueueExecutorBridge } from '../../../src/server/core/api-handler';
import { ProcessMessageDeliveryService } from '../../../src/server/processes/process-message-delivery-service';
import { createThreadRunReporter } from '../../../src/server/sandboxes/thread-run-reports';
import { serverMachineName } from '../../../src/server/sandboxes/machine-name';

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8' }).replace(/\r?\n$/, '');
}

function makeBareRepo(root: string, name: string): string {
    const work = path.join(root, `${name}-work`);
    fs.mkdirSync(work, { recursive: true });
    git(work, 'init', '-q', '-b', 'main');
    git(work, 'config', 'user.email', 'test@test.com');
    git(work, 'config', 'user.name', 'Test');
    git(work, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(work, 'README.md'), `${name}\n`);
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', 'init');
    const bare = path.join(root, `${name}.git`);
    execFileSync('git', ['clone', '-q', '--bare', work, bare]);
    return bare;
}

/**
 * One request on its own connection (`agent: false`). fetch() reuses idle
 * keep-alive sockets, and these steps run slow git work between requests: on
 * Windows the server's 5 s keep-alive close could race the reuse (ECONNRESET).
 */
function call(baseUrl: string, urlPath: string, method = 'GET', body?: unknown): Promise<{ status: number; json: () => any }> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
        const req = http.request(new URL(urlPath, baseUrl), {
            method, agent: false, headers: { 'Content-Type': 'application/json', ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}) },
        }, res => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf-8');
                resolve({ status: res.statusCode ?? 0, json: () => JSON.parse(text) });
            });
            res.on('error', reject);
        });
        req.on('error', reject);
        req.end(payload);
    });
}

describe('local project sandboxes', () => {
    const URL_APP = 'https://git.example.test/acme/app.git';
    const URL_DOCS = 'https://git.example.test/acme/docs.git';
    let tmp: string;
    let dataDir: string;
    let store: MockProcessStore;
    let service: SandboxService;
    let hosting: boolean;
    let now: number;
    let enqueueLocalChat: ReturnType<typeof vi.fn>;
    let chats: RemoteProjectChats;
    let server: http.Server;
    let baseUrl: string;
    let groupId: string;

    beforeEach(async () => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'local-project-sandboxes-')));
        dataDir = path.join(tmp, 'data');
        const bare: Record<string, string> = { [URL_APP]: makeBareRepo(tmp, 'app'), [URL_DOCS]: makeBareRepo(tmp, 'docs') };
        const runner: SandboxGitRunner = async (args, cwd) =>
            execFileSync('git', ['-C', cwd, ...args.map(arg => bare[arg] ?? arg)], { encoding: 'utf-8' });

        store = createMockProcessStore();
        hosting = false;
        now = Date.parse('2026-12-12T00:00:00Z');
        service = new SandboxService({
            dataDir, store, isEnabled: () => hosting, maxSandboxes: () => 10, git: runner,
            now: () => new Date(now).toISOString(),
            copySource: (sandbox, url) => projectCopySource(store, dataDir, sandbox.origin?.project, url),
        });
        for (const [id, name, url] of [['ws-app', 'app', URL_APP], ['ws-docs', 'docs', URL_DOCS]]) {
            // The user's own folder: a clone of the same repo.
            const rootPath = path.join(tmp, 'clones', name);
            execFileSync('git', ['clone', '-q', bare[url], rootPath]);
            git(rootPath, 'config', 'user.email', 'test@test.com');
            git(rootPath, 'config', 'user.name', 'Test');
            git(rootPath, 'config', 'commit.gpgsign', 'false');
            await store.registerWorkspace({ id, name, rootPath, remoteUrl: url });
        }
        groupId = (await createRepoGroup(dataDir, store, {
            name: 'Shop', members: ['ws-app', 'ws-docs'], readOnly: { 'ws-docs': true }, runOn: { serverId: LOCAL_SANDBOX_SERVER_ID },
        })).id;

        let n = 0;
        enqueueLocalChat = vi.fn(async () => `queue_local-${++n}`);
        chats = new RemoteProjectChats({
            dataDir,
            store,
            remoteServers: { list: () => [] },
            directory: { startRemoteChat: vi.fn() },
            serverIdentity: 'local-identity',
            sandboxes: service,
            enqueueLocalChat,
        });
        const routes: Route[] = [];
        registerRemoteProjectChatRoutes(routes, chats);
        server = http.createServer(createRouter({ routes, spaHtml: '' }));
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
        baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });

    afterEach(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    async function startChat(content: string) {
        const res = await call(baseUrl, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content });
        expect(res.status).toBe(202);
        const chat = res.json().chat;
        await service.waitForPrepared(chat.sandboxId);
        await chats.advance();
        return chat;
    }

    it.each([{ enabled: true, thresholdTokens: 500_000 }, { enabled: false, thresholdTokens: 123_456 }])('keeps local sandbox compaction settings %j', async autoCompact => {
        const link = await chats.start(groupId, { content: 'Fix it', autoCompact });
        await service.waitForPrepared(link.sandboxId);
        await chats.advance();
        await chats.advance();
        expect(enqueueLocalChat).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ context: expect.objectContaining({ autoCompact }) }) }), `first-${link.id}`);
    });

    it('queues the first message once when the server stops right after queuing it', async () => {
        const queued: string[] = [];
        const queue = (stops: boolean) => async (_spec: Record<string, unknown>, taskId: string) => {
            await queueFirstChatOnce({ found: async () => queued.includes(taskId), queue: async () => { queued.push(taskId); } });
            if (stops) await new Promise(() => {}); // Stopped: never recorded as queued.
            return `queue_${taskId}`;
        };
        const options = { dataDir, store, remoteServers: { list: () => [] }, directory: { startRemoteChat: vi.fn() }, serverIdentity: 'local-identity', sandboxes: service };
        const stopped = new RemoteProjectChats({ ...options, enqueueLocalChat: queue(true) });
        const link = await stopped.start(groupId, { content: 'Fix it' });
        await service.waitForPrepared(link.sandboxId);
        await vi.waitFor(() => { void stopped.advance(); expect(queued).toHaveLength(1); });

        const restarted = new RemoteProjectChats({ ...options, enqueueLocalChat: queue(false) });
        await restarted.advance();
        expect(queued).toEqual([`first-${link.id}`]);
        expect((await restarted.list(groupId))[0]).toMatchObject({ state: 'started', processId: `queue_first-${link.id}` });
    });

    it('stores runOn local when the project is created', () => {
        expect(readRepoGroup(dataDir, groupId)?.runOn).toEqual({ serverId: 'local' });
    });

    it('keeps uploaded images until the local sandbox can queue its first message', async () => {
        const attachments = [{ name: 'screen.png', mimeType: 'image/png', size: 3, dataUrl: 'data:image/png;base64,AQID' }];
        const link = await chats.start(groupId, { content: 'Fix this screen', attachments });
        await service.waitForPrepared(link.sandboxId);
        await chats.advance();
        await chats.advance();
        expect(enqueueLocalChat).toHaveBeenCalledWith(expect.objectContaining({
            payload: expect.objectContaining({ prompt: 'Fix this screen', attachments }),
        }), `first-${link.id}`);
    });

    it('saves a chat\'s artifacts in the project\'s artifacts folder, and deletes them with its data', async () => {
        const folder = path.join(tmp, 'artifacts');
        await moveArtifactsFolder(dataDir, groupId, [], folder, false);
        await vi.waitFor(async () => expect(await artifactsFolderSettings(dataDir, groupId, [])).toMatchObject({ folder }));

        const { sandboxId } = await startChat('Write a plan');
        const { workspaceId } = (await service.get(sandboxId))!;
        const { id } = new CanvasStore(dataDir).createCanvas({ workspaceId, title: 'Plan', type: 'markdown', content: '# Plan', editor: 'ai' });
        expect(fs.existsSync(path.join(folder, workspaceId, id))).toBe(true);

        await service.remove(sandboxId, { force: true });
        expect(fs.existsSync(path.join(folder, workspaceId, id))).toBe(true);
        await service.remove(sandboxId, { purge: true });
        expect(fs.existsSync(path.join(folder, workspaceId))).toBe(false);
    });

    it('gives each chat its own local sandbox and queues it there, with hosting off', async () => {
        const first = await startChat('Fix the login bug');
        const second = await startChat('Add dark mode');
        expect(first).toMatchObject({ serverId: 'local', serverLabel: LOCAL_SANDBOX_LABEL, state: 'preparing' });

        const [a, b] = [(await service.get(first.sandboxId))!, (await service.get(second.sandboxId))!];
        expect(a.local).toBe(true);
        expect(a.status).toBe('ready');
        expect(a.origin).toEqual({ server: 'local-identity', project: groupId, label: serverMachineName() });
        expect(a.workspaceId).not.toBe(b.workspaceId);
        expect(a.rootPath).not.toBe(b.rootPath);
        expect(a.branch).not.toBe(b.branch);
        const app = a.repos.find(r => r.name === 'app')!;
        expect(git(app.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(a.branch);

        expect(enqueueLocalChat).toHaveBeenCalledTimes(2);
        expect(enqueueLocalChat.mock.calls[0][0]).toMatchObject({
            type: 'chat', workspaceId: a.workspaceId,
            payload: { kind: 'chat', mode: 'autopilot', prompt: 'Fix the login bug', workspaceId: a.workspaceId },
        });

        const listed = (await call(baseUrl, `/api/repo-groups/${groupId}/remote-chats`)).json().chats;
        expect(listed.map((c: { processId: string }) => c.processId).sort()).toEqual(['queue_local-1', 'queue_local-2']);
        expect(listed[0]).toMatchObject({ serverLabel: LOCAL_SANDBOX_LABEL, online: true, state: 'started', sandboxStatus: 'ready' });
        expect(listed[0]).not.toHaveProperty('baseUrl');
    });

    it('checks out only the main repo, then adds another on demand with its copy list, hosting off', async () => {
        await updateRepoGroup(dataDir, store, groupId, { sandboxSetup: { 'ws-docs': { copy: ['.env*'] } } });
        fs.writeFileSync(path.join(tmp, 'clones', 'docs', '.env.local'), 'SECRET=1');
        fs.appendFileSync(path.join(tmp, 'clones', 'docs', '.git', 'info', 'exclude'), '\n.env*\n');
        const chat = await startChat('Fix the docs');
        const sandbox = (await service.get(chat.sandboxId))!;
        expect(sandbox.repos.map(r => r.name)).toEqual(['app']);
        expect(sandbox.available?.map(r => r.name)).toEqual(['docs']);

        const { sandbox: after, repo, added } = await service.addRepoForWorkspace(sandbox.workspaceId, 'docs');
        expect(added).toBe(true);
        expect(repo).toMatchObject({ name: 'docs', readOnly: true, copied: ['.env.local'] });
        expect(fs.readFileSync(path.join(repo.path, '.env.local'), 'utf-8')).toBe('SECRET=1');
        expect(after.repos.map(r => r.name)).toEqual(['app', 'docs']);
        expect(after.available).toBeUndefined();
        await expect(service.addRepoForWorkspace('ws-app', 'docs')).rejects.toMatchObject({ status: 400 });
    });

    it('records the orchestrator that started a thread on its link', async () => {
        const thread = await chats.start(groupId, { content: 'Fix it', parentProcessId: 'queue_orch' });
        expect(thread.parentProcessId).toBe('queue_orch');
        const listed = (await call(baseUrl, `/api/repo-groups/${groupId}/remote-chats`)).json().chats;
        expect(listed.find((c: { id: string }) => c.id === thread.id)).toMatchObject({ parentProcessId: 'queue_orch' });
    });

    it('hands a finished local sandbox thread back to the orchestrator that started it, once per run', async () => {
        // The same pieces the server wires: this computer's sandboxes, the reporter and the real delivery service.
        const queue = new TaskQueueManager();
        const bridge = { enqueue: vi.fn(async (input: CreateTaskInput) => queue.enqueue(input)), getTask: (id: string) => queue.getTask(id),
            findTaskByProcessId: (id: string) => queue.getAll().find(task => task.processId === id) } as unknown as QueueExecutorBridge;
        await store.addProcess({ id: 'queue_orch', type: 'chat', status: 'completed', startTime: new Date(), promptPreview: 'Orchestrate',
            workingDirectory: tmp, metadata: { workspaceId: groupId, type: 'chat', mode: 'ask', orchestrator: true } } as never);
        const reporting = new RemoteProjectChats({
            dataDir, store, remoteServers: { list: () => [] }, directory: { startRemoteChat: vi.fn() },
            serverIdentity: 'local-identity', sandboxes: service, enqueueLocalChat,
            reportRun: createThreadRunReporter({ store, delivery: new ProcessMessageDeliveryService({ store, bridge }) }),
        });
        const thread = await reporting.start(groupId, { content: 'Fix the login bug', parentProcessId: 'queue_orch' });
        await service.waitForPrepared(thread.sandboxId);
        await reporting.advance();
        await reporting.advance();
        const sandbox = (await service.get(thread.sandboxId))!;
        const processId = (await reporting.list(groupId)).find(link => link.id === thread.id)!.processId!;
        await store.addProcess({ id: processId, type: 'chat', status: 'completed', startTime: new Date(), endTime: new Date('2026-12-12T01:00:00Z'),
            promptPreview: 'Fix the login bug', workingDirectory: sandbox.rootPath, metadata: { workspaceId: sandbox.workspaceId, type: 'chat' },
            conversationTurns: [
                { role: 'user', content: 'Fix the login bug', timestamp: new Date(), turnIndex: 0, timeline: [] },
                { role: 'assistant', content: 'Fixed it; tests pass.', timestamp: new Date(), turnIndex: 1, timeline: [] },
            ] } as never);

        await reporting.report();
        await reporting.report();
        const tasks = queue.getAll().filter(task => task.processId === 'queue_orch');
        expect(tasks).toHaveLength(1);
        const prompt = tasks[0].payload.prompt as string;
        const json = JSON.parse(prompt.slice(prompt.indexOf(THREAD_RESULT_PREFIX) + THREAD_RESULT_PREFIX.length));
        expect(json).toMatchObject({
            title: 'Fix the login bug', outcome: 'completed', summary: 'Fixed it; tests pass.', branch: sandbox.branch,
            thread: { serverIdentity: 'local-identity', workspaceId: sandbox.workspaceId, processId, threadId: thread.id, server: LOCAL_SANDBOX_LABEL },
            links: [`#chat-references/local-identity/${sandbox.workspaceId}/${processId}`],
        });
        expect((await reporting.list(groupId)).find(link => link.id === thread.id)?.report).toMatchObject({ state: 'reported' });
    });

    it("names the orchestrator as the sender of a thread's first message", async () => {
        await store.addProcess({ id: 'queue_orch', status: 'running', title: 'Shop', metadata: { type: 'chat', workspaceId: groupId, orchestrator: true } } as any);
        const thread = await chats.start(groupId, { content: 'Fix it', parentProcessId: 'queue_orch' });
        await service.waitForPrepared(thread.sandboxId);
        await chats.advance();
        expect(enqueueLocalChat).toHaveBeenCalledTimes(1);
        const spec = enqueueLocalChat.mock.calls[0][0];
        expect(spec.payload.context.relayFrom).toEqual({ source: 'chat', chatId: 'queue_orch', workspaceId: groupId, title: 'Shop', role: 'orchestrator' });
        // Display-only: the thread is not made a child of the orchestrator.
        expect(spec.payload.context.spawnedFromProcessId).toBeUndefined();
    });

    it('keeps refusing other servers while hosting is off', async () => {
        await expect(service.create({ repos: [{ url: URL_APP }] })).rejects.toMatchObject({ status: 403 });
    });

    it('discards a local sandbox with hosting off', async () => {
        const chat = await startChat('Go');
        const removed = await service.remove(chat.sandboxId, { force: true });
        expect(removed.status).toBe('removed');
    });

    it('lists a deleted local sandbox\'s thread as resolved, keeps it through a repeat delete, and opens it again when the sandbox comes back', async () => {
        const chat = await startChat('Go');
        const sandbox = (await service.get(chat.sandboxId))!;
        const [{ processId }] = (await chats.list(groupId)).filter(link => link.id === chat.id);
        await store.addProcess({ id: processId!, type: 'chat', status: 'completed', startTime: new Date('2026-12-11T23:00:00Z'),
            lastEventAt: new Date('2026-12-11T23:30:00Z'), workingDirectory: sandbox.rootPath, metadata: { workspaceId: sandbox.workspaceId, type: 'chat' } } as never);
        expect((await chats.list(groupId))[0].resolvedAt).toBeUndefined();

        // Its branch outlives the sandbox (as if pushed), so a new message can bring the sandbox back.
        const clone = path.resolve(sandbox.repos[0].path, git(sandbox.repos[0].path, 'rev-parse', '--git-common-dir'));
        const head = git(sandbox.repos[0].path, 'rev-parse', 'HEAD');
        await service.remove(chat.sandboxId, { force: true });
        if (!git(clone, 'branch', '--list', sandbox.branch)) git(clone, 'branch', sandbox.branch, head);
        const [removed] = (await call(baseUrl, `/api/repo-groups/${groupId}/remote-chats`)).json().chats;
        expect(removed).toMatchObject({ id: chat.id, state: 'started', sandboxStatus: 'removed', resolvedAt: expect.any(String) });
        await expect(service.remove(chat.sandboxId, { force: true })).rejects.toMatchObject({ status: 404 });
        expect((await chats.list(groupId))[0].resolvedAt).toBe(removed.resolvedAt);

        // A new message brings the sandbox back: the removal mark goes, and the chat's run reopens it.
        await service.ensureReadyForWorkspace(sandbox.workspaceId);
        await store.updateProcess(processId!, { status: 'running', lastEventAt: new Date('2026-12-12T02:00:00Z') } as never);
        const [back] = await chats.list(groupId);
        expect(back).toMatchObject({ sandboxStatus: 'ready', chatStatus: 'running' });
        expect(back.resolvedAt).toBeUndefined();
    });

    it('passes the local limit error through with its status', async () => {
        service = new SandboxService({ dataDir, store, isEnabled: () => false, maxSandboxes: () => 0 });
        chats = new RemoteProjectChats({
            dataDir, store, remoteServers: { list: () => [] }, directory: { startRemoteChat: vi.fn() },
            serverIdentity: 'local-identity', sandboxes: service, enqueueLocalChat,
        });
        await expect(chats.start(groupId, { content: 'Go' })).rejects.toMatchObject({ status: 429 });
    });

    it('sweeps only local sandboxes while hosting is off', async () => {
        hosting = true;
        const hosted = await service.create({ repos: [{ url: URL_APP }] });
        await service.waitForPrepared(hosted.id);
        hosting = false;
        const chat = await startChat('Go');

        now += 8 * 24 * 60 * 60 * 1000;
        expect(await service.sweepIdle(7)).toEqual([chat.sandboxId]);
        expect((await service.get(hosted.id))?.status).toBe('ready');
    });

    describe('apply to my folder', () => {
        const folder = () => path.join(tmp, 'clones', 'app');

        async function commitInSandbox(sandboxId: string, file: string, text: string) {
            const app = (await service.get(sandboxId))!.repos.find(r => r.name === 'app')!;
            git(app.path, 'config', 'user.email', 'test@test.com');
            git(app.path, 'config', 'user.name', 'Test');
            git(app.path, 'config', 'commit.gpgsign', 'false');
            fs.writeFileSync(path.join(app.path, file), text);
            git(app.path, 'add', '-A');
            git(app.path, 'commit', '-q', '-m', `edit ${file}`);
            return app;
        }

        async function apply(chatId: string, body: unknown = {}) {
            return call(baseUrl, `/api/repo-groups/${groupId}/remote-chats/${chatId}/apply`, 'POST', body);
        }

        it('squashes the sandbox work into the folder as one commit', async () => {
            const chat = await startChat('Add notes');
            await commitInSandbox(chat.sandboxId, 'NOTES.md', 'one\n');
            await commitInSandbox(chat.sandboxId, 'MORE.md', 'two\n');
            const before = git(folder(), 'rev-parse', 'HEAD');

            const res = await apply(chat.id);
            expect(res.status).toBe(200);
            const [result] = res.json().results;
            expect(result).toMatchObject({ name: 'app', outcome: 'applied', folder: 'app' });
            expect(result.commit).toBe(git(folder(), 'rev-parse', 'HEAD'));
            expect(git(folder(), 'rev-list', '--count', `${before}..HEAD`)).toBe('1');
            expect(git(folder(), 'log', '-1', '--format=%s')).toBe('Add notes');
            expect(fs.readFileSync(path.join(folder(), 'NOTES.md'), 'utf-8')).toBe('one\n');
            expect(git(folder(), 'status', '--porcelain')).toBe('');
        });

        it('keeps the sandbox commits with a merge commit', async () => {
            const chat = await startChat('Add notes');
            await commitInSandbox(chat.sandboxId, 'NOTES.md', 'one\n');
            const res = await apply(chat.id, { mode: 'merge' });
            expect(res.json().results[0].outcome).toBe('applied');
            expect(git(folder(), 'log', '-1', '--format=%P').split(' ')).toHaveLength(2);
        });

        it('reports nothing to apply, uncommitted work and a dirty folder without touching it', async () => {
            const chat = await startChat('Go');
            expect((await apply(chat.id)).json().results[0].outcome).toBe('no-changes');

            const app = await commitInSandbox(chat.sandboxId, 'NOTES.md', 'one\n');
            fs.writeFileSync(path.join(app.path, 'DRAFT.md'), 'wip\n');
            expect((await apply(chat.id)).json().results[0].outcome).toBe('uncommitted');
            fs.rmSync(path.join(app.path, 'DRAFT.md'));

            const before = git(folder(), 'rev-parse', 'HEAD');
            fs.writeFileSync(path.join(folder(), 'README.md'), 'local edit\n');
            expect((await apply(chat.id)).json().results[0].outcome).toBe('folder-dirty');
            expect(git(folder(), 'rev-parse', 'HEAD')).toBe(before);
            expect(fs.readFileSync(path.join(folder(), 'README.md'), 'utf-8')).toBe('local edit\n');
        });

        it('undoes a conflicting merge and leaves the folder as it was', async () => {
            const chat = await startChat('Edit readme');
            await commitInSandbox(chat.sandboxId, 'README.md', 'from the sandbox\n');
            fs.writeFileSync(path.join(folder(), 'README.md'), 'from me\n');
            git(folder(), 'commit', '-q', '-am', 'mine');
            const before = git(folder(), 'rev-parse', 'HEAD');

            expect((await apply(chat.id)).json().results[0].outcome).toBe('conflict');
            expect(git(folder(), 'rev-parse', 'HEAD')).toBe(before);
            expect(git(folder(), 'status', '--porcelain')).toBe('');
            expect(fs.readFileSync(path.join(folder(), 'README.md'), 'utf-8')).toBe('from me\n');
        });

        it('says when the project has no folder for a repo', async () => {
            const chat = await startChat('Go');
            await commitInSandbox(chat.sandboxId, 'NOTES.md', 'one\n');
            await store.updateWorkspace('ws-app', { remoteUrl: 'https://git.example.test/acme/other.git' });
            expect((await apply(chat.id)).json().results[0]).toMatchObject({ name: 'app', outcome: 'no-folder' });
        });

        it('refuses unknown chats', async () => {
            expect((await apply('rcnope')).status).toBe(404);
        });
    });

    describe('fresh sandbox setup', () => {
        const appFolder = () => path.join(tmp, 'clones', 'app');
        const node = (script: string) => `node -e "${script}"`;

        beforeEach(() => {
            fs.appendFileSync(path.join(appFolder(), '.git', 'info', 'exclude'), '.env*\nlocal-cache/\n');
            fs.writeFileSync(path.join(appFolder(), '.env.local'), 'TOKEN=dev\n');
            fs.mkdirSync(path.join(appFolder(), 'local-cache'));
            fs.writeFileSync(path.join(appFolder(), 'local-cache', 'big.bin'), 'x');
            fs.writeFileSync(path.join(appFolder(), 'untracked.txt'), 'not ignored\n');
        });

        it('copies matching ignored files and runs the setup command before the chat starts', async () => {
            await updateRepoGroup(dataDir, store, groupId, {
                sandboxSetup: { 'ws-app': { command: node("require('fs').writeFileSync('setup-ran.txt', 'yes')"), copy: ['.env*'] } },
            });
            const chat = await startChat('Go');
            const sandbox = (await service.get(chat.sandboxId))!;
            const app = sandbox.repos.find(r => r.name === 'app')!;

            expect(sandbox.status).toBe('ready');
            expect(app.copied).toEqual(['.env.local']);
            expect(app.setup).toMatchObject({ ok: true });
            expect(fs.readFileSync(path.join(app.path, '.env.local'), 'utf-8')).toBe('TOKEN=dev\n');
            expect(fs.readFileSync(path.join(app.path, 'setup-ran.txt'), 'utf-8')).toBe('yes');
            expect(fs.existsSync(path.join(app.path, 'local-cache'))).toBe(false);
            expect(fs.existsSync(path.join(app.path, 'untracked.txt'))).toBe(false);
            expect(sandbox.repos.find(r => r.name === 'docs')).toBeUndefined();
            expect(sandbox.available?.map(r => r.name)).toEqual(['docs']);
            expect(enqueueLocalChat).toHaveBeenCalledTimes(1);
        });

        it('copies whole ignored folders and never overwrites checked-out files', async () => {
            fs.writeFileSync(path.join(appFolder(), '.git', 'info', 'exclude'), 'README.md\nlocal-cache/\n');
            await updateRepoGroup(dataDir, store, groupId, { sandboxSetup: { 'ws-app': { copy: ['local-cache', 'README.md'] } } });
            const chat = await startChat('Go');
            const app = (await service.get(chat.sandboxId))!.repos.find(r => r.name === 'app')!;
            expect(app.copied).toEqual(['local-cache']);
            expect(fs.readFileSync(path.join(app.path, 'local-cache', 'big.bin'), 'utf-8')).toBe('x');
            expect(app.setup).toBeUndefined();
        });

        it('keeps the sandbox usable when the setup command fails, with its output', async () => {
            await updateRepoGroup(dataDir, store, groupId, {
                sandboxSetup: { 'ws-app': { command: node("console.error('boom'); process.exit(3)") } },
            });
            const chat = await startChat('Go');
            const sandbox = (await service.get(chat.sandboxId))!;
            const app = sandbox.repos.find(r => r.name === 'app')!;
            expect(sandbox.status).toBe('ready');
            expect(app.setup?.ok).toBe(false);
            expect(app.setup?.output).toContain('boom');
            expect(enqueueLocalChat).toHaveBeenCalledTimes(1);
            const [listed] = (await call(baseUrl, `/api/repo-groups/${groupId}/remote-chats`)).json().chats;
            expect(listed.setupFailures).toEqual([{ name: 'app', output: expect.stringContaining('boom') }]);
        });

        it('ignores copy lists for sandboxes made for other servers', async () => {
            hosting = true;
            const sandbox = await service.create({ repos: [{ url: URL_APP, setupCommand: '  ' }] }, { copy: [{ from: appFolder(), patterns: ['.env*'] }] });
            await service.waitForPrepared(sandbox.id);
            const app = (await service.get(sandbox.id))!.repos[0];
            expect(app.copied).toBeUndefined();
            expect(app.setup).toBeUndefined();
            expect(fs.existsSync(path.join(app.path, '.env.local'))).toBe(false);
        });

        it('refuses a setup command that is not a string', async () => {
            hosting = true;
            await expect(service.create({ repos: [{ url: URL_APP, setupCommand: 42 as unknown as string }] }))
                .rejects.toMatchObject({ status: 400 });
        });

        it('patches setup per repo and drops entries for repos that leave', async () => {
            await updateRepoGroup(dataDir, store, groupId, {
                sandboxSetup: { 'ws-app': { command: ' npm ci ', copy: ['.env*', '.env*', ' '] }, 'ws-docs': { command: 'make' } },
            });
            expect(readRepoGroup(dataDir, groupId)?.sandboxSetup).toEqual({
                'ws-app': { command: 'npm ci', copy: ['.env*'] }, 'ws-docs': { command: 'make' },
            });
            await updateRepoGroup(dataDir, store, groupId, { sandboxSetup: { 'ws-docs': null, 'ws-gone': { command: 'x' } } });
            expect(readRepoGroup(dataDir, groupId)?.sandboxSetup).toEqual({ 'ws-app': { command: 'npm ci', copy: ['.env*'] } });
            await updateRepoGroup(dataDir, store, groupId, { members: ['ws-docs'] });
            expect(readRepoGroup(dataDir, groupId)?.sandboxSetup).toBeUndefined();
        });
    });
});

describe('matchesCopyPattern', () => {
    it.each([
        ['.env.local', '.env*', true],
        ['packages/api/.env', '.env*', true],
        ['packages/api/.env', 'packages/*/.env', true],
        ['packages/api/deep/.env', 'packages/*/.env', false],
        ['packages/api/deep/.env', 'packages/**/.env', true],
        ['local-cache', 'local-cache/', true],
        ['local-cache', './local-cache', true],
        ['a.txt', '?.txt', true],
        ['ab.txt', '?.txt', false],
        ['env', '.env', false],
        ['x.env', '../x.env', false],
        ['x(1).env', 'x(1).env', true],
    ])('%s ~ %s = %s', (rel, pattern, expected) => {
        expect(matchesCopyPattern(rel, pattern)).toBe(expected);
    });
});
