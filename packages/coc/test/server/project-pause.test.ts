/**
 * Project pause: Pause holds the queues of the project and its local sandbox
 * threads and stops running turns; Resume releases them and tells each
 * stopped chat to continue; Restart stops the project chat and closes its
 * warm process.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createRepoGroup, readRepoGroup, setRepoGroupPaused } from '../../src/server/workspaces/repo-group-workspace';
import { createProjectPauseOps, projectPauseFrontRegistration, PROJECT_RESUME_MESSAGE, type ProjectPauseDeps } from '../../src/server/workspaces/project-pause';
import { processOperationAdmission } from '../../src/server/processes/process-operation-admission';
import { readActiveProviderSession } from '../../src/server/processes/active-provider-session';
import { resolveContinuationMode } from '@plusplusoneplusplus/coc-native';
import { buildConversationHandoff } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';

describe('project pause', () => {
    let tmpDir: string;
    let store: SqliteProcessStore;
    let groupId: string;

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-project-pause-'));
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        const rootPath = path.join(tmpDir, 'checkouts', 'a');
        fs.mkdirSync(rootPath, { recursive: true });
        await store.registerWorkspace({ id: 'ws-v2-aaa', name: 'A', rootPath });
        groupId = (await createRepoGroup(tmpDir, store, { name: 'Proj', members: ['ws-v2-aaa'] })).id;
    });

    afterEach(() => {
        store.close?.();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function fakeDeps(running: Record<string, Array<{ id: string; status: string }>>): ProjectPauseDeps & { calls: string[] } {
        const calls: string[] = [];
        return {
            calls,
            dataDir: tmpDir,
            store: {
                getProcess: id => store.getProcess(id),
                getProcessSummaries: async filter => ({
                    entries: (running[filter?.workspaceId as string] ?? []).map(e => ({ ...e, workspaceId: filter?.workspaceId, type: 'chat', startTime: '' })) as never,
                    total: 0,
                }),
            },
            pauseQueue: async id => { calls.push(`pause ${id}`); },
            resumeQueue: async id => { calls.push(`resume ${id}`); },
            cancelChat: async id => { calls.push(`cancel ${id}`); },
            sendMessage: async (id, content) => { calls.push(`send ${id} ${content === PROJECT_RESUME_MESSAGE ? 'continue' : content}`); },
            localThreads: async () => [{ workspaceId: 'sandbox-1' }],
            closeWarm: async id => { calls.push(`warm ${id}`); },
            now: () => new Date('2026-12-15T07:00:00Z'),
        };
    }

    it('pauses every queue before stopping running chats, and records them', async () => {
        const deps = fakeDeps({
            [groupId]: [{ id: 'orch', status: 'running' }, { id: 'done', status: 'completed' }],
            'sandbox-1': [{ id: 'thread', status: 'running' }],
        });
        await createProjectPauseOps(deps).pause(groupId);
        expect(deps.calls).toEqual([`pause ${groupId}`, 'pause sandbox-1', 'cancel orch', 'cancel thread']);
        const file = readRepoGroup(tmpDir, groupId);
        expect(file?.pausedAt).toBe('2026-12-15T07:00:00.000Z');
        expect(file?.pausedChats).toEqual(['orch', 'thread']);
    });

    it('resumes the queues and sends each stopped chat a continue message, once', async () => {
        const deps = fakeDeps({ [groupId]: [{ id: 'orch', status: 'running' }] });
        const ops = createProjectPauseOps(deps);
        await ops.pause(groupId);
        deps.calls.length = 0;
        await ops.resume(groupId);
        expect(deps.calls).toEqual([`resume ${groupId}`, 'resume sandbox-1', 'send orch continue']);
        expect(readRepoGroup(tmpDir, groupId)?.pausedAt).toBeUndefined();
        expect(readRepoGroup(tmpDir, groupId)?.pausedChats).toBeUndefined();
        deps.calls.length = 0;
        await ops.resume(groupId);
        expect(deps.calls).not.toContain('send orch continue');
    });

    it('keeps the first pause time and merges stopped chats on a second pause', async () => {
        await setRepoGroupPaused(tmpDir, groupId, { pausedAt: '2026-12-15T06:00:00.000Z', pausedChats: ['a'] });
        await setRepoGroupPaused(tmpDir, groupId, { pausedAt: '2026-12-15T06:30:00.000Z', pausedChats: ['a', 'b'] });
        expect(readRepoGroup(tmpDir, groupId)).toMatchObject({ pausedAt: '2026-12-15T06:00:00.000Z', pausedChats: ['a', 'b'] });
    });

    it('still pauses when one chat cannot be stopped', async () => {
        const deps = fakeDeps({ [groupId]: [{ id: 'a', status: 'running' }, { id: 'b', status: 'running' }] });
        deps.cancelChat = vi.fn(async (id: string) => { if (id === 'a') throw new Error('gone'); });
        await createProjectPauseOps(deps).pause(groupId);
        expect(readRepoGroup(tmpDir, groupId)?.pausedChats).toEqual(['b']);
    });

    it('closes the idle project chat when paused', async () => {
        const file = readRepoGroup(tmpDir, groupId)!;
        fs.writeFileSync(path.join(tmpDir, 'repos', groupId, 'group.json'), JSON.stringify({ ...file, orchestratorProcessId: 'orch' }));
        const deps = fakeDeps({});
        await createProjectPauseOps(deps).pause(groupId);
        expect(deps.calls).toEqual([`pause ${groupId}`, 'pause sandbox-1', 'warm orch']);
    });

    it('re-applies queue pauses only for paused projects', async () => {
        const deps = fakeDeps({});
        const ops = createProjectPauseOps(deps);
        await ops.reapply([groupId]);
        expect(deps.calls).toEqual([]);
        await setRepoGroupPaused(tmpDir, groupId, { pausedAt: '2026-12-15T06:00:00.000Z', pausedChats: [] });
        await ops.reapply([groupId]);
        expect(deps.calls).toEqual([`pause ${groupId}`, 'pause sandbox-1']);
    });

    it('restart stops a running project chat and closes its warm process', async () => {
        const file = readRepoGroup(tmpDir, groupId)!;
        fs.writeFileSync(path.join(tmpDir, 'repos', groupId, 'group.json'), JSON.stringify({ ...file, orchestratorProcessId: 'orch' }));
        const deps = fakeDeps({ [groupId]: [{ id: 'orch', status: 'running' }] });
        await createProjectPauseOps(deps).restartProjectChat(groupId);
        expect(deps.calls).toEqual(['cancel orch', 'warm orch']);
    });

    it('restart refuses a project whose chat has not started', async () => {
        await expect(createProjectPauseOps(fakeDeps({})).restartProjectChat(groupId)).rejects.toThrow('has not started');
    });
    async function seedOrchestrator(status: 'completed' | 'running' = 'completed') {
        const file = readRepoGroup(tmpDir, groupId)!;
        fs.writeFileSync(path.join(tmpDir, 'repos', groupId, 'group.json'), JSON.stringify({ ...file, orchestratorProcessId: 'orch' }));
        const now = new Date();
        await store.addProcess({
            id: 'orch', type: 'chat', status, startTime: now, endTime: now,
            fullPrompt: 'old prompt', promptPreview: 'old prompt', result: 'old response',
            sdkSessionId: 'old-session', activeProviderSession: { provider: 'claude', sessionId: 'old-session', segmentId: 'old', firstTurnIndex: 0 },
            metadata: { type: 'chat', workspaceId: groupId, provider: 'copilot', orchestrator: true, stoppedChatResume: { sessionId: 'old-session' }, autoCompact: { enabled: true, thresholdTokens: 2000, lastEvaluatedTurnIndex: 1 } },
            currentTokens: 1000,
            conversationTurns: [{ role: 'user', turnIndex: 0, timestamp: now, content: 'old prompt' },
                { role: 'assistant', turnIndex: 1, timestamp: now, content: 'old response' }],
        });
        await store.addProcess({
            id: 'worker', type: 'chat', status: 'running', startTime: now,
            fullPrompt: 'worker prompt', promptPreview: 'worker prompt',
            parentProcessId: 'orch', metadata: { type: 'chat', workspaceId: groupId },
            conversationTurns: [{ role: 'user', turnIndex: 0, timestamp: now, content: 'worker prompt' }],
        });
        return { ...fakeDeps({}), store };
    }

    it('clears only the orchestrator transcript and session while retaining worker identity and settings', async () => {
        const deps = await seedOrchestrator();
        const previousHistory = (await store.getProcessHistory('orch'))!.page;
        expect((await store.searchConversations('old prompt')).total).toBeGreaterThan(0);
        await createProjectPauseOps(deps).resetProjectChat(groupId);
        expect(deps.calls).toEqual(['warm orch']);
        const history = (await store.getProcessHistory('orch'))!.page;
        expect(history.totalTurns).toBe(0);
        expect(history.historyRevision).toBeGreaterThan(previousHistory.historyRevision);
        expect((await store.searchConversations('old prompt')).total).toBe(0);
        const chat = (await store.getProcess('orch'))!;
        expect(chat.conversationTurns ?? []).toEqual([]);
        expect(chat.fullPrompt).toBe('');
        expect(chat.result).toBeUndefined();
        expect(chat.currentTokens).toBeUndefined();
        expect(chat.sdkSessionId).toBeUndefined();
        expect(chat.metadata?.stoppedChatResume).toBeUndefined();
        expect(chat.metadata?.orchestrator).toBe(true);
        expect(chat.metadata?.autoCompact).toEqual({ enabled: true, thresholdTokens: 2000 });
        expect(readRepoGroup(tmpDir, groupId)?.orchestratorProcessId).toBe('orch');
        expect((await store.getProcess('worker'))?.parentProcessId).toBe('orch');
        expect((await store.getProcess('worker'))?.conversationTurns?.[0].content).toBe('worker prompt');
        expect((await store.getProcess('worker'))?.status).toBe('running');
        const binding = readActiveProviderSession(chat);
        expect(binding.provider).toBe('claude');
        const continuation = resolveContinuationMode({ binding });
        expect(continuation.resumeSessionId).toBeUndefined();
        expect(buildConversationHandoff({ turns: chat.conversationTurns, targetProvider: continuation.provider })).toBeUndefined();
        // Reset is idempotent; the chat remains ready for the next message.
        await createProjectPauseOps(deps).resetProjectChat(groupId);
        expect((await store.getProcess('orch'))?.conversationTurns ?? []).toEqual([]);
    });

    it('starts the reset orchestrator on the project orchestrator model', async () => {
        const deps = await seedOrchestrator();
        await store.updateProcess('orch', { metadata: { type: 'chat', workspaceId: groupId, provider: 'claude', orchestrator: true, model: 'claude-opus', reasoningEffort: 'max' } });
        const file = readRepoGroup(tmpDir, groupId)!;
        fs.writeFileSync(path.join(tmpDir, 'repos', groupId, 'group.json'), JSON.stringify({ ...file, models: { orchestrator: { provider: 'codex', model: 'gpt-5' } } }));
        await createProjectPauseOps(deps).resetProjectChat(groupId);
        const chat = (await store.getProcess('orch'))!;
        expect(readActiveProviderSession(chat).provider).toBe('codex');
        expect(chat.metadata?.model).toBe('gpt-5');
        expect(chat.metadata?.reasoningEffort).toBeUndefined();
        expect(chat.metadata?.orchestrator).toBe(true);
    });

    it('keeps the provider on reset when the project has no orchestrator pick or routes automatically', async () => {
        const deps = await seedOrchestrator();
        const file = readRepoGroup(tmpDir, groupId)!;
        fs.writeFileSync(path.join(tmpDir, 'repos', groupId, 'group.json'), JSON.stringify({ ...file, models: { orchestrator: { autoProviderRouting: true } } }));
        await createProjectPauseOps(deps).resetProjectChat(groupId);
        expect(readActiveProviderSession((await store.getProcess('orch'))!).provider).toBe('claude');
    });

    it('refuses running or queued orchestrator work without changing history', async () => {
        const deps = await seedOrchestrator('running');
        const ops = createProjectPauseOps(deps);
        await expect(ops.resetProjectChat(groupId)).rejects.toThrow('must be idle');
        await store.updateProcess('orch', { status: 'completed' });
        await expect(createProjectPauseOps({ ...deps, hasActiveTask: () => true }).resetProjectChat(groupId)).rejects.toThrow('must be idle');
        expect((await store.getProcess('orch'))?.sdkSessionId).toBe('old-session');
        expect((await store.getProcess('orch'))?.conversationTurns).toHaveLength(2);
        expect(deps.calls).toEqual([]);
    });

    it('refuses a reset while the project is paused', async () => {
        const deps = await seedOrchestrator();
        await setRepoGroupPaused(tmpDir, groupId, { pausedAt: new Date().toISOString(), pausedChats: ['orch'] });
        await expect(createProjectPauseOps(deps).resetProjectChat(groupId)).rejects.toThrow('resume the project');
        expect((await store.getProcess('orch'))?.conversationTurns).toHaveLength(2);
    });

    it('gives coc-server the same effects, and why one failed', async () => {
        const deps = fakeDeps({});
        deps.cancelChat = async () => { throw new Error('gone'); };
        const { queries } = projectPauseFrontRegistration(deps);
        expect(await queries!['project-workspaces']({ projectId: groupId })).toEqual([groupId, 'sandbox-1']);
        expect(await queries!['project-queue']({ workspaceId: 'w', paused: true })).toEqual({ failed: null });
        expect(await queries!['project-queue']({ workspaceId: 'w', paused: false })).toEqual({ failed: null });
        expect(await queries!['project-chat']({ chatId: 'a', action: 'stop' })).toEqual({ failed: 'gone' });
        expect(await queries!['project-chat']({ chatId: 'a', action: 'close' })).toEqual({ failed: null });
        expect(await queries!['project-chat']({ chatId: 'a', action: 'continue', content: 'go' })).toEqual({ failed: null });
        expect(await queries!['project-chat']({ chatId: 'a', action: 'other' })).toBeUndefined();
        expect(deps.calls).toEqual(['pause w', 'resume w', 'warm a', 'send a go']);
    });

    it('holds a chat for coc-server until it lets go', async () => {
        const hold = projectPauseFrontRegistration({ ...fakeDeps({}), hasActiveTask: () => true }).streams!['chat-hold'];
        const lines: unknown[] = [];
        const release = hold({ chatId: 'held' }, line => lines.push(line))!;
        await vi.waitFor(() => expect(lines).toEqual([{ active: true }]));
        const next = vi.fn(async () => undefined);
        const later = processOperationAdmission.runExclusive('held', next);
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(next).not.toHaveBeenCalled();
        release();
        await later;
        expect(next).toHaveBeenCalledOnce();
    });
});
