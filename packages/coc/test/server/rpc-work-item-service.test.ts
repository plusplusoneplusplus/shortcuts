import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { connectCodeForStatus } from '../../src/server/rpc/in-process-routes';
import {
    CreateWorkItemSource, RunState, WorkItemAction, WorkItemListView, WorkItemPriority, WorkItemService, WorkItemStatus, WorkItemType, createCocClient, createCocTransport,
} from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerWorkItemService } from '../../src/server/rpc/work-item-service';

/** Canned REST answers keyed by `METHOD path?query`; anything else is a 404. */
type Routes = Record<string, { status?: number; json: unknown }>;

describe('Connect RPC: WorkItemService', () => {
    let routes: Routes;
    let requests: { method: string; url: string; body: unknown }[];
    let rpcServer: http.Server;
    let baseUrl: string;

    beforeEach(async () => {
        routes = {};
        requests = [];
        // The work item handlers run in process; fake them by `METHOD path?query`.
        const ops = {
            async json<T>(method: string, url: string, body?: unknown): Promise<T> {
                requests.push({ method, url, body });
                const hit = routes[`${method} ${url}`];
                const status = hit?.status ?? (hit ? 200 : 404);
                if (status >= 400) {
                    throw new ConnectError(typeof hit?.json === 'string' ? hit.json : (hit?.json as { error?: string } | undefined)?.error ?? 'Workspace not found', connectCodeForStatus(status));
                }
                return hit!.json as T;
            },
        };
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

    const W = '/api/workspaces/ws1/work-items';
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
        routes[`GET ${W}?type=bug&q=fix&limit=2&offset=0&status=readyToExecute%2CaiDone`] = { json: { items: [item(), item({ id: 'a2', type: 'work-item' })], total: 5, hasMore: true } };
        const page = await client().listWorkItems({ repoId: 'ws1', pageSize: 2, statuses: [WorkItemStatus.READY, WorkItemStatus.AI_DONE], type: WorkItemType.BUG, query: ' fix ' });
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

    it('creates with the route names for type and priority', async () => {
        routes[`POST ${W}`] = { status: 201, json: item({ id: 'n1', type: 'goal', status: 'created' }) };
        const made = await client().createWorkItem({ repoId: 'ws1', title: 'Goal', type: WorkItemType.GOAL, priority: WorkItemPriority.LOW, parentId: 'p1' });
        expect(made.workItem).toMatchObject({ id: 'n1', type: WorkItemType.GOAL });
        expect(requests.at(-1)?.body).toEqual({ title: 'Goal', type: 'goal', priority: 'low', parentId: 'p1' });
        await expect(client().createWorkItem({ repoId: 'ws1', title: ' ' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('updates fields, plan, pin and archive through their routes, then reads the item', async () => {
        routes[`PATCH ${W}/a1`] = { json: item() };
        routes[`PUT ${W}/a1/plan`] = { json: {} };
        routes[`PATCH ${W}/a1/pin`] = { json: item() };
        routes[`PATCH ${W}/a1/archive`] = { json: item() };
        routes[`GET ${W}/a1`] = { json: item({ status: 'done', archivedAt: '2026-12-03T00:00:00Z' }) };
        const result = await client().updateWorkItem({
            repoId: 'ws1',
            workItem: { id: 'a1', status: WorkItemStatus.DONE, parentId: '', plan: 'New plan', pinned: false, archived: true },
            updateMask: { paths: ['status', 'parent_id', 'plan', 'pinned', 'archived'] },
        });
        expect(result.workItem).toMatchObject({ status: WorkItemStatus.DONE, archived: true });
        expect(requests.map(r => [r.method, r.url, r.body])).toEqual([
            ['PATCH', `${W}/a1`, { status: 'done', parentId: null }],
            ['PUT', `${W}/a1/plan`, { content: 'New plan', resolvedBy: 'user' }],
            ['PATCH', `${W}/a1/pin`, { pinned: false }],
            ['PATCH', `${W}/a1/archive`, { archived: true }],
            ['GET', `${W}/a1`, undefined],
        ]);
        await expect(client().updateWorkItem({ repoId: 'ws1', workItem: { id: 'a1' }, updateMask: { paths: ['repo_id'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('runs with the composer model choice and deletes', async () => {
        routes[`POST ${W}/a1/execute`] = { json: { taskId: 't3' } };
        routes[`GET ${W}/a1`] = { json: item({ status: 'executing' }) };
        routes[`DELETE ${W}/a1`] = { status: 204, json: '' };
        const ran = await client().runWorkItem({ repoId: 'ws1', id: 'a1', model: { provider: 'claude', model: 'opus', effort: 'high' } });
        expect(ran.workItem?.status).toBe(WorkItemStatus.RUNNING);
        expect(requests[0]?.body).toEqual({ provider: 'claude', model: 'opus', reasoningEffort: 'high' });
        await client().deleteWorkItem({ repoId: 'ws1', id: 'a1' });
        await expect(client().getWorkItem({ repoId: 'ws1', id: 'zz' })).rejects.toMatchObject({ code: Code.NotFound });
    });
    const O = '/api/origins/gh_acme/work-items';

    it('serves the grouped, tree and sync status views', async () => {
        routes[`GET ${O}/grouped?limit=20&workspaceId=ws1`] = { json: { groups: { created: { items: [item({ status: 'created' })], total: 3, hasMore: true } } } };
        routes[`GET ${O}/tree?includeDone=true&workspaceId=ws1`] = { json: { roots: [{ item: { id: 'a1' }, children: [] }], total: 1 } };
        routes[`GET ${O}/sync/status?provider=github&workspaceId=ws1`] = { json: { enabled: true, maxItems: 500, providers: [] } };
        const grouped = await client().listWorkItems({ originId: 'gh_acme', repoId: 'ws1', view: WorkItemListView.GROUPED, pageSize: 20 });
        expect(grouped.groups.map(g => [g.status, g.total, g.hasMore, g.workItems[0]?.details?.id])).toEqual([['created', 3, true, 'a1']]);
        const tree = await client().listWorkItems({ originId: 'gh_acme', repoId: 'ws1', view: WorkItemListView.TREE, includeDone: true });
        expect(tree.tree).toEqual({ roots: [{ item: { id: 'a1' }, children: [] }], total: 1 });
        const sync = await client().listWorkItems({ originId: 'gh_acme', repoId: 'ws1', view: WorkItemListView.SYNC_STATUS, syncProvider: 'github' });
        expect(sync.syncStatus).toMatchObject({ enabled: true, maxItems: 500 });
    });

    it('reads plan versions, a comparison and the chat binding with the item', async () => {
        routes[`GET ${O}/a1`] = { json: item() };
        routes[`GET ${O}/a1/plan/versions`] = { json: [{ version: 1 }, { version: 2 }] };
        routes[`GET ${O}/a1/plan/versions/1`] = { json: { version: 1, content: 'old' } };
        routes[`GET ${O}/a1/plan/versions/compare?base=1&target=2`] = { json: { diff: [] } };
        routes[`GET /api/origins/gh_acme/work-item-chat-bindings/a1`] = { json: { workItemId: 'a1', taskId: 't9' } };
        const full = await client().getWorkItem({ originId: 'gh_acme', id: 'a1', includePlanVersions: true, planVersion: 1, includeChatBinding: true });
        expect(full.workItem?.details).toMatchObject({ id: 'a1', workItemNumber: 7, plan: { content: '1. Do', version: 2 } });
        expect(full.planVersions).toEqual([{ version: 1 }, { version: 2 }]);
        expect(full.planVersion).toEqual({ version: 1, content: 'old' });
        expect(full.chatBinding).toEqual({ workItemId: 'a1', taskId: 't9' });
        const compared = await client().getWorkItem({ originId: 'gh_acme', id: 'a1', planVersion: 1, comparePlanVersion: 2 });
        expect(compared.planComparison).toEqual({ diff: [] });
        delete routes[`GET /api/origins/gh_acme/work-item-chat-bindings/a1`];
        const unbound = await client().getWorkItem({ originId: 'gh_acme', id: 'a1', includeChatBinding: true });
        expect(unbound.chatBinding).toBeUndefined();
    });

    it('creates from a chat or an import and writes details fields', async () => {
        routes[`POST ${W}/from-chat`] = { json: item({ id: 'c1' }) };
        routes[`POST ${O}/import-from-github?workspaceId=ws1`] = { json: item({ id: 'g1' }) };
        routes[`PATCH ${O}/a1?workspaceId=ws1`] = { json: item() };
        routes[`GET ${O}/a1?workspaceId=ws1`] = { json: item({ autoExecute: true }) };
        const fromChat = await client().createWorkItem({ repoId: 'ws1', source: CreateWorkItemSource.CHAT, details: { processId: 'p1' } });
        expect(fromChat.workItem?.id).toBe('c1');
        expect(requests.at(-1)?.body).toEqual({ processId: 'p1' });
        const imported = await client().createWorkItem({ originId: 'gh_acme', repoId: 'ws1', source: CreateWorkItemSource.GITHUB_ISSUE, details: { issueNumber: 3 } });
        expect(imported.workItem?.id).toBe('g1');
        expect(requests.at(-1)?.body).toEqual({ issueNumber: 3, workspaceId: 'ws1' });
        const updated = await client().updateWorkItem({ originId: 'gh_acme', repoId: 'ws1', workItem: { id: 'a1', details: { autoExecute: true } }, updateMask: { paths: ['details'] } });
        expect(updated.workItem?.details?.autoExecute).toBe(true);
        expect(requests.find(r => r.method === 'PATCH')?.body).toEqual({ autoExecute: true, workspaceId: 'ws1' });
    });

    it('runs item actions and answers with the action result', async () => {
        routes[`POST ${O}/a1/request-changes?workspaceId=ws1`] = { json: { taskId: 't4' } };
        routes[`POST ${O}/a1/plan/versions/1/restore?workspaceId=ws1`] = { json: { newVersion: 3 } };
        routes[`GET ${O}/a1?workspaceId=ws1`] = { json: item() };
        routes[`POST /api/origins/gh_acme/work-item-chat-bindings`] = { json: { workItemId: 'a1', taskId: 't5' } };
        routes[`POST ${O}/ai-draft?workspaceId=ws1`] = { json: { draft: { title: 'T' } } };
        const changes = await client().runWorkItem({ originId: 'gh_acme', repoId: 'ws1', id: 'a1', action: WorkItemAction.REQUEST_CHANGES, input: { comments: 'redo' } });
        expect(changes.result).toEqual({ taskId: 't4' });
        expect(requests[0]?.body).toEqual({ comments: 'redo', workspaceId: 'ws1' });
        const restored = await client().runWorkItem({ originId: 'gh_acme', repoId: 'ws1', id: 'a1', action: WorkItemAction.RESTORE_PLAN_VERSION, input: { version: 1, summary: 's' } });
        expect(restored.result).toEqual({ newVersion: 3 });
        const bound = await client().runWorkItem({ originId: 'gh_acme', id: 'a1', action: WorkItemAction.BIND_CHAT, input: { taskId: 't5' } });
        expect(bound.result).toEqual({ workItemId: 'a1', taskId: 't5' });
        expect(requests.at(-1)?.body).toEqual({ taskId: 't5', workItemId: 'a1' });
        const draft = await client().runWorkItem({ originId: 'gh_acme', repoId: 'ws1', action: WorkItemAction.AI_DRAFT, input: { prompt: 'x' } });
        expect(draft.result).toEqual({ draft: { title: 'T' } });
        expect(draft.workItem).toBeUndefined();
        routes[`PATCH ${O}/a1/changes/ch1`] = { json: { id: 'ch1', status: 'closed' } };
        routes[`GET ${O}/a1`] = { json: item() };
        const change = await client().runWorkItem({ originId: 'gh_acme', id: 'a1', action: WorkItemAction.UPDATE_CHANGE, input: { changeId: 'ch1', status: 'closed' } });
        expect(change.result).toEqual({ id: 'ch1', status: 'closed' });
        expect(requests.find(r => r.url === `${O}/a1/changes/ch1`)?.body).toEqual({ status: 'closed' });
        await expect(client().runWorkItem({ repoId: 'ws1', id: 'a1', action: WorkItemAction.CREATE_CHANGE })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().runWorkItem({ repoId: 'ws1', action: WorkItemAction.AI_DRAFT })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().runWorkItem({ repoId: 'ws1', id: 'a1', action: WorkItemAction.RESTORE_PLAN_VERSION })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });
});
