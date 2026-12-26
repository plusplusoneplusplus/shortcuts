/**
 * A local project with runOn = a remote server starts chats in a sandbox there.
 *
 * The "remote" is a real sandbox host (SandboxService + routes over HTTP,
 * real Git against local bare repos); the local side reaches it through a
 * registered remote server's effectiveUrl. Queue admission goes through a
 * stubbed workspace directory so the body and identity checks are visible.
 */

import { fetchPeers } from '../../helpers/fetch-peers';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { PullRequestSchema, PullRequestState } from '@plusplusoneplusplus/coc-api';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { createRouter } from '../../../src/server/shared/router';
import { registerRemoteProjectChatRoutes, registerSandboxRoutes } from '../helpers/sandbox-rest-routes';
import { SandboxError, type SandboxGitRunner } from '../../../src/server/sandboxes/sandbox-service';
import { SandboxService } from '../../helpers/sandbox-service';
import { LISTING_WAIT_MS, RemoteProjectChats } from '../../../src/server/sandboxes/remote-project-chats';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { registerSandboxHost } from '../../helpers/sandbox-host-rpc';
import { createRepoGroup, mutateRepoGroup, projectFilesRoot, readRepoGroup, updateRepoGroup, updateRepoGroupPinnedFiles } from '../../../src/server/workspaces/repo-group-workspace';
import { RemoteChatAdmissionError } from '../../../src/server/servers/workspace-directory';
import type { Route } from '../../../src/server/types';
import { createMockProcessStore, type MockProcessStore } from '../helpers/mock-process-store';
import type { PeerChannel } from '../../../src/server/peers/peer-channel';
import { chatImageId } from '../../helpers/chat-image-id';
import { chatRpcOverRest } from '../../helpers/chat-rpc-over-rest';
import { ThreadStarts, firstChats } from '../../helpers/thread-starts';
import { registerChatReadTestRoutes } from '../../helpers/chat-read-routes';

/** The host's ChatService reads, answered from its process records by the test read routes. */
const remoteFetch = chatRpcOverRest((input, init) => fetch(input, init)) as typeof fetch;
import { DocumentCollection, ThreadResolveRequests } from '@plusplusoneplusplus/coc-native';
import { sandboxPlugins } from '../../../src/server/sandboxes/sandbox-plugins';
import type { SandboxPluginSnapshot } from '@plusplusoneplusplus/coc-shared/coc';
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

/** The event channel's `rpc.call` to the remote, carried here by HTTP to its own API. */
function httpPeers(fetchImpl: typeof fetch = remoteFetch): Pick<PeerChannel, 'request'> {
    return fetchPeers(() => remoteBase, fetchImpl);
}

/** The remote's base URL, for {@link httpPeers}. */
let remoteBase = '';

