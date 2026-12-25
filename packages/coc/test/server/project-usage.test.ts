/**
 * Project usage: sums the stored usage of the project chat and its local
 * thread workspaces, counts their PRs and files, and merges remote threads'
 * answers (or names the servers that could not be asked).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { createRepoGroup, projectFilesRoot } from '../../src/server/workspaces/repo-group-workspace';
import { createProjectUsageOps, type ProjectUsage } from '../../src/server/workspaces/project-usage';
import { PullRequestChatBindingStore } from '@plusplusoneplusplus/coc-native';
import { fromProjectUsageResponse, toProjectUsageResponse } from '../../src/server/rpc/project-service';
import { create } from '@bufbuild/protobuf';
import { GetProjectUsageResponseSchema, PullRequestState } from '@plusplusoneplusplus/coc-api';

const NOW = Date.parse('2026-12-15T07:00:00Z');
const usage = (input: number, output: number) => ({
    inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: input + output, turnCount: 1,
});

describe('project usage', () => {
    let tmpDir: string;
    let store: SqliteProcessStore;
    let groupId: string;

    async function addChat(id: string, workspaceId: string, opts: { model?: string; tokens?: [number, number]; at?: string } = {}) {
        const at = new Date(opts.at ?? '2026-12-14T07:00:00Z');
        await store.addProcess({
            id, type: 'clarification', promptPreview: `chat ${id}`, fullPrompt: 'x', status: 'completed', startTime: at, endTime: at,
            metadata: { type: 'chat', workspaceId, ...(opts.model ? { model: opts.model } : {}) },
            ...(opts.tokens ? { cumulativeTokenUsage: usage(...opts.tokens) } : {}),
        } as AIProcess);
    }

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-project-usage-'));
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

    it('sums the project chat and local threads, by model and thread, with PRs and files', async () => {
        await addChat('orch', groupId, { model: 'model-a', tokens: [100, 10] });
        await addChat('t1', 'sandbox-1', { model: 'model-b', tokens: [1000, 100] });
        await addChat('t2', 'sandbox-1', { model: 'model-a', tokens: [50, 5] });
        await addChat('idle', 'sandbox-1');
        await addChat('other', 'ws-v2-aaa', { tokens: [9999, 1] });
        const bindings = new PullRequestChatBindingStore(store.getDatabase());
        bindings.bind('origin-x', '12', 't1');
        bindings.bind('origin-y', '13', 't1');
        fs.mkdirSync(projectFilesRoot(tmpDir, groupId), { recursive: true });
        fs.writeFileSync(path.join(projectFilesRoot(tmpDir, groupId), 'notes.md'), 'hello');

        const ops = createProjectUsageOps({ dataDir: tmpDir, store, localThreads: async () => [{ workspaceId: 'sandbox-1', linkId: 'link-1' }], now: () => NOW });
        const u = await ops.projectUsage(groupId, 0);

        expect(u.total.totalTokens).toBe(110 + 1100 + 55);
        expect(u.models.map(m => [m.model, m.usage.totalTokens])).toEqual([['model-b', 1100], ['model-a', 165]]);
        expect(u.threads.map(t => [t.chatId, t.projectChat, t.workspaceId, t.pullRequests])).toEqual([
            ['t1', false, 'sandbox-1', 2], ['orch', true, groupId, 0], ['t2', false, 'sandbox-1', 0],
        ]);
        expect(u.threads.map(t => t.linkId)).toEqual(['link-1', undefined, 'link-1']);
        // The listed rows less the project chat; 'idle' used no tokens, so it is neither listed nor counted.
        expect(u.threadCount).toBe(u.threads.filter(t => !t.projectChat).length);
        expect(u.threadCount).toBe(2);
        expect(u.pullRequests).toBe(2);
        expect([u.fileCount, u.fileBytes]).toEqual([1, 5]);
        expect(u.uncountedServers).toEqual([]);
    });

    it('labels only the real project chat; threads run in the project folder keep their titles and are counted', async () => {
        await addChat('orch', groupId, { tokens: [100, 10] });
        await addChat('inplace-1', groupId, { tokens: [300, 30] });
        await addChat('inplace-2', groupId, { tokens: [200, 20] });
        await addChat('t1', 'sandbox-1', { tokens: [50, 5] });
        const ops = createProjectUsageOps({
            dataDir: tmpDir, store, now: () => NOW,
            projectChatId: id => (id === groupId ? 'orch' : undefined),
            localThreads: async () => [{ workspaceId: 'sandbox-1', linkId: 'link-1' }],
        });
        const u = await ops.projectUsage(groupId, 0);
        expect(u.threads.map(t => [t.chatId, t.projectChat, t.title])).toEqual([
            ['inplace-1', false, 'chat inplace-1'], ['inplace-2', false, 'chat inplace-2'], ['orch', true, 'chat orch'], ['t1', false, 'chat t1'],
        ]);
        expect(u.threadCount).toBe(3);
        expect(u.threadCount).toBe(u.threads.length - 1);
    });

    it('counts only chats active in the period', async () => {
        await addChat('recent', groupId, { tokens: [10, 1], at: '2026-12-14T00:00:00Z' });
        await addChat('old', groupId, { tokens: [500, 5], at: '2026-11-01T00:00:00Z' });
        const ops = createProjectUsageOps({ dataDir: tmpDir, store, now: () => NOW });
        expect((await ops.projectUsage(groupId, 7)).threads.map(t => t.chatId)).toEqual(['recent']);
        expect((await ops.projectUsage(groupId, 0)).threads.map(t => t.chatId)).toEqual(['old', 'recent']);
    });

    it('prices project usage by retained turn model and preserves the chat-total remainder', async () => {
        await addChat('switching', groupId, { model: 'gpt-5.5', tokens: [50, 5] });
        const appendTurn = async (timestamp: string, input: number, output: number, model?: string) => {
            await store.appendConversationTurn('switching', turnIndex => ({
                role: 'assistant',
                content: '',
                timestamp: new Date(timestamp),
                turnIndex,
                timeline: [],
                tokenUsage: usage(input, output),
                ...(model ? { model } : {}),
            }));
        };
        await appendTurn('2026-12-11T07:30:00Z', 10, 1, 'gpt-5.5');
        await appendTurn('2026-12-11T08:30:00Z', 20, 2, 'claude-sonnet-4.6');
        await appendTurn('2026-12-13T07:30:00Z', 10, 1);

        const ops = createProjectUsageOps({ dataDir: tmpDir, store, now: () => NOW });
        const result = await ops.chatsUsage(['switching'], 0);

        expect(result.total.inputTokens).toBe(50);
        expect(result.total.outputTokens).toBe(5);
        expect(result.total.totalTokens).toBe(55);
        expect(result.models.map(row => [row.model, row.usage.inputTokens])).toEqual([
            ['gpt-5.5', 30], ['claude-sonnet-4.6', 20],
        ]);
        expect(result.models.every(row => (row.usage.estimatedUsdCost ?? 0) > 0)).toBe(true);
        expect(result.total.estimatedUsdCost).toBeCloseTo(result.models.reduce((total, row) => total + (row.usage.estimatedUsdCost ?? 0), 0));
    });

    it('merges remote answers and names servers it could not ask', async () => {
        await addChat('orch', groupId, { model: 'model-a', tokens: [100, 0] });
        const remote = createProjectUsageOps({ dataDir: tmpDir, store, now: () => NOW });
        await addChat('r1', 'sandbox-r', { model: 'model-a', tokens: [300, 0] });
        const asked: string[][] = [];
        const ops = createProjectUsageOps({
            dataDir: tmpDir, store, now: () => NOW,
            remoteThreads: async () => [
                { serverId: 'srv-up', serverLabel: 'up', baseUrl: 'http://up', processId: 'r1', workspaceId: 'sandbox-r', title: 'Remote one', pullRequests: 1 },
                { serverId: 'srv-down', serverLabel: 'down', processId: 'r2', workspaceId: 'sandbox-z' },
            ],
            // Round-trip through the wire shape, as a real remote answer would.
            remoteUsage: async (_url, ids, days) => {
                asked.push(ids);
                return fromProjectUsageResponse(create(GetProjectUsageResponseSchema, toProjectUsageResponse(await remote.chatsUsage(ids, days))));
            },
        });
        const u: ProjectUsage = await ops.projectUsage(groupId, 0);
        expect(asked).toEqual([['r1']]);
        expect(u.total.totalTokens).toBe(400);
        expect(u.models).toEqual([expect.objectContaining({ model: 'model-a' })]);
        expect(u.models[0].usage.totalTokens).toBe(400);
        expect(u.threads.map(t => [t.chatId, t.serverLabel, t.pullRequests])).toEqual([['r1', 'up', 1], ['orch', '', 0]]);
        expect(u.uncountedServers).toEqual(['down']);
        expect(u.pullRequests).toBe(1);
    });

    it('waits for PR states only on the first read, then refreshes them in the background', async () => {
        await addChat('orch', groupId, { tokens: [10, 1] });
        let refreshes = 0;
        let release!: () => void;
        const ops = createProjectUsageOps({
            dataDir: tmpDir, store, now: () => NOW, artifactsIn: () => [],
            pullRequests: { forChat: () => [], refresh: () => { refreshes++; return refreshes === 1 ? Promise.resolve() : new Promise<void>(r => { release = r; }); } },
        });
        await ops.projectUsage(groupId, 0);
        // The second refresh never settles here: the read must not wait for it.
        const second = await ops.projectUsage(groupId, 0);
        expect(second.total.totalTokens).toBe(11);
        expect(refreshes).toBe(2);
        release();
    });

    it('counts merged PRs, lines changed and artifacts per thread and in total, also from remote servers', async () => {
        await addChat('orch', groupId, { tokens: [10, 0] });
        await addChat('t1', 'sandbox-1', { tokens: [100, 0] });
        await addChat('t2', 'sandbox-1', { tokens: [50, 0] });
        let refreshed = 0;
        const prsOf: Record<string, Array<{ state: number; diffStats?: { additions: number; deletions: number } }>> = {
            t1: [
                { state: PullRequestState.MERGED, diffStats: { additions: 40, deletions: 5 } },
                { state: PullRequestState.OPEN, diffStats: { additions: 2, deletions: 1 } },
            ],
            t2: [{ state: PullRequestState.CLOSED }],
        };
        const artifacts: Record<string, Array<{ processId?: string }>> = {
            'sandbox-1': [{ processId: 't1' }, { processId: 't1' }, { processId: 't2' }, {}],
            [groupId]: [{ processId: 'orch' }],
        };
        const local = {
            dataDir: tmpDir, store, now: () => NOW,
            pullRequests: { forChat: (id: string) => prsOf[id] ?? [], refresh: async () => { refreshed++; } },
            artifactsIn: (ws: string) => artifacts[ws] ?? [],
        };
        const ops = createProjectUsageOps({ ...local, localThreads: async () => [{ workspaceId: 'sandbox-1' }] });
        const u = await ops.projectUsage(groupId, 0);
        expect(refreshed).toBe(1);
        expect(u.threads.map(t => [t.chatId, t.pullRequests, t.mergedPullRequests, t.linesAdded, t.linesRemoved, t.artifacts])).toEqual([
            ['t1', 2, 1, 42, 6, 2], ['t2', 1, 0, 0, 0, 1], ['orch', 0, 0, 0, 0, 1],
        ]);
        expect([u.pullRequests, u.mergedPullRequests, u.linesAdded, u.linesRemoved, u.artifacts]).toEqual([3, 1, 42, 6, 4]);

        // The same numbers arrive from a remote server; the sandbox listing can add merged PRs it saw.
        const remote = createProjectUsageOps(local);
        const home = createProjectUsageOps({
            dataDir: tmpDir, store, now: () => NOW,
            remoteThreads: async () => [
                { serverId: 's', serverLabel: 'up', baseUrl: 'http://up', processId: 't1', workspaceId: 'sandbox-1', pullRequests: 2, mergedPullRequests: 2 },
            ],
            remoteUsage: async (_url, ids, days) =>
                fromProjectUsageResponse(create(GetProjectUsageResponseSchema, toProjectUsageResponse(await remote.chatsUsage(ids, days)))),
        });
        const h = await home.projectUsage(groupId, 0);
        const row = h.threads.find(t => t.chatId === 't1')!;
        expect([row.mergedPullRequests, row.linesAdded, row.linesRemoved, row.artifacts]).toEqual([2, 42, 6, 2]);
        expect([h.mergedPullRequests, h.linesAdded, h.artifacts]).toEqual([2, 42, 2]);
    });
});
