/**
 * Comprehensive tests for the task comments REST API:
 * - TaskCommentsManager unit tests (CRUD, hashing, storage)
 * - REST API integration tests (GET, POST, PATCH, DELETE)
 * - Error handling and validation
 *
 * Uses port 0 (OS-assigned) for test isolation.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'crypto';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createExecutionServer } from '../../src/server/index';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';
import { createTaskCommentKind, TaskCommentsManager } from '../../src/server/tasks/comments/task-comments-handler';
import { createCommentOps, type CommentOps } from '../../src/server/comments/comment-ops';
import type { TaskComment } from '../../src/server/tasks/comments/task-comments-handler';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { sharedTestDatabase } from '../helpers/test-database';
import * as api from '../helpers/comment-urls';
import { commentRequest, isCommentUrl } from '../helpers/comment-rpc-request';

// ============================================================================
// HTTP Helpers
// ============================================================================

function httpRequest(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const req = http.request(
            {
                hostname: parsed.hostname,
                port: parsed.port,
                path: parsed.pathname + parsed.search,
                method: options.method || 'GET',
                headers: options.headers,
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () => {
                    resolve({
                        status: res.statusCode || 0,
                        headers: res.headers,
                        body: Buffer.concat(chunks).toString('utf-8'),
                    });
                });
            }
        );
        req.on('error', reject);
        if (options.body) {
            req.write(options.body);
        }
        req.end();
    });
}

/** Comment URLs run over CommentService (the REST comment routes are gone). */
function request(url: string, options: { method?: string; body?: string; headers?: Record<string, string> } = {}): Promise<any> {
    return isCommentUrl(url) ? commentRequest(url, options) : httpRequest(url, options);
}

function getJSON(url: string) {
    return request(url);
}

function postJSON(url: string, data: unknown) {
    return request(url, {
        method: 'POST',
        body: JSON.stringify(data),
        headers: { 'Content-Type': 'application/json' },
    });
}

function patchJSON(url: string, data: unknown) {
    return request(url, {
        method: 'PATCH',
        body: JSON.stringify(data),
        headers: { 'Content-Type': 'application/json' },
    });
}

function deleteRequest(url: string) {
    return request(url, { method: 'DELETE' });
}

// ============================================================================
// Test Fixtures
// ============================================================================

function makeCommentData(overrides: Partial<TaskComment> = {}): Omit<TaskComment, 'id' | 'createdAt' | 'updatedAt'> {
    return {
        filePath: 'feature/task1.md',
        selection: { startLine: 1, startColumn: 0, endLine: 1, endColumn: 10 },
        selectedText: '# Task One',
        comment: 'This needs clarification',
        status: 'open',
        ...overrides,
    };
}

// ============================================================================
// Unit Tests — TaskCommentsManager
// ============================================================================

