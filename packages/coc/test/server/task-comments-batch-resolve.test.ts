/**
 * Tests for the per-comment resolve command
 * (commentId), and the POST /api/workspaces/:ws/comments/resolve endpoint.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createExecutionServer } from '../../src/server/index';
import * as api from '../helpers/comment-urls';
import { commentRequest, isCommentUrl } from '../helpers/comment-rpc-request';
import { isQueueWireRequest, queueRequest } from '../helpers/queue-rpc-request';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';
import type { TaskComment } from '../../src/server/tasks/comments/task-comments-handler';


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
                headers: {
                    'Content-Type': 'application/json',
                    ...options.headers,
                },
            },
            (res) => {
                let body = '';
                res.on('data', (c: Buffer) => (body += c.toString()));
                res.on('end', () =>
                    resolve({ status: res.statusCode!, headers: res.headers, body })
                );
            }
        );
        req.on('error', reject);
        if (options.body) req.write(options.body);
        req.end();
    });
}

/** Comment URLs run over CommentService (the REST comment routes are gone). */
function request(url: string, options: { method?: string; body?: string; headers?: Record<string, string> } = {}): Promise<any> {
    if (isQueueWireRequest(url, options.method)) {return queueRequest(url, url, options);}
    return isCommentUrl(url) ? commentRequest(url, options) : httpRequest(url, options);
}

function postJSON(url: string, data: any) {
    return request(url, { method: 'POST', body: JSON.stringify(data) });
}