async function listen(routes: Route[], mcp?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean): Promise<{ server: http.Server; url: string }> {
    const router = createRouter({ routes, spaHtml: '' });
    const server = http.createServer((req, res) => { if (!mcp?.(req, res)) router(req, res); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

async function call(baseUrl: string, urlPath: string, method = 'GET', body?: unknown) {
    const res = await fetch(new URL(urlPath, baseUrl), {
        method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: () => JSON.parse(text) };
}

describe('remote project chats', () => {
    const URL_APP = 'https://git.example.test/acme/app.git';
    const URL_DOCS = 'https://git.example.test/acme/docs.git';
    let tmp: string;
    let localData: string;
    let host: SandboxService;
    let hostStore: MockProcessStore;
    let remote: { server: http.Server; url: string };
    let local: { server: http.Server; url: string };
    let localStore: MockProcessStore;
    let remoteOnline: boolean;
    let remoteKind: 'url' | 'devtunnel';
    let remoteStartChat: ReturnType<typeof vi.fn>;
    let chats: RemoteProjectChats;
    let starts: ThreadStarts;
    let groupId: string;
    let linksChanged: ReturnType<typeof vi.fn>;
    let pluginSnapshot: ReturnType<typeof vi.fn<(projectId: string) => Promise<{ snapshot: SandboxPluginSnapshot; skipped: string[] } | undefined>>>;

    beforeEach(async () => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remote-project-chats-')));
        localData = path.join(tmp, 'local');
        const bare: Record<string, string> = { [URL_APP]: makeBareRepo(tmp, 'app'), [URL_DOCS]: makeBareRepo(tmp, 'docs') };
        const runner: SandboxGitRunner = async (args, cwd) =>
            execFileSync('git', ['-C', cwd, ...args.map(arg => bare[arg] ?? arg)], { encoding: 'utf-8' });

        hostStore = createMockProcessStore();
        remoteStartChat = vi.fn(async () => 'queue_task-1');
        host = new SandboxService({ dataDir: path.join(tmp, 'remote'), store: hostStore, isEnabled: () => true, maxSandboxes: () => 10, git: runner, starts: firstChats(hostStore, () => host, remoteStartChat) });
        const remoteRoutes: Route[] = [];
        registerSandboxRoutes(remoteRoutes, host);
        // The origin reads a finished thread's final reply over the host's ChatService
        // (answered here from the host's process records, see chatRpcOverRest below).
        registerChatReadTestRoutes(remoteRoutes, { store: hostStore });
        // The origin reaches the host's sandboxes through its SandboxService RPCs.
        const rpc = createRpcHandler(router => registerSandboxHost(router, { host }));
        remote = await listen(remoteRoutes, rpc);
        remoteBase = remote.url;

        localStore = createMockProcessStore();
        for (const [id, name, url] of [['ws-app', 'app', URL_APP], ['ws-docs', 'docs', URL_DOCS]]) {
            const rootPath = path.join(tmp, 'clones', name);
            fs.mkdirSync(rootPath, { recursive: true });
            await localStore.registerWorkspace({ id, name, rootPath, remoteUrl: url });
        }
        groupId = (await createRepoGroup(localData, localStore, { name: 'Shop', members: ['ws-app', 'ws-docs'], readOnly: { 'ws-docs': true } })).id;
        await updateRepoGroup(localData, localStore, groupId, { runOn: { serverId: 'devbox' } });

        remoteOnline = true;
        remoteKind = 'url';
        linksChanged = vi.fn();
        pluginSnapshot = vi.fn(async () => undefined);
        starts = new ThreadStarts(localStore, id => id !== 'devbox' ? undefined
            : { label: 'Devbox', create: body => host.create(body), get: id => host.get(id) }, (projectId, id) => chats.frontChanged(projectId, id));
        chats = new RemoteProjectChats({
            onLinksChanged: linksChanged,
            dataDir: localData,
            store: localStore,
            remoteServers: { list: () => [{ id: 'devbox', label: 'Devbox', kind: remoteKind, url: remote.url, serverIdentity: 'remote-identity', addedAt: 0, updatedAt: 0, ...(remoteOnline ? { effectiveUrl: remote.url } : {}) } as any] },
            starts,
            serverIdentity: 'local-identity',
            pluginSnapshot,
            peers: httpPeers(),
        });
        const localRoutes: Route[] = [];
        registerRemoteProjectChatRoutes(localRoutes, chats);
        local = await listen(localRoutes);
    });

    afterEach(async () => {
        await new Promise<void>(resolve => remote.server.close(() => resolve()));
        await new Promise<void>(resolve => local.server.close(() => resolve()));
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    async function settle(sandboxId: string) {
        await host.waitForPrepared(sandboxId);
        // Its first chat is queued right after.
        await vi.waitFor(async () => expect((await host.get(sandboxId))?.firstChat?.state).not.toBe('pending'));
        await starts.advance();
    }

    it.each(['url', 'devtunnel'] as const)('forwards a plugin snapshot to a %s sandbox', async kind => {
        remoteKind = kind;
        const snapshot: SandboxPluginSnapshot = {
            globalEnabled: true, globalDisabledSkills: [],
            globalSkills: [{ name: 'one', files: [{ path: 'SKILL.md', content: Buffer.from('one').toString('base64') }] }],
            plugins: [],
        };
        pluginSnapshot.mockResolvedValue({ snapshot, skipped: [] });
        const link = await chats.start(groupId, { content: 'Fix it' });
        await settle(link.sandboxId);
        expect(pluginSnapshot).toHaveBeenCalledWith(groupId);
        const forwarded = await sandboxPlugins(path.join(tmp, 'remote'), link.workspaceId);
        expect(fs.readFileSync(path.join(forwarded!.globalSkillsDir, 'one', 'SKILL.md'), 'utf8')).toBe('one');
    });

    it('starts the sandbox and retains skipped-skill warnings in the thread result', async () => {
        const snapshot: SandboxPluginSnapshot = { globalEnabled: true, globalDisabledSkills: [], globalSkills: [], plugins: [] };
        pluginSnapshot.mockResolvedValue({ snapshot, skipped: ['/home/example/OneDrive/skills/offline (EIO)'] });
        const link = await chats.start(groupId, { content: 'Fix it' });
        await settle(link.sandboxId);
        const warning = 'Skipped unavailable auto-detected skills: /home/example/OneDrive/skills/offline (EIO).';
        expect(link.skillSnapshotWarning).toBe(warning);
        expect((await chats.list(groupId))[0].skillSnapshotWarning).toBe(warning);
        expect(await sandboxPlugins(path.join(tmp, 'remote'), link.workspaceId)).toBeDefined();
    });

    it('does not contact the host when the local plugin snapshot fails', async () => {
        pluginSnapshot.mockRejectedValue(new Error('Cannot read local skill: ETIMEDOUT'));

        await expect(chats.start(groupId, { content: 'Fix it' })).rejects.toThrow('Cannot read local skill: ETIMEDOUT');
        expect(await host.list()).toHaveLength(0);
    });

    it.each(['url', 'devtunnel'] as const)('propagates compaction settings through a %s host', async kind => {
        remoteKind = kind;
        const autoCompact = { enabled: true, thresholdTokens: 345_678 };
        const link = await chats.start(groupId, { content: 'Fix it', autoCompact });
        await settle(link.sandboxId);
        // Every remote takes the first message with the sandbox, over the channel.
        expect(remoteStartChat).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ autoCompact }));
    });

    it.each(['url', 'devtunnel'] as const)('carries uploaded images to the first message on a %s host', async kind => {
        remoteKind = kind;
        const attachments = [{ name: 'screen.png', mimeType: 'image/png', size: 3, dataUrl: 'data:image/png;base64,AQID' }];
        const link = await chats.start(groupId, { content: 'Fix this screen', attachments });
        await settle(link.sandboxId);
        expect(remoteStartChat).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ attachments }));
    });

    it('stores runOn in group.json and clears it with null', async () => {
        expect(readRepoGroup(localData, groupId)?.runOn).toEqual({ serverId: 'devbox' });
        await updateRepoGroup(localData, localStore, groupId, { name: 'Shop 2' });
        expect(readRepoGroup(localData, groupId)?.runOn).toEqual({ serverId: 'devbox' });
        await updateRepoGroup(localData, localStore, groupId, { runOn: null });
        expect(readRepoGroup(localData, groupId)?.runOn).toBeUndefined();
    });

    it('creates a sandbox of the project repos and queues the first message once it is ready', async () => {
        const res = await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content: 'Fix the login bug\nmore detail', provider: 'claude' });
        expect(res.status).toBe(202);
        const created = res.json().chat;
        expect(created).toMatchObject({ projectId: groupId, serverId: 'devbox', serverLabel: 'Devbox', state: 'preparing', title: 'Fix the login bug' });
        expect(created).not.toHaveProperty('pending');

        const sandbox = (await host.get(created.sandboxId))!;
        expect(sandbox.origin).toEqual({ server: 'local-identity', project: groupId, label: serverMachineName() });
        // Only the main repo is checked out; the others wait until the chat adds them.
        expect(sandbox.repos.map(r => [r.url, r.readOnly])).toEqual([[URL_APP, false]]);
        expect(sandbox.available?.map(r => [r.url, r.readOnly])).toEqual([[URL_DOCS, true]]);

        await settle(created.sandboxId);
        expect(remoteStartChat).toHaveBeenCalledTimes(1);
        const [queuedIn, request] = remoteStartChat.mock.calls[0];
        expect(queuedIn).toMatchObject({ id: created.sandboxId, workspaceId: sandbox.workspaceId });
        expect(request).toMatchObject({ mode: 'autopilot', content: 'Fix the login bug\nmore detail', provider: 'claude' });

        const listed = (await call(local.url, `/api/repo-groups/${groupId}/remote-chats`)).json().chats;
        expect(listed).toHaveLength(1);
        expect(listed[0]).toMatchObject({ state: 'started', processId: 'queue_task-1', online: true, baseUrl: expect.any(String), sandboxStatus: 'ready', branch: sandbox.branch, availableRepos: [sandbox.available![0].name] });

        // Advancing again never queues a second time.
        await starts.advance();
        expect(remoteStartChat).toHaveBeenCalledTimes(1);
    });

    it('signals a new thread as soon as it is recorded, again when its chat starts, and when it is forgotten', async () => {
        const created = await chats.start(groupId, { content: 'Fix the login bug' });
        // Recorded while the sandbox is still preparing: dashboards list it now.
        expect(created.state).toBe('preparing');
        expect(linksChanged).toHaveBeenCalledWith(groupId);
        const afterStart = linksChanged.mock.calls.length;

        await settle(created.sandboxId);
        expect(linksChanged.mock.calls.length).toBeGreaterThan(afterStart);

        // Listing only reads: no signal (a signal per read would loop with the dashboard).
        const afterList = linksChanged.mock.calls.length;
        await chats.list(groupId);
        await chats.list(groupId);
        expect(linksChanged.mock.calls.length).toBe(afterList);

        await chats.remove(groupId, created.id);
        expect(linksChanged.mock.calls.length).toBe(afterList + 1);
        expect(linksChanged).toHaveBeenLastCalledWith(groupId);
    });

    it('lists a thread with its sandbox\'s startup steps, recording time and first-message queue time', async () => {
        const created = await chats.start(groupId, { content: 'Fix the login bug' });
        expect(created.recordMs).toEqual(expect.any(Number));
        await settle(created.sandboxId);
        const [listed] = await chats.list(groupId);
        expect(listed.startup?.steps.map(step => step.step)).toEqual(expect.arrayContaining(['slot', 'base', 'worktree']));
        expect(listed.startup?.totalMs).toEqual(expect.any(Number));
        expect(listed.recordMs).toEqual(expect.any(Number));
        expect(Date.parse(listed.chatQueuedAt!)).toBeGreaterThanOrEqual(Date.parse(listed.createdAt));
    });

    it('keeps working when the change signal throws', async () => {
        linksChanged.mockImplementation(() => { throw new Error('feed down'); });
        const created = await chats.start(groupId, { content: 'Fix the login bug' });
        expect(created.state).toBe('preparing');
    });

    it('sends this server\'s uploads the first message names by path along as attachments', async () => {
        const upload = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-attach-'));
        try {
            const image = path.join(upload, 'image.jpg');
            const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
            fs.writeFileSync(image, bytes);
            const created = await chats.start(groupId, { content: `Build the palette. Reference screenshot at ${image} if accessible.` });
            await settle(created.sandboxId);
            const payload = remoteStartChat.mock.calls[0][1];
            expect(payload.content).toBe('Build the palette. Reference screenshot at image.jpg (attached to this message) if accessible.');
            expect(payload.attachments).toEqual([
                { name: 'image.jpg', mimeType: 'image/jpeg', size: bytes.length, dataUrl: `data:image/jpeg;base64,${bytes.toString('base64')}` },
            ]);
        } finally {
            fs.rmSync(upload, { recursive: true, force: true });
        }
    });

    it.each(['url', 'devtunnel'] as const)('records bounded optional-file omissions on a %s start without failing delivery', async kind => {
        remoteKind = kind;
        const upload = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-attach-'));
        try {
            const file = path.join(upload, 'notes.txt');
            const missing = path.join(upload, 'private-name.txt');
            fs.writeFileSync(file, 'notes');
            const created = await chats.start(groupId, { content: `Read ${file} and ${missing}` });
            await settle(created.sandboxId);
            const [link] = await chats.list(groupId);
            expect(link).toMatchObject({ state: 'started', attachmentWarning: 'Optional attachments omitted (missing: 1).' });
            expect(link.error).toBeUndefined();
            expect(created.attachmentWarning).toBe(link.attachmentWarning);
            const payload = remoteStartChat.mock.calls[0][1];
            expect(payload.attachments.map((a: { name: string }) => a.name)).toEqual(['notes.txt']);
        } finally {
            fs.rmSync(upload, { recursive: true, force: true });
        }
    });

    it('reads the files the first message names when the thread starts, so removing them later loses nothing', async () => {
        const upload = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-attach-'));
        try {
            const file = path.join(upload, 'temporary.txt');
            fs.writeFileSync(file, 'temporary');
            const created = await chats.start(groupId, { content: `Read ${file}` });
            fs.unlinkSync(file);
            await settle(created.sandboxId);
            const [link] = await chats.list(groupId);
            expect(link.state).toBe('started');
            expect(link.attachmentWarning).toBeUndefined();
            expect(remoteStartChat.mock.calls[0][1].content).toBe('Read temporary.txt (attached to this message)');
            expect(remoteStartChat.mock.calls[0][1].attachments.map((a: { name: string }) => a.name)).toEqual(['temporary.txt']);
        } finally {
            fs.rmSync(upload, { recursive: true, force: true });
        }
    });

    describe('images from the orchestrator chat', () => {
        const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
        const wire = () => ({ name: `${chatImageId(PNG)}.png`, mimeType: 'image/png', size: expect.any(Number), dataUrl: PNG });
        beforeEach(async () => {
            await localStore.addProcess({ id: 'orch-1', type: 'chat', status: 'completed', promptPreview: '', fullPrompt: '', startTime: new Date(),
                conversationTurns: [{ role: 'user', content: 'see this', images: [PNG], timestamp: new Date(), turnIndex: 0, timeline: [] }] } as never);
        });

        it('attaches the named images to the first message once the sandbox is ready', async () => {
            const created = await chats.start(groupId, { content: 'Fix what the screenshot shows', parentProcessId: 'orch-1', imageIds: [chatImageId(PNG)] });
            await settle(created.sandboxId);
            expect(remoteStartChat.mock.calls[0][1].attachments).toEqual([wire()]);
        });

        it('sends them with the first chat to a tunnel remote too', async () => {
            remoteKind = 'devtunnel';
            const created = await chats.start(groupId, { content: 'Fix it', parentProcessId: 'orch-1', imageIds: [chatImageId(PNG)] });
            await settle(created.sandboxId);
            expect(remoteStartChat.mock.calls[0][1].attachments).toEqual([wire()]);
        });

        it('refuses an id the chat does not hold before creating a sandbox', async () => {
            await expect(chats.start(groupId, { content: 'Fix it', parentProcessId: 'orch-1', imageIds: ['img_0123456789'] }))
                .rejects.toMatchObject({ status: 400, message: expect.stringContaining('Unknown attachment id') });
            expect(await host.list()).toHaveLength(0);
        });
    });

    it('sends no attachments when the first message names no upload', async () => {
        const created = await chats.start(groupId, { content: `Read ${path.join(tmp, 'clones', 'app', 'README.md')}` });
        await settle(created.sandboxId);
        expect(remoteStartChat.mock.calls[0][1]).not.toHaveProperty('attachments');
    });

    it('sends the project instructions with the sandbox and the thread model with its first message', async () => {
        await updateRepoGroup(localData, localStore, groupId, { instructions: 'Keep PRs small.' });
        const created = await chats.start(groupId, { content: 'Fix it', provider: 'claude', model: 'claude-opus-4-8', reasoningEffort: 'high' });
        expect((await host.get(created.sandboxId))!.origin).toEqual({ server: 'local-identity', project: groupId, instructions: 'Keep PRs small.', label: serverMachineName() });
        await settle(created.sandboxId);
        expect(remoteStartChat.mock.calls[0][0].origin?.instructions).toBe('Keep PRs small.');
        expect(await chats.list(groupId)).toMatchObject([{ id: created.id, state: 'started' }]);
        expect(remoteStartChat.mock.calls[0][1]).toMatchObject({ provider: 'claude', model: 'claude-opus-4-8', reasoningEffort: 'high' });

        const tiered = await chats.start(groupId, { content: 'Fix more', provider: 'claude', effortTier: 'low' });
        await settle(tiered.sandboxId);
        expect(remoteStartChat.mock.calls[1][1]).toMatchObject({ effortTier: 'low' });
        expect(remoteStartChat.mock.calls[1][1]).not.toHaveProperty('model');
    });

    it('uses the project\'s default thread model when the first message names none', async () => {
        await updateRepoGroup(localData, localStore, groupId, { models: { threads: { provider: 'codex', effortTier: 'high', model: 'tier-model' } } });
        const created = await chats.start(groupId, { content: 'Fix it' });
        await settle(created.sandboxId);
        expect(remoteStartChat.mock.calls[0][1]).toMatchObject({ provider: 'codex', effortTier: 'high' });
        expect(remoteStartChat.mock.calls[0][1]).not.toHaveProperty('model');
    });

    it('keeps the default thread tier when the project routes providers automatically', async () => {
        await updateRepoGroup(localData, localStore, groupId, { models: { threads: { effortTier: 'medium', autoProviderRouting: true } } });
        const created = await chats.start(groupId, { content: 'Fix it' });
        await settle(created.sandboxId);
        expect(remoteStartChat.mock.calls[0][1].provider).toBeUndefined();
        expect(remoteStartChat.mock.calls[0][1]).toMatchObject({ effortTier: 'medium' });
    });

    it('lists the linked chat\'s question and activity, and the other chats in its sandbox', async () => {
        const created = (await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content: 'Go' })).json().chat;
        await settle(created.sandboxId);
        const workspaceId = (await host.get(created.sandboxId))!.workspaceId;
        const base = { type: 'chat', metadata: { workspaceId } };
        hostStore.processes.set('queue_task-1', { ...base, metadata: { workspaceId, liveStatus: { text: 'Running tests', at: '2026-12-12T10:30:00Z' } },
            id: 'queue_task-1', status: 'running', title: 'Go', startTime: new Date('2026-12-12T10:00:00Z'),
            lastEventAt: new Date('2026-12-12T10:30:00Z'), pendingAskUser: [{ id: 'q1', question: 'Which branch?' }] } as any);
        hostStore.processes.set('kid', { ...base, id: 'kid', status: 'completed', promptPreview: 'Write the tests', parentProcessId: 'queue_task-1',
            startTime: new Date('2026-12-12T10:10:00Z'), conversationTurns: [{ role: 'assistant', content: 'Tests added.', timestamp: new Date(), turnIndex: 0 }] } as any);

        const [chat] = (await call(local.url, `/api/repo-groups/${groupId}/remote-chats`)).json().chats;
        expect(chat).toMatchObject({ chatStatus: 'running', activityAt: '2026-12-12T10:30:00.000Z', pendingAskUserCount: 1, liveStatus: 'Running tests' });
        expect(chat.sandboxChats).toEqual([{
            processId: 'kid', status: 'completed', promptPreview: 'Write the tests', parentProcessId: 'queue_task-1', activityAt: '2026-12-12T10:10:00.000Z',
            lastReplyPreview: 'Tests added.', startedAt: '2026-12-12T10:10:00.000Z',
        }]);
    });

    it('follows up on what coc-server listed of a thread', async () => {
        const created = await chats.start(groupId, { content: 'Go' });
        await settle(created.sandboxId);
        const seen: string[] = [];
        (chats as unknown as { options: { onRemoteChat: unknown } }).options.onRemoteChat = (_link: unknown, chat: { processId: string }) => seen.push(chat.processId);
        linksChanged.mockClear();
        chats.frontListed(groupId, [
            { id: created.id, read: 9, chat: { processId: 'queue_task-1', status: 'running' } as never, changed: true, unread: [] },
            { id: 'rcgone', changed: true, unread: [] },
        ]);
        expect(seen).toEqual(['queue_task-1']);
        expect(linksChanged).toHaveBeenCalledTimes(1);
    });

    it('hands each listing of a remote thread\'s chat to onRemoteChat (for notifications)', async () => {
        const seen: Array<[string, string, string, number | undefined]> = [];
        (chats as unknown as { options: { onRemoteChat: unknown } }).options.onRemoteChat =
            (link: { projectId: string; serverId: string }, chat: { processId: string; pendingAskUserCount?: number }) =>
                seen.push([link.projectId, link.serverId, chat.processId, chat.pendingAskUserCount]);
        const created = (await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content: 'Go' })).json().chat;
        await settle(created.sandboxId);
        const workspaceId = (await host.get(created.sandboxId))!.workspaceId;
        hostStore.processes.set('queue_task-1', { type: 'chat', metadata: { workspaceId }, id: 'queue_task-1', status: 'running', title: 'Go',
            startTime: new Date('2026-12-12T10:00:00Z'), pendingAskUser: [{ id: 'q1', question: 'Which branch?' }] } as any);
        await call(local.url, `/api/repo-groups/${groupId}/remote-chats`);
        expect(seen).toContainEqual([groupId, 'devbox', 'queue_task-1', 1]);
    });

    it('checks out repos the project names by URL only, with their branch, though nothing is cloned here', async () => {
        await updateRepoGroup(localData, localStore, groupId, { members: ['ws-app'] });
        await mutateRepoGroup(localData, groupId, file => ({ ...file, remoteRepos: [{ url: URL_DOCS, branch: 'main', readOnly: true }] }));
        const created = (await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content: 'Go' })).json().chat;
        const sandbox = (await host.get(created.sandboxId))!;
        expect(sandbox.repos.map(r => r.url)).toEqual([URL_APP]);
        expect(sandbox.available?.map(r => [r.url, r.readOnly, r.baseRef])).toEqual([[URL_DOCS, true, 'main']]);
    });

    it('sends each repo setup command to the remote but never the local copy list', async () => {
        await updateRepoGroup(localData, localStore, groupId, {
            sandboxSetup: { 'ws-app': { command: `node -e "require('fs').writeFileSync('ran.txt', 'ok')"`, copy: ['.env*'] } },
        });
        const created = (await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content: 'Go' })).json().chat;
        await settle(created.sandboxId);
        const app = (await host.get(created.sandboxId))!.repos.find(r => r.url === URL_APP)!;
        expect(app.setup).toMatchObject({ ok: true });
        expect(app.copied).toBeUndefined();
        expect(fs.readFileSync(path.join(app.path, 'ran.txt'), 'utf-8')).toBe('ok');
    });

    it('fails the chat when the host cannot queue its first message', async () => {
        remoteStartChat.mockRejectedValueOnce(new Error('Admission refused'));
        const created = (await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content: 'Go' })).json().chat;
        await settle(created.sandboxId);
        const [chat] = await chats.list(groupId);
        expect(chat).toMatchObject({ state: 'failed', error: expect.stringContaining('Admission refused') });
    });

    it('fails the chat when the sandbox fails', async () => {
        fs.rmSync(path.join(tmp, 'app.git'), { recursive: true, force: true });
        const created = (await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content: 'Go' })).json().chat;
        await settle(created.sandboxId);
        const [chat] = await chats.list(groupId);
        expect(chat.state).toBe('failed');
        expect(chat.sandboxStatus).toBe('failed');
        expect(remoteStartChat).not.toHaveBeenCalled();
    });

    it('keeps last-known links when the remote is offline', async () => {
        const created = (await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content: 'Go' })).json().chat;
        await settle(created.sandboxId);
        remoteOnline = false;
        const [chat] = await chats.list(groupId);
        expect(chat).toMatchObject({ id: created.id, state: 'started', online: false });
        expect((await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content: 'Again' })).status).toBe(409);
    });

    it('reports a started thread whose chat the reachable host does not have as failed and lost, not working', async () => {
        const created = (await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content: 'Replace the adapters' })).json().chat;
        await settle(created.sandboxId);
        const later = new RemoteProjectChats({ starts,
            dataDir: localData, store: localStore, serverIdentity: 'local-identity', peers: httpPeers(),
            now: () => new Date(Date.now() + 10 * 60_000),
            remoteServers: { list: () => [{ id: 'devbox', label: 'Devbox', kind: 'url', url: remote.url, serverIdentity: 'remote-identity', addedAt: 0, updatedAt: 0, effectiveUrl: remote.url } as any] },
        });

        // Just started: the host may not list the chat yet.
        expect((await chats.list(groupId))[0]).toMatchObject({ state: 'started' });
        expect((await chats.list(groupId))[0].chatLost).toBeUndefined();

        const [chat] = await later.list(groupId);
        expect(chat).toMatchObject({ id: created.id, state: 'started', chatStatus: 'failed', chatLost: true, brief: 'Replace the adapters' });
        expect(chat.error).toContain('queue_task-1');
        expect(chat.error).toContain('Start it again to re-send the brief.');

        // The chat listing again clears it.
        const workspaceId = (await host.get(created.sandboxId))!.workspaceId;
        hostStore.processes.set('queue_task-1', { id: 'queue_task-1', type: 'chat', status: 'running', title: 'Go',
            startTime: new Date(), lastEventAt: new Date(), metadata: { workspaceId } } as any);
        const [back] = await later.list(groupId);
        expect(back).toMatchObject({ chatStatus: 'running' });
        expect(back.chatLost).toBeUndefined();
        expect(back.brief).toBeUndefined();
    });

    it('says the brief was not saved for a lost thread without a saved start request', async () => {
        const created = (await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content: 'Replace the adapters' })).json().chat;
        await settle(created.sandboxId);
        const later = new RemoteProjectChats({ starts,
            dataDir: localData, store: localStore, serverIdentity: 'local-identity', peers: httpPeers(),
            now: () => new Date(Date.now() + 10 * 60_000),
            remoteServers: { list: () => [{ id: 'devbox', label: 'Devbox', kind: 'url', url: remote.url, serverIdentity: 'remote-identity', addedAt: 0, updatedAt: 0, effectiveUrl: remote.url } as any] },
        });
        const links = (later as any).links;
        const stored = links.get(groupId, created.id);
        const { startRequest: _dropped, ...legacy } = stored;
        links.put(groupId, created.id, legacy);

        const [chat] = await later.list(groupId);
        expect(chat).toMatchObject({ chatLost: true });
        expect(chat.error).toContain('Its brief was not saved');
        expect(chat.error).not.toContain('Start it again');
        expect(chat.brief).toBeUndefined();
    });

    it('starts a lost thread again with the provider, model, mode and parent it first had, and forgets the old link', async () => {
        const created = await chats.start(groupId, {
            content: 'Replace the adapters', provider: 'gemini', model: 'gemini-neon', reasoningEffort: 'high', mode: 'ask', parentProcessId: 'queue_parent',
        });
        await settle(created.sandboxId);
        expect(remoteStartChat).toHaveBeenCalledTimes(1);

        const again = await chats.restart(groupId, created.id);
        await settle(again.sandboxId);

        expect(again.id).not.toBe(created.id);
        expect(again.parentProcessId).toBe('queue_parent');
        expect(remoteStartChat).toHaveBeenCalledTimes(2);
        expect(remoteStartChat.mock.calls[1][1]).toMatchObject({
            provider: 'gemini', model: 'gemini-neon', reasoningEffort: 'high', content: 'Replace the adapters', mode: 'ask',
        });
        expect((await chats.list(groupId)).map(c => c.id)).toEqual([again.id]);
        await expect(chats.restart(groupId, created.id)).rejects.toMatchObject({ status: 404 });
    });

    it('keeps each thread\'s last listed chat state while its host is offline, across restarts', async () => {
        const created = (await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content: 'Go' })).json().chat;
        await settle(created.sandboxId);
        const workspaceId = (await host.get(created.sandboxId))!.workspaceId;
        hostStore.processes.set('queue_task-1', { id: 'queue_task-1', type: 'chat', status: 'completed', title: 'Go',
            startTime: new Date('2026-12-12T10:00:00Z'), lastEventAt: new Date('2026-12-12T10:05:00Z'),
            metadata: { workspaceId, threadResolution: { resolved: true, at: '2026-12-12T11:00:00.000Z' } } } as any);
        expect((await chats.list(groupId))[0]).toMatchObject({ online: true, chatStatus: 'completed', resolvedAt: '2026-12-12T11:00:00.000Z' });

        remoteOnline = false;
        const restarted = new RemoteProjectChats({ starts,
            dataDir: localData, store: localStore, serverIdentity: 'local-identity',
            remoteServers: { list: () => [{ id: 'devbox', label: 'Devbox', kind: 'url', url: remote.url, addedAt: 0, updatedAt: 0 } as any] },
        });
        for (const list of [chats, restarted]) {
            const [chat] = await list.list(groupId);
            expect(chat).toMatchObject({ id: created.id, online: false, chatStatus: 'completed', resolvedAt: '2026-12-12T11:00:00.000Z' });
            expect(chat.liveStatus).toBeUndefined();
        }
    });

    it('answers from a slow host\'s last listing instead of waiting, with one shared read for concurrent lists', async () => {
        const created = (await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content: 'Go' })).json().chat;
        await settle(created.sandboxId);
        expect((await chats.list(groupId))[0]).toMatchObject({ id: created.id, online: true, sandboxStatus: 'ready' });

        const realList = host.list.bind(host);
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const slow = vi.spyOn(host, 'list').mockImplementation(async origin => { await gate; return realList(origin); });
        const started = Date.now();
        const [first, second] = await Promise.all([chats.list(groupId), chats.list(groupId)]);
        expect(Date.now() - started).toBeLessThan(LISTING_WAIT_MS + 1_000);
        expect(first[0]).toMatchObject({ id: created.id, online: true, sandboxStatus: 'ready' });
        expect(second[0]).toMatchObject({ id: created.id, online: true });
        expect(slow).toHaveBeenCalledTimes(1);
        release();
        slow.mockRestore();
    });

    it('does not call a thread removed because a slow host\'s listing is older than the thread', async () => {
        const first = await chats.start(groupId, { content: 'First' });
        await settle(first.sandboxId);
        await chats.list(groupId);
        const stored = (id: string) => new DocumentCollection<any>(localStore.getDatabase(), 'remote-project-chats').get(groupId, id);

        const realList = host.list.bind(host);
        const old = await realList();
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const slow = vi.spyOn(host, 'list').mockImplementation(async () => { await gate; return old; });
        try {
            // Answered from before the second thread, now and once the read that began before it lands.
            const listing = chats.list(groupId);
            await vi.waitFor(() => expect(slow).toHaveBeenCalledOnce());
            slow.mockImplementation(realList);
            const second = await chats.start(groupId, { content: 'Second' });
            await settle(second.sandboxId);
            const row = async () => (await chats.list(groupId)).find(chat => chat.id === second.id);
            await listing;
            expect((await row())!.sandboxStatus).not.toBe('removed');
            release();
            expect((await row())!.sandboxStatus).not.toBe('removed');
            expect(stored(second.id)).not.toHaveProperty('removedAt');
            expect((await row())!.sandboxStatus).toBe('ready');
        } finally {
            release();
            slow.mockRestore();
        }
    });

    it('does not hold the thread list on a slow host it has never listed (after a restart)', async () => {
        const created = (await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content: 'Go' })).json().chat;
        await settle(created.sandboxId);
        expect((await chats.list(groupId))[0]).toMatchObject({ id: created.id, online: true, sandboxStatus: 'ready' });

        const signalled = vi.fn();
        const restarted = new RemoteProjectChats({ starts,
            onLinksChanged: signalled,
            dataDir: localData, store: localStore, serverIdentity: 'local-identity', peers: httpPeers(),
            remoteServers: { list: () => [{ id: 'devbox', label: 'Devbox', kind: 'url', url: remote.url, effectiveUrl: remote.url, serverIdentity: 'remote-identity', addedAt: 0, updatedAt: 0 } as any] },
        });
        const realList = host.list.bind(host);
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const slow = vi.spyOn(host, 'list').mockImplementation(async origin => { await gate; return realList(origin); });
        try {
            const started = Date.now();
            const [first] = await restarted.list(groupId);
            expect(Date.now() - started).toBeLessThan(LISTING_WAIT_MS + 1_000);
            // Still listing: the row keeps its last known state and stays online, not 'removed'.
            expect(first).toMatchObject({ id: created.id, online: true });
            expect(first.sandboxStatus).not.toBe('removed');
            expect(signalled).not.toHaveBeenCalled();

            release();
            await vi.waitFor(() => expect(signalled).toHaveBeenCalledWith(groupId));
            expect((await restarted.list(groupId))[0]).toMatchObject({ id: created.id, online: true, sandboxStatus: 'ready' });
        } finally {
            release();
            slow.mockRestore();
        }
    });

    it.each([
        ['no content', { content: ' ' }, 400, 'content'],
    ])('refuses %s', async (_name, body, status, message) => {
        const res = await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', body);
        expect(res.status).toBe(status);
        expect(res.json().error).toContain(message);
    });

    it('starts on an explicit server with explicit repo URLs instead of the project\'s', async () => {
        await updateRepoGroup(localData, localStore, groupId, { runOn: null });
        const created = await chats.start(groupId, { content: 'Go', serverId: 'devbox', repos: [{ url: URL_DOCS, readOnly: true }] });
        expect(created).toMatchObject({ serverId: 'devbox', state: 'preparing' });
        const sandbox = (await host.get(created.sandboxId))!;
        expect(sandbox.repos.map(r => [r.url, r.readOnly])).toEqual([[URL_DOCS, true]]);
        await host.waitForPrepared(created.sandboxId);
        await expect(chats.start(groupId, { content: 'Go', serverId: 'nowhere' })).rejects.toThrow("Server 'nowhere' is not registered");
    });

    it('starts a thread that names a project repo in the project\'s sandbox, with that repo checked out first', async () => {
        const created = (await chats.startThread(groupId, { content: 'Fix the docs', mainWorkspaceId: 'ws-docs' }))!;
        expect(created).toMatchObject({ serverId: 'devbox', state: 'preparing' });
        const sandbox = (await host.get(created.sandboxId))!;
        expect(sandbox.repos.map(r => [r.url, r.readOnly])).toEqual([[URL_DOCS, true]]);
        expect(sandbox.available?.map(r => r.url)).toEqual([URL_APP]);
        await host.waitForPrepared(created.sandboxId);

        // The project itself is no particular repo: the usual main repo.
        const plain = (await chats.startThread(groupId, { content: 'Go', mainWorkspaceId: groupId }))!;
        expect((await host.get(plain.sandboxId))!.repos.map(r => r.url)).toEqual([URL_APP]);
        await host.waitForPrepared(plain.sandboxId);
    });

    it('leaves a thread in place when the project runs in its folders or the named repo is not a sandbox repo', async () => {
        await localStore.registerWorkspace({ id: 'ws-other', name: 'other', rootPath: path.join(tmp, 'clones', 'other'), remoteUrl: URL_APP });
        expect(await chats.startThread(groupId, { content: 'Go', mainWorkspaceId: 'ws-other' })).toBeUndefined();
        await localStore.updateWorkspace('ws-docs', { remoteUrl: undefined });
        expect(await chats.startThread(groupId, { content: 'Go', mainWorkspaceId: 'ws-docs' })).toBeUndefined();
        await updateRepoGroup(localData, localStore, groupId, { runOn: null });
        expect(await chats.startThread(groupId, { content: 'Go' })).toBeUndefined();
        expect(await chats.startThread(groupId, { content: 'Go', mainWorkspaceId: 'ws-app' })).toBeUndefined();
        expect(await chats.startThread('group-missing', { content: 'Go' })).toBeUndefined();
    });

    it('requires a sandbox while preserving configured and explicit hosts', async () => {
        const start = vi.spyOn(chats, 'start').mockRejectedValue(new Error('sandbox unavailable'));
        const request = { content: 'Go' };
        await expect(chats.startThread(groupId, request, true)).rejects.toThrow('sandbox unavailable');
        expect(start).toHaveBeenLastCalledWith(groupId, request);
        await expect(chats.startThread(groupId, { ...request, serverId: 'other' }, true)).rejects.toThrow('sandbox unavailable');
        expect(start).toHaveBeenLastCalledWith(groupId, { ...request, serverId: 'other' });
        await updateRepoGroup(localData, localStore, groupId, { runOn: null });
        await expect(chats.startThread(groupId, request, true)).rejects.toThrow('sandbox unavailable');
        expect(start).toHaveBeenLastCalledWith(groupId, { ...request, serverId: 'local' });
    });

    it('starts the thread on a remote reached through a tunnel with one thread.start', async () => {
        remoteKind = 'devtunnel';
        const created = await chats.start(groupId, { content: 'Fix the login bug', provider: 'claude' });
        expect(created).toMatchObject({ serverId: 'devbox', state: 'preparing' });
        expect(created).not.toHaveProperty('firstChatOnHost');
        const sandbox = (await host.get(created.sandboxId))!;
        expect(sandbox.origin).toEqual({ server: 'local-identity', project: groupId, label: serverMachineName() });
        expect(sandbox.requestId).toBe(created.id);

        await settle(created.sandboxId);
        expect(remoteStartChat).toHaveBeenCalledTimes(1);
        expect(remoteStartChat.mock.calls[0][1]).toMatchObject({ content: 'Fix the login bug', mode: 'autopilot', provider: 'claude' });
        expect((await host.get(created.sandboxId))?.firstChat).toEqual({ state: 'started', processId: 'queue_task-1', queuedAt: expect.any(String) });
        expect((await chats.list(groupId))[0]).toMatchObject({ id: created.id, state: 'started', processId: 'queue_task-1' });
    });

    it('fails the thread when the remote cannot queue its first message', async () => {
        remoteKind = 'devtunnel';
        remoteStartChat.mockRejectedValueOnce(new Error('queue is paused'));
        const created = await chats.start(groupId, { content: 'Go' });
        await settle(created.sandboxId);
        expect((await chats.list(groupId))[0]).toMatchObject({ state: 'failed', error: 'queue is paused' });
    });

    it('queues a sandbox thread\'s first chat once, even when the request is retried', async () => {
        const request = { repos: [{ url: URL_APP }], title: 'Retry me', requestId: 'req-1', firstChat: { content: 'Go', mode: 'ask' as const } };
        const first = await host.create(request);
        const again = await host.create(request);
        expect(again.id).toBe(first.id);
        await settle(first.id);
        expect(remoteStartChat).toHaveBeenCalledTimes(1);
        expect(remoteStartChat.mock.calls[0][1]).toEqual({ content: 'Go', mode: 'ask' });
        expect((await host.get(first.id))?.firstChat).toEqual({ state: 'started', processId: 'queue_task-1', queuedAt: expect.any(String) });
    });

    it('refuses a first chat without content, or on a server that cannot start chats', async () => {
        await expect(host.create({ repos: [{ url: URL_APP }], firstChat: { content: '  ' } })).rejects.toThrow('firstChat.content is required');
        const noChats = new SandboxService({ dataDir: path.join(tmp, 'other'), store: createMockProcessStore(), isEnabled: () => true, maxSandboxes: () => 10 });
        await expect(noChats.create({ repos: [{ url: URL_APP }], firstChat: { content: 'Go' } })).rejects.toThrow('cannot start chats');
    });

    it('refuses projects that run locally or have only folders', async () => {
        await updateRepoGroup(localData, localStore, groupId, { runOn: null });
        expect((await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content: 'Go' })).status).toBe(400);

        await updateRepoGroup(localData, localStore, groupId, { runOn: { serverId: 'devbox' } });
        await localStore.updateWorkspace('ws-app', { remoteUrl: undefined });
        await localStore.updateWorkspace('ws-docs', { remoteUrl: undefined });
        const res = await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content: 'Go' });
        expect(res.status).toBe(400);
        expect(res.json().error).toContain('only: app, docs');
    });

    it('leaves folders out of the sandbox and tells the thread', async () => {
        await updateRepoGroup(localData, localStore, groupId, { instructions: 'Keep PRs small.' });
        await localStore.updateWorkspace('ws-docs', { remoteUrl: undefined });
        const created = await chats.start(groupId, { content: 'Go' });
        const sandbox = (await host.get(created.sandboxId))!;
        expect(sandbox.repos.map(r => r.url)).toEqual([URL_APP]);
        expect(sandbox.origin?.instructions).toBe(
            "These project folders stay on the project's computer and are not in this sandbox: docs.\n\nKeep PRs small.");
    });

    it('sends the project\'s pinned files with the first message', async () => {
        const root = projectFilesRoot(localData, groupId);
        fs.mkdirSync(path.join(root, 'specs'), { recursive: true });
        fs.writeFileSync(path.join(root, 'specs', 'plan.md'), '# Plan');
        await updateRepoGroupPinnedFiles(localData, groupId, { pin: 'specs/plan.md', pinned: true });
        await updateRepoGroupPinnedFiles(localData, groupId, { pin: 'gone.md', pinned: true });
        const created = await chats.start(groupId, { content: 'Follow the plan' });
        await settle(created.sandboxId);
        const payload = remoteStartChat.mock.calls[0][1];
        expect(payload.content).toBe('Follow the plan');
        expect(payload.attachments).toEqual([
            { name: 'plan.md', mimeType: 'text/plain', size: 6, dataUrl: `data:text/plain;base64,${Buffer.from('# Plan').toString('base64')}` },
        ]);
        expect((await chats.list(groupId))[0].attachmentWarning).toBe('Optional attachments omitted (missing: 1).');
    });

    it('forgets a link without touching a live remote sandbox', async () => {
        const created = (await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content: 'Go' })).json().chat;
        await settle(created.sandboxId);
        hostStore.processes.set('queue_task-1', { id: 'queue_task-1', type: 'chat', status: 'completed', startTime: new Date(), metadata: { workspaceId: (await host.get(created.sandboxId))!.workspaceId } } as any);
        expect((await call(local.url, `/api/repo-groups/${groupId}/remote-chats/${created.id}`, 'DELETE')).status).toBe(200);
        expect(await chats.list(groupId)).toEqual([]);
        expect((await host.get(created.sandboxId))?.status).toBe('ready');
        expect(hostStore.processes.has('queue_task-1')).toBe(true);
        await expect(host.remove(created.sandboxId, { purge: true })).rejects.toMatchObject({ status: 409 });
    });

    it('purges a deleted sandbox\'s chats and data on its host when the link is forgotten', async () => {
        const created = (await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content: 'Go' })).json().chat;
        await settle(created.sandboxId);
        const workspaceId = (await host.get(created.sandboxId))!.workspaceId;
        hostStore.processes.set('queue_task-1', { id: 'queue_task-1', type: 'chat', status: 'completed', startTime: new Date(), metadata: { workspaceId } } as any);
        const outputs = path.join(tmp, 'remote', 'repos', workspaceId, 'outputs');
        fs.mkdirSync(outputs, { recursive: true });
        fs.writeFileSync(path.join(outputs, 'queue_task-1.md'), 'reply');
        await host.remove(created.sandboxId, { force: true });
        expect(hostStore.processes.has('queue_task-1')).toBe(true);

        expect((await call(local.url, `/api/repo-groups/${groupId}/remote-chats/${created.id}`, 'DELETE')).status).toBe(200);
        expect(hostStore.processes.has('queue_task-1')).toBe(false);
        expect(fs.existsSync(path.join(tmp, 'remote', 'repos', workspaceId))).toBe(false);
        expect((await host.get(created.sandboxId))?.status).toBe('removed');
    });

    it('keeps a deleted sandbox\'s chats until the last link to it is forgotten, and while its host is offline', async () => {
        const created = await chats.start(groupId, { content: 'Go' });
        await settle(created.sandboxId);
        const workspaceId = (await host.get(created.sandboxId))!.workspaceId;
        hostStore.processes.set('queue_task-1', { id: 'queue_task-1', type: 'chat', status: 'completed', startTime: new Date(), metadata: { workspaceId } } as any);
        await host.remove(created.sandboxId, { force: true });
        const links = new DocumentCollection<any>(localStore.getDatabase(), 'remote-project-chats');
        const link = links.get(groupId, created.id);
        links.put('another-project', 'second', { ...link, id: 'second', projectId: 'another-project' });
        links.put(groupId, 'third', { ...link, id: 'third' });

        expect(await chats.remove(groupId, created.id)).toBe(true);
        remoteOnline = false;
        expect(await chats.remove(groupId, 'third')).toBe(true);
        remoteOnline = true;
        expect(hostStore.processes.has('queue_task-1')).toBe(true);
        expect(await chats.remove('another-project', 'unknown')).toBe(false);
        expect(await chats.remove('another-project', 'second')).toBe(true);
        expect(hostStore.processes.has('queue_task-1')).toBe(false);
    });

    it('does not bring back a link forgotten while its host was listing', async () => {
        const created = await chats.start(groupId, { content: 'Go' });
        await settle(created.sandboxId);
        const real = host.list.bind(host);
        let entered!: () => void, open!: () => void;
        const listing = new Promise<void>(resolve => { entered = resolve; });
        const gate = new Promise<void>(resolve => { open = resolve; });
        vi.spyOn(host, 'list').mockImplementation(async origin => { entered(); await gate; return real(origin); });
        const rows = chats.list(groupId);
        await listing;
        await host.remove(created.sandboxId, { force: true });
        await chats.remove(groupId, created.id);
        open();
        expect(await rows).toHaveLength(1);
        expect(await chats.list(groupId)).toEqual([]);
    });

    it('lists a closed sandbox\'s chat as finished and resolved, not running', async () => {
        const created = (await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content: 'Go' })).json().chat;
        await settle(created.sandboxId);
        const workspaceId = (await host.get(created.sandboxId))!.workspaceId;
        hostStore.processes.set('queue_task-1', { id: 'queue_task-1', type: 'chat', status: 'completed', title: 'Go',
            startTime: new Date('2026-12-12T10:00:00Z'), lastEventAt: new Date('2026-12-12T10:05:00Z'), metadata: { workspaceId } } as any);
        await host.park(created.sandboxId);

        const [chat] = (await call(local.url, `/api/repo-groups/${groupId}/remote-chats`)).json().chats;
        expect(chat).toMatchObject({ sandboxStatus: 'parked', chatStatus: 'completed' });
        expect(Date.parse(chat.resolvedAt)).toBeGreaterThan(Date.parse('2026-12-12T10:05:00Z'));
    });

    describe('a thread whose sandbox is deleted', () => {
        /** A started thread whose chat finished on the host at 10:05. */
        async function finishedThread() {
            const created = (await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content: 'Go' })).json().chat;
            await settle(created.sandboxId);
            const workspaceId = (await host.get(created.sandboxId))!.workspaceId;
            hostStore.processes.set('queue_task-1', { id: 'queue_task-1', type: 'chat', status: 'completed', title: 'Go',
                startTime: new Date('2026-12-12T10:00:00Z'), lastEventAt: new Date('2026-12-12T10:05:00Z'), metadata: { workspaceId } } as any);
            return { created, workspaceId };
        }
        const listed = async () => (await call(local.url, `/api/repo-groups/${groupId}/remote-chats`)).json().chats as any[];
        const stored = (id: string) => new DocumentCollection<any>(localStore.getDatabase(), 'remote-project-chats').get(groupId, id);

        it('stays resolved after the chat is resolved and then its sandbox deleted, across repeat listings, offline and restarts', async () => {
            const { created } = await finishedThread();
            // Resolve the chat on its host (what cleanup did), then delete the sandbox.
            const proc = hostStore.processes.get('queue_task-1')!;
            hostStore.processes.set('queue_task-1', { ...proc, metadata: { ...proc.metadata, threadResolution: { resolved: true, at: '2026-12-12T11:00:00.000Z' } } } as any);
            expect((await listed())[0].resolvedAt).toBe('2026-12-12T11:00:00.000Z');
            await host.remove(created.sandboxId, { force: true });

            const [chat] = await listed();
            expect(chat).toMatchObject({ id: created.id, state: 'started', sandboxStatus: 'removed', online: true });
            expect(chat.chatStatus).toBeUndefined();
            expect(Date.parse(chat.resolvedAt)).toBeGreaterThan(Date.parse('2026-12-12T10:05:00Z'));
            // Durable on the owner's link, and the first time is kept.
            expect(stored(created.id)).toMatchObject({ sandboxStatus: 'removed', removedAt: chat.resolvedAt });
            expect((await listed())[0].resolvedAt).toBe(chat.resolvedAt);
            remoteOnline = false;
            const restarted = new RemoteProjectChats({ starts,
                dataDir: localData, store: localStore, serverIdentity: 'local-identity',
                remoteServers: { list: () => [{ id: 'devbox', label: 'Devbox', kind: 'url', url: remote.url, addedAt: 0, updatedAt: 0 } as any] },
            });
            expect((await restarted.list(groupId))[0]).toMatchObject({ online: false, sandboxStatus: 'removed', resolvedAt: chat.resolvedAt });
        });

        it('resolves a thread whose sandbox is deleted directly', async () => {
            const { created } = await finishedThread();
            expect((await listed())[0].resolvedAt).toBeUndefined();
            await host.remove(created.sandboxId, { force: true });

            const [chat] = await listed();
            expect(chat).toMatchObject({ sandboxStatus: 'removed' });
            expect(chat.resolvedAt).toEqual(expect.any(String));
        });

        it('backfills a link stored as removed before removals were kept', async () => {
            const { created } = await finishedThread();
            await host.remove(created.sandboxId, { force: true });
            // The shape an older server left: removed, with no removal time.
            const links = new DocumentCollection<any>(localStore.getDatabase(), 'remote-project-chats');
            links.put(groupId, created.id, { ...links.get(groupId, created.id), sandboxStatus: 'removed' });
            expect(stored(created.id).removedAt).toBeUndefined();

            remoteOnline = false;
            expect((await listed())[0].resolvedAt).toBeUndefined(); // Offline: nothing new is known.
            remoteOnline = true;
            const [chat] = await listed();
            expect(chat.resolvedAt).toEqual(expect.any(String));
            expect(stored(created.id).removedAt).toBe(chat.resolvedAt);
        });

        it('leaves a closed sandbox\'s thread to its host: open again once its chat runs after the close', async () => {
            const { created, workspaceId } = await finishedThread();
            await host.park(created.sandboxId);
            const proc = hostStore.processes.get('queue_task-1')!;
            hostStore.processes.set('queue_task-1', { ...proc, lastEventAt: new Date(Date.now() + 60_000), metadata: { ...proc.metadata, workspaceId } } as any);

            const [chat] = await listed();
            expect(chat).toMatchObject({ sandboxStatus: 'parked', chatStatus: 'completed' });
            expect(chat.resolvedAt).toBeUndefined();
            expect(stored(created.id).removedAt).toBeUndefined();
        });

        it('keeps a failed start failed, not resolved, when its sandbox is gone', async () => {
            remoteStartChat.mockRejectedValueOnce(new Error('Remote refused the chat'));
            const created = (await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content: 'Go' })).json().chat;
            await settle(created.sandboxId);
            await host.remove(created.sandboxId, { force: true });
            const [chat] = await listed();
            expect(chat).toMatchObject({ state: 'failed', sandboxStatus: 'removed' });
            expect(chat.resolvedAt).toBeUndefined();
            expect(stored(created.id).removedAt).toBeUndefined();
        });

    });

    describe('a thread that reports to the chat that started it', () => {
        const ORCHESTRATOR = 'queue_orchestrator';
        const PR = 'https://github.com/acme/app/pull/12';
        let prState: 'open' | undefined;
        let readPrState: ((url: string) => Promise<'open' | 'draft' | 'merged' | 'closed'>) | undefined;
        let reporting: RemoteProjectChats;

        function createReporting() {
            return new RemoteProjectChats({
                starts, dataDir: localData, store: localStore, serverIdentity: 'local-identity', peers: httpPeers(),
                remoteServers: { list: () => [{ id: 'devbox', label: 'Devbox', kind: 'url', url: remote.url, effectiveUrl: remote.url, addedAt: 0, updatedAt: 0, serverIdentity: 'remote-identity' } as any] },
                reportRun: async () => ({ state: 'reported' }),
                ...(readPrState ? { pullRequestState: readPrState } : {}),
            });
        }

        beforeEach(() => {
            prState = undefined;
            readPrState = undefined;
            reporting = createReporting();
        });

        async function startThread(parentProcessId: string | null = ORCHESTRATOR) {
            const created = await reporting.start(groupId, { content: 'Fix the login bug', ...(parentProcessId ? { parentProcessId } : {}) });
            await settle(created.sandboxId);
            return { created, sandbox: (await host.get(created.sandboxId))! };
        }

        async function runningThread() {
            const started = await startThread();
            const list = host.list.bind(host);
            vi.spyOn(host, 'list').mockImplementation(async origin => (await list(origin)).map(item => prState
                ? { ...item, repos: item.repos.map(repo => ({ ...repo, pullRequest: { url: PR, id: 12, state: prState! } })) } : item));
            return started;
        }

        it('keeps the runs its server tells for coc-server to hand back', async () => {
            const { created, sandbox } = await startThread();
            expect(created.report).toEqual({ state: 'watching' });
            const run = {
                sandbox: { ...sandbox, chats: [{ processId: 'queue_task-1', status: 'completed', endTime: new Date().toISOString() }] },
                result: { reply: 'Fixed.' },
            };
            const held = () => new DocumentCollection<any>(localStore.getDatabase(), 'remote-project-chats').get(groupId, created.id).reportPendingRuns;
            expect(reporting.runEnded(groupId, run as never, 'another-identity')).toBe(true);
            expect(held()).toBeUndefined();
            expect(reporting.runEnded(groupId, run as never, 'remote-identity')).toBe(true);
            expect(reporting.runEnded(groupId, run as never, 'remote-identity')).toBe(true);
            expect(held()).toMatchObject([{ report: { summary: 'Fixed.', outcome: 'completed', parentProcessId: ORCHESTRATOR } }]);
        });

        it('keeps a thread row\'s PRs once its sandbox is gone, and reads their merge', async () => {
            const { created, sandbox } = await runningThread();
            prState = 'open';
            const rowPrs = async () => (await reporting.list(groupId)).find(link => link.id === created.id)?.pullRequests;
            expect(await rowPrs()).toEqual([expect.objectContaining({ url: PR, state: 'open' })]);

            // The host deletes the sandbox: it no longer lists it, so nothing tracks the PR there.
            const merged = vi.fn(async () => 'merged' as const);
            readPrState = merged;
            reporting = createReporting();
            vi.spyOn(host, 'list').mockImplementation(async () => []);
            expect(await rowPrs()).toEqual([expect.objectContaining({ url: PR, state: 'open' })]);
            await vi.waitFor(() => expect(merged).toHaveBeenCalledWith(PR));
            await vi.waitFor(async () => expect(await rowPrs()).toEqual([expect.objectContaining({ url: PR, state: 'merged' })]));

            // Merged PRs are never read again.
            await rowPrs();
            expect(merged).toHaveBeenCalledOnce();
            expect(sandbox.id).toBeTruthy();
        });

        it('keeps an earlier PR on the row after the sandbox\'s repo moves to a newer one', async () => {
            const { created } = await runningThread();
            prState = 'open';
            const rowPrs = async () => (await reporting.list(groupId)).find(link => link.id === created.id)?.pullRequests;
            await rowPrs();
            const spy = vi.spyOn(host, 'list');
            const list = spy.getMockImplementation()!;
            spy.mockImplementation(async origin => (await list(origin)).map(item => ({
                ...item,
                repos: item.repos.map(repo => repo.pullRequest ? { ...repo, pullRequest: { url: `${PR}3`, id: 123, state: 'open' as const } } : repo),
            })));
            expect((await rowPrs())?.map(pr => pr.url)).toEqual([`${PR}3`, PR]);
        });

        it('names the reporting thread for follow-ups from its parent chat only', async () => {
            const { created, sandbox } = await startThread();
            const target = { serverId: 'devbox', workspaceId: sandbox.workspaceId, processId: 'queue_task-1', parentProcessId: ORCHESTRATOR };
            expect(reporting.reportingThread(groupId, target)).toBe(created.id);
            expect(reporting.reportingThread(groupId, { ...target, parentProcessId: 'queue_other' })).toBeUndefined();
            expect(reporting.reportingThread(groupId, { ...target, processId: 'queue_other' })).toBeUndefined();
            expect(reporting.reportingThread('group-other', target)).toBeUndefined();
        });

        it('does not name a thread that no chat watches', async () => {
            const { sandbox } = await startThread(null);
            expect(reporting.reportingThread(groupId, { serverId: 'devbox', workspaceId: sandbox.workspaceId, processId: 'queue_task-1', parentProcessId: ORCHESTRATOR })).toBeUndefined();
        });

        it('does not watch threads no chat started, or links made before reporting existed', async () => {
            const { created } = await startThread(null);
            expect(created.report).toBeUndefined();
            expect((await reporting.list(groupId)).find(link => link.id === created.id)?.report).toBeUndefined();
            // The default instance (no reporter) never arms a report.
            const plain = await chats.start(groupId, { content: 'Other', parentProcessId: ORCHESTRATOR });
            expect(plain.report).toBeUndefined();
        });
    });
});
