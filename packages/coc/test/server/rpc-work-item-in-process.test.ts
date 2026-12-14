import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import {
    WorkItemAction, WorkItemListView, WorkItemService, WorkItemStatus, createCocClient, createCocTransport,
} from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';
import { createExecutionServer } from '../../src/server/index';
import { createInProcessRoutes, dispatchInProcess } from '../../src/server/rpc/in-process-routes';
import { parseBody, sendJSON } from '../../src/server/core/api-handler';
import { badRequest, handleAPIError } from '../../src/server/errors';
import type { Route } from '../../src/server/types';

describe('in-process routes', () => {
    const routes: Route[] = [
        { method: 'POST', pattern: /^\/api\/echo\/([^/]+)$/, handler: async (req, res, match) => {
            const body = await parseBody(req);
            sendJSON(res, 201, { id: match![1], body, url: req.url, big: 'x'.repeat(2048) });
        } },
        { method: 'DELETE', pattern: '/api/gone', handler: (_req, res) => { res.writeHead(204); res.end(); } },
        { method: 'GET', pattern: '/api/bad', handler: (_req, res) => handleAPIError(res, badRequest('nope')) },
        { method: 'GET', pattern: '/api/throws', handler: async () => { throw new Error('boom'); } },
    ];

    it('runs a handler with the body, query and capture groups', async () => {
        const answer = await dispatchInProcess(routes, 'POST', '/api/echo/a1?x=1', { hello: 'world' });
        expect(answer.status).toBe(201);
        expect(answer.body).toMatchObject({ id: 'a1', body: { hello: 'world' }, url: '/api/echo/a1?x=1' });
    });

    it('answers 204, 404 for no route and 500 for a throwing handler', async () => {
        expect(await dispatchInProcess(routes, 'DELETE', '/api/gone')).toEqual({ status: 204, body: {} });
        expect((await dispatchInProcess(routes, 'GET', '/api/missing')).status).toBe(404);
        expect((await dispatchInProcess(routes, 'GET', '/api/echo/a1')).status).toBe(404);
        expect(await dispatchInProcess(routes, 'GET', '/api/throws')).toEqual({ status: 500, body: { error: 'boom' } });
    });

    it('turns error statuses into Connect codes', async () => {
        const ops = createInProcessRoutes(routes);
        await expect(ops.json('GET', '/api/bad')).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: 'nope' });
        await expect(ops.json('GET', '/api/missing')).rejects.toMatchObject({ code: Code.NotFound });
    });
});

describe('WorkItemService on a real server', () => {
    const REPO = 'ws-items';
    let dataDir: string;
    let repoDir: string;
    let server: ExecutionServer;
    let store: SqliteProcessStore;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-rpc-work-items-'));
        repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-rpc-work-items-repo-'));
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        await store.registerWorkspace({ id: REPO, name: 'Items', rootPath: repoDir });
        server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });
    });

    afterEach(async () => {
        await server.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
        fs.rmSync(repoDir, { recursive: true, force: true });
    });

    const client = () => createCocClient(WorkItemService, createCocTransport({ baseUrl: server.url }));

    it('creates, lists, updates and deletes items without any work item REST route', async () => {
        const made = (await client().createWorkItem({ repoId: REPO, title: 'First', details: { autoExecute: false } })).workItem!;
        expect(made).toMatchObject({ title: 'First', status: WorkItemStatus.CREATED });
        expect(made.details).toMatchObject({ id: made.id, title: 'First' });

        const listed = await client().listWorkItems({ repoId: REPO });
        expect(listed.workItems.map(w => w.id)).toEqual([made.id]);
        const grouped = await client().listWorkItems({ repoId: REPO, view: WorkItemListView.GROUPED });
        expect(grouped.groups.find(g => g.status === 'created')?.workItems.map(w => w.id)).toEqual([made.id]);

        const pinned = await client().updateWorkItem({ repoId: REPO, workItem: { id: made.id, pinned: true, details: { description: 'More' } }, updateMask: { paths: ['pinned', 'details'] } });
        expect(pinned.workItem).toMatchObject({ pinned: true, description: 'More' });

        const bound = await client().runWorkItem({ repoId: REPO, id: made.id, action: WorkItemAction.BIND_CHAT, input: { taskId: 'task-1' } });
        expect(bound.result).toMatchObject({ workItemId: made.id, taskId: 'task-1' });
        expect((await client().getWorkItem({ repoId: REPO, id: made.id, includeChatBinding: true })).chatBinding).toMatchObject({ taskId: 'task-1' });

        for (const rest of [`/api/workspaces/${REPO}/work-items`, `/api/workspaces/${REPO}/work-item-chat-bindings/${made.id}`]) {
            const res = await fetch(`${server.url}${rest}`);
            expect(res.status, rest).toBe(404);
        }

        await client().deleteWorkItem({ repoId: REPO, id: made.id });
        await expect(client().getWorkItem({ repoId: REPO, id: made.id })).rejects.toMatchObject({ code: Code.NotFound });
    });
});
