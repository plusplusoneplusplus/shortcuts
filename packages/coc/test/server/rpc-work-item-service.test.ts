import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { APIError } from '../../src/server/errors';
import type { WorkItemOps, WorkItemOpScope } from '../../src/server/work-items/work-item-ops';
import {
    CreateWorkItemSource, RunState, WorkItemAction, WorkItemListView, WorkItemPriority, WorkItemService, WorkItemStatus, WorkItemType, createCocClient, createCocTransport,
} from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerWorkItemService } from '../../src/server/rpc/work-item-service';

/** Canned op answers keyed by `op` or `op id` (the id an op takes after its scope); anything else is a 404. */
type Answers = Record<string, unknown>;

describe('Connect RPC: WorkItemService', () => {
    let answers: Answers;
    let calls: { op: string; args: unknown[] }[];
    let rpcServer: http.Server;
    let baseUrl: string;

    beforeEach(async () => {
        answers = {};
        calls = [];
        // Fake every op: record the call, answer from `answers`.
        const ops = new Proxy({}, {
            get: (_target, name: string) => async (...args: unknown[]) => {
                calls.push({ op: name, args });
                const id = typeof args[1] === 'string' ? `${name} ${args[1]}` : undefined;
                const key = id && id in answers ? id : name;
                if (!(key in answers)) {throw new APIError(404, 'Workspace not found');}
                const answer = answers[key];
                if (answer instanceof Error) {throw answer;}
                return answer;
            },
        }) as WorkItemOps;
        const handleRpc = createRpcHandler(router => registerWorkItemService(router, { ops }));
        rpcServer = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => rpcServer.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(rpcServer.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        rpcServer.closeAllConnections();
        await new Promise<void>(resolve => rpcServer.close(() => resolve()));
    });

    const client = () => createCocClient(WorkItemService, createCocTransport({ baseUrl }));

    const W: WorkItemOpScope = { kind: 'workspaces', scopeId: 'ws1' };
    const O: WorkItemOpScope = { kind: 'origins', scopeId: 'gh_acme', workspaceId: 'ws1' };
    /** An origin with no checkout named. */
    const O0: WorkItemOpScope = { kind: 'origins', scopeId: 'gh_acme', workspaceId: undefined };
    const item = (extra: Record<string, unknown> = {}) => ({
        id: 'a1', workItemNumber: 7, title: 'Fix it', description: 'Details', type: 'bug', status: 'readyToExecute', priority: 'high',
        tags: ['x'], parentId: 'p1', plan: { content: '1. Do', version: 2 }, pinnedAt: '2026-12-01T00:00:00Z',
        createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z',
        executionHistory: [
            { taskId: 't1', processId: 'proc1', startedAt: '2026-12-01T01:00:00Z', completedAt: '2026-12-01T02:00:00Z', status: 'failed' },
            { taskId: 't2', startedAt: '2026-12-02T01:00:00Z', status: 'running' },
        ],
        githubMirror: { issueUrl: 'https://github.com/acme/app/issues/3' }, ...extra,
    });

    it('lists with status, type and search filters and maps the item', async () => {
        answers.listWorkItems = { items: [item(), item({ id: 'a2', type: 'work-item' })], total: 5, hasMore: true };
        const page = await client().listWorkItems({ repoId: 'ws1', pageSize: 2, statuses: [WorkItemStatus.READY, WorkItemStatus.AI_DONE], type: WorkItemType.BUG, query: ' fix ' });
        expect(calls).toEqual([{ op: 'listWorkItems', args: [W, { type: 'bug', q: 'fix', limit: '2', offset: '0', status: 'readyToExecute,aiDone' }] }]);
        expect(page.total).toBe(5);
        expect(page.nextPageToken).toBe('2');
        expect(page.workItems[0]).toMatchObject({
            id: 'a1', number: 7, repoId: 'ws1', type: WorkItemType.BUG, status: WorkItemStatus.READY, priority: WorkItemPriority.HIGH,
            parentId: 'p1', plan: '1. Do', pinned: true, archived: false, externalUrl: 'https://github.com/acme/app/issues/3',
        });
        expect(page.workItems[0]?.runs.map(r => [r.chatId, r.state])).toEqual([['t2', RunState.RUNNING], ['proc1', RunState.FAILED]]);
        expect(page.workItems[1]?.type).toBe(WorkItemType.TASK);
        await expect(client().listWorkItems({ repoId: '' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('creates with the stored names for type and priority', async () => {
        answers.createWorkItem = item({ id: 'n1', type: 'goal', status: 'created' });
        const made = await client().createWorkItem({ repoId: 'ws1', title: 'Goal', type: WorkItemType.GOAL, priority: WorkItemPriority.LOW, parentId: 'p1' });
        expect(made.workItem).toMatchObject({ id: 'n1', type: WorkItemType.GOAL });
        expect(calls.at(-1)).toEqual({ op: 'createWorkItem', args: [W, { type: 'goal', title: 'Goal', priority: 'low', parentId: 'p1' }] });
        await expect(client().createWorkItem({ repoId: 'ws1', title: ' ' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('updates fields, plan, pin and archive through their ops, then reads the item', async () => {
        answers.updateWorkItem = item();
        answers.updatePlan = {};
        answers.setPinned = item();
        answers.setArchived = item();
        answers.getWorkItem = item({ status: 'done', archivedAt: '2026-12-03T00:00:00Z' });
        const result = await client().updateWorkItem({
            repoId: 'ws1',
            workItem: { id: 'a1', status: WorkItemStatus.DONE, parentId: '', plan: 'New plan', pinned: false, archived: true },
            updateMask: { paths: ['status', 'parent_id', 'plan', 'pinned', 'archived'] },
        });
        expect(result.workItem).toMatchObject({ status: WorkItemStatus.DONE, archived: true });
        expect(calls.map(c => [c.op, ...c.args])).toEqual([
            ['updateWorkItem', W, 'a1', { status: 'done', parentId: null }],
            ['updatePlan', W, 'a1', { content: 'New plan', resolvedBy: 'user' }],
            ['setPinned', W, 'a1', { pinned: false }],
            ['setArchived', W, 'a1', { archived: true }],
            ['getWorkItem', W, 'a1'],
        ]);
        await expect(client().updateWorkItem({ repoId: 'ws1', workItem: { id: 'a1' }, updateMask: { paths: ['repo_id'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('runs with the composer model choice and deletes', async () => {
        answers.execute = { taskId: 't3' };
        answers['getWorkItem a1'] = item({ status: 'executing' });
        answers.deleteWorkItem = undefined;
        const ran = await client().runWorkItem({ repoId: 'ws1', id: 'a1', model: { provider: 'claude', model: 'opus', effort: 'high' } });
        expect(ran.workItem?.status).toBe(WorkItemStatus.RUNNING);
        expect(calls[0]).toEqual({ op: 'execute', args: [W, 'a1', { provider: 'claude', model: 'opus', reasoningEffort: 'high' }] });
        await client().deleteWorkItem({ repoId: 'ws1', id: 'a1' });
        expect(calls.at(-1)).toEqual({ op: 'deleteWorkItem', args: [W, 'a1'] });
        await expect(client().getWorkItem({ repoId: 'ws1', id: 'zz' })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('maps op errors to Connect codes', async () => {
        answers.setPinned = new APIError(400, 'Missing or invalid "pinned" field (boolean)');
        answers.updatePlan = new APIError(409, 'stale');
        answers.deleteWorkItem = new APIError(403, 'nope');
        await expect(client().updateWorkItem({ repoId: 'ws1', workItem: { id: 'a1', pinned: true }, updateMask: { paths: ['pinned'] } }))
            .rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: 'Missing or invalid "pinned" field (boolean)' });
        await expect(client().updateWorkItem({ repoId: 'ws1', workItem: { id: 'a1', plan: 'p' }, updateMask: { paths: ['plan'] } }))
            .rejects.toMatchObject({ code: Code.FailedPrecondition });
        await expect(client().deleteWorkItem({ repoId: 'ws1', id: 'a1' })).rejects.toMatchObject({ code: Code.PermissionDenied });
        answers.deleteWorkItem = new Error('disk full');
        await expect(client().deleteWorkItem({ repoId: 'ws1', id: 'a1' })).rejects.toMatchObject({ code: Code.Internal, rawMessage: 'disk full' });
    });

    it('serves the grouped, tree and sync status views', async () => {
        answers.listWorkItemsGrouped = { groups: { created: { items: [item({ status: 'created' })], total: 3, hasMore: true } } };
        answers.getWorkItemTree = { roots: [{ item: { id: 'a1' }, children: [] }], total: 1 };
        answers.getSyncStatus = { enabled: true, maxItems: 500, providers: [] };
        const grouped = await client().listWorkItems({ originId: 'gh_acme', repoId: 'ws1', view: WorkItemListView.GROUPED, pageSize: 20 });
        expect(grouped.groups.map(g => [g.status, g.total, g.hasMore, g.workItems[0]?.details?.id])).toEqual([['created', 3, true, 'a1']]);
        const tree = await client().listWorkItems({ originId: 'gh_acme', repoId: 'ws1', view: WorkItemListView.TREE, includeDone: true });
        expect(tree.tree).toEqual({ roots: [{ item: { id: 'a1' }, children: [] }], total: 1 });
        const sync = await client().listWorkItems({ originId: 'gh_acme', repoId: 'ws1', view: WorkItemListView.SYNC_STATUS, syncProvider: 'github' });
        expect(sync.syncStatus).toMatchObject({ enabled: true, maxItems: 500 });
        expect(calls).toEqual([
            { op: 'listWorkItemsGrouped', args: [O, { limit: '20' }] },
            { op: 'getWorkItemTree', args: [O, { includeDone: 'true' }] },
            { op: 'getSyncStatus', args: [O, { provider: 'github' }] },
        ]);
    });

    it('reads plan versions, a comparison and the chat binding with the item', async () => {
        answers.getWorkItem = item();
        answers.listPlanVersions = [{ version: 1 }, { version: 2 }];
        answers.getPlanVersion = { version: 1, content: 'old' };
        answers.comparePlanVersions = { diff: [] };
        answers.getChatBinding = { workItemId: 'a1', taskId: 't9' };
        const full = await client().getWorkItem({ originId: 'gh_acme', id: 'a1', includePlanVersions: true, planVersion: 1, includeChatBinding: true });
        expect(full.workItem?.details).toMatchObject({ id: 'a1', workItemNumber: 7, plan: { content: '1. Do', version: 2 } });
        expect(full.planVersions).toEqual([{ version: 1 }, { version: 2 }]);
        expect(full.planVersion).toEqual({ version: 1, content: 'old' });
        expect(full.chatBinding).toEqual({ workItemId: 'a1', taskId: 't9' });
        expect(calls.find(c => c.op === 'getPlanVersion')?.args).toEqual([O0, 'a1', 1]);
        const compared = await client().getWorkItem({ originId: 'gh_acme', id: 'a1', planVersion: 1, comparePlanVersion: 2 });
        expect(compared.planComparison).toEqual({ diff: [] });
        expect(calls.find(c => c.op === 'comparePlanVersions')?.args).toEqual([O0, 'a1', { base: '1', target: '2' }]);
        delete answers.getChatBinding;
        const unbound = await client().getWorkItem({ originId: 'gh_acme', id: 'a1', includeChatBinding: true });
        expect(unbound.chatBinding).toBeUndefined();
    });

    it('creates from a chat or an import and writes details fields', async () => {
        answers.createFromChat = item({ id: 'c1' });
        answers.importFromGitHub = item({ id: 'g1' });
        answers.updateWorkItem = item();
        answers.getWorkItem = item({ autoExecute: true });
        const fromChat = await client().createWorkItem({ repoId: 'ws1', source: CreateWorkItemSource.CHAT, details: { processId: 'p1' } });
        expect(fromChat.workItem?.id).toBe('c1');
        expect(calls.at(-1)).toEqual({ op: 'createFromChat', args: ['ws1', { processId: 'p1' }] });
        const imported = await client().createWorkItem({ originId: 'gh_acme', repoId: 'ws1', source: CreateWorkItemSource.GITHUB_ISSUE, details: { issueNumber: 3 } });
        expect(imported.workItem?.id).toBe('g1');
        expect(calls.at(-1)).toEqual({ op: 'importFromGitHub', args: [O, { issueNumber: 3 }] });
        const updated = await client().updateWorkItem({ originId: 'gh_acme', repoId: 'ws1', workItem: { id: 'a1', details: { autoExecute: true } }, updateMask: { paths: ['details'] } });
        expect(updated.workItem?.details?.autoExecute).toBe(true);
        expect(calls.find(c => c.op === 'updateWorkItem')?.args).toEqual([O, 'a1', { autoExecute: true }]);
    });

    it('runs item actions and answers with the action result', async () => {
        answers.requestChanges = { taskId: 't4' };
        answers.restorePlanVersion = { newVersion: 3 };
        answers.getWorkItem = item();
        answers.bindChat = { workItemId: 'a1', taskId: 't5' };
        answers.draftNewItem = { draft: { title: 'T' } };
        const changes = await client().runWorkItem({ originId: 'gh_acme', repoId: 'ws1', id: 'a1', action: WorkItemAction.REQUEST_CHANGES, input: { comments: 'redo' } });
        expect(changes.result).toEqual({ taskId: 't4' });
        expect(calls[0]).toEqual({ op: 'requestChanges', args: [O, 'a1', { comments: 'redo' }] });
        const restored = await client().runWorkItem({ originId: 'gh_acme', repoId: 'ws1', id: 'a1', action: WorkItemAction.RESTORE_PLAN_VERSION, input: { version: 1, summary: 's' } });
        expect(restored.result).toEqual({ newVersion: 3 });
        expect(calls.find(c => c.op === 'restorePlanVersion')?.args).toEqual([O, 'a1', 1, { summary: 's' }]);
        const bound = await client().runWorkItem({ originId: 'gh_acme', id: 'a1', action: WorkItemAction.BIND_CHAT, input: { taskId: 't5' } });
        expect(bound.result).toEqual({ workItemId: 'a1', taskId: 't5' });
        expect(calls.at(-1)).toEqual({ op: 'bindChat', args: [O0, { taskId: 't5', workItemId: 'a1' }] });
        const draft = await client().runWorkItem({ originId: 'gh_acme', repoId: 'ws1', action: WorkItemAction.AI_DRAFT, input: { prompt: 'x' } });
        expect(draft.result).toEqual({ draft: { title: 'T' } });
        expect(draft.workItem).toBeUndefined();
        expect(calls.at(-1)).toEqual({ op: 'draftNewItem', args: [O, { prompt: 'x' }] });
        answers.updateChange = { id: 'ch1', status: 'closed' };
        const change = await client().runWorkItem({ originId: 'gh_acme', id: 'a1', action: WorkItemAction.UPDATE_CHANGE, input: { changeId: 'ch1', status: 'closed' } });
        expect(change.result).toEqual({ id: 'ch1', status: 'closed' });
        expect(calls.find(c => c.op === 'updateChange')?.args).toEqual([O0, 'a1', 'ch1', { status: 'closed' }]);
        await expect(client().runWorkItem({ repoId: 'ws1', id: 'a1', action: WorkItemAction.CREATE_CHANGE })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().runWorkItem({ repoId: 'ws1', action: WorkItemAction.AI_DRAFT })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().runWorkItem({ repoId: 'ws1', id: 'a1', action: WorkItemAction.RESTORE_PLAN_VERSION })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });
});
