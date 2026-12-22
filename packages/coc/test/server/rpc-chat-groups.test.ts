/**
 * ChatService.ListChatGroups (the run groups that tie a project's chats
 * together) against a real server, and ListRecentPrompts' store handling.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ChatService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { SqliteTaskGroupStore } from '@plusplusoneplusplus/coc-native';
import { listRecentPrompts } from '../../src/server/rpc/chat-groups';
import { createExecutionServer } from '../../src/server/index';
import type { ExecutionServer } from '../../src/server/types';

describe('ChatService.ListChatGroups', () => {
    let server: ExecutionServer | undefined;
    let baseUrl: string;
    let tmpDir: string;
    let store: SqliteProcessStore | undefined;

    const legacyWsA = 'ws-task-groups-a';
    const legacyWsB = 'ws-task-groups-b';
    let wsA: string;
    let wsB: string;

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-task-groups-'));
        store = new SqliteProcessStore({ dbPath: path.join(tmpDir, 'test.db') });
        await store.registerWorkspace({ id: legacyWsA, name: 'Workspace A', rootPath: '/tmp/task-groups-a' });
        await store.registerWorkspace({ id: legacyWsB, name: 'Workspace B', rootPath: '/tmp/task-groups-b' });

        // Seed the registry through the shared database, as feature
        // orchestrators do via TaskGroupService.
        const registry = new SqliteTaskGroupStore(store.getDatabase());
        registry.upsertGroup({
            groupId: 'run-1',
            workspaceId: legacyWsA,
            type: 'ralph',
            title: 'Process 2 items',
            status: 'running',
            originProcessId: 'proc-gen',
            createdAt: '2026-06-11T10:00:00.000Z',
            updatedAt: '2026-06-11T10:05:00.000Z',
            extra: { itemCount: 2 },
        });
        registry.linkChild(legacyWsA, 'run-1', { role: 'generation', processId: 'proc-gen' });
        registry.linkChild(legacyWsA, 'run-1', { role: 'item', taskId: 'task-a', itemKey: 'item-a', memberIndex: 1 });
        registry.upsertGroup({
            groupId: 'dream-1',
            workspaceId: legacyWsA,
            type: 'dream',
            status: 'completed',
            hidden: true,
            createdAt: '2026-06-11T09:00:00.000Z',
            updatedAt: '2026-06-11T09:10:00.000Z',
        });
        registry.upsertGroup({
            groupId: 'session-1',
            workspaceId: legacyWsB,
            type: 'ralph',
            status: 'running',
            createdAt: '2026-06-11T08:00:00.000Z',
            updatedAt: '2026-06-11T08:30:00.000Z',
        });

        server = await createExecutionServer({ port: 0, dataDir: tmpDir, store });
        baseUrl = server.url;
        const workspaces = await store.getWorkspaces();
        const workspaceA = workspaces.find(workspace => workspace.name === 'Workspace A');
        const workspaceB = workspaces.find(workspace => workspace.name === 'Workspace B');
        if (!workspaceA || !workspaceB) {
            throw new Error('Expected task group test workspaces to be registered');
        }
        wsA = workspaceA.id;
        wsB = workspaceB.id;
    });

    afterEach(async () => {
        await server?.close();
        store?.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const client = () => createCocClient(ChatService, createCocTransport({ baseUrl: baseUrl.replace(/\/+$/, '') }));

    it('lists the project\'s visible groups with their members', async () => {
        const { groups } = await client().listChatGroups({ projectId: wsA });
        expect(groups).toHaveLength(1);
        expect(groups[0]).toMatchObject({
            id: 'run-1', projectId: wsA, type: 'ralph', title: 'Process 2 items', status: 'running',
            hidden: false, originChatId: 'proc-gen', memberCount: 2, extra: { itemCount: 2 },
        });
        expect(groups[0]?.members.map(m => [m.role, m.chatId, m.taskId, m.itemKey, m.memberIndex])).toEqual([
            ['generation', 'proc-gen', '', '', undefined],
            ['item', '', 'task-a', 'item-a', 1],
        ]);
        expect(groups[0]?.createdAt).toBeDefined();
    });

    it('includes hidden groups only when asked', async () => {
        const { groups } = await client().listChatGroups({ projectId: wsA, includeHidden: true });
        expect(groups.map(g => g.id).sort()).toEqual(['dream-1', 'run-1']);
    });

    it('filters by type', async () => {
        expect((await client().listChatGroups({ projectId: wsA, type: 'dream' })).groups).toEqual([]);
        expect((await client().listChatGroups({ projectId: wsA, type: 'ralph' })).groups).toHaveLength(1);
    });

    it('is project-scoped', async () => {
        const { groups } = await client().listChatGroups({ projectId: wsB });
        expect(groups.map(g => g.id)).toEqual(['session-1']);
        expect((await client().listChatGroups({ projectId: 'missing' })).groups).toEqual([]);
    });

    it('answers recent prompts from the store', async () => {
        expect((await client().listRecentPrompts({ projectId: wsA })).prompts).toEqual([]);
    });
});

describe('listRecentPrompts', () => {
    const storeWith = (impl: (ws: string, opts?: { limit?: number }) => unknown) => {
        const calls: [string, { limit?: number } | undefined][] = [];
        return { calls, store: { getRecentUserPrompts: (ws: string, opts?: { limit?: number }) => { calls.push([ws, opts]); return impl(ws, opts) as string[]; } } };
    };

    it('returns what the store gives, with the default limit', () => {
        const { calls, store } = storeWith(() => ['b', 'a']);
        expect(listRecentPrompts(store, 'ws-1', 0)).toEqual(['b', 'a']);
        expect(calls).toEqual([['ws-1', { limit: 50 }]]);
    });

    it('honours and clamps the limit', () => {
        const { calls, store } = storeWith(() => []);
        listRecentPrompts(store, 'ws-1', 10);
        listRecentPrompts(store, 'ws-1', 5000);
        listRecentPrompts(store, 'ws-1', -3);
        expect(calls.map(c => c[1]?.limit)).toEqual([10, 200, 50]);
    });

    it('answers nothing without a project, without the store method, on errors and on junk', () => {
        const { calls, store } = storeWith(() => ['x']);
        expect(listRecentPrompts(store, '', 5)).toEqual([]);
        expect(calls).toEqual([]);
        expect(listRecentPrompts({}, 'ws-1', 5)).toEqual([]);
        expect(listRecentPrompts(storeWith(() => { throw new Error('boom'); }).store, 'ws-1', 5)).toEqual([]);
        expect(listRecentPrompts(storeWith(() => 'nope').store, 'ws-1', 5)).toEqual([]);
    });
});
