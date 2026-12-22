import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { claimRepoGroupOrchestrator, createRepoGroup } from '../../../src/server/workspaces/repo-group-workspace';
import { createProjectOrchestratorLookup, projectOrchestratorContext } from '../../../src/server/messaging/project-orchestrator';
import { createListProjectsTool, type ProjectMessagesCapability } from '../../../src/server/llm-tools/project-messages';
import { createSendMessageTools } from '../../../src/server/llm-tools/send-message-tool';
import type { SendMessageFn } from '../../../src/server/llm-tools/send-to-conversation-tool';
import { createSendMessageCapability } from '../../../src/server/processes/send-message-capability';
import type { QueueExecutorBridge } from '../../../src/server/queue/queue-executor-bridge';
import type { WorkspaceDirectory } from '../../../src/server/servers/workspace-directory';

describe('project orchestrator for phone chats', () => {
    let dir: string;
    let store: SqliteProcessStore;
    let groupId: string;

    const addProcess = async (id: string, workspaceId: string, status: AIProcess['status'] = 'completed') => {
        await store.addProcess({
            id, type: 'clarification', promptPreview: 'p', fullPrompt: 'p', status, startTime: new Date(),
            metadata: { type: 'chat', workspaceId },
        } as AIProcess);
    };

    /** `send_message` to the project's chat, from outside a project unless `from` names the sender. */
    const messageProject = (content: string, sendMessage: SendMessageFn, projectMessages: Partial<ProjectMessagesCapability>, from: { workspaceId?: string; parentProcessId?: string } = {}) => {
        const list = async () => ({ entries: [{ id: groupId, name: 'Team', type: 'group', server: 'local', online: true }], servers: [] });
        const { sendMessage: tool } = createSendMessageTools({
            store, enqueueChat: vi.fn(), sendMessage, ...from,
            runtime: { serverIdentity: 'test-server', workspaceDirectory: { list } as unknown as WorkspaceDirectory, projectMessages: projectMessages as ProjectMessagesCapability },
        });
        return tool.handler!({ project: groupId, content }, {} as never);
    };

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-phone-orch-'));
        store = new SqliteProcessStore({ dbPath: path.join(dir, 'processes.db') });
        const rootPath = path.join(dir, 'checkout');
        fs.mkdirSync(rootPath);
        await store.registerWorkspace({ id: 'ws-v2-aaa', name: 'Repo A', rootPath });
        groupId = (await createRepoGroup(dir, store, { name: 'Team', members: ['ws-v2-aaa'] })).id;
    });
    afterEach(() => {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('finds the live orchestrator of a project', async () => {
        await addProcess('orch-1', groupId);
        await claimRepoGroupOrchestrator(dir, store, groupId, 'orch-1');
        const lookup = createProjectOrchestratorLookup(dir, store);
        expect(await lookup(groupId)).toBe('orch-1');
    });

    it('finds nothing for plain repos, projects without one, or a failed orchestrator', async () => {
        const lookup = createProjectOrchestratorLookup(dir, store);
        expect(await lookup('ws-v2-aaa')).toBeUndefined();
        expect(await lookup(groupId)).toBeUndefined();
        await claimRepoGroupOrchestrator(dir, store, groupId, 'missing');
        expect(await lookup(groupId)).toBeUndefined();
        await addProcess('orch-failed', groupId, 'failed');
        await claimRepoGroupOrchestrator(dir, store, groupId, 'orch-failed');
        expect(await lookup(groupId)).toBeUndefined();
    });

    it('counts a queued first turn as the live orchestrator', async () => {
        await claimRepoGroupOrchestrator(dir, store, groupId, 'queue_t1');
        const tasks: Record<string, unknown> = { t1: { id: 't1', repoId: groupId, status: 'queued' } };
        const lookup = createProjectOrchestratorLookup(dir, store, { getTask: (id: string) => tasks[id] as any });
        expect(await lookup(groupId)).toBe('queue_t1');
        tasks.t1 = { id: 't1', repoId: groupId, status: 'cancelled' };
        expect(await lookup(groupId)).toBeUndefined();
    });

    it('discovers and admits the persisted failed bound chat after reopening the store', async () => {
        const id = 'queue_saved-orchestrator';
        const binding = {
            provider: 'claude', sessionId: 'saved-session', segmentId: 'saved-segment',
            firstTurnIndex: 0, boundAt: new Date().toISOString(),
        };
        await store.addProcess({
            id, type: 'chat', promptPreview: 'original request', fullPrompt: 'original request',
            status: 'failed', startTime: new Date(), endTime: new Date(),
            error: "You've hit your weekly limit",
            sdkSessionId: binding.sessionId, activeProviderSession: binding,
            workingDirectory: dir,
            metadata: { type: 'chat', workspaceId: groupId, queueTaskId: 'saved-orchestrator',
                mode: 'ask', orchestrator: true, provider: 'claude' },
        });
        await store.appendConversationTurn(id, () => ({
            role: 'user', content: 'original request', timestamp: new Date(), turnIndex: 0,
        }));
        await claimRepoGroupOrchestrator(dir, store, groupId, id);
        store.close();
        store = new SqliteProcessStore({ dbPath: path.join(dir, 'processes.db') });
        const lookup = createProjectOrchestratorLookup(dir, store, undefined, 'project-message');
        const directory: WorkspaceDirectory = {
            list: vi.fn().mockResolvedValue({ entries: [
                { id: groupId, name: 'Team', type: 'group', server: 'local', serverKind: 'local', online: true },
            ], servers: [] }),
            listRemoteChats: vi.fn(), startRemoteChat: vi.fn(),
        };
        const tool = createListProjectsTool({ directory, projects: { orchestrator: lookup } });
        const result = await tool.handler!({}, {} as never) as { projects: { orchestrator: string }[] };
        expect(result.projects[0].orchestrator).toBe(id);
        expect(await createProjectOrchestratorLookup(dir, store)(groupId)).toBeUndefined();
        const enqueue = vi.fn().mockResolvedValue('follow-up');
        const send = createSendMessageCapability(store, { enqueue } as Partial<QueueExecutorBridge> as QueueExecutorBridge);
        const admitted = await messageProject('A new explicit request', send, { orchestrator: lookup });
        expect(admitted).toMatchObject({ thread: id, delivery: 'queued', turnIndex: 1 });
        expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
            processId: id, payload: expect.objectContaining({ processId: id, workspaceId: groupId, mode: 'ask' }),
        }));
        const saved = await store.getProcess(id, groupId);
        expect(saved?.activeProviderSession).toEqual(binding);
        expect(saved?.metadata?.provider).toBe('claude');
        expect(saved?.conversationTurns?.[0].content).toBe('original request');
        expect(await lookup(groupId)).toBe(id);
    });

    it('keeps genuinely absent bindings and chats missing for explicit discovery', async () => {
        const lookup = createProjectOrchestratorLookup(dir, store, undefined, 'project-message');
        expect(await lookup(groupId)).toBeUndefined();
        await claimRepoGroupOrchestrator(dir, store, groupId, 'queue_missing');
        expect(await lookup(groupId)).toBeUndefined();
        await addProcess('queue_missing', 'ws-v2-aaa', 'failed');
        expect(await lookup(groupId)).toBeUndefined();
        const send = vi.fn();
        expect(await messageProject('new request', send, { orchestrator: async () => 'queue_missing' })).toMatchObject({ error: expect.stringContaining('owning workspace'), dispatchState: 'not-started' });
        expect(send).not.toHaveBeenCalled();
    });

    it.each([
        { status: 'cancelled', savedSession: false },
        { status: 'cancelled', savedSession: true },
        { status: 'cancelling', savedSession: true },
        { status: 'failed', savedSession: true, stopped: true },
    ] as const)('discovers but refuses a stopped bound chat: %j', async ({ status, savedSession, ...options }) => {
        await addProcess('queue_stopped', groupId, status);
        await store.updateProcess('queue_stopped', {
            ...(savedSession ? { sdkSessionId: 'saved-session' } : {}),
            ...('stopped' in options ? { metadata: { type: 'chat', workspaceId: groupId,
                stoppedChatResume: { resumable: false, reason: 'strict-resume-failed' },
            } } : {}),
        });
        await claimRepoGroupOrchestrator(dir, store, groupId, 'queue_stopped');
        const lookup = createProjectOrchestratorLookup(dir, store, undefined, 'project-message');
        expect(await lookup(groupId)).toBe('queue_stopped');
        const send = vi.fn();
        const register = vi.fn();
        const result = await messageProject('new request', send, { orchestrator: lookup, register, abandon: vi.fn() },
            { workspaceId: 'group-sender', parentProcessId: 'sender' });
        expect(result).toMatchObject({ error: expect.stringContaining('stopped'), dispatchState: 'not-started' });
        if (!savedSession) expect(result).toHaveProperty('error', expect.stringContaining('no saved SDK session'));
        expect(send).not.toHaveBeenCalled();
        expect(register).not.toHaveBeenCalled();
        expect((await store.getProcess('queue_stopped', groupId))?.status).toBe(status);
    });

    it('asks new project chats without a mode prefix to become the orchestrator', () => {
        expect(projectOrchestratorContext('group-team', undefined)).toEqual({ orchestrator: true });
        expect(projectOrchestratorContext('group-team', 'autopilot')).toBeUndefined();
        expect(projectOrchestratorContext('ws-v2-aaa', undefined)).toBeUndefined();
    });
});
