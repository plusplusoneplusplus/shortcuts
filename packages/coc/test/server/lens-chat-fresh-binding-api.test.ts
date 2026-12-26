import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import * as http from 'http';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { createRouter } from '../../src/server/shared/router';
import type { Route } from '../../src/server/types';
import { createMockProcessStore } from './helpers/mock-process-store';
import { registerGitRestRoutes } from './helpers/git-rest-routes';
import { gitServer } from './helpers/git-server';

async function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string; json: () => any }> {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const req = http.request(
            {
                hostname: parsed.hostname,
                port: parsed.port,
                path: parsed.pathname + parsed.search,
                method: options.method || 'GET',
                headers: { 'Content-Type': 'application/json', ...options.headers },
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk) => chunks.push(chunk));
                res.on('end', () => {
                    const bodyStr = Buffer.concat(chunks).toString('utf-8');
                    resolve({
                        status: res.statusCode || 0,
                        body: bodyStr,
                        json: () => JSON.parse(bodyStr),
                    });
                });
            },
        );
        req.on('error', reject);
        if (options.body) { req.write(options.body); }
        req.end();
    });
}

// Pull request chat bindings moved to PullRequestService.UpdatePullRequestChat
// (archive_bound_chat): see rpc-pull-request-state.test.ts.
describe('Lens chat fresh binding API endpoints', () => {
    let server: http.Server;
    let port: number;
    let chats: ProcessStore;

    const WORKSPACE_A = 'ws-lens-a';
    const WORKSPACE_B = 'ws-lens-b';

    beforeAll(async () => {
        const store = createMockProcessStore();
        vi.mocked(store.getWorkspaces).mockResolvedValue([
            { id: WORKSPACE_A, name: 'Lens Repo A', rootPath: '/test/repo-a' },
            { id: WORKSPACE_B, name: 'Lens Repo B', rootPath: '/test/repo-b' },
        ]);

        const routes: Route[] = [];
        // Commit chat bindings are served only by GitService; the helper answers the old URLs over it.
        registerGitRestRoutes(routes, { store, madeUpCommits: true });
        chats = (await gitServer({ store })).store;
        const handleRequest = createRouter({ routes, spaHtml: '<html></html>' });
        server = http.createServer(handleRequest);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string') {
            throw new Error('Expected test server to listen on a TCP port');
        }
        port = address.port;
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    beforeEach(async () => {
        chats.getDatabase().prepare('DELETE FROM commit_chat_bindings').run();
        await chats.clearProcesses();
    });

    const base = () => `http://127.0.0.1:${port}`;
    const workspaceApi = (workspaceId: string, path: string) => `${base()}/api/workspaces/${workspaceId}/${path}`;
    const localOriginId = (workspaceId: string) => `local_${workspaceId}`;
    const bindingApi = (workspaceId: string, lens: { originScoped: boolean }, path: string) => {
        if (!lens.originScoped) return workspaceApi(workspaceId, path);
        return `${base()}/api/origins/${localOriginId(workspaceId)}/${path}?workspaceId=${encodeURIComponent(workspaceId)}`;
    };

    async function seedProcess(workspaceId: string, taskId: string): Promise<void> {
        await chats.addProcess({
            id: taskId,
            type: 'chat',
            status: 'completed',
            startTime: new Date(),
            promptPreview: 'previous lens chat',
            fullPrompt: 'previous lens chat full prompt',
            metadata: { workspaceId },
            conversationTurns: [
                { role: 'user', content: 'old user turn', timestamp: new Date(), turnIndex: 0, timeline: [] },
                { role: 'assistant', content: 'old assistant turn', timestamp: new Date(), turnIndex: 1, timeline: [] },
            ],
        });
    }

    it.each([
        {
            name: 'Commit',
            originScoped: false,
            createPath: 'commit-chat-bindings',
            targetPath: 'commit-chat-bindings/abcd1234',
            createBody: { commitHash: 'abcd1234', taskId: 'task-commit-old' },
            archivedResponse: { commitHash: 'abcd1234', archivedTaskId: 'task-commit-old' },
            taskId: 'task-commit-old',
        },
    ])('archives and clears the current $name binding without creating a copied conversation', async (lens) => {
        await seedProcess(WORKSPACE_A, lens.taskId);
        await request(bindingApi(WORKSPACE_A, lens, lens.createPath), {
            method: 'POST',
            body: JSON.stringify(lens.createBody),
        });

        const res = await request(bindingApi(WORKSPACE_A, lens, `${lens.targetPath}/fresh`), { method: 'POST', body: '{}' });

        expect(res.status).toBe(200);
        expect(res.json()).toEqual(lens.archivedResponse);
        const kept = await chats.getProcess(lens.taskId);
        expect(kept?.archived).toBe(true);
        expect(kept?.conversationTurns).toHaveLength(2);
        expect((await chats.getAllProcesses()).map(chat => chat.id)).toEqual([lens.taskId]);

        const bindingRes = await request(bindingApi(WORKSPACE_A, lens, lens.targetPath));
        expect(bindingRes.status).toBe(404);
    });

    it.each([
        {
            name: 'Commit',
            originScoped: false,
            createPath: 'commit-chat-bindings',
            targetPath: 'commit-chat-bindings/deadbeef',
            bodyA: { commitHash: 'deadbeef', taskId: 'task-a' },
            bodyB: { commitHash: 'deadbeef', taskId: 'task-b' },
        },
    ])('keeps same-target $name bindings isolated by workspace or origin', async (lens) => {
        await seedProcess(WORKSPACE_A, 'task-a');
        await seedProcess(WORKSPACE_B, 'task-b');
        await request(bindingApi(WORKSPACE_A, lens, lens.createPath), {
            method: 'POST',
            body: JSON.stringify(lens.bodyA),
        });
        await request(bindingApi(WORKSPACE_B, lens, lens.createPath), {
            method: 'POST',
            body: JSON.stringify(lens.bodyB),
        });

        const res = await request(bindingApi(WORKSPACE_A, lens, `${lens.targetPath}/fresh`), { method: 'POST', body: '{}' });

        expect(res.status).toBe(200);
        expect((await chats.getProcess('task-a'))?.archived).toBe(true);
        expect((await chats.getProcess('task-b'))?.archived).toBeFalsy();

        const bindingA = await request(bindingApi(WORKSPACE_A, lens, lens.targetPath));
        const bindingB = await request(bindingApi(WORKSPACE_B, lens, lens.targetPath));
        expect(bindingA.status).toBe(404);
        expect(bindingB.status).toBe(200);
        expect(bindingB.json().taskId).toBe('task-b');
    });

    it.each([
        {
            name: 'Commit',
            originScoped: false,
            createPath: 'commit-chat-bindings',
            targetPath: 'commit-chat-bindings/badf00d',
            staleBody: { commitHash: 'badf00d', taskId: 'missing-commit-task' },
            freshResponse: { commitHash: 'badf00d', archivedTaskId: null },
            replacementTaskId: 'replacement-commit-task',
            replacementBody: { commitHash: 'badf00d', taskId: 'replacement-commit-task' },
        },
    ])('clears a stale $name binding whose process is already missing', async (lens) => {
        await request(bindingApi(WORKSPACE_A, lens, lens.createPath), {
            method: 'POST',
            body: JSON.stringify(lens.staleBody),
        });

        const res = await request(bindingApi(WORKSPACE_A, lens, `${lens.targetPath}/fresh`), { method: 'POST', body: '{}' });

        expect(res.status).toBe(200);
        expect(res.json()).toEqual(lens.freshResponse);

        const clearedBinding = await request(bindingApi(WORKSPACE_A, lens, lens.targetPath));
        expect(clearedBinding.status).toBe(404);

        await seedProcess(WORKSPACE_A, lens.replacementTaskId);
        const replacement = await request(bindingApi(WORKSPACE_A, lens, lens.createPath), {
            method: 'POST',
            body: JSON.stringify(lens.replacementBody),
        });
        expect(replacement.status).toBe(201);

        const reboundBinding = await request(bindingApi(WORKSPACE_A, lens, lens.targetPath));
        expect(reboundBinding.status).toBe(200);
        expect(reboundBinding.json().taskId).toBe(lens.replacementTaskId);
    });
});
