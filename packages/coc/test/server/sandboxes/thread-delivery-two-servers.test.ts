/**
 * A thread on another server while the connection is cut or one side stops at
 * a bad moment: "home" (the project's server) and "host" (the sandboxes) run
 * their real thread code over a real event channel and HTTP, through a TCP hop
 * that can be cut. A side that stops is left hanging and a new one is opened
 * on the same stored data.
 */

import { fetchPeers } from '../../helpers/fetch-peers';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteProcessStore, TaskQueueManager } from '@plusplusoneplusplus/forge';
import type { CreateSandboxRequest, SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { PeerChannel } from '../../../src/server/peers/peer-channel';
import { registerThreadRuns, startThreadRuns } from '../../../src/server/peers/thread-runs';
import { registerThreadStart, startedSandbox, THREAD_START, type ThreadStartResult } from '../../../src/server/peers/thread-start';
import { registerPeerService } from '../../../src/server/rpc/peer-service';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { registerSandboxService } from '../../../src/server/rpc/sandbox-service';
import { queueFirstChatOnce } from '../../../src/server/sandboxes/first-chat';
import { RemoteProjectChats, RUN_EVENT_WAIT_MS, type ThreadRunReport } from '../../../src/server/sandboxes/remote-project-chats';
import { SandboxService } from '../../../src/server/sandboxes/sandbox-service';
import { createRouter } from '../../../src/server/shared/router';
import type { Route } from '../../../src/server/types';
import { createRepoGroup } from '../../../src/server/workspaces/repo-group-workspace';
import { registerChatReadTestRoutes } from '../../helpers/chat-read-routes';
import { chatRpcOverRest } from '../../helpers/chat-rpc-over-rest';
import { createMockProcessStore, type MockProcessStore } from '../helpers/mock-process-store';

const REPO = 'https://git.example.test/acme/app.git';
const MINUTE = 60_000;
const forever = () => new Promise<never>(() => {});

describe('a thread on another server', () => {
    let tmp: string;
    let bare: string;
    let homeStore: MockProcessStore;
    let hostStore: SqliteProcessStore;
    let lastHome: RemoteProjectChats;
    let homeChannel: PeerChannel;
    let hostChannel: PeerChannel;
    let host: SandboxService;
    let server: http.Server;
    let hop: { url: string; cut(): Promise<void>; restore(): Promise<void> };
    let groupId: string;
    let now: number;
    let reported: ThreadRunReport[];
    /** The host's queue, which outlives a stop as the stored one does. */
    let queue: TaskQueueManager;
    let queuedCount: number;
    /** Runs on the host after it made the sandbox, before it answers. */
    let beforeAnswer: () => Promise<void>;
    /** Runs on the host after it queued the first message, before it records that. */
    let afterQueuing: () => Promise<void>;
    /** The identity the home server knows the host by. */
    let hostIdentity: string;

    beforeEach(async () => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'thread-delivery-')));
        bare = path.join(tmp, 'app.git');
        const work = path.join(tmp, 'work');
        execFileSync('git', ['init', '-q', '-b', 'main', work]);
        execFileSync('git', ['-C', work, '-c', 'user.email=t@example.test', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'init']);
        execFileSync('git', ['clone', '-q', '--bare', work, bare]);

        now = Date.parse('2026-12-23T00:00:00Z');
        reported = [];
        queue = new TaskQueueManager();
        queuedCount = 0;
        beforeAnswer = afterQueuing = async () => {};
        hostIdentity = 'host-id';
        hostStore = new SqliteProcessStore({ dbPath: path.join(tmp, 'host.db') });
        host = openHost();
        const routes: Route[] = [];
        registerChatReadTestRoutes(routes, { store: hostStore });
        const router = createRouter({ routes, spaHtml: '' });
        hostChannel = new PeerChannel('host-id', null);
        registerThreadStart(hostChannel, async request => {
            const made = await host.create(request);
            await beforeAnswer();
            return made;
        });
        const rpc = createRpcHandler(r => {
            registerPeerService(r, hostChannel);
            registerSandboxService(r, { get host() { return host; } });
        });
        server = http.createServer((req, res) => { if (!rpc(req, res)) router(req, res); });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        hop = await openHop((server.address() as net.AddressInfo).port);

        homeStore = createMockProcessStore();
        homeChannel = new PeerChannel('home-id', null);
        registerThreadRuns({ channel: homeChannel, runEnded: (project, run, from) => lastHome.runEnded(project, run, from) });
        homeChannel.setPeers([{ identity: 'host-id', url: hop.url }]);
        const rootPath = path.join(tmp, 'clone');
        fs.mkdirSync(rootPath);
        await homeStore.registerWorkspace({ id: 'ws-app', name: 'app', rootPath, remoteUrl: REPO });
        groupId = (await createRepoGroup(path.join(tmp, 'home'), homeStore, { name: 'Shop', members: ['ws-app'], runOn: { serverId: 'devbox' } })).id;
    });

    afterEach(async () => {
        await homeChannel.close();
        await hostChannel.close();
        await hop.cut();
        await new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
        hostStore.close();
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    function openHost(): SandboxService {
        return new SandboxService({
            dataDir: path.join(tmp, 'host'), store: hostStore, isEnabled: () => true, maxSandboxes: () => 10,
            git: async (args, cwd) => execFileSync('git', ['-C', cwd, ...args.map(arg => arg === REPO ? bare : arg)], { encoding: 'utf-8' }),
            startChat: async (sandbox, request) => {
                const id = `first-${sandbox.id}`;
                await queueFirstChatOnce({
                    found: async () => !!queue.getTask(id),
                    queue: async () => {
                        queue.enqueue({ id, type: 'chat', priority: 'normal', payload: { prompt: request.content }, config: {} } as never);
                        queuedCount++;
                    },
                });
                await afterQueuing();
                return `queue_${id}`;
            },
        });
    }

    function openHome(start = (body: CreateSandboxRequest, identity = 'host-id'): Promise<SandboxInfo | undefined> =>
        homeChannel.request<ThreadStartResult>(identity, THREAD_START, body, 5_000).then(startedSandbox)): RemoteProjectChats {
        return lastHome = new RemoteProjectChats({
            dataDir: path.join(tmp, 'home'), store: homeStore, serverIdentity: 'home-id',
            remoteServers: { list: () => [{ id: 'devbox', label: 'Devbox', kind: 'devtunnel', url: hop.url, effectiveUrl: hop.url, serverIdentity: hostIdentity, addedAt: 0, updatedAt: 0 } as never] },
            peerThreads: { start: (identity, body) => start(body, identity) },
            peers: fetchPeers(() => hop.url, chatRpcOverRest((input, init) => fetch(input, init)) as typeof fetch),
            reportRun: async report => { reported.push(report); return { state: 'reported' }; },
            now: () => new Date(now),
        });
    }

    const go = { content: 'Fix the login bug', parentProcessId: 'queue_parent' };

    /** Advance `home` until its only thread is started; exactly one sandbox and one first message exist. */
    async function startedOnce(home: RemoteProjectChats) {
        await vi.waitFor(async () => {
            await home.advance();
            expect((await home.list(groupId)).map(thread => thread.state)).toEqual(['started']);
        }, { timeout: 15_000, interval: 50 });
        const [sandbox, ...others] = await host.list();
        expect(others).toEqual([]);
        expect(queuedCount).toBe(1);
        const [thread] = await home.list(groupId);
        expect(thread).toMatchObject({ sandboxId: sandbox.id, processId: `queue_first-${sandbox.id}` });
        expect(thread.error).toBeUndefined();
        return thread;
    }

    it('starts once when the connection is cut before the answer arrives', async () => {
        beforeAnswer = async () => { beforeAnswer = async () => {}; await hop.cut(); };
        const home = openHome();
        const thread = await home.start(groupId, go);
        expect(thread).toMatchObject({ state: 'preparing', sandboxId: '', error: expect.stringMatching(/^Devbox has not answered yet, asking again/) });
        expect(await host.list()).toHaveLength(1);
        await hop.restore();
        expect((await startedOnce(home)).id).toBe(thread.id);
    }, 30_000);

    it('starts once when the project server stops while it asks', async () => {
        const stopped = openHome(async body => { await host.create(body); return forever(); });
        void stopped.start(groupId, go);
        await vi.waitFor(async () => expect(await host.list()).toHaveLength(1), { timeout: 10_000 });
        await startedOnce(openHome());
    }, 30_000);

    it('queues the first message once when the host stops right after queuing it', async () => {
        afterQueuing = forever;
        const home = openHome();
        await home.start(groupId, go);
        await vi.waitFor(() => expect(queuedCount).toBe(1), { timeout: 10_000 });
        afterQueuing = async () => {};
        host = openHost();
        await host.recover();
        await startedOnce(home);
    }, 30_000);

    it('does not make a second sandbox when the first was deleted before the answer arrived', async () => {
        beforeAnswer = async () => { beforeAnswer = async () => {}; await hop.cut(); };
        const home = openHome();
        await home.start(groupId, go);
        const [made] = await host.list();
        await host.waitForPrepared(made.id);
        await host.remove(made.id, { force: true });
        await hop.restore();
        await vi.waitFor(async () => {
            await home.advance();
            expect((await home.list(groupId))[0].state).toBe('failed');
        }, { timeout: 10_000, interval: 50 });
        expect(await host.list()).toEqual([]);
    }, 30_000);

    it('never starts a thread that waited for its host on another server that took its address', async () => {
        await hop.cut();
        const home = openHome();
        const thread = await home.start(groupId, go);
        expect(thread).toMatchObject({ state: 'preparing' });
        // Another CoC server now answers at the host's address.
        hostIdentity = 'other-id';
        await hop.restore();
        await vi.waitFor(async () => {
            await home.advance();
            expect((await home.list(groupId))[0]).toMatchObject({ state: 'failed',
                error: expect.stringContaining('Devbox is now a different CoC server than the one this thread was started for') });
        }, { timeout: 10_000, interval: 50 });
        expect(await host.list()).toEqual([]);
        expect(queuedCount).toBe(0);
    }, 30_000);

    it('says it does not know, once, when the host never answers', async () => {
        await hop.cut();
        const home = openHome();
        await home.start(groupId, go);
        now += 11 * MINUTE;
        await vi.waitFor(async () => {
            await home.advance();
            expect((await home.list(groupId))[0]).toMatchObject({ state: 'uncertain', error: expect.stringMatching(/^Devbox did not answer whether it started this thread/) });
        }, { timeout: 10_000, interval: 50 });
        await home.report();
        await openHome().report();
        expect(reported.map(({ key, outcome }) => [key, outcome])).toEqual([['start:uncertain', 'failed']]);
    }, 30_000);

    it('hands back a result once when the connection is cut and the project server restarts', async () => {
        let home = openHome();
        await home.start(groupId, go);
        const thread = await startedOnce(home);
        await followRuns();
        await startRun(thread);
        await endRun(thread, 'Fixed it');
        await hop.cut();
        await home.report();
        expect(reported).toEqual([]);

        home = openHome();
        await hop.restore();
        await vi.waitFor(async () => { await home.report(); expect(reported).toHaveLength(1); }, { timeout: 10_000, interval: 50 });
        await home.report();
        await openHome().report();
        expect(reported).toEqual([expect.objectContaining({ outcome: 'completed', summary: 'Fixed it' })]);
    }, 30_000);

    const results = () => reported.map(({ outcome, summary, reason }) => [outcome, summary || reason]);
    /** Report until `count` results came back, then make sure no more do, also after both servers restart. */
    async function reportedOnce(count: number) {
        await vi.waitFor(async () => { await lastHome.report(); expect(reported).toHaveLength(count); }, { timeout: 20_000, interval: 50 });
        await followRuns();
        openHome();
        now += RUN_EVENT_WAIT_MS;
        await lastHome.report();
        // Events arrive in order, so after this one the host has nothing left to tell.
        const allTold = new Promise<void>(resolve => homeChannel.on('all-told', () => resolve()));
        hostChannel.send('home-id', 'all-told', {});
        await allTold;
        await lastHome.report();
        expect(reported).toHaveLength(count);
    }

    it('hands back both results when two runs finish while the servers are apart', async () => {
        const thread = await startedOnce(await startedHome());
        await followRuns();
        await startRun(thread);
        await hop.cut();
        await endRun(thread, 'Fixed the bug');
        await startRun(thread);
        await endRun(thread, 'Added a test');
        await lastHome.report();
        expect(reported).toEqual([]);
        await hop.restore();
        await reportedOnce(2);
        expect(results()).toEqual([['completed', 'Fixed the bug'], ['completed', 'Added a test']]);
    }, 60_000);

    it('hands back a run whose host stopped after storing it and before telling it', async () => {
        const thread = await startedOnce(await startedHome());
        await startRun(thread);
        await endRun(thread, 'Fixed the bug');
        // The host starts again: its queue waits until the runs from before are told.
        await followRuns();
        await startRun(thread);
        await endRun(thread, 'Added a test');
        await reportedOnce(2);
        expect(results()).toEqual([['completed', 'Fixed the bug'], ['completed', 'Added a test']]);
    }, 60_000);

    it('hands back a failed run once another starts, but not one its host retries', async () => {
        const thread = await startedOnce(await startedHome());
        await followRuns();
        await hop.cut();
        await startRun(thread);
        await failRun(thread, 'Out of disk space');
        await startRun(thread);
        await failRun(thread, 'Usage limit reached');
        await hostStore.updateProcess(thread.processId!, {
            metadata: { type: 'chat', workspaceId: thread.workspaceId, usageLimitRetry: { provider: 'claude', failedAt: new Date(now).toISOString(), firesAt: new Date(now + MINUTE).toISOString(), resetsAt: new Date(now + MINUTE).toISOString(), resetSource: 'error', attempt: 1, wakeupId: 'w1' } },
        });
        await startRun(thread);
        await endRun(thread, 'Fixed the bug');
        await hop.restore();
        await reportedOnce(2);
        expect(results()).toEqual([['failed', 'Out of disk space'], ['completed', 'Fixed the bug']]);
    }, 60_000);

    it('reads the last run from the listing when its host never tells it', async () => {
        const thread = await startedOnce(await startedHome());
        await startRun(thread);
        await endRun(thread, 'Fixed the bug');
        await lastHome.report();
        expect(reported).toEqual([]);
        now += RUN_EVENT_WAIT_MS;
        await reportedOnce(1);
    }, 60_000);

    async function startedHome() {
        const home = openHome();
        await home.start(groupId, go);
        return home;
    }

    /** The host starts telling the runs of its sandbox chats, as at every start. */
    async function followRuns() {
        hostStore.onProcessChange = undefined;
        await startThreadRuns({ store: hostStore, channel: hostChannel, local: () => { throw new Error('not a local sandbox'); } });
    }

    async function startRun({ processId, workspaceId }: { processId?: string; workspaceId: string }) {
        now += MINUTE;
        const running = { status: 'running' as const, endTime: undefined };
        if (await hostStore.getProcess(processId!)) await hostStore.updateProcess(processId!, running);
        else await hostStore.addProcess({ id: processId!, type: 'chat', promptPreview: 'Fix', fullPrompt: 'Fix', startTime: new Date(now), metadata: { type: 'chat', workspaceId }, ...running } as never);
        await hostStore.appendConversationTurn(processId!, turnIndex => ({ role: 'user', content: 'Go on', timestamp: new Date(now), turnIndex, timeline: [] }));
    }

    async function endRun({ processId }: { processId?: string }, content: string, updates: object = { status: 'completed' }) {
        now += MINUTE;
        await hostStore.appendConversationTurn(processId!, turnIndex => ({ role: 'assistant', content, timestamp: new Date(now), turnIndex, timeline: [] }),
            { additionalUpdates: { endTime: new Date(now), ...updates } });
    }

    const failRun = (thread: { processId?: string }, error: string) => endRun(thread, '', { status: 'failed', error });
});

/** A TCP hop to `port` that can be cut and restored while both servers keep running. */
async function openHop(port: number) {
    const sockets = new Set<net.Socket>();
    let hop: net.Server | undefined;
    let own = 0;
    const restore = async () => {
        hop = net.createServer(client => {
            const upstream = net.connect(port, '127.0.0.1');
            for (const socket of [client, upstream]) {
                sockets.add(socket);
                socket.on('close', () => sockets.delete(socket));
                socket.on('error', () => {});
            }
            client.pipe(upstream).pipe(client);
        });
        await new Promise<void>(resolve => hop!.listen(own, '127.0.0.1', resolve));
        own = (hop.address() as net.AddressInfo).port;
    };
    const cut = async () => {
        const closing = hop;
        hop = undefined;
        for (const socket of sockets) socket.destroy();
        if (closing) await new Promise<void>(resolve => closing.close(() => resolve()));
    };
    await restore();
    return { url: `http://127.0.0.1:${own}`, cut, restore };
}