function makeCommentData(
    overrides: Partial<TaskComment> = {}
): Omit<TaskComment, 'id' | 'createdAt' | 'updatedAt'> {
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
// Server endpoint tests
// ============================================================================

describe('batch-resolve endpoints', () => {
    let server: ExecutionServer;
    let baseUrl: string;
    let tmpDir: string;

    const WS_ID = 'test-workspace';
    const TASK_PATH = 'feature/task1.md';
    const DOC_CONTENT = '# Task One\n\nSome content here.\n';

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-batch-resolve-'));
        server = await createExecutionServer({ port: 0, dataDir: tmpDir });
        baseUrl = server.url;
    });

    afterEach(async () => {
        await server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function commentsUrl(taskPath = TASK_PATH) {
        return api.commentsUrl(baseUrl, WS_ID, 'file', taskPath);
    }

    async function createComment(overrides: Partial<TaskComment> = {}): Promise<string> {
        const res = await postJSON(commentsUrl(), makeCommentData(overrides));
        return JSON.parse(res.body).comment.id;
    }

    function batchResolveUrl(taskPath = TASK_PATH) {
        return api.commentActionUrl(baseUrl, WS_ID, 'resolve', 'file', taskPath);
    }

    // ------------------------------------------------------------------
    // Per-comment resolve (commentId in the resolve body)
    // ------------------------------------------------------------------
    describe('POST /comments/resolve with commentId', () => {
        it('returns 202 with taskId when bridge is available (async queue path)', async () => {
            const commentId = await createComment();
            const res = await postJSON(batchResolveUrl(), {
                commentId,
                documentContent: DOC_CONTENT,
            });
            expect(res.status).toBe(202);
            const body = JSON.parse(res.body);
            expect(body.taskId).toBeDefined();
            expect(typeof body.taskId).toBe('string');
        });

        it('returns 400 when documentContent is missing', async () => {
            const commentId = await createComment();
            const res = await postJSON(batchResolveUrl(), {
                commentId,
            });
            expect(res.status).toBe(400);
            const body = JSON.parse(res.body);
            expect(body.error).toContain('documentContent');
        });

        it('enqueues with correct comment ID in payload', async () => {
            const commentId = await createComment();
            const res = await postJSON(batchResolveUrl(), {
                commentId,
                documentContent: DOC_CONTENT,
            });
            expect(res.status).toBe(202);
            const body = JSON.parse(res.body);
            // Verify the task exists in the queue
            const taskRes = await request(`${baseUrl}/api/queue/${body.taskId}`);
            const taskBody = JSON.parse(taskRes.body);
            expect(taskBody.task).toBeDefined();
            expect(taskBody.task.type).toBe('chat');
            expect(taskBody.task.payload.kind).toBe('chat');
            expect(taskBody.task.payload.context.resolveComments.commentIds).toContain(commentId);
            expect(taskBody.task.payload.context.resolveComments.documentContent).toBe(DOC_CONTENT);
        });
        it('sets workingDirectory to wsRootPath, not task data dir', async () => {
            const commentId = await createComment();
            const res = await postJSON(batchResolveUrl(), {
                commentId,
                documentContent: DOC_CONTENT,
            });
            expect(res.status).toBe(202);
            const body = JSON.parse(res.body);

            const taskRes = await request(`${baseUrl}/api/queue/${body.taskId}`);
            const taskBody = JSON.parse(taskRes.body);
            const wd: string = taskBody.task.payload.workingDirectory;
            expect(wd).not.toContain(path.join('repos', WS_ID, 'tasks'));
            expect(wd).not.toContain(path.join('repos', WS_ID));
        });
    });

    // ------------------------------------------------------------------
    // Batch resolve endpoint
    // ------------------------------------------------------------------
    describe('POST .../batch-resolve', () => {
        it('returns 202 with taskId when bridge is available', async () => {
            const id1 = await createComment({ selectedText: 'text A', comment: 'fix A' });
            const id2 = await createComment({ selectedText: 'text B', comment: 'fix B' });

            const res = await postJSON(batchResolveUrl(), { documentContent: DOC_CONTENT });
            expect(res.status).toBe(202);
            const body = JSON.parse(res.body);
            expect(body.taskId).toBeDefined();
            expect(typeof body.taskId).toBe('string');
        });

        it('enqueues task with all open comment IDs in payload', async () => {
            const id1 = await createComment({ selectedText: 'text A', comment: 'fix A' });
            const id2 = await createComment({ selectedText: 'text B', comment: 'fix B' });

            const res = await postJSON(batchResolveUrl(), { documentContent: DOC_CONTENT });
            expect(res.status).toBe(202);
            const body = JSON.parse(res.body);

            // Verify the task in the queue has correct payload
            const taskRes = await request(`${baseUrl}/api/queue/${body.taskId}`);
            const taskBody = JSON.parse(taskRes.body);
            expect(taskBody.task.type).toBe('chat');
            expect(taskBody.task.payload.kind).toBe('chat');
            expect(taskBody.task.payload.context.resolveComments.commentIds).toContain(id1);
            expect(taskBody.task.payload.context.resolveComments.commentIds).toContain(id2);
            expect(taskBody.task.payload.context.resolveComments.commentIds).toHaveLength(2);
            expect(taskBody.task.payload.context.resolveComments.documentContent).toBe(DOC_CONTENT);
            expect(taskBody.task.payload.context.resolveComments.filePath).toBe(TASK_PATH);
        });

        it('returns 400 when there are no open comments', async () => {
            // Create a resolved comment
            const commentId = await createComment();
            await request(api.commentUrl(baseUrl, WS_ID, 'file', TASK_PATH, commentId), {
                method: 'PATCH',
                body: JSON.stringify({ status: 'resolved' }),
            });

            const res = await postJSON(batchResolveUrl(), { documentContent: DOC_CONTENT });
            expect(res.status).toBe(400);
            const body = JSON.parse(res.body);
            expect(body.error).toContain('No open comments');
        });

        it('returns 400 when documentContent is absent', async () => {
            await createComment();
            const res = await postJSON(batchResolveUrl(), {});
            expect(res.status).toBe(400);
            const body = JSON.parse(res.body);
            expect(body.error).toContain('documentContent');
        });

        it('only includes open comments in the enqueued task', async () => {
            const openId = await createComment({ selectedText: 'open text', comment: 'open comment' });
            const resolvedId = await createComment();
            // Resolve the second comment
            await request(api.commentUrl(baseUrl, WS_ID, 'file', TASK_PATH, resolvedId), {
                method: 'PATCH',
                body: JSON.stringify({ status: 'resolved' }),
            });

            const res = await postJSON(batchResolveUrl(), { documentContent: DOC_CONTENT });
            expect(res.status).toBe(202);
            const body = JSON.parse(res.body);

            const taskRes = await request(`${baseUrl}/api/queue/${body.taskId}`);
            const taskBody = JSON.parse(taskRes.body);
            expect(taskBody.task.payload.context.resolveComments.commentIds).toEqual([openId]);
        });

        it('sets workingDirectory to wsRootPath, not task data dir', async () => {
            await createComment({ selectedText: 'text', comment: 'fix' });

            const res = await postJSON(batchResolveUrl(), { documentContent: DOC_CONTENT });
            expect(res.status).toBe(202);
            const body = JSON.parse(res.body);

            const taskRes = await request(`${baseUrl}/api/queue/${body.taskId}`);
            const taskBody = JSON.parse(taskRes.body);
            const wd: string = taskBody.task.payload.workingDirectory;
            // workingDirectory must NOT point into the data dir (tasks/ folder)
            expect(wd).not.toContain(path.join('repos', WS_ID, 'tasks'));
            expect(wd).not.toContain(path.join('repos', WS_ID));
        });

        it('includes the batch resolve prompt in the task payload', async () => {
            await createComment({ selectedText: 'my selected text', comment: 'fix this' });

            const res = await postJSON(batchResolveUrl(), { documentContent: DOC_CONTENT });
            expect(res.status).toBe(202);
            const body = JSON.parse(res.body);

            const taskRes = await request(`${baseUrl}/api/queue/${body.taskId}`);
            const taskBody = JSON.parse(taskRes.body);
            expect(taskBody.task.payload.prompt).toContain('# Document Revision Request');
            expect(taskBody.task.payload.prompt).toContain('The document is located at:');
            expect(taskBody.task.payload.prompt).toContain('my selected text');
        });
    });

    // ------------------------------------------------------------------
    // URL-encoded taskPath (regression: decodeURIComponent)
    // ------------------------------------------------------------------
    describe('URL-encoded taskPath', () => {
        const DECODED_TASK_PATH = 'coc/git-tab-enhancements.plan.md';

        function encodedCommentsUrl() {
            return api.commentsUrl(baseUrl, WS_ID, 'file', DECODED_TASK_PATH);
        }

        function encodedCommentUrl(commentId: string) {
            return api.commentUrl(baseUrl, WS_ID, 'file', DECODED_TASK_PATH, commentId);
        }

        it('creates and retrieves comments when taskPath is URL-encoded', async () => {
            // Create via encoded URL
            const createRes = await postJSON(encodedCommentsUrl(), makeCommentData());
            expect(createRes.status).toBe(201);
            const created = JSON.parse(createRes.body).comment;
            expect(created.id).toBeDefined();

            // List via encoded URL — should find the comment
            const listRes = await request(encodedCommentsUrl());
            expect(listRes.status).toBe(200);
            const listed = JSON.parse(listRes.body).comments;
            expect(listed).toHaveLength(1);
            expect(listed[0].id).toBe(created.id);

            // GET single via encoded URL
            const getRes = await request(encodedCommentUrl(created.id));
            expect(getRes.status).toBe(200);
            expect(JSON.parse(getRes.body).comment.id).toBe(created.id);
        });

        it('batch-resolve uses decoded taskPath in enqueued payload', async () => {
            // Create a comment using encoded URL
            await postJSON(encodedCommentsUrl(), makeCommentData());

            const res = await postJSON(batchResolveUrl(DECODED_TASK_PATH), {
                documentContent: DOC_CONTENT,
            });
            expect(res.status).toBe(202);
            const body = JSON.parse(res.body);

            // Verify the enqueued task contains the decoded path
            const taskRes = await request(`${baseUrl}/api/queue/${body.taskId}`);
            const taskBody = JSON.parse(taskRes.body);
            expect(taskBody.task.payload.context.resolveComments.filePath).toBe(DECODED_TASK_PATH);
            // The prompt should contain the decoded path, not percent-encoded
            expect(taskBody.task.payload.prompt).not.toContain('%2F');
            expect(taskBody.task.payload.prompt).toContain(DECODED_TASK_PATH);
        });

        it('PATCH update works with encoded taskPath', async () => {
            const createRes = await postJSON(encodedCommentsUrl(), makeCommentData());
            const commentId = JSON.parse(createRes.body).comment.id;

            const patchRes = await request(encodedCommentUrl(commentId), {
                method: 'PATCH',
                body: JSON.stringify({ status: 'resolved' }),
            });
            expect(patchRes.status).toBe(200);
            expect(JSON.parse(patchRes.body).comment.status).toBe('resolved');
        });

        it('DELETE works with encoded taskPath', async () => {
            const createRes = await postJSON(encodedCommentsUrl(), makeCommentData());
            const commentId = JSON.parse(createRes.body).comment.id;

            const delRes = await request(encodedCommentUrl(commentId), {
                method: 'DELETE',
            });
            expect(delRes.status).toBe(204);

            // Confirm it's gone
            const getRes = await request(encodedCommentUrl(commentId));
            expect(getRes.status).toBe(404);
        });
    });
});