describe('TaskCommentsManager', () => {
    let tmpDir: string;
    let manager: TaskCommentsManager;
    let ops: CommentOps;
    const query = new URLSearchParams();

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-comments-unit-'));
        const db = sharedTestDatabase(tmpDir);
        manager = new TaskCommentsManager(db);
        ops = createCommentOps([createTaskCommentKind(tmpDir, {} as any, { getDatabase: () => db } as any)]);
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // -- Storage and Persistence --

    describe('Storage and Persistence', () => {
        it('persists comments across manager instances', async () => {
            await manager.addComment('ws1', 'task.md', makeCommentData());
            // Verify by creating a new manager pointing to the same dir
            const manager2 = new TaskCommentsManager(sharedTestDatabase(tmpDir));
            const comments = await manager2.getComments('ws1', 'task.md');
            expect(comments).toHaveLength(1);
        });

        it('isolates workspaces from each other', async () => {
            await manager.addComment('ws1', 'task.md', makeCommentData({ comment: 'WS1' }));
            await manager.addComment('ws2', 'task.md', makeCommentData({ comment: 'WS2' }));
            const ws1Comments = await manager.getComments('ws1', 'task.md');
            const ws2Comments = await manager.getComments('ws2', 'task.md');
            expect(ws1Comments).toHaveLength(1);
            expect(ws1Comments[0].comment).toBe('WS1');
            expect(ws2Comments).toHaveLength(1);
            expect(ws2Comments[0].comment).toBe('WS2');
        });
    });

    // -- Error Handling --

    describe('Error Handling', () => {
        const store = (json: string) => sharedTestDatabase(tmpDir)
            .prepare("INSERT INTO documents (collection, workspace_id, id, json, updated_at) VALUES ('tasks-comments', 'ws1', ?, ?, 1)")
            .run(createHash('sha256').update('task.md').digest('hex'), json);

        it('names a record that is not JSON', async () => {
            store('{{invalid json');
            await expect(manager.getComments('ws1', 'task.md')).rejects.toThrow(/is not valid JSON/);
        });
    });

    // -- getCommentCounts --

    describe('getCommentCounts', () => {
        it('isolates counts per workspace', async () => {
            await manager.addComment('ws1', 'task.md', makeCommentData({ filePath: 'task.md', comment: 'WS1' }));
            await manager.addComment('ws2', 'task.md', makeCommentData({ filePath: 'task.md', comment: 'WS2' }));
            await manager.addComment('ws2', 'task.md', makeCommentData({ filePath: 'task.md', comment: 'WS2b' }));
            const counts1 = await manager.getCommentCounts('ws1');
            const counts2 = await manager.getCommentCounts('ws2');
            expect(counts1['task.md']).toBe(1);
            expect(counts2['task.md']).toBe(2);
        });
    });

    // -- Fallback Hash Lookup (Legacy Path Compatibility) --

    describe('Fallback Hash Lookup', () => {
        it('reads comments stored under legacy .vscode/tasks/ hash', async () => {
            // Write a comment file under the legacy hash key
            const legacyPath = '.vscode/tasks/feature/plan.md';
            await manager.addComment('ws1', legacyPath, makeCommentData({ comment: 'Legacy comment' }));

            // Read using the new task-root-relative path
            const comments = await manager.getComments('ws1', 'feature/plan.md');
            expect(comments).toHaveLength(1);
            expect(comments[0].comment).toBe('Legacy comment');
        });

        it('prefers new hash over legacy hash when both exist', async () => {
            await manager.addComment('ws1', '.vscode/tasks/feature/plan.md', makeCommentData({ comment: 'Legacy comment' }));
            await manager.writeComments('ws1', 'feature/plan.md', [
                { ...makeCommentData({ comment: 'New comment' }), id: 'new-id', createdAt: 't', updatedAt: 't' },
            ]);

            // Read should get the new hash file (primary takes priority)
            const comments = await manager.getComments('ws1', 'feature/plan.md');
            expect(comments).toHaveLength(1);
            expect(comments[0].comment).toBe('New comment');
            expect(comments[0].id).toBe('new-id');
        });

        it('migrates data from legacy to new hash on write', async () => {
            // Write under legacy hash
            const legacyPath = '.vscode/tasks/feature/plan.md';
            await manager.addComment('ws1', legacyPath, makeCommentData({ comment: 'To migrate' }));

            // Read via new path (finds legacy), then update
            const comments = await manager.getComments('ws1', 'feature/plan.md');
            expect(comments).toHaveLength(1);
            await manager.updateComment('ws1', 'feature/plan.md', comments[0].id, { comment: 'Migrated' });

            // Reading should now return the comment stored under the new key
            const migrated = await manager.getComments('ws1', 'feature/plan.md');
            expect(migrated).toHaveLength(1);
            expect(migrated[0].comment).toBe('Migrated');
        });

        it('getComment works with legacy fallback', async () => {
            const legacyPath = '.vscode/tasks/feature/task.md';
            const created = await manager.addComment('ws1', legacyPath, makeCommentData({ comment: 'Findme' }));

            const found = (await ops.get('ws1', 'file', 'feature/task.md', query, created.id)) as any;
            expect(found).not.toBeNull();
            expect(found!.comment).toBe('Findme');
        });

        it('deleteComment works with legacy fallback and migrates', async () => {
            const legacyPath = '.vscode/tasks/feature/task.md';
            const c1 = await manager.addComment('ws1', legacyPath, makeCommentData({ comment: 'Keep' }));
            await manager.addComment('ws1', legacyPath, makeCommentData({ comment: 'Remove' }));

            const comments = await manager.getComments('ws1', 'feature/task.md');
            const toDelete = comments.find(c => c.comment === 'Remove')!;
            await ops.delete('ws1', 'file', 'feature/task.md', query, toDelete.id);

            // Remaining comment should be accessible via new path
            const remaining = await manager.getComments('ws1', 'feature/task.md');
            expect(remaining).toHaveLength(1);
            expect(remaining[0].comment).toBe('Keep');
        });
    });
});

