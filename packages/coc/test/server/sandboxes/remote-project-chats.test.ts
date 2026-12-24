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
import { createCocClient, createCocTransport, PullRequestSchema, PullRequestState, SandboxService as SandboxRpcService } from '@plusplusoneplusplus/coc-api';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { createRouter } from '../../../src/server/shared/router';
import { registerRemoteProjectChatRoutes, registerSandboxRoutes } from '../helpers/sandbox-rest-routes';
import { SandboxError, SandboxService, type SandboxGitRunner } from '../../../src/server/sandboxes/sandbox-service';
import { LISTING_WAIT_MS, RemoteProjectChats } from '../../../src/server/sandboxes/remote-project-chats';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { registerSandboxService } from '../../../src/server/rpc/sandbox-service';
import { createRepoGroup, mutateRepoGroup, projectFilesRoot, readRepoGroup, updateRepoGroup, updateRepoGroupPinnedFiles } from '../../../src/server/workspaces/repo-group-workspace';
import { RemoteChatAdmissionError } from '../../../src/server/servers/workspace-directory';
import type { Route } from '../../../src/server/types';
import { createMockProcessStore, type MockProcessStore } from '../helpers/mock-process-store';
import { registerPeerService } from '../../../src/server/rpc/peer-service';
import { PeerChannel } from '../../../src/server/peers/peer-channel';
import { registerThreadStart, THREAD_START, type ThreadStartResult } from '../../../src/server/peers/thread-start';
import type { ThreadRunReport } from '../../../src/server/sandboxes/remote-project-chats';
import { createThreadRunReporter, DEFAULT_THREAD_RESULT_BATCHING, threadParentKey } from '../../../src/server/sandboxes/thread-run-reports';
import { chatImageId } from '../../helpers/chat-image-id';
import { chatRpcOverRest } from '../../helpers/chat-rpc-over-rest';
import { registerChatReadTestRoutes } from '../../helpers/chat-read-routes';

