import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import {
    RunState, WorkItemPriority, WorkItemService, WorkItemStatus, WorkItemType, createCocClient, createCocTransport,
} from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerWorkItemService } from '../../src/server/rpc/work-item-service';

/** Canned REST answers keyed by `METHOD path?query`; anything else is a 404. */
type Routes = Record<string, { status?: number; json: unknown }>;

describe('Connect RPC: WorkItemService', () => {
    let routes: Routes;
    let requests: { method: string; url: string; body: unknown }[];
    let restServer: http.Server;
    let rpcServer: http.Server;
    let baseUrl: string;

    beforeEach(async () => {
        routes = {};
        requests = [];
        restServer = http.createServer((req, res) => {
            let body = '';
            req.on('data', c => { body += c; });
            req.on('end', () => {
                requests.push({ method: req.method ?? '', url: req.url ?? '', body: body ? JSON.parse(body) : undefined });
                const hit = routes[`${req.method} ${req.url}`];
                const text = typeof hit?.json === 'string';
                res.writeHead(hit?.status ?? (hit ? 200 : 404), { 'content-type': text ? 'text/plain' : 'application/json' });
                res.end(text ? hit!.json as string : JSON.stringify(hit ? hit.json : { error: 'Workspace not found' }));
            });
        });
        await new Promise<void>(resolve => restServer.listen(0, '127.0.0.1', resolve));
        const restUrl = `http://127.0.0.1:${(restServer.address() as AddressInfo).port}`;
        const handleRpc = createRpcHandler(router => registerWorkItemService(router, { getLocalBaseUrl: () => restUrl }));
        rpcServer = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => rpcServer.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(rpcServer.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        for (const server of [rpcServer, restServer]) {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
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
        routes[`GET ${W}?offset=0&limit=2&status=readyToExecute%2CaiDone&type=bug&q=fix`] = { json: { items: [item(), item({ id: 'a2', type: 'work-item' })], total: 5, hasMore: true } };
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
        expect(requests.at(-1)?.body).toEqual({ title: 'Goal', description: '', type: 'goal', priority: 'low', parentId: 'p1' });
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
});
