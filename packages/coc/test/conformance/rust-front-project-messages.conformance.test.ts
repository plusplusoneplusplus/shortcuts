/**
 * A message of a project on another server reaches the project's chat here,
 * and its reply goes back, the same way whoever puts it into the chat:
 * coc-server (`COC_STORE_OWNER_CHAT_DELIVERY=server`) or Node. This process is
 * the other server, with a real event channel and job ledger. Some servers are
 * killed on the way. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-web';
import { ProjectService } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { DelegatedJobStore } from '../../src/server/delegation/delegated-job-store';
import { PeerChannel } from '../../src/server/peers/peer-channel';
import { createProjectMessages } from '../../src/server/peers/project-messages';
import { mutateRepoGroup } from '../../src/server/workspaces/repo-group-workspace';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const HOME = '11111111-1111-4111-8111-111111111111';
const ARM = '22222222-2222-4222-8222-222222222222';
const PARENT = { workspaceId: 'group-home', processId: 'home-chat' };
const DELIVERY = { COC_STORE_OWNER_CHAT_DELIVERY: 'server' };
/** The channel, its peers and the replies are coc-server's too. */
const ALL = { ...DELIVERY, COC_STORE_OWNER_PROJECT_REPLIES: 'server', COC_STORE_OWNER_PEER_CHANNEL: 'server', COC_STORE_OWNER_REMOTE_SERVERS: 'server' };
const identity = (dataDir: string, serverIdentity: string) =>
    fs.writeFileSync(path.join(dataDir, 'server-identity.json'), JSON.stringify({ version: 1, serverIdentity }));

describe.skipIf(why !== undefined)(`Rust front project messages${why ? ` [skipped: ${why}]` : ''}`, () => {
    const cleanups: (() => Promise<void> | void)[] = [];
    afterAll(async () => {
        for (const cleanup of cleanups.reverse()) {await cleanup();}
    }, 60_000);

    const folder = (name: string, serverIdentity: string) => {
        const dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `coc-conformance-${name}-`)));
        cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
        identity(dataDir, serverIdentity);
        return dataDir;
    };

    /**
     * Send one message to a project chat like `chat`, and say what the chat and
     * the sender have in the end. `kills`: by which query each run of the
     * server is cut off, once it finds a row.
     */
    async function send(owners: Record<string, string>, chat: Partial<AIProcess>, kills: readonly string[] = []) {
        const dataDir = folder('arm', ARM);
        fs.writeFileSync(path.join(dataDir, 'config.yaml'), 'skills:\n  autoUpdate: false\n  defaultSkills: []\n');
        const serve = () => startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_QUEUE: 'server', ...owners }, false, dataDir);
        let front: RustFront = await serve();
        cleanups.push(() => front.close());
        const { id: projectId } = (await createClient(ProjectService, createConnectTransport({ baseUrl: `${front.url}/rpc` })).createProject({ name: 'Arm' })).project!;
        const store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        cleanups.push(() => store.close());
        await store.addProcess({
            id: 'main', type: 'chat', status: 'completed', promptPreview: 'main', fullPrompt: 'main', startTime: new Date(), sdkSessionId: 'old',
            conversationTurns: [{ role: 'user', turnIndex: 0, timestamp: new Date(), content: 'first', timeline: [] }],
            ...chat, metadata: { type: 'chat', workspaceId: projectId, provider: 'claude', ...chat.metadata },
        } as unknown as AIProcess);
        await mutateRepoGroup(dataDir, projectId, file => ({ ...file, orchestratorProcessId: 'main' }));

        const homeDir = folder('home', HOME);
        const homeStore = new SqliteProcessStore({ dbPath: path.join(homeDir, 'processes.db') });
        cleanups.push(() => homeStore.close());
        const jobs = new DelegatedJobStore(homeStore.getDatabase(), homeDir);
        const channel = new PeerChannel(HOME, homeDir);
        cleanups.push(() => channel.close());
        const connect = () => channel.setPeers([{ identity: ARM, url: front.url }]);
        const messages = createProjectMessages({
            channel, jobs, ready: Promise.resolve(),
            store: { getWorkspaces: async () => [{ id: PARENT.workspaceId }] as never },
            remotes: { list: () => [{ id: 'arm', label: 'Arm', serverIdentity: ARM }] as never },
            projectChat: async () => undefined, deliver: async () => {}, settle: async () => {}, onResult: async () => {},
        });
        connect();
        const steps = kills.map(sql => store.getDatabase().prepare(sql));
        const { jobId } = await messages.send({ serverId: 'arm', projectId, title: 'Arm', content: 'Is it green?', parent: PARENT });
        for (const step of steps) {
            await vi.waitFor(() => expect(step.get()).toBeDefined(), { timeout: 60_000, interval: 1 });
            await front.kill();
            front = await serve();
            connect();
        }
        const result = await vi.waitFor(() => {
            const { terminal } = jobs.list(PARENT.workspaceId)[0];
            expect(terminal).toBeDefined();
            return terminal!.result;
        }, { timeout: 90_000, interval: 100 });
        const after = (await store.getProcess('main'))!;
        const told = (after.conversationTurns ?? []).filter(turn => turn.relayRequestId === `peer:${HOME}:${jobId}`);
        return {
            result: { outcome: result.outcome, summary: result.summary, reason: result.reason },
            told: told.map(({ role, content }) => ({ role, content })),
            waiting: after.pendingMessages?.length ?? 0,
        };
    }

    const ONCE = [{ role: 'user', content: expect.stringContaining('Is it green?') }];

    it.each([
        { state: 'is idle', chat: {}, refused: undefined },
        { state: 'was stopped', chat: { status: 'cancelled' as const }, refused: undefined },
        { state: 'runs Ralph', chat: { metadata: { type: 'chat', mode: 'ralph' } }, refused: 'Remote follow-up target is unavailable or changed' },
    ])('gives a chat that $state the message, and the sender its reply or why it was refused', async ({ chat, refused }) => {
        const [node, server, all] = await Promise.all([{}, DELIVERY, ALL].map(owners => send(owners, chat)));
        expect(server).toEqual(node);
        expect(all).toEqual(node);
        expect(node).toMatchObject({ told: refused ? [] : ONCE, waiting: 0, result: { outcome: 'failed' } });
        if (refused) {expect(node.result.reason).toBe(refused);}
    }, 180_000);

    // The steps of a message: it waits in its chat, has a task, and the task starts.
    it.each([
        { cutOff: 'once it waits', kill: "SELECT 1 FROM documents WHERE collection = 'chat-message-receipts'" },
        { cutOff: 'once it has its task', kill: "SELECT 1 FROM queue_tasks WHERE id LIKE 'pending-main%'" },
        { cutOff: 'once its turn starts', kill: "SELECT 1 FROM queue_tasks WHERE id LIKE 'pending-main%' AND started_at IS NOT NULL" },
    ])('gives the chat the message once when the servers are killed $cutOff', async ({ kill }) => {
        const once = { told: ONCE, waiting: 0 };
        expect(await Promise.all([DELIVERY, ALL].map(owners => send(owners, {}, [kill])))).toMatchObject([once, once]);
    }, 180_000);
});