describe('Task Comments REST API', () => {
    let server: ExecutionServer;
    let baseUrl: string;
    let tmpDir: string;

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-comments-api-'));
        server = await createExecutionServer({ port: 0, dataDir: tmpDir });
        baseUrl = server.url;
    });

    afterEach(async () => {
        await server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const WS_ID = 'test-workspace';
    const TASK_PATH = 'feature/task1.md';

    function commentsUrl(taskPath = TASK_PATH) {
        return api.commentsUrl(baseUrl, WS_ID, 'file', taskPath);
    }

    function commentUrl(commentId: string, taskPath = TASK_PATH, suffix = '') {
        return api.commentUrl(baseUrl, WS_ID, 'file', taskPath, commentId, suffix);
    }

    // -- GET /api/workspaces/:ws/comments?kind=file&key= --

    describe('GET comments (kind=file)', () => {
        it('returns all comments for a task', async () => {
            await postJSON(commentsUrl(), makeCommentData({ comment: 'First' }));
            await postJSON(commentsUrl(), makeCommentData({ comment: 'Second' }));
            const res = await getJSON(commentsUrl());
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.comments).toHaveLength(2);
        });

        it('handles nested task paths', async () => {
            const nestedPath = 'deep/nested/folder/task.md';
            await postJSON(commentsUrl(nestedPath), makeCommentData());
            const res = await getJSON(commentsUrl(nestedPath));
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.comments).toHaveLength(1);
        });
    });

    // -- POST /api/workspaces/:ws/comments?kind=file&key= --

    describe('POST comments (kind=file)', () => {
        it('creates a new comment and returns 201', async () => {
            const res = await postJSON(commentsUrl(), makeCommentData());
            expect(res.status).toBe(201);
            const body = JSON.parse(res.body);
            expect(body.comment).toBeDefined();
            expect(body.comment.id).toBeTruthy();
            expect(body.comment.comment).toBe('This needs clarification');
        });

        it('returns 400 for missing required fields', async () => {
            const res = await postJSON(commentsUrl(), { comment: 'Only comment' });
            expect(res.status).toBe(400);
            const body = JSON.parse(res.body);
            expect(body.error).toContain('Missing required field');
        });

        it('persists defaulted status to disk', async () => {
            const { status: _, ...dataWithoutStatus } = makeCommentData();
            const createRes = await postJSON(commentsUrl(), dataWithoutStatus);
            const { comment } = JSON.parse(createRes.body);

            const getRes = await getJSON(commentUrl(comment.id));
            const fetched = JSON.parse(getRes.body);
            expect(fetched.comment.status).toBe('open');
        });
    });

    // -- GET /api/workspaces/:ws/comments/:id --

    describe('GET one comment (kind=file)', () => {
        it('returns single comment', async () => {
            const createRes = await postJSON(commentsUrl(), makeCommentData());
            const { comment } = JSON.parse(createRes.body);
            const res = await getJSON(commentUrl(comment.id));
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.comment.id).toBe(comment.id);
        });

        it('returns 404 for non-existent comment', async () => {
            const res = await getJSON(commentUrl('00000000-0000-0000-0000-000000000000'));
            expect(res.status).toBe(404);
        });
    });

    // -- PATCH /api/workspaces/:ws/comments/:id --

    describe('PATCH comment (kind=file)', () => {
        it('updates comment fields', async () => {
            const createRes = await postJSON(commentsUrl(), makeCommentData());
            const { comment } = JSON.parse(createRes.body);
            const res = await patchJSON(commentUrl(comment.id), {
                comment: 'Updated text',
                status: 'resolved',
            });
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.comment.comment).toBe('Updated text');
            expect(body.comment.status).toBe('resolved');
        });

        it('returns 404 for non-existent comment', async () => {
            const res = await patchJSON(commentUrl('00000000-0000-0000-0000-000000000000'), {
                comment: 'Updated',
            });
            expect(res.status).toBe(404);
        });
    });

    // -- DELETE /api/workspaces/:ws/comments/:id --

    describe('DELETE comment (kind=file)', () => {
        it('deletes comment and returns 204', async () => {
            const createRes = await postJSON(commentsUrl(), makeCommentData());
            const { comment } = JSON.parse(createRes.body);
            const res = await deleteRequest(commentUrl(comment.id));
            expect(res.status).toBe(204);
            expect(res.body).toBe('');
        });

        it('returns 404 for non-existent comment', async () => {
            const res = await deleteRequest(commentUrl('00000000-0000-0000-0000-000000000000'));
            expect(res.status).toBe(404);
        });

        it('actually removes the comment from storage', async () => {
            const createRes = await postJSON(commentsUrl(), makeCommentData());
            const { comment } = JSON.parse(createRes.body);
            await deleteRequest(commentUrl(comment.id));
            const getRes = await getJSON(commentsUrl());
            const body = JSON.parse(getRes.body);
            expect(body.comments).toHaveLength(0);
        });
    });

    // -- Validation --

    describe('Validation', () => {
        it('rejects workspace IDs containing dots', async () => {
            const dotId = encodeURIComponent('ws..id');
            const res = await getJSON(api.commentsUrl(baseUrl, dotId, 'file', 'task.md'));
            expect([400, 404]).toContain(res.status);
        });

        it('rejects a missing or unknown kind', async () => {
            const missing = await getJSON(`${baseUrl}/api/workspaces/${WS_ID}/comments?key=task.md`);
            expect(missing.status).toBe(400);
            const unknown = await getJSON(`${baseUrl}/api/workspaces/${WS_ID}/comments?kind=nope&key=task.md`);
            expect(unknown.status).toBe(400);
            expect(JSON.parse(unknown.body).error).toContain('kind');
        });

        it('requires a key to list or create file comments', async () => {
            const list = await getJSON(`${baseUrl}/api/workspaces/${WS_ID}/comments?kind=file`);
            expect(list.status).toBe(400);
            const create = await postJSON(`${baseUrl}/api/workspaces/${WS_ID}/comments?kind=file`, makeCommentData());
            expect(create.status).toBe(400);
            expect(JSON.parse(create.body).error).toContain('key');
        });

        it('requires a key for single-comment routes', async () => {
            const res = await getJSON(`${baseUrl}/api/workspaces/${WS_ID}/comments/00000000-0000-0000-0000-000000000000?kind=file`);
            expect(res.status).toBe(400);
        });
    });

    // -- GET /api/workspaces/:ws/comments/counts?kind=file --

    describe('GET comment counts (kind=file)', () => {
        function countsUrl(wsId = WS_ID) {
            return api.commentActionUrl(baseUrl, wsId, 'counts', 'file');
        }

        it('returns counts across multiple files', async () => {
            await postJSON(commentsUrl('task1.md'), makeCommentData({ filePath: 'task1.md' }));
            await postJSON(commentsUrl('task1.md'), makeCommentData({ filePath: 'task1.md', comment: 'Second' }));
            await postJSON(commentsUrl('task2.md'), makeCommentData({ filePath: 'task2.md' }));
            const res = await getJSON(countsUrl());
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.counts['task1.md']).toBe(2);
            expect(body.counts['task2.md']).toBe(1);
        });

        it('rejects invalid workspace ID', async () => {
            const res = await getJSON(countsUrl('bad..id'));
            expect([400, 404]).toContain(res.status);
        });
    });

    // -- Persistence --

    describe('Persistence', () => {
        it('comments survive server restart', async () => {
            // Comments live in the process database, so restart on the same database file.
            // Each store is closed before moving on so Windows can delete the temp dir.
            const dbPath = path.join(tmpDir, 'processes.db');
            await server.close();
            const firstStore = new SqliteProcessStore({ dbPath });
            server = await createExecutionServer({ port: 0, dataDir: tmpDir, store: firstStore });
            await postJSON(api.commentsUrl(server.url, WS_ID, 'file', TASK_PATH), makeCommentData({ comment: 'Persistent' }));
            await server.close();
            firstStore.close();

            // Restart with the same data dir and database
            const secondStore = new SqliteProcessStore({ dbPath });
            server = await createExecutionServer({ port: 0, dataDir: tmpDir, store: secondStore });
            try {
                const res = await getJSON(api.commentsUrl(server.url, WS_ID, 'file', TASK_PATH));
                const body = JSON.parse(res.body);
                expect(body.comments).toHaveLength(1);
                expect(body.comments[0].comment).toBe('Persistent');
            } finally {
                await server.close();
                secondStore.close();
                // afterEach closes `server` again, so leave it a fresh in-memory server.
                server = await createExecutionServer({ port: 0, dataDir: tmpDir });
            }
        });
    });

    // -- Reply API --

    describe('Reply API', () => {
        it('POST /replies creates a reply on a comment', async () => {
            const createRes = await postJSON(commentsUrl(), makeCommentData());
            const commentId = JSON.parse(createRes.body).comment.id;

            const replyRes = await postJSON(
                commentUrl(commentId, TASK_PATH, '/replies'),
                { text: 'My reply', author: 'Bob' }
            );
            expect(replyRes.status).toBe(201);
            const replyBody = JSON.parse(replyRes.body);
            expect(replyBody.reply.text).toBe('My reply');
            expect(replyBody.reply.author).toBe('Bob');
            expect(replyBody.reply.id).toBeTruthy();
        });

        it('reply appears on the comment when fetched', async () => {
            const createRes = await postJSON(commentsUrl(), makeCommentData());
            const commentId = JSON.parse(createRes.body).comment.id;

            await postJSON(
                commentUrl(commentId, TASK_PATH, '/replies'),
                { text: 'Reply text', author: 'Carol' }
            );

            const getRes = await getJSON(commentUrl(commentId));
            const comment = JSON.parse(getRes.body).comment;
            expect(comment.replies).toHaveLength(1);
            expect(comment.replies[0].text).toBe('Reply text');
        });

        it('returns 404 for reply on non-existent comment', async () => {
            const replyRes = await postJSON(
                commentUrl('00000000-0000-0000-0000-000000000000', TASK_PATH, '/replies'),
                { text: 'Reply' }
            );
            expect(replyRes.status).toBe(404);
        });
    });
});

