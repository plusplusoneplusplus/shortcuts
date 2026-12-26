/**
 * What pausing, resuming, restarting and resetting a project answers, and which
 * chats and queues it leaves.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { timestampNow } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-web';
import { ChatService, ProjectService } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();

describe.skipIf(why !== undefined)(`Rust front project pause${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let store: SqliteProcessStore;
    const transport = () => createConnectTransport({ baseUrl: `${front.url}/rpc` });
    const projects = () => createClient(ProjectService, transport());
    const queuePaused = async (workspaceId: string) =>
        (await createClient(ChatService, transport()).getQueue({ workspaceId })).queue?.stats?.paused === true;
    const addChat = (id: string, workspaceId: string, status: string, more: Partial<AIProcess> = {}) => store.addProcess({
        id, type: 'chat', promptPreview: id, fullPrompt: id, status, startTime: new Date(), sdkSessionId: 'old',
        conversationTurns: [{ role: 'user', turnIndex: 0, timestamp: new Date(), content: 'old prompt' }],
        ...more, metadata: { type: 'chat', workspaceId, provider: 'claude', model: 'opus', ...more.metadata },
    } as unknown as AIProcess);
    /** A new project whose chat is `chat`, with these model picks. */
    const project = async (chat: string | undefined, models?: object) => {
        const { id } = (await projects().createProject({ name: `P ${chat}` })).project!;
        const file = path.join(front.dataDir, 'repos', id, 'group.json');
        fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), orchestratorProcessId: chat, models }));
        return id;
    };
    const pause = async (id: string, on: boolean) =>
        (await projects().updateProject({ project: { id, ...(on ? { pausedAt: timestampNow() } : {}) }, updateMask: { paths: ['paused_at'] } })).project!;
    const refusal = async (call: Promise<unknown>) => {
        const error = ConnectError.from(await call.then(() => undefined, (e: unknown) => e));
        return [error.code, error.rawMessage];
    };

    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server' });
        store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
    }, 180_000);
    afterAll(async () => {
        store?.close();
        await front?.close();
    });

    it('holds the queue, stops the running chat, and has it continue after the resume', async () => {
        const id = await project('main-1');
        await addChat('main-1', id, 'running');
        await addChat('idle-1', id, 'completed');
        const paused = await pause(id, true);
        expect(paused.pausedAt).toBeDefined();
        expect(paused.pausedChatIds).toEqual(['main-1']);
        expect((await store.getProcess('main-1'))?.status).toBe('cancelled');
        expect(await queuePaused(id)).toBe(true);
        expect(await refusal(projects().resetProjectChat({ projectId: id })))
            .toEqual([Code.FailedPrecondition, 'resume the project before resetting its conversation']);

        const resumed = await pause(id, false);
        expect([resumed.pausedAt, resumed.pausedChatIds]).toEqual([undefined, []]);
        expect(await queuePaused(id)).toBe(false);
        await vi.waitFor(async () => expect(JSON.stringify(await store.getProcess('main-1'))).toContain('has now resumed. Continue where you left off.'), { timeout: 15_000 });
        expect(JSON.stringify(await store.getProcess('idle-1'))).not.toContain('has now resumed');
        expect(front.log().includes(`[coc-server] paused ${id}`)).toBe(true);
    });

    it('restarts a running project chat', async () => {
        const id = await project('main-2');
        await addChat('main-2', id, 'running');
        await projects().restartProjectChat({ projectId: id });
        const chat = (await store.getProcess('main-2'))!;
        expect([chat.status, chat.sdkSessionId]).toEqual(['cancelled', 'old']);
    });

    it('resets an idle project chat, on the model the project picks', async () => {
        const id = await project('main-3', { orchestrator: { provider: 'codex', model: 'm-2' } });
        await addChat('main-3', id, 'completed', { metadata: { orchestrator: true, autoCompact: { enabled: true, thresholdTokens: 2000, lastEvaluatedTurnIndex: 1 } } } as unknown as Partial<AIProcess>);
        await addChat('worker-3', id, 'completed', { parentProcessId: 'main-3' });
        expect((await store.searchConversations('old prompt')).total).toBeGreaterThan(0);
        await projects().resetProjectChat({ projectId: id });
        const chat = (await store.getProcess('main-3'))!;
        expect([chat.conversationTurns ?? [], chat.sdkSessionId, chat.metadata?.provider, chat.metadata?.model]).toEqual([[], undefined, 'codex', 'm-2']);
        expect([chat.fullPrompt, chat.metadata?.orchestrator, chat.metadata?.autoCompact]).toEqual(['', true, { enabled: true, thresholdTokens: 2000 }]);
        expect(await store.getProcess('worker-3')).toMatchObject({ parentProcessId: 'main-3', sdkSessionId: 'old', conversationTurns: [{ content: 'old prompt' }] });
        // Again: it stays ready for the next message.
        await projects().resetProjectChat({ projectId: id });
        expect((await store.getProcess('main-3'))?.conversationTurns ?? []).toEqual([]);
    });

    it('refuses what cannot be done', async () => {
        const [none, busy, waiting, lost] = [await project(undefined), await project('main-4'), await project('main-5'), await project('main-6')];
        await addChat('main-4', busy, 'running');
        await addChat('main-5', waiting, 'completed', { pendingMessages: [{ id: 'm', content: 'hi', createdAt: new Date().toISOString() }] } as unknown as Partial<AIProcess>);
        const idle = 'the orchestrator must be idle with no queued messages before resetting';
        for (const [projectId, code, message] of [
            ['', Code.InvalidArgument, 'project_id is required'],
            ['group-none', Code.NotFound, 'project group-none not found'],
            [none, Code.FailedPrecondition, 'the project chat has not started yet'],
            [busy, Code.FailedPrecondition, idle],
            [waiting, Code.FailedPrecondition, idle],
            [lost, Code.FailedPrecondition, 'the project chat is unavailable'],
        ] as const) {
            expect(await refusal(projects().resetProjectChat({ projectId }))).toEqual([code, message]);
        }
        expect(await refusal(projects().restartProjectChat({ projectId: none }))).toEqual([Code.FailedPrecondition, 'the project chat has not started yet']);
        expect(await refusal(projects().restartProjectChat({ projectId: 'group-none' }))).toEqual([Code.NotFound, 'project group-none not found']);
    });
});