/** The host's ChatService reads, answered from its process records by the test read routes. */
const remoteFetch = chatRpcOverRest((input, init) => fetch(input, init)) as typeof fetch;
import { DocumentCollection, ThreadResolveRequests } from '@plusplusoneplusplus/coc-native';
import { createSandboxService } from '../../../src/server/rpc/sandbox-service';
import { sandboxThreadJson, sandboxThreadMessage } from '../../../src/server/sandboxes/sandbox-messages';
import { sandboxPlugins } from '../../../src/server/sandboxes/sandbox-plugins';
import { resolveRequestedThreads } from '../../../src/server/processes/thread-auto-resolve';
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
        host = new SandboxService({ dataDir: path.join(tmp, 'remote'), store: hostStore, isEnabled: () => true, maxSandboxes: () => 10, git: runner, startChat: remoteStartChat });
        const remoteRoutes: Route[] = [];
        registerSandboxRoutes(remoteRoutes, host);
        // The origin reads a finished thread's final reply over the host's ChatService
        // (answered here from the host's process records, see chatRpcOverRest below).
        registerChatReadTestRoutes(remoteRoutes, { store: hostStore });
        // The origin reaches the host's sandboxes through its SandboxService RPCs.
        const rpc = createRpcHandler(router => registerSandboxService(router, { host }));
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
        chats = new RemoteProjectChats({
            onLinksChanged: linksChanged,
            dataDir: localData,
            store: localStore,
            remoteServers: { list: () => [{ id: 'devbox', label: 'Devbox', kind: remoteKind, url: remote.url, serverIdentity: 'remote-identity', addedAt: 0, updatedAt: 0, ...(remoteOnline ? { effectiveUrl: remote.url } : {}) } as any] },
            // `thread.start` handled by the host's sandbox manager, as its event channel does it.
            peerThreads: { start: async (_identity, body) => host.create(body) },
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

    /** `thread.start` handled by the host's sandbox manager, as its event channel does it. */
    function viaHost() {
        return { start: async (_identity: string, body: any) => host.create(body) };
    }

    async function settle(sandboxId: string) {
        await host.waitForPrepared(sandboxId);
        // start() may have a pass in flight from before the sandbox was ready; wait it out, then run a fresh one.
        await chats.advance();
        await chats.advance();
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
        expect(sandboxThreadJson(sandboxThreadMessage(link)).skillSnapshotWarning).toBe(warning);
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
        await chats.advance();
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
        const advance = vi.spyOn(chats, 'advance').mockResolvedValue(undefined);
        try {
            const file = path.join(upload, 'temporary.txt');
            fs.writeFileSync(file, 'temporary');
            const created = await chats.start(groupId, { content: `Read ${file}` });
            fs.unlinkSync(file);
            advance.mockRestore();
            await settle(created.sandboxId);
            const [link] = await chats.list(groupId);
            expect(link.state).toBe('started');
            expect(link.attachmentWarning).toBeUndefined();
            expect(remoteStartChat.mock.calls[0][1].content).toBe('Read temporary.txt (attached to this message)');
            expect(remoteStartChat.mock.calls[0][1].attachments.map((a: { name: string }) => a.name)).toEqual(['temporary.txt']);
        } finally {
            advance.mockRestore();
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
        const rpc = createCocClient(SandboxRpcService, createCocTransport({ baseUrl: remote.url }));
        const [listed] = (await rpc.listSandboxes({ origin: `local-identity:${groupId}` })).sandboxes;
        expect(listed.origin?.instructions).toBe('');
        expect((await rpc.getSandbox({ id: created.sandboxId })).sandbox?.origin?.instructions).toBe('Keep PRs small.');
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

    it('tells coc-server what the other servers list, and forgets a thread it removed', async () => {
        const created = await chats.start(groupId, { content: 'Go' });
        await settle(created.sandboxId);
        const listing = await chats.frontListing(groupId);
        expect(listing).toMatchObject({ origin: `local-identity:${groupId}`, lost: [], links: [{ id: created.id, state: 'started' }] });
        const { devbox, local: here } = listing.servers;
        expect(devbox).toMatchObject({ label: 'Devbox', pending: false, sandboxes: [{ id: created.sandboxId }] });
        // This server makes no sandboxes in this test.
        expect(here).toBeUndefined();
        expect(devbox.read).toBeGreaterThan(listing.floors[created.id]);

        // A listing coc-server used is the oldest one that still counts.
        const seen: string[] = [];
        (chats as unknown as { options: { onRemoteChat: unknown } }).options.onRemoteChat = (_link: unknown, chat: { processId: string }) => seen.push(chat.processId);
        linksChanged.mockClear();
        chats.frontListed(groupId, [
            { id: created.id, read: devbox.read, chat: { processId: 'queue_task-1', status: 'running' } as never, changed: true, unread: [] },
            { id: 'rcgone', changed: true, unread: [] },
        ]);
        expect(seen).toEqual(['queue_task-1']);
        expect(linksChanged).toHaveBeenCalledTimes(1);
        expect((await chats.frontListing(groupId)).floors[created.id]).toBe(devbox.read);

        // The host keeps the chats of a sandbox that still exists; a deleted one's are purged.
        const purge = vi.spyOn(host, 'remove');
        await chats.frontRemoved(groupId, created, false);
        expect(purge).not.toHaveBeenCalled();
        await chats.frontRemoved(groupId, created, true);
        expect(purge).toHaveBeenCalledWith(created.sandboxId, expect.objectContaining({ purge: true }));
        expect(await host.get(created.sandboxId)).toBeDefined();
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

    it('names the host a started thread\'s chat lives on by its server identity, by its host chat id or link id', async () => {
        const created = (await call(local.url, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content: 'Go' })).json().chat;
        expect(chats.remoteChatHost('queue_task-1')).toBeUndefined();
        await settle(created.sandboxId);
        const host = { peer: 'remote-identity', label: 'Devbox', chatId: 'queue_task-1' };
        expect(chats.remoteChatHost('queue_task-1')).toEqual(host);
        expect(chats.remoteChatHost(created.id)).toEqual(host);
        expect(chats.remoteChatHost('other-chat')).toBeUndefined();
        // Offline, calls to it fail on the event channel with their own error.
        remoteOnline = false;
        expect(chats.remoteChatHost('queue_task-1')).toEqual(host);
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
        const later = new RemoteProjectChats({ peerThreads: viaHost(),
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
        expect(sandboxThreadJson(sandboxThreadMessage(chat))).toMatchObject({ chatStatus: 'failed', chatLost: true, brief: 'Replace the adapters' });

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
        const later = new RemoteProjectChats({ peerThreads: viaHost(),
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
        const restarted = new RemoteProjectChats({ peerThreads: viaHost(),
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
        const restarted = new RemoteProjectChats({ peerThreads: viaHost(),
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

    describe('over the event channel', () => {
        function overChannel(peerThreads?: { start(identity: string, body: any): Promise<any> }, serverIdentity: string | null = 'remote-identity') {
            remoteKind = 'devtunnel';
            return new RemoteProjectChats({
                dataDir: localData, store: localStore, serverIdentity: 'local-identity', peers: httpPeers(),
                remoteServers: { list: () => [{ id: 'devbox', label: 'Devbox', kind: 'devtunnel', url: remote.url, effectiveUrl: remote.url, ...(serverIdentity ? { serverIdentity } : {}), addedAt: 0, updatedAt: 0 } as any] },
                peerThreads,
            });
        }

        it('starts the thread with thread.start over a real channel', async () => {
            const remoteChannel = new PeerChannel('remote-identity', null);
            const homeChannel = new PeerChannel('local-identity', null);
            registerThreadStart(remoteChannel, request => host.create(request));
            const handler = createRpcHandler(router => registerPeerService(router, remoteChannel));
            const peerServer = http.createServer((req, res) => { if (!handler(req, res)) { res.writeHead(404); res.end(); } });
            await new Promise<void>(resolve => peerServer.listen(0, '127.0.0.1', resolve));
            try {
                homeChannel.setPeers([{ identity: 'remote-identity', url: `http://127.0.0.1:${(peerServer.address() as { port: number }).port}` }]);
                const viaChannel = overChannel({
                    start: async (identity, body) => (await homeChannel.request<ThreadStartResult>(identity, THREAD_START, body))?.sandbox,
                });
                const created = await viaChannel.start(groupId, { content: 'Fix the login bug', provider: 'claude' });
                const sandbox = (await host.get(created.sandboxId))!;
                expect(sandbox.origin).toEqual({ server: 'local-identity', project: groupId, label: serverMachineName() });
                await settle(created.sandboxId);
                expect(remoteStartChat.mock.calls[0][1]).toMatchObject({ content: 'Fix the login bug', provider: 'claude' });
            } finally {
                await remoteChannel.close();
                await homeChannel.close();
                await new Promise<void>(resolve => { peerServer.closeAllConnections(); peerServer.close(() => resolve()); });
            }
        });

        it.each([
            ['has no event channel', { start: async () => { throw new Error('the peer has no event channel (older CoC)'); } }],
            ['takes the event but has no thread.start handler', { start: async () => undefined }],
        ])('refuses to start a thread on a remote that %s, naming the server to update', async (_case, peerThreads) => {
            await expect(overChannel(peerThreads).start(groupId, { content: 'Go' }))
                .rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Devbox runs an older CoC .*Update CoC on Devbox/) });
            expect(await host.list()).toEqual([]);
            expect(await overChannel().list(groupId)).toEqual([]);
        });

        it('refuses to start a thread when the remote has not identified itself or this server has no channel', async () => {
            const start = vi.fn();
            await expect(overChannel({ start }, null).start(groupId, { content: 'Go' }))
                .rejects.toMatchObject({ status: 409, message: expect.stringContaining('Devbox has not identified itself') });
            await expect(overChannel(undefined).start(groupId, { content: 'Go' }))
                .rejects.toMatchObject({ status: 503, message: expect.stringContaining('event channel is off') });
            expect(start).not.toHaveBeenCalled();
        });

        it.each([['the same server', 'remote-identity'], ['another server', 'another-identity']])('keeps a waiting thread while the remote has yet to identify itself again, then asks %s only if it is the one asked before', async (_case, identity) => {
            await overChannel({ start: async () => { throw new Error('off'); } }).start(groupId, { content: 'Go' });
            const start = vi.fn(async () => { throw new Error('still off'); });
            const atNewAddress = overChannel({ start }, null);
            await atNewAddress.advance();
            await vi.waitFor(async () => expect((await atNewAddress.list(groupId))[0]).toMatchObject({
                state: 'preparing', error: 'Devbox has not answered yet, asking again (it has not identified itself again yet)',
            }));
            expect(start).not.toHaveBeenCalled();

            const identified = overChannel({ start }, identity);
            await identified.advance();
            await vi.waitFor(async () => expect((await identified.list(groupId))[0]).toMatchObject(identity === 'remote-identity'
                ? { state: 'preparing', error: expect.stringContaining('still off') }
                : { state: 'failed', error: expect.stringContaining('different CoC server') }));
            expect(start).toHaveBeenCalledTimes(identity === 'remote-identity' ? 1 : 0);
        });

        it('keeps the thread and says why when the remote does not answer', async () => {
            const waiting = await overChannel({ start: async () => { throw new Error('server remote-identity cannot be reached from here'); } }).start(groupId, { content: 'Go' });
            expect(waiting).toMatchObject({
                state: 'preparing', sandboxId: '',
                error: 'Devbox has not answered yet, asking again (server remote-identity cannot be reached from here)',
            });
            expect(waiting).not.toHaveProperty('ask');
            expect((await overChannel().list(groupId))[0]).not.toHaveProperty('sandboxStatus');
        });

        it('asks a server that fails quickly again on the next pass, not in a loop', async () => {
            const start = vi.fn(async () => { await new Promise(resolve => setTimeout(resolve, 5)); throw new Error('internal: the handler failed'); });
            const viaChannel = overChannel({ start });
            await viaChannel.start(groupId, { content: 'Go' });
            await new Promise(resolve => setTimeout(resolve, 200));
            expect(start).toHaveBeenCalledTimes(1);
            await viaChannel.advance();
            await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));
        });

        it("passes on the remote's refusal with its status and keeps no thread", async () => {
            const refuse = overChannel({ start: async () => { throw new SandboxError(429, 'Sandbox limit reached'); } });
            await expect(refuse.start(groupId, { content: 'Go' })).rejects.toMatchObject({ status: 429, message: 'Sandbox limit reached' });
            expect(await refuse.list(groupId)).toEqual([]);
        });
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
        await host.waitForPrepared(first.id);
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
            const restarted = new RemoteProjectChats({ peerThreads: viaHost(),
                dataDir: localData, store: localStore, serverIdentity: 'local-identity',
                remoteServers: { list: () => [{ id: 'devbox', label: 'Devbox', kind: 'url', url: remote.url, addedAt: 0, updatedAt: 0 } as any] },
            });
            expect((await restarted.list(groupId))[0]).toMatchObject({ online: false, sandboxStatus: 'removed', resolvedAt: chat.resolvedAt });
        });

        it('resolves a thread whose sandbox is deleted directly, in the API and the RPC thread listing', async () => {
            const { created } = await finishedThread();
            expect((await listed())[0].resolvedAt).toBeUndefined();
            await host.remove(created.sandboxId, { force: true });

            const [chat] = await listed();
            expect(chat).toMatchObject({ sandboxStatus: 'removed' });
            expect(chat.resolvedAt).toEqual(expect.any(String));
            const rpc = createSandboxService({ host, threads: chats } as never);
            const { threads } = await (rpc as any).listSandboxThreads({ projectId: groupId });
            expect(threads.map(sandboxThreadJson)).toEqual([expect.objectContaining({ id: created.id, sandboxStatus: 'removed', resolvedAt: chat.resolvedAt })]);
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

        it('stamps the removal when result reporting finds the sandbox gone, before anyone lists it', async () => {
            const reportRun = vi.fn(async () => ({ state: 'reported' as const }));
            let online = true;
            const reporting = new RemoteProjectChats({ peerThreads: viaHost(),
                dataDir: localData, store: localStore, serverIdentity: 'local-identity', reportRun,
                remoteServers: { list: () => [{ id: 'devbox', label: 'Devbox', kind: 'url', url: remote.url, serverIdentity: 'remote-identity', addedAt: 0, updatedAt: 0, effectiveUrl: remote.url } as any] },
                peers: httpPeers(async (input, init) => {
                    if (!online && String(input instanceof Request ? input.url : input).endsWith('/GetChat')) throw new Error('unreachable');
                    return remoteFetch(input, init);
                }),
            });
            const created = await reporting.start(groupId, { content: 'Go', parentProcessId: 'queue_orchestrator' });
            await host.waitForPrepared(created.sandboxId);
            await reporting.advance();
            await reporting.advance();
            await host.remove(created.sandboxId, { force: true });
            // Still watched until the host has said whether the chat ended a run first.
            online = false;
            await reporting.report();
            expect(stored(created.id)).toMatchObject({ sandboxStatus: 'removed', removedAt: expect.any(String), report: { state: 'watching' } });
            online = true;
            await reporting.report();
            expect(stored(created.id)).toMatchObject({ sandboxStatus: 'removed', removedAt: expect.any(String), report: { state: 'stopped' } });
        });
    });

    /** The thread's chat on the host, so the host lists it. */
    async function hostChat(sandboxId: string): Promise<void> {
        const sandbox = (await host.get(sandboxId))!;
        await hostStore.addProcess({ id: 'queue_task-1', type: 'chat', status: 'running', startTime: new Date(), promptPreview: 'Go',
            workingDirectory: sandbox.rootPath, metadata: { workspaceId: sandbox.workspaceId, type: 'chat' } } as any);
    }

    it('reads a pushing host only when marked: at start, on reconnect and on its signal, until a read of it succeeds', async () => {
        let now = Date.now();
        let pushing = true;
        let listingFails = false;
        const peers = httpPeers((async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            if (listingFails && String(input).endsWith('/ListSandboxes')) throw new TypeError('fetch failed');
            return remoteFetch(input, init);
        }) as typeof fetch);
        const reporting = new RemoteProjectChats({ peerThreads: viaHost(), awaitRunEvents: false,
            dataDir: localData, store: localStore, serverIdentity: 'local-identity',
            reportRun: vi.fn(async () => ({ state: 'reported' as const })), now: () => new Date(now), pushesChanges: () => pushing, peers,
            remoteServers: { list: () => [{ id: 'devbox', label: 'Devbox', kind: 'url', url: remote.url, serverIdentity: 'remote-identity', addedAt: 0, updatedAt: 0, effectiveUrl: remote.url } as any] },
        });
        const created = await reporting.start(groupId, { content: 'Go', parentProcessId: 'queue_orchestrator' });
        await host.waitForPrepared(created.sandboxId);
        await hostChat(created.sandboxId);
        await reporting.advance();
        await reporting.advance();
        // Marked at start: signals sent before may have expired.
        expect(reporting.reportDue()).toBe(true);
        await reporting.report();
        expect(reporting.reportDue()).toBe(false);
        // No timed pull of a pushing host, however long it is quiet.
        now += 3_600_000;
        expect(reporting.reportDue()).toBe(false);

        // A signal whose read fails leaves the host marked, so the 10 s pass reads it again.
        listingFails = true;
        await reporting.hostChanged('remote-identity');
        expect(reporting.reportDue()).toBe(true);
        await reporting.report();
        expect(reporting.reportDue()).toBe(true);
        listingFails = false;
        await reporting.report();
        expect(reporting.reportDue()).toBe(false);

        // Disconnected or an older host: the 10 s pull; connected again: marked once.
        pushing = false;
        expect(reporting.reportDue()).toBe(true);
        pushing = true;
        expect(reporting.reportDue()).toBe(true);
        await reporting.report();
        expect(reporting.reportDue()).toBe(false);
        // A signal from a server this one doesn't know marks nothing.
        await reporting.hostChanged('stranger');
        expect(reporting.reportDue()).toBe(false);
    });

    it('keeps a pushing host marked when a signal comes while a thread is still preparing, or the host is unreachable', async () => {
        const reporting = new RemoteProjectChats({ peerThreads: viaHost(), awaitRunEvents: false,
            dataDir: localData, store: localStore, serverIdentity: 'local-identity',
            reportRun: vi.fn(async () => ({ state: 'reported' as const })), pushesChanges: () => true, peers: httpPeers(),
            remoteServers: { list: () => [{ id: 'devbox', label: 'Devbox', kind: 'url', url: remote.url, serverIdentity: 'remote-identity', addedAt: 0, updatedAt: 0, ...(remoteOnline ? { effectiveUrl: remote.url } : {}) } as any] },
        });
        const created = await reporting.start(groupId, { content: 'Go', parentProcessId: 'queue_orchestrator' });
        // Not started here yet: the signal's read can't use the listing.
        await reporting.hostChanged('remote-identity');
        await host.waitForPrepared(created.sandboxId);
        await hostChat(created.sandboxId);
        await reporting.advance();
        await reporting.advance();
        // Started since: marked, as the signal before could not be read.
        expect(reporting.reportDue()).toBe(true);
        await reporting.report();
        expect(reporting.reportDue()).toBe(false);

        // Pushing, but no reachable endpoint right now: still marked after the signal.
        remoteOnline = false;
        await reporting.hostChanged('remote-identity');
        expect(reporting.reportDue()).toBe(true);
        remoteOnline = true;
        await reporting.report();
        expect(reporting.reportDue()).toBe(false);
    });

    it('reports nothing pending once the database is closed instead of throwing', async () => {
        localStore.getDatabase().close();
        expect(() => chats.hasPending()).not.toThrow();
        expect(chats.hasPending()).toBe(false);
    });
    describe('results back to the chat that started the thread', () => {
        let reportRun: ReturnType<typeof vi.fn>;
        let reporting: RemoteProjectChats;
        const ORCHESTRATOR = 'queue_orchestrator';

        let readPrState: ((url: string) => Promise<'open' | 'draft' | 'merged' | 'closed'>) | undefined;
        /** Whether the host pushes its changes (undefined: the timed pull alone). */
        let pushingHost: boolean | undefined;
        let reportNow: (() => Date) | undefined;

        function createReporting(fetchImpl: typeof fetch = remoteFetch) {
            // Reads runs from listings; `thread.run` events are tested in test/server/peers.
            return new RemoteProjectChats({ peerThreads: viaHost(), awaitRunEvents: false,
                dataDir: localData,
                store: localStore,
                remoteServers: { list: () => [{ id: 'devbox', label: 'Devbox', kind: 'url', url: remote.url, addedAt: 0, updatedAt: 0,
                    serverIdentity: 'remote-identity', ...(remoteOnline ? { effectiveUrl: remote.url } : {}) } as any] },
                    serverIdentity: 'local-identity',
                reportRun,
                peers: httpPeers(fetchImpl),
                ...(readPrState ? { pullRequestState: readPrState } : {}),
                ...(reportNow ? { now: reportNow } : {}),
                ...(pushingHost !== undefined ? { pushesChanges: () => pushingHost! } : {}),
            });
        }

        function failingResultFetch(shouldFail: () => boolean): typeof fetch {
            return async (input, init) => {
                const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
                if (url.pathname.endsWith('/rpc/coc.v1.ChatService/GetChat') && shouldFail()) {
                    throw new Error('Result unavailable');
                }
                return remoteFetch(input, init);
            };
        }

        beforeEach(() => {
            readPrState = undefined;
            pushingHost = undefined;
            reportNow = undefined;
            reportRun = vi.fn(async (_report: ThreadRunReport) => ({ state: 'reported' as const }));
            reporting = createReporting();
        });

        async function startThread(parentProcessId: string | null = ORCHESTRATOR, projectId = groupId) {
            const created = await reporting.start(projectId, { content: 'Fix the login bug', ...(parentProcessId ? { parentProcessId } : {}) });
            await host.waitForPrepared(created.sandboxId);
            await reporting.advance();
            await reporting.advance();
            return { created, sandbox: (await host.get(created.sandboxId))! };
        }

        /** The thread's chat on the host, after a run that ended at `endTime`. */
        async function finishRun(workspaceId: string, reply: string, endTime: string, status: 'completed' | 'failed' | 'cancelled' = 'completed', error?: string, processId = 'queue_task-1') {
            const existing = await hostStore.getProcess(processId);
            const turns = [...(existing?.conversationTurns ?? [])];
            turns.push({ role: 'user', content: 'do it', timestamp: new Date(endTime), turnIndex: turns.length, timeline: [] } as any);
            turns.push({ role: 'assistant', content: reply, timestamp: new Date(endTime), turnIndex: turns.length, timeline: [] } as any);
            const fields = { status, endTime: new Date(endTime), lastEventAt: new Date(endTime), conversationTurns: turns, ...(error ? { error } : {}) };
            if (existing) await hostStore.updateProcess(processId, fields as any);
            else await hostStore.addProcess({ id: processId, type: 'chat', promptPreview: 'Fix the login bug', startTime: new Date(endTime),
                workingDirectory: tmp, metadata: { workspaceId, type: 'chat' }, ...fields } as any);
        }

        it('shares one listing per project, not across projects on the same host', async () => {
            const otherProject = (await createRepoGroup(localData, localStore, { name: 'Other', members: ['ws-app'] })).id;
            await updateRepoGroup(localData, localStore, otherProject, { runOn: { serverId: 'devbox' } });
            const first = await startThread();
            remoteStartChat.mockResolvedValueOnce('queue_task-2');
            const second = await startThread(ORCHESTRATOR, otherProject);
            remoteStartChat.mockResolvedValueOnce('queue_task-3');
            const third = await startThread();
            await finishRun(first.sandbox.workspaceId, 'First', '2026-12-14T01:00:00Z');
            await finishRun(second.sandbox.workspaceId, 'Second', '2026-12-14T01:00:00Z', 'completed', undefined, 'queue_task-2');
            await finishRun(third.sandbox.workspaceId, 'Third', '2026-12-14T01:00:00Z', 'completed', undefined, 'queue_task-3');
            const list = vi.spyOn(host, 'list');

            await reporting.report();
            expect(reportRun.mock.calls.map(([result]) => [result.projectId, result.summary])).toEqual(expect.arrayContaining([
                [groupId, 'First'], [otherProject, 'Second'], [groupId, 'Third'],
            ]));
            expect(reportRun).toHaveBeenCalledTimes(3);
            expect(list).toHaveBeenCalledTimes(2);
            expect(list).toHaveBeenCalledWith(`local-identity:${groupId}`);
            expect(list).toHaveBeenCalledWith(`local-identity:${otherProject}`);
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(3);
        });

        it('recovers a falsely removed thread after an offline host comes back, once', async () => {
            const { created, sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'Recovered result', '2026-12-14T01:00:00Z');
            const links = new DocumentCollection<any>(localStore.getDatabase(), 'remote-project-chats');
            links.put(groupId, created.id, { ...links.get(groupId, created.id), sandboxStatus: 'removed',
                removedAt: '2026-12-14T02:00:00Z', report: { state: 'stopped', reason: 'The sandbox was removed.' } });
            reporting = createReporting();

            remoteOnline = false;
            expect(reporting.hasWatched()).toBe(true);
            await reporting.report();
            expect(reportRun).not.toHaveBeenCalled();
            expect(links.get(groupId, created.id).removedAt).toBeDefined();
            remoteOnline = true;
            await reporting.report();
            expect(reportRun).toHaveBeenCalledOnce();
            expect(reportRun.mock.calls[0][0]).toMatchObject({ summary: 'Recovered result', initial: true });
            expect(links.get(groupId, created.id)).toMatchObject({ sandboxStatus: 'ready', report: { state: 'reported' } });
            expect(links.get(groupId, created.id)).not.toHaveProperty('removedAt');
            reporting = createReporting();
            await reporting.report();
            expect(reportRun).toHaveBeenCalledOnce();
        });

        it('reports an online host while another server is offline', async () => {
            const online = await startThread();
            remoteStartChat.mockResolvedValueOnce('queue_task-2');
            const offline = await startThread();
            await finishRun(online.sandbox.workspaceId, 'Online result', '2026-12-14T01:00:00Z');
            const links = new DocumentCollection<any>(localStore.getDatabase(), 'remote-project-chats');
            links.put(groupId, offline.created.id, { ...links.get(groupId, offline.created.id), serverId: 'offline' });
            reporting = new RemoteProjectChats({ peerThreads: viaHost(), awaitRunEvents: false,
                dataDir: localData, store: localStore, serverIdentity: 'local-identity', reportRun, peers: httpPeers(),
                remoteServers: { list: () => [
                    { id: 'devbox', label: 'Devbox', kind: 'url', url: remote.url, effectiveUrl: remote.url, serverIdentity: 'remote-identity', addedAt: 0, updatedAt: 0 },
                    { id: 'offline', label: 'Offline', kind: 'url', url: remote.url, addedAt: 0, updatedAt: 0 },
                ] as any },
            });
            await reporting.report();
            expect(reportRun).toHaveBeenCalledOnce();
            expect(reportRun.mock.calls[0][0]).toMatchObject({ summary: 'Online result' });
            expect(links.get(groupId, offline.created.id).report).toEqual({ state: 'watching' });
        });

        it('does not re-report a held result delivered during removal recovery', async () => {
            const { created, sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'Held result', '2026-12-14T01:00:00Z');
            reportRun.mockResolvedValueOnce({ state: 'wait', reason: 'busy' });
            await reporting.report();
            const links = new DocumentCollection<any>(localStore.getDatabase(), 'remote-project-chats');
            links.put(groupId, created.id, { ...links.get(groupId, created.id), sandboxStatus: 'removed',
                removedAt: '2026-12-14T02:00:00Z', report: { state: 'stopped', reason: 'The sandbox was removed.' } });
            await reporting.report();
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(2);
            expect(links.get(groupId, created.id)).not.toHaveProperty('reportPendingRuns');
        });

        it('keeps a newer reported run deduplicated when an older held run is recovered', async () => {
            const { created, sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'Older held result', '2026-12-14T01:00:00Z');
            reportRun.mockResolvedValueOnce({ state: 'wait', reason: 'busy' });
            await reporting.report();
            await finishRun(sandbox.workspaceId, 'Newer result', '2026-12-14T02:00:00Z');
            await reporting.report();
            const links = new DocumentCollection<any>(localStore.getDatabase(), 'remote-project-chats');
            links.put(groupId, created.id, { ...links.get(groupId, created.id), sandboxStatus: 'removed',
                removedAt: '2026-12-14T03:00:00Z', report: { state: 'stopped', reason: 'The sandbox was removed.' } });
            await reporting.report();
            await reporting.report();
            expect(reportRun.mock.calls.map(([result]) => result.summary)).toEqual([
                // Waits, and the newer one behind it, until the parent chat takes it.
                'Older held result', 'Older held result', 'Newer result',
            ]);
        });

        it('does not re-report an already reported or resolved thread when its removal is repaired', async () => {
            const { created, sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'Already sent', '2026-12-14T01:00:00Z');
            await reporting.report();
            const links = new DocumentCollection<any>(localStore.getDatabase(), 'remote-project-chats');
            const reported = links.get(groupId, created.id);
            links.put(groupId, created.id, { ...reported, sandboxStatus: 'removed', removedAt: '2026-12-14T02:00:00Z',
                report: { ...reported.report, state: 'stopped', reason: 'The sandbox was removed.' } });
            await reporting.report();
            expect(reportRun).toHaveBeenCalledOnce();
            expect(links.get(groupId, created.id).report.state).toBe('reported');

            const proc = hostStore.processes.get('queue_task-1')!;
            hostStore.processes.set('queue_task-1', { ...proc, metadata: { ...proc.metadata,
                threadResolution: { resolved: true, at: '2026-12-14T03:00:00Z' } } } as any);
            const { reportKey: _reportKey, ...unreported } = links.get(groupId, created.id);
            links.put(groupId, created.id, { ...unreported, sandboxStatus: 'removed',
                removedAt: '2026-12-14T04:00:00Z', report: { state: 'stopped', reason: 'The sandbox was removed.' } });
            await reporting.report();
            expect(reportRun).toHaveBeenCalledOnce();
            expect(links.get(groupId, created.id)).toMatchObject({ sandboxStatus: 'ready', report: { state: 'stopped', reason: 'The thread was resolved.' } });
            expect(links.get(groupId, created.id)).not.toHaveProperty('removedAt');
            expect(reporting.hasWatched()).toBe(false);
        });

        it('checks a legacy removal once and leaves a genuinely removed sandbox stopped', async () => {
            const { created } = await startThread();
            await host.remove(created.sandboxId);
            const links = new DocumentCollection<any>(localStore.getDatabase(), 'remote-project-chats');
            links.put(groupId, created.id, { ...links.get(groupId, created.id), sandboxStatus: 'removed',
                removedAt: '2026-12-14T02:00:00Z', report: { state: 'stopped', reason: 'The sandbox was removed.' } });
            const list = vi.spyOn(host, 'list');
            await reporting.report();
            expect(reportRun).not.toHaveBeenCalled();
            expect(reporting.hasWatched()).toBe(false);
            expect(links.get(groupId, created.id)).toMatchObject({ removalVerified: true, report: { state: 'stopped' } });
            await reporting.report();
            expect(list).toHaveBeenCalledOnce();
        });

        it('watches a confirmed-removed thread again if a later listing finds its sandbox', async () => {
            const { created, sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'Back again', '2026-12-14T01:00:00Z');
            const links = new DocumentCollection<any>(localStore.getDatabase(), 'remote-project-chats');
            links.put(groupId, created.id, { ...links.get(groupId, created.id), sandboxStatus: 'removed', removalVerified: true,
                removedAt: '2026-12-14T02:00:00Z', report: { state: 'stopped', reason: 'The sandbox was removed.' } });
            expect(reporting.hasWatched()).toBe(false);
            await reporting.list(groupId);
            expect(reporting.hasWatched()).toBe(true);
            await reporting.report();
            expect(reportRun).toHaveBeenCalledOnce();
            expect(reportRun.mock.calls[0][0]).toMatchObject({ summary: 'Back again' });
            expect(links.get(groupId, created.id)).not.toHaveProperty('removedAt');
        });

        it('delivers a held completed result once after the thread resolves and its parent becomes idle', async () => {
            await localStore.addProcess({ id: ORCHESTRATOR, type: 'chat', status: 'running', startTime: new Date(),
                promptPreview: '', workingDirectory: tmp, metadata: { workspaceId: groupId, type: 'chat' } } as any);
            let busy = true;
            const deliverOnce = vi.fn(async () => ({ path: 'enqueued' as const, turnIndex: 0, pasteExternalized: false, events: [] }));
            const restart = () => {
                const reporter = createThreadRunReporter({
                    store: localStore, delivery: { deliverOnce, deliverNoticeOnce: vi.fn() },
                    batching: () => DEFAULT_THREAD_RESULT_BATCHING,
                    activeTask: () => busy ? { status: 'running' } : undefined,
                });
                return new RemoteProjectChats({ peerThreads: viaHost(), awaitRunEvents: false,
                    dataDir: localData, store: localStore, serverIdentity: 'local-identity',
                    reportRun: reporter, endReportPass: running => reporter.endPass(running),
                    peers: httpPeers(),
                    remoteServers: { list: () => [{ id: 'devbox', label: 'Devbox', kind: 'url', url: remote.url,
                        effectiveUrl: remote.url, addedAt: 0, updatedAt: 0, serverIdentity: 'remote-identity' } as any] },
                });
            };
            reporting = restart();
            const { created, sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'Final result.', '2026-12-14T01:00:00.000Z');
            await reporting.report();
            expect(deliverOnce).not.toHaveBeenCalled();

            const proc = hostStore.processes.get('queue_task-1')!;
            hostStore.processes.set('queue_task-1', { ...proc, metadata: { ...proc.metadata,
                threadResolution: { resolved: true, at: new Date().toISOString() } } } as any);
            await reporting.report();
            expect((await reporting.list(groupId)).find(link => link.id === created.id)?.report?.state).toBe('stopped');
            expect(deliverOnce).not.toHaveBeenCalled();
            expect(reporting.hasWatched()).toBe(true);

            reporting = restart();
            busy = false;
            await reporting.report();
            expect(deliverOnce).toHaveBeenCalledOnce();
            expect(deliverOnce).toHaveBeenCalledWith(groupId, ORCHESTRATOR, expect.any(String),
                expect.objectContaining({ content: expect.stringContaining('Final result.') }));
            await reporting.report();
            expect(deliverOnce).toHaveBeenCalledOnce();
            expect(reporting.hasWatched()).toBe(false);
        });

        it('retains omission diagnostics across restart and includes them alongside the actual run error', async () => {
            const root = projectFilesRoot(localData, groupId);
            fs.mkdirSync(root, { recursive: true });
            await updateRepoGroupPinnedFiles(localData, groupId, { pin: 'missing.txt', pinned: true });
            const { sandbox } = await startThread();
            reporting = createReporting();
            await finishRun(sandbox.workspaceId, 'The run failed', '2026-12-14T01:00:00Z', 'failed', 'Provider failed');
            await reporting.report();
            expect(reportRun).toHaveBeenCalledOnce();
            expect(reportRun.mock.calls[0][0]).toMatchObject({
                outcome: 'failed',
                summary: 'The run failed',
                reason: 'Optional attachments omitted (missing: 1).\nProvider failed',
            });
        });

        it('offers one limit notice from a connected host per wait, survives a restart and still reports the final result', async () => {
            const { sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'usage limit', '2026-12-14T01:00:00Z', 'failed');
            const metadata = { workspaceId: sandbox.workspaceId, type: 'chat', usageLimitRetry: {
                provider: 'copilot', failedAt: '2026-12-14T01:00:00Z', firesAt: '2026-12-21T09:07:00Z',
                resetsAt: '2026-12-21T09:06:00Z', resetSource: 'quota', attempt: 1, wakeupId: 'limit-test',
            } };
            await hostStore.updateProcess('queue_task-1', { metadata });
            await reporting.report();
            await reporting.report();
            reporting = createReporting();
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(1);
            expect(reportRun.mock.calls[0][0]).toMatchObject({
                outcome: 'waiting', key: 'limit:2026-12-14T01:00:00.000Z',
                usageLimitRetry: { provider: 'copilot', firesAt: '2026-12-21T09:07:00.000Z' },
                serverIdentity: 'remote-identity',
            });
            await finishRun(sandbox.workspaceId, 'Done after retry', '2026-12-21T09:10:00Z');
            await reporting.report();
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(2);
            expect(reportRun.mock.calls[1][0]).toMatchObject({ outcome: 'completed', summary: 'Done after retry' });
            expect(reportRun.mock.calls[1][0].usageLimitRetry).toBeUndefined();
        });

        it('ends each pass with the parent chats whose threads still run, and waits on a held result without a retry', async () => {
            const endReportPass = vi.fn(async (_running: ReadonlySet<string>) => {});
            reportRun.mockImplementation(async () => ({ state: 'wait' as const, reason: 'Held' }));
            reporting = new RemoteProjectChats({ peerThreads: viaHost(), awaitRunEvents: false,
                dataDir: localData, store: localStore, serverIdentity: 'local-identity', reportRun, endReportPass, peers: httpPeers(),
                remoteServers: { list: () => [{ id: 'devbox', label: 'Devbox', kind: 'url', url: remote.url, effectiveUrl: remote.url, addedAt: 0, updatedAt: 0, serverIdentity: 'remote-identity' } as any] },
            });
            const { created, sandbox } = await startThread();
            await hostStore.addProcess({ id: 'queue_task-1', type: 'chat', status: 'running', startTime: new Date(), promptPreview: 'Fix',
                workingDirectory: tmp, metadata: { workspaceId: sandbox.workspaceId, type: 'chat' } } as any);
            await reporting.report();
            expect([...endReportPass.mock.calls[0][0]]).toEqual([threadParentKey(groupId, ORCHESTRATOR)]);

            await finishRun(sandbox.workspaceId, 'Done.', '2026-12-14T01:00:00.000Z');
            await reporting.report();
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(2);
            expect([...endReportPass.mock.calls[2][0]]).toEqual([]);
            // Held results cost no retry attempt and are offered again next pass.
            expect((await reporting.list(groupId)).find(link => link.id === created.id)?.report).toEqual({ state: 'watching' });
        });

        it('reports a thread waiting on the user\'s answer once, without holding back other results', async () => {
            const endReportPass = vi.fn(async (_running: ReadonlySet<string>) => {});
            reporting = new RemoteProjectChats({ peerThreads: viaHost(), awaitRunEvents: false,
                dataDir: localData, store: localStore, serverIdentity: 'local-identity', reportRun, endReportPass, peers: httpPeers(),
                remoteServers: { list: () => [{ id: 'devbox', label: 'Devbox', kind: 'url', url: remote.url, effectiveUrl: remote.url, addedAt: 0, updatedAt: 0, serverIdentity: 'remote-identity' } as any] },
            });
            const { sandbox } = await startThread();
            await hostStore.addProcess({ id: 'queue_task-1', type: 'chat', status: 'running', startTime: new Date(), promptPreview: 'Fix',
                workingDirectory: tmp, metadata: { workspaceId: sandbox.workspaceId, type: 'chat' },
                pendingAskUser: [{ id: 'q1', question: 'Which branch?' }] } as any);
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(1);
            expect(reportRun.mock.calls[0][0]).toMatchObject({ outcome: 'waiting', reason: expect.stringContaining('a question') });
            expect([...endReportPass.mock.calls[0][0]]).toEqual([]);
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(1);
        });

        it('reports a finished run that posted questions as waiting once per question set, then the run after the answer', async () => {
            const { sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'Asked which branch.', '2026-12-14T01:00:00.000Z');
            await hostStore.updateProcess('queue_task-1', { pendingAskUser: [{ batchId: 'b1', questionId: 'q1', question: 'Which branch?', detached: true }] } as any);
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(1);
            expect(reportRun.mock.calls[0][0]).toMatchObject({ outcome: 'waiting', key: 'ask:b1', askBatchId: 'b1', reason: expect.stringContaining('a question') });

            // Same set, same run: nothing new. Answered (the asking run stays listed until its answer runs): still nothing.
            await reporting.report();
            await hostStore.updateProcess('queue_task-1', { pendingAskUser: [] } as any);
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(1);

            // The run the answer started is reported as usual.
            await finishRun(sandbox.workspaceId, 'Done on main.', '2026-12-14T02:00:00.000Z');
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(2);
            expect(reportRun.mock.calls[1][0]).toMatchObject({ outcome: 'completed', summary: 'Done on main.' });
        });

        it('reports a question set asked during a run once, not again when the run ends with it still open', async () => {
            const { sandbox } = await startThread();
            await hostStore.addProcess({ id: 'queue_task-1', type: 'chat', status: 'running', startTime: new Date(), promptPreview: 'Fix',
                workingDirectory: tmp, metadata: { workspaceId: sandbox.workspaceId, type: 'chat' },
                pendingAskUser: [{ batchId: 'b1', questionId: 'q1', question: 'Which branch?' }] } as any);
            await reporting.report();
            await hostStore.updateProcess('queue_task-1', { status: 'completed', endTime: new Date('2026-12-14T01:00:00.000Z'),
                pendingAskUser: [{ batchId: 'b1', questionId: 'q1', question: 'Which branch?', detached: true }] } as any);
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(1);
            expect(reportRun.mock.calls[0][0]).toMatchObject({ outcome: 'waiting', key: 'ask:b1' });
        });

        it('reports the initial empty result, then durably suppresses an empty follow-up with no new PR', async () => {
            const { created, sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, '', '2026-12-14T01:00:00.000Z');
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(1);
            expect(reportRun.mock.calls[0][0]).toMatchObject({ initial: true, outcome: 'completed', summary: '' });

            await finishRun(sandbox.workspaceId, '', '2026-12-14T02:00:00.000Z');
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(1);
            expect((await reporting.list(groupId)).find(link => link.id === created.id)?.report).toMatchObject({
                state: 'suppressed', reportedAt: expect.any(String),
            });

            reporting = createReporting();
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(1);
        });

        it('reports an empty follow-up when it adds a new pull request', async () => {
            const { sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'First result', '2026-12-14T01:00:00.000Z');
            await reporting.report();

            const list = host.list.bind(host);
            vi.spyOn(host, 'list').mockImplementation(async origin => (await list(origin)).map(item => item.id === sandbox.id
                ? { ...item, repos: item.repos.map((repo, index) => index === 0
                    ? { ...repo, pullRequest: { url: 'https://github.com/acme/app/pull/12', state: 'open' } }
                    : repo) }
                : item));
            await finishRun(sandbox.workspaceId, '', '2026-12-14T02:00:00.000Z');
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(2);
            expect(reportRun.mock.calls[1][0]).toMatchObject({
                initial: false, outcome: 'completed', summary: '',
                link: { pullRequests: [{ url: 'https://github.com/acme/app/pull/12' }] },
            });
        });

        describe('pull request events', () => {
            const PR = 'https://github.com/acme/app/pull/12';
            let prState: 'open' | 'merged' | undefined;
            let resolvedAt: string | undefined;

            function withPullRequest(sandboxId: string) {
                const list = host.list.bind(host);
                vi.spyOn(host, 'list').mockImplementation(async origin => (await list(origin)).map(item => item.id === sandboxId && prState
                    ? {
                        ...item,
                        repos: item.repos.map((repo, index) => index === 0 ? { ...repo, pullRequest: { url: PR, id: 12, state: prState } } : repo),
                        ...(resolvedAt && item.chats ? { chats: item.chats.map(chat => ({ ...chat, resolvedAt })) } : {}),
                    }
                    : item));
            }

            async function runningThread() {
                const started = await startThread();
                await hostStore.addProcess({ id: 'queue_task-1', type: 'chat', status: 'running', startTime: new Date(), promptPreview: 'Fix',
                    workingDirectory: tmp, metadata: { workspaceId: started.sandbox.workspaceId, type: 'chat' } } as any);
                prState = undefined;
                resolvedAt = undefined;
                withPullRequest(started.sandbox.id);
                return started;
            }

            it('tells the parent chat once when a running thread opens a PR, and the run result marks it known', async () => {
                const { sandbox } = await runningThread();
                await reporting.report();
                expect(reportRun).not.toHaveBeenCalled();

                prState = 'open';
                await reporting.report();
                expect(reportRun).toHaveBeenCalledOnce();
                expect(reportRun.mock.calls[0][0]).toMatchObject({
                    outcome: 'running', initial: false, key: `pr:${PR}@open`,
                    summary: expect.stringContaining(`Opened pull request`),
                    link: { pullRequests: [{ url: PR, state: 'open' }] },
                });
                expect(reportRun.mock.calls[0][0].summary).toContain(PR);

                // Same PR, same state: never again, also after a restart.
                await reporting.report();
                reporting = createReporting();
                await reporting.report();
                expect(reportRun).toHaveBeenCalledOnce();

                // The run's own result still comes, with the PR marked as already told.
                await finishRun(sandbox.workspaceId, 'Opened the PR.', '2026-12-14T01:00:00.000Z');
                await reporting.report();
                expect(reportRun).toHaveBeenCalledTimes(2);
                expect(reportRun.mock.calls[1][0]).toMatchObject({
                    outcome: 'completed', summary: 'Opened the PR.', knownPullRequests: [{ url: PR, state: 'open' }],
                });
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

            it('leaves a PR opened in the run that just ended to that run\'s result', async () => {
                const { sandbox } = await runningThread();
                prState = 'open';
                await finishRun(sandbox.workspaceId, 'Opened the PR.', '2026-12-14T01:00:00.000Z');
                await reporting.report();
                await reporting.report();
                expect(reportRun).toHaveBeenCalledOnce();
                expect(reportRun.mock.calls[0][0]).toMatchObject({ outcome: 'completed', link: { pullRequests: [{ url: PR }] } });
                expect(reportRun.mock.calls[0][0].knownPullRequests).toBeUndefined();
            });

            it('tells the parent chat when the PR of a reported run merges, once', async () => {
                const { sandbox } = await runningThread();
                prState = 'open';
                await finishRun(sandbox.workspaceId, 'Opened the PR.', '2026-12-14T01:00:00.000Z');
                await reporting.report();
                expect(reportRun).toHaveBeenCalledOnce();

                prState = 'merged';
                await reporting.report();
                await reporting.report();
                expect(reportRun).toHaveBeenCalledTimes(2);
                expect(reportRun.mock.calls[1][0]).toMatchObject({
                    outcome: 'running', key: `pr:${PR}@merged`, summary: expect.stringContaining('merged'),
                    knownPullRequests: [{ url: PR, state: 'open' }],
                });
            });

            it('does not call a merged PR open again when a host still lists it open', async () => {
                const { sandbox } = await runningThread();
                prState = 'open';
                await finishRun(sandbox.workspaceId, 'Opened the PR.', '2026-12-14T01:00:00.000Z');
                await reporting.report();
                prState = 'merged';
                await reporting.report();
                prState = 'open';
                await reporting.report();
                prState = undefined;
                await reporting.report();
                prState = 'merged';
                await reporting.report();
                expect(reportRun.mock.calls.map(([run]) => run.key)).toEqual([expect.stringMatching(/^run:/), `pr:${PR}@merged`]);
            });

            it('retries a PR event after a transient delivery error and acknowledges it only after delivery', async () => {
                const { created, sandbox } = await runningThread();
                prState = 'open';
                await finishRun(sandbox.workspaceId, 'Opened the PR.', '2026-12-14T01:00:00.000Z');
                await reporting.report();
                prState = 'merged';
                reportRun.mockRejectedValueOnce(new Error('temporary queue failure'));

                await reporting.report();
                expect(reportRun).toHaveBeenCalledTimes(2);
                expect(reportRun.mock.calls[1][0]).toMatchObject({
                    outcome: 'running', key: `pr:${PR}@merged`, summary: expect.stringContaining('merged'),
                });
                const links = new DocumentCollection<any>(localStore.getDatabase(), 'remote-project-chats');
                expect(links.get(groupId, created.id)).toMatchObject({
                    reportPullRequests: [{ url: PR, state: 'open' }],
                    reportRetry: { key: `pr:${PR}@merged`, attempts: 1 },
                });

                reporting = createReporting();
                await reporting.report();
                expect(reportRun).toHaveBeenCalledTimes(3);
                expect(reportRun.mock.calls[2][0]).toMatchObject({ outcome: 'running', key: `pr:${PR}@merged` });
                await reporting.report();
                expect(reportRun).toHaveBeenCalledTimes(3);
            });

            it('tells the parent chat a PR merged when its thread resolves on that merge, then stops watching', async () => {
                const { created, sandbox } = await runningThread();
                prState = 'open';
                await finishRun(sandbox.workspaceId, 'Opened the PR.', '2026-12-14T01:00:00.000Z');
                await reporting.report();

                prState = 'merged';
                resolvedAt = '2026-12-14T02:00:00.000Z';
                await reporting.report();
                await reporting.report();
                expect(reportRun).toHaveBeenCalledTimes(2);
                expect(reportRun.mock.calls[1][0]).toMatchObject({ outcome: 'running', key: `pr:${PR}@merged` });
                expect((await reporting.list(groupId)).find(link => link.id === created.id)?.report).toMatchObject({ state: 'stopped' });
            });

            it('keeps a pushing host marked to be read while its PR event waits for a busy parent', async () => {
                pushingHost = true;
                reporting = createReporting();
                await runningThread();
                await reporting.report();
                expect(reporting.reportDue()).toBe(true); // Marked at start.
                await reporting.report();
                expect(reporting.reportDue()).toBe(false);

                // The host saved the PR's new state and signalled; the parent is busy.
                prState = 'open';
                reportRun.mockResolvedValueOnce({ state: 'wait', reason: 'The parent chat is busy.' });
                await reporting.hostChanged('remote-identity');
                expect(reportRun.mock.calls.at(-1)?.[0]).toMatchObject({ key: `pr:${PR}@open` });
                expect(reporting.reportDue()).toBe(true);
                await reporting.report();
                expect(reportRun.mock.calls.filter(([report]) => report.key === `pr:${PR}@open`)).toHaveLength(2);
                expect(reporting.reportDue()).toBe(false);
            });

            it('delivers a merged PR after a busy parent and thread resolution, then stops watching', async () => {
                const { created, sandbox } = await runningThread();
                prState = 'open';
                await finishRun(sandbox.workspaceId, 'Opened the PR.', '2026-12-14T01:00:00.000Z');
                await reporting.report();

                await hostStore.updateProcess('queue_task-1', { status: 'running' });
                prState = 'merged';
                let mergeAttempts = 0;
                reportRun.mockImplementation(async report => {
                    if (report.key !== `pr:${PR}@merged`) {return { state: 'reported' as const };}
                    mergeAttempts++;
                    if (mergeAttempts === 1) {return { state: 'wait' as const, reason: 'The parent chat is busy.' };}
                    if (mergeAttempts === 2) {throw new Error('Temporary queue failure.');}
                    return { state: 'reported' as const };
                });
                await reporting.report();
                expect(reportRun.mock.calls.at(-1)?.[0]).toMatchObject({ key: `pr:${PR}@merged` });

                resolvedAt = '2026-12-14T02:00:00.000Z';
                await reporting.report();
                expect((await reporting.list(groupId)).find(link => link.id === created.id)?.report?.state).not.toBe('stopped');
                const links = new DocumentCollection<any>(localStore.getDatabase(), 'remote-project-chats');
                expect(links.get(groupId, created.id)).toMatchObject({
                    reportPullRequests: [{ url: PR, state: 'open' }],
                    reportRetry: { key: `pr:${PR}@merged`, attempts: 1 },
                });

                reporting = createReporting();
                await reporting.report();
                const mergedEvents = reportRun.mock.calls.filter(([report]) => report.key === `pr:${PR}@merged`);
                expect(mergedEvents).toHaveLength(3);
                expect(mergedEvents[2][0]).toMatchObject({ outcome: 'running', key: `pr:${PR}@merged` });
                expect((await reporting.list(groupId)).find(link => link.id === created.id)?.report).toMatchObject({
                    state: 'stopped', reason: 'The thread was resolved.',
                });
                await reporting.report();
                expect(reportRun.mock.calls.filter(([report]) => report.key === `pr:${PR}@merged`)).toHaveLength(3);
            });

            it('waits for the listing to catch up when a fresh merge resolves the thread', async () => {
                const { created, sandbox } = await runningThread();
                prState = 'open';
                await finishRun(sandbox.workspaceId, 'Opened the PR.', '2026-12-14T01:00:00.000Z');
                await reporting.report();

                const now = Date.now();
                new ThreadResolveRequests(hostStore.getDatabase()).request('queue_task-1', new Date(now - 60_000).toISOString());
                const freshPrs = vi.fn(async () => [create(PullRequestSchema, { url: PR, number: 12, state: PullRequestState.MERGED })]);
                expect(await resolveRequestedThreads({ store: hostStore, pullRequests: freshPrs, now: () => now })).toBe(1);
                expect(freshPrs).toHaveBeenCalledWith('queue_task-1');
                // The independent sandbox listing has not observed the merge yet.
                await reporting.report();
                expect(reportRun).toHaveBeenCalledOnce();
                expect((await reporting.list(groupId)).find(link => link.id === created.id)?.report?.state).not.toBe('stopped');

                reporting = createReporting();
                prState = 'merged';
                await reporting.report();
                expect(reportRun).toHaveBeenCalledTimes(2);
                expect(reportRun.mock.calls[1][0]).toMatchObject({ outcome: 'running', key: `pr:${PR}@merged` });
                expect((await reporting.list(groupId)).find(link => link.id === created.id)?.report).toMatchObject({
                    state: 'stopped', reason: 'The thread was resolved.',
                });
                await reporting.report();
                expect(reportRun).toHaveBeenCalledTimes(2);
            });

            it('stops watching five minutes after resolution if the reported PR stays open', async () => {
                const { created, sandbox } = await runningThread();
                prState = 'open';
                await finishRun(sandbox.workspaceId, 'Opened the PR.', '2026-12-14T01:00:00.000Z');
                await reporting.report();
                const at = Date.now();
                resolvedAt = new Date(at).toISOString();
                reportNow = () => new Date(at + 5 * 60_000 - 1);
                reporting = createReporting();
                await reporting.report();
                expect((await reporting.list(groupId)).find(link => link.id === created.id)?.report?.state).not.toBe('stopped');
                expect(reportRun).toHaveBeenCalledOnce();

                reportNow = () => new Date(at + 5 * 60_000);
                reporting = createReporting();
                await reporting.report();
                expect((await reporting.list(groupId)).find(link => link.id === created.id)?.report).toMatchObject({
                    state: 'stopped', reason: 'The thread was resolved.',
                });
                prState = 'merged';
                await reporting.report();
                expect(reportRun).toHaveBeenCalledOnce();
            });

            it('does not report a new open PR when a user resolves the thread by hand', async () => {
                const { created, sandbox } = await runningThread();
                await finishRun(sandbox.workspaceId, 'Done.', '2026-12-14T01:00:00.000Z');
                await reporting.report();

                prState = 'open';
                resolvedAt = '2026-12-14T02:00:00.000Z';
                await reporting.report();
                expect(reportRun).toHaveBeenCalledOnce();
                expect((await reporting.list(groupId)).find(link => link.id === created.id)?.report).toMatchObject({
                    state: 'stopped', reason: 'The thread was resolved.',
                });
            });

            it('caps retries for a merge event before stopping a resolved thread', async () => {
                const { created, sandbox } = await runningThread();
                prState = 'open';
                await finishRun(sandbox.workspaceId, 'Opened the PR.', '2026-12-14T01:00:00.000Z');
                await reporting.report();
                prState = 'merged';
                resolvedAt = '2026-12-14T02:00:00.000Z';
                reportRun.mockImplementation(async report => report.key === `pr:${PR}@merged`
                    ? { state: 'retry' as const, reason: 'Queue unavailable.' }
                    : { state: 'reported' as const });

                for (let attempt = 0; attempt < 29; attempt++) await reporting.report();
                expect(reportRun.mock.calls.filter(([report]) => report.key === `pr:${PR}@merged`)).toHaveLength(29);
                expect((await reporting.list(groupId)).find(link => link.id === created.id)?.report?.state).not.toBe('stopped');

                await reporting.report();
                expect(reportRun.mock.calls.filter(([report]) => report.key === `pr:${PR}@merged`)).toHaveLength(30);
                expect((await reporting.list(groupId)).find(link => link.id === created.id)?.report).toMatchObject({
                    state: 'stopped', reason: 'The thread was resolved.',
                });
                expect((await reporting.list(groupId)).find(link => link.id === created.id)?.pullRequests).toEqual([
                    expect.objectContaining({ url: PR, state: 'merged' }),
                ]);
                await reporting.report();
                expect(reportRun.mock.calls.filter(([report]) => report.key === `pr:${PR}@merged`)).toHaveLength(30);
            });

            it('watches a resolved thread again once its parent chat sends a follow-up, and reports the new run', async () => {
                const { created, sandbox } = await runningThread();
                prState = 'open';
                await finishRun(sandbox.workspaceId, 'Opened the PR.', '2026-12-14T01:00:00.000Z');
                await reporting.report();
                prState = 'merged';
                resolvedAt = '2026-12-14T02:00:00.000Z';
                await reporting.report();
                const target = { serverId: 'devbox', workspaceId: sandbox.workspaceId, processId: 'queue_task-1', parentProcessId: ORCHESTRATOR };
                expect((await reporting.list(groupId)).find(link => link.id === created.id)?.report).toMatchObject({ state: 'stopped' });
                expect(reporting.reportingThread(groupId, { ...target, parentProcessId: 'queue_other' })).toBeUndefined();

                expect(reporting.reportingThread(groupId, target)).toBe(created.id);
                expect((await reporting.list(groupId)).find(link => link.id === created.id)?.report).toEqual({ state: 'watching' });
                // The host still lists the old resolve mark until the follow-up runs: reporting carries on.
                await reporting.report();
                expect((await reporting.list(groupId)).find(link => link.id === created.id)?.report).toEqual({ state: 'watching' });
                expect(reportRun).toHaveBeenCalledTimes(2);

                resolvedAt = undefined;
                await finishRun(sandbox.workspaceId, 'Did the follow-up.', '2026-12-14T03:00:00.000Z');
                await reporting.report();
                expect(reportRun).toHaveBeenCalledTimes(3);
                expect(reportRun.mock.calls[2][0]).toMatchObject({ outcome: 'completed', summary: 'Did the follow-up.' });

                // Resolved again after the follow-up: reporting stops again.
                resolvedAt = new Date(Date.now() + 60_000).toISOString();
                await reporting.report();
                expect((await reporting.list(groupId)).find(link => link.id === created.id)?.report).toMatchObject({ state: 'stopped' });
            });

            it('offers a held PR event again until the parent chat has it', async () => {
                await runningThread();
                prState = 'open';
                reportRun.mockImplementationOnce(async () => ({ state: 'wait' as const, reason: 'Held' }));
                await reporting.report();
                await reporting.report();
                await reporting.report();
                expect(reportRun).toHaveBeenCalledTimes(2);
                expect(reportRun.mock.calls.map(call => call[0].key)).toEqual([`pr:${PR}@open`, `pr:${PR}@open`]);
            });
        });

        it('treats a terminal read with no assistant response as incomplete, not an empty reply', async () => {
            const { sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'Initial result', '2026-12-14T01:00:00.000Z');
            await reporting.report();

            await finishRun(sandbox.workspaceId, '', '2026-12-14T02:00:00.000Z');
            const process = hostStore.processes.get('queue_task-1')!;
            hostStore.processes.set('queue_task-1', {
                ...process,
                conversationTurns: process.conversationTurns?.filter(turn => turn.role !== 'assistant'),
            } as any);

            await reporting.report();
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(1);
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(2);
            expect(reportRun.mock.calls[1][0]).toMatchObject({
                initial: false, outcome: 'completed', summary: '',
                reason: expect.stringContaining('Could not verify the final reply'),
            });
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

        it('reports each finished run once, with the thread\'s final reply, PRs and owner identity', async () => {
            const { created, sandbox } = await startThread();
            expect(created.report).toEqual({ state: 'watching' });

            // Still running: nothing to report.
            await hostStore.addProcess({ id: 'queue_task-1', type: 'chat', status: 'running', startTime: new Date(), promptPreview: 'Fix',
                workingDirectory: tmp, metadata: { workspaceId: sandbox.workspaceId, type: 'chat' } } as any);
            await reporting.report();
            expect(reportRun).not.toHaveBeenCalled();

            await finishRun(sandbox.workspaceId, 'Fixed the login bug and opened PR #12.', '2026-12-14T01:00:00.000Z');
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(1);
            const first = reportRun.mock.calls[0][0] as ThreadRunReport;
            expect(first).toMatchObject({
                projectId: groupId, parentProcessId: ORCHESTRATOR, outcome: 'completed',
                summary: 'Fixed the login bug and opened PR #12.', serverIdentity: 'remote-identity',
                link: { id: created.id, processId: 'queue_task-1', workspaceId: sandbox.workspaceId, serverLabel: 'Devbox', branch: sandbox.branch },
            });

            // The same run is never reported twice, across passes or a new instance (restart).
            await reporting.report();
            const restarted = new RemoteProjectChats({ peerThreads: viaHost(),
                dataDir: localData, store: localStore, serverIdentity: 'local-identity', reportRun, peers: httpPeers(),
                remoteServers: { list: () => [{ id: 'devbox', label: 'Devbox', kind: 'url', url: remote.url, effectiveUrl: remote.url, addedAt: 0, updatedAt: 0, serverIdentity: 'remote-identity' } as any] },
            });
            await restarted.report();
            expect(reportRun).toHaveBeenCalledTimes(1);
            expect((await reporting.list(groupId))[0].report).toMatchObject({ state: 'reported', reportedAt: expect.any(String) });

            // A follow-up run (whoever sent it) is a new run with its own key.
            await finishRun(sandbox.workspaceId, 'CI fixed; PR #12 is green.', '2026-12-14T02:00:00.000Z');
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(2);
            const second = reportRun.mock.calls[1][0] as ThreadRunReport;
            expect(second.summary).toBe('CI fixed; PR #12 is green.');
            expect(second.key).not.toBe(first.key);
        });

        it('reports a failed run with its error', async () => {
            const { sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'Partial work', '2026-12-14T01:00:00.000Z', 'failed', 'Usage limit reached');
            await reporting.report();
            expect(reportRun.mock.calls[0][0]).toMatchObject({ outcome: 'failed', reason: 'Usage limit reached', summary: 'Partial work' });
        });

        it('holds a run a host restart cut off while its resume is pending, then reports the resumed run once', async () => {
            const { sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'Halfway', '2026-12-14T01:00:00.000Z', 'failed', 'Interrupted by server restart (Claude Code process exited with code 143)');
            const interrupted = (await hostStore.getProcess('queue_task-1'))!;
            await hostStore.updateProcess('queue_task-1', { metadata: { ...interrupted.metadata!, restartResume: {
                interruptedAt: '2026-12-14T01:00:01.000Z', firesAt: '2026-12-14T01:00:11.000Z', attempt: 1, wakeupId: 'restart-resume_a',
            } } as any });
            await reporting.report();
            expect(reportRun).not.toHaveBeenCalled();

            // The resume ran and finished: one report, for the finished run.
            await hostStore.updateProcess('queue_task-1', { metadata: { workspaceId: sandbox.workspaceId, type: 'chat',
                restartResume: { interruptedAt: '2026-12-14T01:00:01.000Z', firesAt: '2026-12-14T01:00:11.000Z', attempt: 1, wakeupId: 'restart-resume_a', fired: true } } as any });
            await finishRun(sandbox.workspaceId, 'Done after the restart.', '2026-12-14T01:30:00.000Z');
            await reporting.report();
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(1);
            expect(reportRun.mock.calls[0][0]).toMatchObject({ outcome: 'completed', summary: 'Done after the restart.' });
        });

        it('reports only the final message of a run with several assistant messages and prior history', async () => {
            const { sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'Previous run result', '2026-12-14T00:00:00.000Z');
            await finishRun(sandbox.workspaceId, "I'll inventory...", '2026-12-14T01:00:00.000Z');
            const process = (await hostStore.getProcess('queue_task-1'))!;
            const timestamp = new Date('2026-12-14T01:00:00.000Z');
            const progress = 'Cleanup progress. '.repeat(1000);
            await hostStore.updateProcess(process.id, { conversationTurns: [...process.conversationTurns!,
                { role: 'assistant', content: 'Checking parked sandboxes.', timestamp, turnIndex: 4, timeline: [] },
                { role: 'assistant', content: progress + 'Removed three parked sandboxes.', timestamp, turnIndex: 5,
                    timeline: [
                        { type: 'content', content: progress, timestamp },
                        { type: 'tool-complete', timestamp },
                        { type: 'content', content: 'Removed three parked sandboxes.', timestamp },
                    ] },
            ] });
            await reporting.report();
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(1);
            expect(reportRun.mock.calls[0][0]).toMatchObject({ outcome: 'completed', summary: 'Removed three parked sandboxes.' });
        });

        it('reports a tool-only failed follow-up without reusing the previous reply or preview', async () => {
            const { sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'Previous run result', '2026-12-14T00:00:00.000Z');
            await finishRun(sandbox.workspaceId, '', '2026-12-14T01:00:00.000Z', 'failed', 'Tool failed');
            await reporting.report();
            expect(reportRun.mock.calls[0][0]).toMatchObject({ outcome: 'failed', reason: 'Tool failed', summary: '' });
        });

        it('reports a chat that failed before it started with its error at once', async () => {
            const { sandbox } = await startThread();
            const at = new Date('2026-12-14T01:00:00.000Z');
            await hostStore.addProcess({ id: 'queue_task-1', type: 'chat', promptPreview: 'Fix the login bug', startTime: at, endTime: at, lastEventAt: at,
                status: 'failed', error: "Model 'gemini-neon' is not compatible with Auto-selected provider 'copilot'.", workingDirectory: tmp,
                metadata: { workspaceId: sandbox.workspaceId, type: 'chat' },
                conversationTurns: [{ role: 'user', content: 'Fix the login bug', timestamp: at, turnIndex: 0, timeline: [] }] } as any);
            await reporting.report();
            expect(reportRun).toHaveBeenCalledOnce();
            expect(reportRun.mock.calls[0][0]).toMatchObject({
                outcome: 'failed', summary: '', reason: "Model 'gemini-neon' is not compatible with Auto-selected provider 'copilot'.",
            });
        });

        it.each(['running', 'completed'] as const)('waits when another run is %s between the listing and result read', async status => {
            const { sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'Done', '2026-12-14T01:00:00.000Z');
            const getHistory = hostStore.getProcessHistory;
            const original = getHistory.getMockImplementation()!;
            getHistory.mockImplementationOnce(async (...args) => {
                await hostStore.updateProcess('queue_task-1', { status, endTime: new Date('2026-12-14T01:30:00.000Z') });
                return original(...args);
            });
            await reporting.report();
            expect(reportRun).not.toHaveBeenCalled();
            await finishRun(sandbox.workspaceId, 'Next run done', '2026-12-14T02:00:00.000Z');
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(1);
            expect(reportRun.mock.calls[0][0]).toMatchObject({ summary: 'Next run done', key: 'run:completed:2026-12-14T02:00:00.000Z' });
        });

        it('rejects a remote result if the listed run changes while messages are being read', async () => {
            const { sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'Old result', '2026-12-14T01:00:00.000Z');
            let changed = false;
            const racingFetch: typeof fetch = async (input, init) => {
                const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
                const response = await remoteFetch(input, init);
                if (!changed && url.pathname.endsWith('/rpc/coc.v1.ChatService/ListMessages')) {
                    changed = true;
                    await finishRun(sandbox.workspaceId, 'Next run result', '2026-12-14T02:00:00.000Z');
                }
                return response;
            };
            reporting = createReporting(racingFetch);

            await reporting.report();
            expect(changed).toBe(true);
            expect(reportRun).not.toHaveBeenCalled();

            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(1);
            expect(reportRun.mock.calls[0][0]).toMatchObject({
                key: 'run:completed:2026-12-14T02:00:00.000Z', summary: 'Next run result',
            });
        });

        it.each(['precision mismatch', 'read failure'])('falls back once after three reads across a restart: %s', async failure => {
            const { sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'Listed result', '2026-12-14T01:00:00.123Z');
            const getHistory = hostStore.getProcessHistory;
            const original = getHistory.getMockImplementation()!;
            const resultFetch = failure === 'read failure' ? failingResultFetch(() => true) : remoteFetch;
            if (failure === 'read failure') {reporting = createReporting(resultFetch);}
            else getHistory.mockImplementation(async (...args) => {
                const history = await original(...args);
                return { ...history!, process: { ...history!.process, endTime: new Date('2026-12-14T01:00:00.000Z') } };
            });
            await reporting.report();
            await reporting.report();
            expect(reportRun).not.toHaveBeenCalled();
            reporting = createReporting(resultFetch);
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(1);
            expect(reportRun.mock.calls[0][0]).toMatchObject({
                outcome: 'completed', summary: 'Listed result', key: 'run:completed:2026-12-14T01:00:00.123Z',
                reason: expect.stringContaining('listed run preview'),
            });
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(1);
            expect((await reporting.list(groupId))[0]).not.toHaveProperty('reportReadRetry');
        });

        it('counts failed reads separately for each run and preserves its terminal outcome', async () => {
            const { sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'Previous result', '2026-12-14T01:00:00.000Z');
            hostStore.getProcessHistory.mockRejectedValue(new Error('Result unavailable'));
            await reporting.report();
            await reporting.report();
            await finishRun(sandbox.workspaceId, '', '2026-12-14T02:00:00.000Z', 'failed');
            await reporting.report();
            await reporting.report();
            expect(reportRun).not.toHaveBeenCalled();
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(1);
            expect(reportRun.mock.calls[0][0]).toMatchObject({
                outcome: 'failed', key: 'run:failed:2026-12-14T02:00:00.000Z',
                reason: expect.stringContaining('Could not verify'),
            });
        });

        it('uses a successful result read without a preview fallback after transient read failures', async () => {
            const { sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'Final reply', '2026-12-14T01:00:00.000Z');
            let fail = true;
            reporting = createReporting(failingResultFetch(() => {
                const next = fail;
                fail = false;
                return next;
            }));
            await reporting.report();
            expect(reportRun).not.toHaveBeenCalled();
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(1);
            expect(reportRun.mock.calls[0][0]).toMatchObject({ summary: 'Final reply' });
            expect(reportRun.mock.calls[0][0]).not.toHaveProperty('reason');
        });

        it('does not watch threads no chat started, or links made before reporting existed', async () => {
            const { created } = await startThread(null);
            expect(created.report).toBeUndefined();
            expect((await reporting.list(groupId)).find(link => link.id === created.id)?.report).toBeUndefined();
            // The default instance (no reporter) never arms a report.
            const plain = await chats.start(groupId, { content: 'Other', parentProcessId: ORCHESTRATOR });
            expect(plain.report).toBeUndefined();
        });

        it('retries a failed delivery a bounded number of times, then records the failure and moves on', async () => {
            const { sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'Done', '2026-12-14T01:00:00.000Z');
            reportRun.mockImplementation(async () => { throw new Error('database busy'); });
            for (let i = 0; i < 29; i++) await reporting.report();
            expect((await reporting.list(groupId))[0].report).toEqual({ state: 'watching' });
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(30);
            expect((await reporting.list(groupId))[0].report).toMatchObject({ state: 'failed', reason: 'database busy' });
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(30);

            // A busy parent costs no attempt; a later run is still reported.
            reportRun.mockImplementation(async () => ({ state: 'wait' as const, reason: 'busy' }));
            await finishRun(sandbox.workspaceId, 'Again', '2026-12-14T03:00:00.000Z');
            await reporting.report();
            await reporting.report();
            reportRun.mockImplementation(async () => ({ state: 'reported' as const }));
            await reporting.report();
            expect((await reporting.list(groupId))[0].report).toMatchObject({ state: 'reported' });
        });

        it('reports a run that ended before its sandbox was removed, then stops watching', async () => {
            const { created, sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'Done', '2026-12-14T01:00:00.000Z');
            remoteOnline = false;
            await reporting.report();
            expect(reportRun).not.toHaveBeenCalled();
            remoteOnline = true;
            await host.remove(created.sandboxId);
            // The dashboard may list the removal first.
            expect((await reporting.list(groupId))[0].sandboxStatus).toBe('removed');
            await reporting.report();
            await reporting.report();
            expect(reportRun.mock.calls.map(([run]) => run.summary)).toEqual(['Done']);
            expect((await reporting.list(groupId))[0].report).toMatchObject({ state: 'stopped', reason: 'The sandbox was removed.' });
        });

        it('reports a run that ended before its thread was resolved', async () => {
            const { sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'Last words', '2026-12-14T01:00:00.000Z');
            const proc = hostStore.processes.get('queue_task-1')!;
            hostStore.processes.set('queue_task-1', { ...proc, metadata: { ...proc.metadata,
                threadResolution: { resolved: true, at: '2026-12-14T01:00:01.000Z' } } } as any);
            await reporting.report();
            await reporting.report();
            expect(reportRun.mock.calls.map(([run]) => run.summary)).toEqual(['Last words']);
        });

        it('offers a thread\'s runs oldest first, the older one again while the thread is still watched', async () => {
            const { sandbox } = await startThread();
            let busy = true;
            const told: string[] = [];
            reportRun.mockImplementation(async (run: ThreadRunReport) => {
                if (busy) return { state: 'wait', reason: 'busy' };
                told.push(run.summary);
                return { state: 'reported' };
            });
            await finishRun(sandbox.workspaceId, 'First', '2026-12-14T01:00:00.000Z');
            await reporting.report();
            await finishRun(sandbox.workspaceId, 'Second', '2026-12-14T02:00:00.000Z');
            await reporting.report();
            busy = false;
            await reporting.report();
            await reporting.report();
            expect(told).toEqual(['First', 'Second']);
        });

        it('still reports a run after a crash while it was being delivered, though its sandbox is gone', async () => {
            const { created, sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'Survives', '2026-12-14T01:00:00.000Z');
            let offered!: () => void;
            const delivering = new Promise<void>(resolve => { offered = resolve; });
            // This server dies here: the delivery never answers.
            reportRun.mockImplementationOnce(() => { offered(); return new Promise(() => {}); });
            void reporting.report();
            await delivering;
            await host.remove(created.sandboxId);
            await host.remove(created.sandboxId, { purge: true });

            reporting = createReporting();
            await reporting.report();
            await reporting.report();
            expect(reportRun.mock.calls.map(([run]) => run.summary)).toEqual(['Survives', 'Survives']);
        });

        it('reports a later run while an older question set stays open', async () => {
            const { sandbox } = await startThread();
            await finishRun(sandbox.workspaceId, 'Asked which branch.', '2026-12-14T01:00:00.000Z');
            await hostStore.updateProcess('queue_task-1', { pendingAskUser: [{ batchId: 'b1', questionId: 'q1', question: 'Which branch?', detached: true }] } as any);
            await reporting.report();
            await finishRun(sandbox.workspaceId, 'Did the rest meanwhile.', '2026-12-14T02:00:00.000Z');
            await reporting.report();
            await reporting.report();
            // Answering the old set later tells neither run again.
            await hostStore.updateProcess('queue_task-1', { pendingAskUser: [] } as any);
            await reporting.report();
            expect(reportRun.mock.calls.map(([run]) => [run.outcome, run.summary])).toEqual([
                ['waiting', expect.any(String)], ['completed', 'Did the rest meanwhile.'],
            ]);
        });

        it('reports a thread that never started, once', async () => {
            remoteStartChat.mockRejectedValueOnce(new Error('Remote refused the chat'));
            const { created } = await startThread();
            expect((await reporting.list(groupId))[0].state).toBe('failed');
            await reporting.report();
            await reporting.report();
            expect(reportRun).toHaveBeenCalledTimes(1);
            expect(reportRun.mock.calls[0][0]).toMatchObject({ outcome: 'failed', summary: 'Remote refused the chat', key: 'start:failed', link: { id: created.id } });
        });
    });
});