// ============================================================================
// Resolve AI Tests — enqueueResolveTask payload
// ============================================================================

describe('Task Comments Resolve AI Routes', () => {
    let tmpDir: string;
    let httpServer: http.Server;
    let baseUrl: string;
    let mockEnqueue: ReturnType<typeof vi.fn>;
    let routes: import('@plusplusoneplusplus/coc-server').Route[];

    const WS_ID = 'ws-resolve';
    const TASK_PATH = 'feature/task1.md';

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-comments-resolve-'));
        routes = [];
        mockEnqueue = vi.fn().mockReturnValue('task-456'); // queueManager.enqueue is synchronous

        const mockBridge = {
            getOrCreateBridge: vi.fn(),
            registry: {
                getQueueForRepo: vi.fn().mockReturnValue({
                    enqueue: mockEnqueue,
                }),
            },
        } as any;

        const { createTaskCommentKind } = await import('../../src/server/tasks/comments/task-comments-handler');
        const { registerCommentRpc } = await import('../helpers/comment-rpc-request');
        registerCommentRpc(routes, [createTaskCommentKind(tmpDir, mockBridge, { getDatabase: () => sharedTestDatabase(tmpDir), getWorkspaces: async () => [] } as any)]);

        httpServer = http.createServer(async (req, res) => {
            const url = (req.url || '').split('?')[0];
            const method = req.method || 'GET';
            for (const route of routes) {
                if (route.method && route.method !== method) continue;
                const match = url.match(route.pattern);
                if (match) {
                    await route.handler(req, res, match);
                    return;
                }
            }
            res.writeHead(404);
            res.end();
        });

        await new Promise<void>((resolve) => {
            httpServer.listen(0, '127.0.0.1', () => resolve());
        });
        const addr = httpServer.address() as import('net').AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
    });

    afterEach(async () => {
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function commentsUrl(taskPath = TASK_PATH) {
        return api.commentsUrl(baseUrl, WS_ID, 'file', taskPath);
    }

    function batchResolveUrl(taskPath = TASK_PATH) {
        return api.commentActionUrl(baseUrl, WS_ID, 'resolve', 'file', taskPath);
    }

    describe('POST /comments/resolve (kind=file)', () => {
        it('returns 400 when documentContent is missing', async () => {
            const res = await postJSON(batchResolveUrl(), {});
            expect(res.status).toBe(400);
            const body = JSON.parse(res.body);
            expect(body.error).toContain('documentContent');
        });

        it('returns 400 when no open comments exist', async () => {
            const res = await postJSON(batchResolveUrl(), {
                documentContent: '# Task One\nSome content',
            });
            expect(res.status).toBe(400);
            const body = JSON.parse(res.body);
            expect(body.error).toContain('No open comments');
        });

        it('enqueues correct payload shape with resolveComments', async () => {
            await postJSON(commentsUrl(), makeCommentData());

            await postJSON(batchResolveUrl(), {
                documentContent: '# Task One\nSome content',
            });

            expect(mockEnqueue).toHaveBeenCalledTimes(1);
            const input = mockEnqueue.mock.calls[0][0];
            expect(input.type).toBe('chat');
            expect(input.payload.kind).toBe('chat');
            expect(input.payload.mode).toBe('ask');
            expect(input.payload.tools).toContain('resolve-comments');
            expect(input.payload.context.resolveComments).toBeDefined();
            expect(input.payload.context.resolveComments.documentUri).toBe(TASK_PATH);
            expect(input.payload.context.resolveComments.filePath).toBe(TASK_PATH);
            expect(input.payload.context.resolveComments.commentIds).toHaveLength(1);
        });

        it('includes context.files with absolute path for file reference', async () => {
            await postJSON(commentsUrl(), makeCommentData());

            await postJSON(batchResolveUrl(), {
                documentContent: '# Task One\nSome content',
            });

            expect(mockEnqueue).toHaveBeenCalledTimes(1);
            const input = mockEnqueue.mock.calls[0][0];
            expect(input.payload.context.files).toBeDefined();
            expect(Array.isArray(input.payload.context.files)).toBe(true);
            expect(input.payload.context.files).toHaveLength(1);
            // The file path should be resolved to an absolute path
            const filePath = input.payload.context.files[0];
            expect(path.isAbsolute(filePath)).toBe(true);
            expect(filePath).toContain('task1.md');
        });

        it('returns 404 when the named comment does not exist', async () => {
            await postJSON(commentsUrl(), makeCommentData());
            const res = await postJSON(batchResolveUrl(), { documentContent: '# Task One', commentId: 'missing' });
            expect(res.status).toBe(404);
            expect(mockEnqueue).not.toHaveBeenCalled();
        });

        it('requires a key', async () => {
            const res = await postJSON(api.commentActionUrl(baseUrl, WS_ID, 'resolve', 'file'), { documentContent: '# Task One' });
            expect(res.status).toBe(400);
        });

        it('passes skills in context when provided', async () => {
            await postJSON(commentsUrl(), makeCommentData());

            await postJSON(batchResolveUrl(), {
                documentContent: '# Task One\nSome content',
                skills: ['my-skill'],
            });

            expect(mockEnqueue).toHaveBeenCalledTimes(1);
            const input = mockEnqueue.mock.calls[0][0];
            expect(input.payload.context.skills).toEqual(['my-skill']);
        });

        it('stamps workspaceId on the chat payload so the resolved conversation appears in the Activity tab', async () => {
            // Regression: the batch-resolve handler bypasses bridge.enqueue() and
            // calls queueManager.enqueue() directly. Without an explicit
            // payload.workspaceId / repoId, the resulting process row was stored
            // with workspace_id='' and never returned by the workspace history
            // endpoint that powers the Activity tab.
            await postJSON(commentsUrl(), makeCommentData());

            await postJSON(batchResolveUrl(), {
                documentContent: '# Task One\nSome content',
            });

            expect(mockEnqueue).toHaveBeenCalledTimes(1);
            const input = mockEnqueue.mock.calls[0][0];
            expect(input.payload.workspaceId).toBe(WS_ID);
            expect(input.repoId).toBe(WS_ID);
        });
    });
});
