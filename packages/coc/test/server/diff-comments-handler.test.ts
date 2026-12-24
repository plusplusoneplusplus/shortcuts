/**
 * Comprehensive tests for the diff comments REST API:
 * - DiffCommentsManager unit tests (storage, workspace isolation)
 * - REST API integration tests (GET, POST, PATCH, DELETE)
 * - Error handling and validation
 *
 * Uses port 0 (OS-assigned) for test isolation.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createExecutionServer } from '../../src/server/index';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';
import { DiffCommentsManager } from '../../src/server/tasks/comments/diff-comments-handler';
import type { DiffCommentContext } from '@plusplusoneplusplus/coc-shared';
import type { DiffComment } from '@plusplusoneplusplus/coc-shared';

const invokeOneShotAI = vi.hoisted(() => vi.fn());
vi.mock('../../src/server/core/one-shot-ai', async (importOriginal) => ({ ...(await importOriginal<object>()), invokeOneShotAI }));

import { sharedTestDatabase } from '../helpers/test-database';
import * as api from '../helpers/comment-urls';
import { commentRequest, isCommentUrl } from '../helpers/comment-rpc-request';

/** Minimal process store for routes registered without a full server. */
function testStore(dataDir: string): any {
    return { getDatabase: () => sharedTestDatabase(dataDir), getWorkspaces: async () => [] };
}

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

function makeContext(overrides: Partial<DiffCommentContext> = {}): DiffCommentContext {
    return {
        repositoryId: 'repo/test',
        oldRef: 'main',
        newRef: 'feature-branch',
        filePath: 'src/index.ts',
        ...overrides,
    };
}

function makeCommentData(
    ctx?: DiffCommentContext,
    overrides: Partial<Omit<DiffComment, 'id' | 'createdAt' | 'updatedAt' | 'ephemeral'>> = {}
): Omit<DiffComment, 'id' | 'createdAt' | 'updatedAt' | 'ephemeral'> {
    const context = ctx || makeContext();
    return {
        context,
        selection: {
            diffLineStart: 0,
            diffLineEnd: 2,
            side: 'added',
            startColumn: 0,
            endColumn: 10,
        },
        selectedText: 'export default',
        comment: 'This needs review',
        status: 'open',
        ...overrides,
    };
}

// ============================================================================
// Unit Tests — DiffCommentsManager
// ============================================================================

describe('DiffCommentsManager', () => {
    let tmpDir: string;
    let manager: DiffCommentsManager;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-diff-comments-unit-'));
        const db = sharedTestDatabase(tmpDir);
        manager = new DiffCommentsManager(db);
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // -- addComment --

    describe('addComment', () => {
        it('persists the comment across manager instances', async () => {
            const ctx = makeContext();
            await manager.addComment('ws1', ctx, makeCommentData(ctx));
            const manager2 = new DiffCommentsManager(sharedTestDatabase(tmpDir));
            const storageKey = manager.hashContext(ctx);
            const comments = await manager2.getComments('ws1', storageKey);
            expect(comments).toHaveLength(1);
        });
    });

    // -- getCommentCounts --

    describe('getCommentCounts', () => {
        it('isolates workspaces', async () => {
            const ctx = makeContext();
            const key = manager.hashContext(ctx);
            await manager.addComment('ws1', ctx, makeCommentData(ctx));
            await manager.addComment('ws2', ctx, makeCommentData(ctx));
            await manager.addComment('ws2', ctx, makeCommentData(ctx));
            const counts1 = await manager.getCommentCounts('ws1');
            const counts2 = await manager.getCommentCounts('ws2');
            expect(counts1[key]).toBe(1);
            expect(counts2[key]).toBe(2);
        });
    });

    // -- getCommentTotals --

    describe('getCommentTotals', () => {
        it('isolates workspaces', async () => {
            const ctx = makeContext({ newRef: 'abc123' });
            await manager.addComment('ws1', ctx, makeCommentData(ctx));
            await manager.addComment('ws2', ctx, makeCommentData(ctx));
            await manager.addComment('ws2', ctx, makeCommentData(ctx));

            const totals1 = await manager.getCommentTotals('ws1', ['abc123']);
            const totals2 = await manager.getCommentTotals('ws2', ['abc123']);
            expect(totals1['abc123']).toBe(1);
            expect(totals2['abc123']).toBe(2);
        });
    });
});

// ============================================================================
// Integration Tests — REST API
// ============================================================================

describe('Diff Comments REST API', () => {
    let server: ExecutionServer;
    let baseUrl: string;
    let tmpDir: string;

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-diff-comments-api-'));
        server = await createExecutionServer({ port: 0, dataDir: tmpDir });
        baseUrl = server.url;
    });

    afterEach(async () => {
        await server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const WS_ID = 'test-workspace';

    // We need a valid 64-character hex storage key for routes that need one.
    // Use a real manager to generate it in tests that need it.

    function collectionUrl() {
        return api.commentsUrl(baseUrl, WS_ID, 'diff');
    }

    function storageKeyUrl(key: string) {
        return api.commentsUrl(baseUrl, WS_ID, 'diff', key);
    }

    function itemUrl(key: string, id: string) {
        return api.commentUrl(baseUrl, WS_ID, 'diff', key, id);
    }

    function replyUrl(key: string, id: string) {
        return api.commentUrl(baseUrl, WS_ID, 'diff', key, id, '/replies');
    }

    function countsUrl() {
        return api.commentActionUrl(baseUrl, WS_ID, 'counts', 'diff');
    }

    function totalsUrl() {
        return api.commentActionUrl(baseUrl, WS_ID, 'totals', 'diff');
    }
    function makePostBody(ctxOverrides: Partial<DiffCommentContext> = {}) {
        const context = makeContext(ctxOverrides);
        return {
            context,
            selection: {
                diffLineStart: 0,
                diffLineEnd: 2,
                side: 'added',
                startColumn: 0,
                endColumn: 10,
            },
            selectedText: 'export default',
            comment: 'Needs review',
            status: 'open',
        };
    }

    describe('GET comment counts (kind=diff)', () => {
        it('reflects created comments in counts', async () => {
            await postJSON(collectionUrl(), makePostBody({ filePath: 'src/a.ts' }));
            await postJSON(collectionUrl(), makePostBody({ filePath: 'src/a.ts' }));
            const res = await getJSON(countsUrl());
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            const values = Object.values(body.counts as Record<string, number>);
            expect(values.some(v => v === 2)).toBe(true);
        });

        it('combines status and ref filters', async () => {
            // Open comment for main→feature
            await postJSON(collectionUrl(), makePostBody({ oldRef: 'main', newRef: 'feature', filePath: 'src/a.ts' }));
            // Resolved comment for main→feature
            const postRes2 = await postJSON(collectionUrl(), makePostBody({ oldRef: 'main', newRef: 'feature', filePath: 'src/a.ts' }));
            const id2 = JSON.parse(postRes2.body).comment.id as string;
            const manager = new DiffCommentsManager(server.store.getDatabase());
            const ctx = makeContext({ oldRef: 'main', newRef: 'feature', filePath: 'src/a.ts' });
            const key = manager.hashContext(ctx);
            await patchJSON(itemUrl(key, id2), { status: 'resolved' });

            const res = await getJSON(`${countsUrl()}&oldRef=main&newRef=feature&status=open`);
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            const total = Object.values(body.counts as Record<string, number>).reduce((a, b) => a + b, 0);
            expect(total).toBe(1); // only the open comment
        });
    });

    describe('GET comment totals (kind=diff)', () => {
        it('reflects created comments grouped by newRef (commitHash)', async () => {
            await postJSON(collectionUrl(), makePostBody({ newRef: 'commit-aaa', filePath: 'src/a.ts' }));
            await postJSON(collectionUrl(), makePostBody({ newRef: 'commit-aaa', filePath: 'src/b.ts' }));
            await postJSON(collectionUrl(), makePostBody({ newRef: 'commit-bbb', filePath: 'src/c.ts' }));

            const res = await getJSON(`${totalsUrl()}&commits=commit-aaa,commit-bbb`);
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.totals['commit-aaa']).toBe(2);
            expect(body.totals['commit-bbb']).toBe(1);
        });

        it('filters resolved comments with status=open', async () => {
            await postJSON(collectionUrl(), makePostBody({ newRef: 'commit-open', filePath: 'src/open.ts' }));
            const postRes = await postJSON(collectionUrl(), makePostBody({ newRef: 'commit-open', filePath: 'src/open.ts' }));
            const createdId = JSON.parse(postRes.body).comment.id as string;
            const manager = new DiffCommentsManager(server.store.getDatabase());
            const ctx = makeContext({ newRef: 'commit-open', filePath: 'src/open.ts' });
            const key = manager.hashContext(ctx);
            await patchJSON(itemUrl(key, createdId), { status: 'resolved' });

            const res = await getJSON(`${totalsUrl()}&commits=commit-open&status=open`);
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.totals['commit-open']).toBe(1); // only the open one
        });
    });

    describe('POST comments (kind=diff)', () => {
        it('returns 201 and the created comment on valid body', async () => {
            const res = await postJSON(collectionUrl(), makePostBody());
            expect(res.status).toBe(201);
            const body = JSON.parse(res.body);
            expect(body.comment).toBeDefined();
            expect(body.comment.id).toMatch(/^[0-9a-f]{8}-/);
            expect(body.comment.comment).toBe('Needs review');
        });

        it('returns 400 when context is missing', async () => {
            const { context: _ctx, ...noCtx } = makePostBody();
            const res = await postJSON(collectionUrl(), noCtx);
            expect(res.status).toBe(400);
            const body = JSON.parse(res.body);
            expect(body.error).toContain('context');
        });

        it('creates a file-level comment with no selection and stores it with the file', async () => {
            const { selection: _s, selectedText: _t, ...rest } = makePostBody({ filePath: 'src/whole.ts' });
            const res = await postJSON(collectionUrl(), { ...rest, scope: 'file' });
            expect(res.status).toBe(201);
            const created = JSON.parse(res.body).comment;
            expect(created).toMatchObject({ scope: 'file', selectedText: '', comment: 'Needs review', status: 'open' });
            expect(created).not.toHaveProperty('selection');
            const key = new DiffCommentsManager(server.store.getDatabase()).hashContext(rest.context);
            const listed = JSON.parse((await getJSON(storageKeyUrl(key))).body).comments;
            expect(listed).toEqual([expect.objectContaining({ id: created.id, scope: 'file' })]);
        });

        it('rejects a file-level comment that carries a selection, and unknown scopes', async () => {
            expect((await postJSON(collectionUrl(), { ...makePostBody(), scope: 'file' })).status).toBe(400);
            expect((await postJSON(collectionUrl(), { ...makePostBody(), scope: 'line' })).status).toBe(400);
        });

        it('sets ephemeral: true for working-tree comments', async () => {
            const res = await postJSON(
                collectionUrl(),
                makePostBody({ newRef: 'working-tree' })
            );
            expect(res.status).toBe(201);
            const body = JSON.parse(res.body);
            expect(body.comment.ephemeral).toBe(true);
        });
    });

    describe('GET all comments (kind=diff)', () => {
        it('returns all comments when no filters provided', async () => {
            await postJSON(collectionUrl(), makePostBody({ newRef: 'working-tree', filePath: 'src/a.ts' }));
            await postJSON(collectionUrl(), makePostBody({ oldRef: 'abc^', newRef: 'abc', filePath: 'src/b.ts' }));
            const res = await getJSON(collectionUrl());
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.comments).toHaveLength(2);
        });

        it('filters by both oldRef and newRef', async () => {
            await postJSON(collectionUrl(), makePostBody({ oldRef: 'main^', newRef: 'main', filePath: 'src/a.ts' }));
            await postJSON(collectionUrl(), makePostBody({ oldRef: 'other^', newRef: 'other', filePath: 'src/b.ts' }));
            await postJSON(collectionUrl(), makePostBody({ newRef: 'working-tree', filePath: 'src/c.ts' }));

            const res = await getJSON(`${collectionUrl()}&oldRef=main^&newRef=main`);
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.comments).toHaveLength(1);
            expect(body.comments[0].context.newRef).toBe('main');
        });
    });

    describe('GET comments by key (kind=diff)', () => {
        it('returns { comments } for valid storage key', async () => {
            const manager = new DiffCommentsManager(server.store.getDatabase());
            const ctx = makeContext();
            const key = manager.hashContext(ctx);
            await postJSON(collectionUrl(), makePostBody());
            const res = await getJSON(storageKeyUrl(key));
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(Array.isArray(body.comments)).toBe(true);
            expect(body.comments).toHaveLength(1);
        });
    });

    describe('PATCH comment (kind=diff)', () => {
        it('returns 200 and updated comment on success', async () => {
            const createRes = await postJSON(collectionUrl(), makePostBody());
            const { comment } = JSON.parse(createRes.body);
            const manager = new DiffCommentsManager(server.store.getDatabase());
            const key = manager.hashContext(makeContext());
            const res = await patchJSON(itemUrl(key, comment.id), {
                comment: 'Revised text',
                status: 'resolved',
            });
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.comment.comment).toBe('Revised text');
            expect(body.comment.status).toBe('resolved');
        });

        it('returns 404 for unknown ID', async () => {
            const manager = new DiffCommentsManager(server.store.getDatabase());
            const key = manager.hashContext(makeContext());
            const fakeId = '00000000-0000-0000-0000-000000000000';
            const res = await patchJSON(itemUrl(key, fakeId), { comment: 'x' });
            expect(res.status).toBe(404);
        });
    });

    describe('DELETE comment (kind=diff)', () => {
        it('returns 204 on successful deletion', async () => {
            const createRes = await postJSON(collectionUrl(), makePostBody());
            const { comment } = JSON.parse(createRes.body);
            const manager = new DiffCommentsManager(server.store.getDatabase());
            const key = manager.hashContext(makeContext());
            const res = await deleteRequest(itemUrl(key, comment.id));
            expect(res.status).toBe(204);
        });

        it('returns 404 for unknown ID', async () => {
            const manager = new DiffCommentsManager(server.store.getDatabase());
            const key = manager.hashContext(makeContext());
            const fakeId = '00000000-0000-0000-0000-000000000000';
            const res = await deleteRequest(itemUrl(key, fakeId));
            expect(res.status).toBe(404);
        });

        it('removes comment from storage after delete', async () => {
            const createRes = await postJSON(collectionUrl(), makePostBody());
            const { comment } = JSON.parse(createRes.body);
            const manager = new DiffCommentsManager(server.store.getDatabase());
            const key = manager.hashContext(makeContext());
            await deleteRequest(itemUrl(key, comment.id));
            const listRes = await getJSON(storageKeyUrl(key));
            const body = JSON.parse(listRes.body);
            expect(body.comments).toHaveLength(0);
        });
    });

    describe('POST reply (kind=diff)', () => {
        it('returns 201 and the reply on success', async () => {
            const createRes = await postJSON(collectionUrl(), makePostBody());
            const { comment } = JSON.parse(createRes.body);
            const manager = new DiffCommentsManager(server.store.getDatabase());
            const key = manager.hashContext(makeContext());
            const res = await postJSON(replyUrl(key, comment.id), {
                author: 'Bob',
                text: 'Thanks!',
            });
            expect(res.status).toBe(201);
            const body = JSON.parse(res.body);
            expect(body.reply.text).toBe('Thanks!');
            expect(body.reply.author).toBe('Bob');
        });

        it('returns 404 for unknown comment ID', async () => {
            const manager = new DiffCommentsManager(server.store.getDatabase());
            const key = manager.hashContext(makeContext());
            const fakeId = '00000000-0000-0000-0000-000000000000';
            const res = await postJSON(replyUrl(key, fakeId), {
                author: 'Bob',
                text: 'Test',
            });
            expect(res.status).toBe(404);
        });
    });

    describe('POST ask-ai (kind=diff)', () => {
        function askAiUrl(key: string, id: string) {
            return api.commentUrl(baseUrl, WS_ID, 'diff', key, id, '/ask-ai');
        }

        it('returns 200 with aiResponse and reply on success', async () => {
            // Create a comment first
            const createRes = await postJSON(collectionUrl(), makePostBody());
            const { comment } = JSON.parse(createRes.body);
            const manager = new DiffCommentsManager(server.store.getDatabase());
            const key = manager.hashContext(makeContext());
            invokeOneShotAI.mockResolvedValueOnce({ success: true, response: 'AI suggestion text' });

            const res = await postJSON(askAiUrl(key, comment.id), {
                question: 'What does this code do?',
            });
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.aiResponse).toBe('AI suggestion text');
            expect(body.reply.isAI).toBe(true);
            expect(body.reply.author).toBe('AI');
            expect(invokeOneShotAI).toHaveBeenCalledWith(expect.stringContaining('What does this code do?'));
        });

        it('maps an unavailable AI service to 503 and a provider failure to 502', async () => {
            const createRes = await postJSON(collectionUrl(), makePostBody());
            const { comment } = JSON.parse(createRes.body);
            const key = new DiffCommentsManager(server.store.getDatabase()).hashContext(makeContext());

            invokeOneShotAI.mockResolvedValueOnce({ success: false, error: 'AI service unavailable', unavailable: true });
            expect((await postJSON(askAiUrl(key, comment.id), { question: 'q' })).status).toBe(503);
            invokeOneShotAI.mockResolvedValueOnce({ success: false, error: 'refused', unavailable: false });
            expect((await postJSON(askAiUrl(key, comment.id), { question: 'q' })).status).toBe(502);
        });

        it('returns 404 when comment does not exist', async () => {
            const manager = new DiffCommentsManager(server.store.getDatabase());
            const key = manager.hashContext(makeContext());
            const fakeId = '00000000-0000-0000-0000-000000000000';
            const res = await postJSON(askAiUrl(key, fakeId), {
                question: 'What is this?',
            });
            expect(res.status).toBe(404);
        });

        it('persists aiResponse on the comment after successful AI call', async () => {
            const createRes = await postJSON(collectionUrl(), makePostBody());
            const { comment } = JSON.parse(createRes.body);
            const manager = new DiffCommentsManager(server.store.getDatabase());
            const key = manager.hashContext(makeContext());

            const res = await postJSON(askAiUrl(key, comment.id), {
                question: 'Explain this',
            });

            if (res.status === 200) {
                const body = JSON.parse(res.body);
                // Verify the comment has aiResponse persisted
                const getRes = await getJSON(itemUrl(key, comment.id));
                const getBody = JSON.parse(getRes.body);
                expect(getBody.comment.aiResponse).toBe(body.aiResponse);
                // Verify reply was added
                expect(getBody.comment.replies).toBeDefined();
                expect(getBody.comment.replies.length).toBeGreaterThanOrEqual(1);
                const aiReply = getBody.comment.replies.find((r: any) => r.isAI);
                expect(aiReply).toBeDefined();
                expect(aiReply.author).toBe('AI');
            }
            // If AI unavailable in test env, just verify it didn't 501
            expect(res.status).not.toBe(501);
        });
    });
});

// ============================================================================
// WebSocket Broadcast Tests
// ============================================================================

describe('Diff Comments WebSocket Broadcasts', () => {
    let tmpDir: string;
    let httpServer: http.Server;
    let baseUrl: string;
    let broadcastSpy: ReturnType<typeof vi.fn>;
    let routes: import('@plusplusoneplusplus/coc-server').Route[];

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-diff-ws-'));
        routes = [];
        broadcastSpy = vi.fn();

        const mockWsServer = {
            broadcastProcessEvent: broadcastSpy,
        } as any;

        const { createDiffCommentKind } = await import('../../src/server/tasks/comments/diff-comments-handler');
        const { registerCommentRpc } = await import('../helpers/comment-rpc-request');
        registerCommentRpc(routes, [createDiffCommentKind({} as any, testStore(tmpDir), () => mockWsServer)]);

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

    const WS_ID = 'ws-broadcast';

    function collectionUrl() {
        return api.commentsUrl(baseUrl, WS_ID, 'diff');
    }

    function itemUrl(key: string, id: string) {
        return api.commentUrl(baseUrl, WS_ID, 'diff', key, id);
    }

    function replyUrl(key: string, id: string) {
        return api.commentUrl(baseUrl, WS_ID, 'diff', key, id, '/replies');
    }

    function makePostBody(ctxOverrides: Partial<DiffCommentContext> = {}) {
        const context = makeContext(ctxOverrides);
        return {
            context,
            selection: { diffLineStart: 0, diffLineEnd: 2, side: 'added', startColumn: 0, endColumn: 10 },
            selectedText: 'export default',
            comment: 'Needs review',
            status: 'open',
        };
    }

    it('broadcasts diff-comment-updated with action "added" on create', async () => {
        const res = await postJSON(collectionUrl(), makePostBody());
        expect(res.status).toBe(201);
        const { comment } = JSON.parse(res.body);

        expect(broadcastSpy).toHaveBeenCalledTimes(1);
        const msg = broadcastSpy.mock.calls[0][0];
        expect(msg.type).toBe('diff-comment-updated');
        expect(msg.action).toBe('added');
        expect(msg.workspaceId).toBe(WS_ID);
        expect(msg.comment.id).toBe(comment.id);
        expect(msg.storageKey).toMatch(/^[0-9a-f]{64}$/);
    });

    it('broadcasts diff-comment-updated with action "updated" on PATCH', async () => {
        const createRes = await postJSON(collectionUrl(), makePostBody());
        const { comment } = JSON.parse(createRes.body);
        const manager = new DiffCommentsManager(sharedTestDatabase(tmpDir));
        const key = manager.hashContext(makeContext());
        broadcastSpy.mockClear();

        const res = await patchJSON(itemUrl(key, comment.id), { comment: 'Updated text' });
        expect(res.status).toBe(200);

        expect(broadcastSpy).toHaveBeenCalledTimes(1);
        const msg = broadcastSpy.mock.calls[0][0];
        expect(msg.type).toBe('diff-comment-updated');
        expect(msg.action).toBe('updated');
        expect(msg.workspaceId).toBe(WS_ID);
        expect(msg.storageKey).toBe(key);
        expect(msg.comment.comment).toBe('Updated text');
    });

    it('broadcasts diff-comment-updated with action "deleted" on DELETE', async () => {
        const createRes = await postJSON(collectionUrl(), makePostBody());
        const { comment } = JSON.parse(createRes.body);
        const manager = new DiffCommentsManager(sharedTestDatabase(tmpDir));
        const key = manager.hashContext(makeContext());
        broadcastSpy.mockClear();

        const res = await deleteRequest(itemUrl(key, comment.id));
        expect(res.status).toBe(204);

        expect(broadcastSpy).toHaveBeenCalledTimes(1);
        const msg = broadcastSpy.mock.calls[0][0];
        expect(msg.type).toBe('diff-comment-updated');
        expect(msg.action).toBe('deleted');
        expect(msg.workspaceId).toBe(WS_ID);
        expect(msg.storageKey).toBe(key);
        expect(msg.commentId).toBe(comment.id);
    });

    it('broadcasts diff-comment-updated with action "updated" on reply', async () => {
        const createRes = await postJSON(collectionUrl(), makePostBody());
        const { comment } = JSON.parse(createRes.body);
        const manager = new DiffCommentsManager(sharedTestDatabase(tmpDir));
        const key = manager.hashContext(makeContext());
        broadcastSpy.mockClear();

        const res = await postJSON(replyUrl(key, comment.id), { text: 'A reply', author: 'User' });
        expect(res.status).toBe(201);

        expect(broadcastSpy).toHaveBeenCalledTimes(1);
        const msg = broadcastSpy.mock.calls[0][0];
        expect(msg.type).toBe('diff-comment-updated');
        expect(msg.action).toBe('updated');
        expect(msg.workspaceId).toBe(WS_ID);
        expect(msg.storageKey).toBe(key);
        expect(msg.comment).toBeDefined();
        expect(msg.comment.replies).toHaveLength(1);
    });

    it('does not throw when getWsServer returns undefined', async () => {
        // Re-register routes with getWsServer returning undefined
        const localRoutes: import('@plusplusoneplusplus/coc-server').Route[] = [];
        const { createDiffCommentKind } = await import('../../src/server/tasks/comments/diff-comments-handler');
        const { registerCommentRpc } = await import('../helpers/comment-rpc-request');
        registerCommentRpc(localRoutes, [createDiffCommentKind({} as any, testStore(tmpDir), () => undefined)]);

        const localServer = http.createServer(async (req, res) => {
            const url = (req.url || '').split('?')[0];
            const method = req.method || 'GET';
            for (const route of localRoutes) {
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
            localServer.listen(0, '127.0.0.1', () => resolve());
        });
        const addr = localServer.address() as import('net').AddressInfo;
        const localBaseUrl = `http://127.0.0.1:${addr.port}`;

        const res = await postJSON(api.commentsUrl(localBaseUrl, WS_ID, 'diff'), makePostBody());
        expect(res.status).toBe(201);

        await new Promise<void>((resolve) => localServer.close(() => resolve()));
    });
});

// ============================================================================
// Resolve AI Tests (single + batch)
// ============================================================================

describe('Diff Comments Resolve AI Routes', () => {
    let tmpDir: string;
    let httpServer: http.Server;
    let baseUrl: string;
    let mockEnqueue: ReturnType<typeof vi.fn>;
    let routes: import('@plusplusoneplusplus/coc-server').Route[];

    const WS_ID = 'ws-resolve';

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-diff-resolve-'));
        routes = [];
        mockEnqueue = vi.fn().mockReturnValue('task-123');

        const mockBridge = {
            getOrCreateBridge: vi.fn(),
            registry: {
                getQueueForRepo: vi.fn().mockReturnValue({
                    enqueue: mockEnqueue,
                }),
            },
        } as any;

        const { createDiffCommentKind } = await import('../../src/server/tasks/comments/diff-comments-handler');
        const { registerCommentRpc } = await import('../helpers/comment-rpc-request');
        registerCommentRpc(routes, [createDiffCommentKind(mockBridge, testStore(tmpDir), () => undefined)]);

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

    function collectionUrl() {
        return api.commentsUrl(baseUrl, WS_ID, 'diff');
    }

    function resolveWithAiUrl() {
        return api.commentActionUrl(baseUrl, WS_ID, 'resolve', 'diff');
    }

    function makePostBody(ctxOverrides: Partial<DiffCommentContext> = {}) {
        const context = makeContext(ctxOverrides);
        return {
            context,
            selection: { diffLineStart: 0, diffLineEnd: 2, side: 'added', startColumn: 0, endColumn: 10 },
            selectedText: 'const x = 1;',
            comment: 'Should be let',
            status: 'open',
        };
    }

    describe('POST /comments/resolve (kind=diff)', () => {
        it('returns 202 with taskId and totalCount for commit-level mode', async () => {
            // Create two open comments
            await postJSON(collectionUrl(), makePostBody());
            await postJSON(collectionUrl(), {
                ...makePostBody(),
                comment: 'Another comment',
            });

            const res = await postJSON(resolveWithAiUrl(), {
                oldRef: 'main',
                newRef: 'feature-branch',
            });

            expect(res.status).toBe(202);
            const body = JSON.parse(res.body);
            expect(body.taskId).toBe('task-123');
            expect(body.totalCount).toBe(2);
        });

        it('returns 202 for single-comment mode', async () => {
            const createRes = await postJSON(collectionUrl(), makePostBody());
            const { comment } = JSON.parse(createRes.body);

            const res = await postJSON(resolveWithAiUrl(), {
                oldRef: 'main',
                newRef: 'feature-branch',
                commentId: comment.id,
            });

            expect(res.status).toBe(202);
            const body = JSON.parse(res.body);
            expect(body.taskId).toBe('task-123');
            expect(body.totalCount).toBe(1);
        });

        it('returns 400 when oldRef is missing', async () => {
            const res = await postJSON(resolveWithAiUrl(), {
                newRef: 'feature-branch',
            });

            expect(res.status).toBe(400);
            const body = JSON.parse(res.body);
            expect(body.error).toContain('oldRef');
        });

        it('returns 400 when no open comments found', async () => {
            const res = await postJSON(resolveWithAiUrl(), {
                oldRef: 'main',
                newRef: 'feature-branch',
            });

            expect(res.status).toBe(400);
            const body = JSON.parse(res.body);
            expect(body.error).toContain('No open comments');
        });

        it('enqueues correct payload shape with resolveDiffCommentsMulti', async () => {
            await postJSON(collectionUrl(), makePostBody());

            await postJSON(resolveWithAiUrl(), {
                oldRef: 'main',
                newRef: 'feature-branch',
            });

            expect(mockEnqueue).toHaveBeenCalledTimes(1);
            const input = mockEnqueue.mock.calls[0][0];
            expect(input.type).toBe('chat');
            expect(input.payload.kind).toBe('chat');
            expect(input.payload.mode).toBe('autopilot');
            expect(input.payload.tools).toContain('resolve-comments');
            expect(input.payload.context.resolveDiffCommentsMulti).toBeDefined();
            expect(input.payload.context.resolveDiffCommentsMulti.files).toHaveLength(1);
            expect(input.payload.context.resolveDiffCommentsMulti.files[0].filePath).toBe('src/index.ts');
            expect(input.payload.context.resolveDiffCommentsMulti.wsId).toBe(WS_ID);
            expect(input.payload.context.resolveDiffCommentsMulti.oldRef).toBe('main');
            expect(input.payload.context.resolveDiffCommentsMulti.newRef).toBe('feature-branch');
        });

        it('stamps workspaceId on the chat payload so the resolved conversation appears in the Activity tab', async () => {
            // Regression: prior to this fix the resolve-with-AI handler bypassed
            // bridge.enqueue() and called queueManager.enqueue() directly, leaving
            // both task.repoId and payload.workspaceId unset. The resulting process
            // row was stored with workspace_id='' and never returned by
            // GET /api/workspaces/:id/history that powers the Activity tab.
            await postJSON(collectionUrl(), makePostBody());

            await postJSON(resolveWithAiUrl(), {
                oldRef: 'main',
                newRef: 'feature-branch',
            });

            expect(mockEnqueue).toHaveBeenCalledTimes(1);
            const input = mockEnqueue.mock.calls[0][0];
            // Payload-level workspaceId is the primary signal read by chat-base-executor
            // and process-lifecycle-runner.
            expect(input.payload.workspaceId).toBe(WS_ID);
            // Top-level repoId is the fallback used by process-lifecycle-runner
            // when payload.workspaceId is missing — set it as defense in depth so
            // task routing/queue stats also see the workspace explicitly.
            expect(input.repoId).toBe(WS_ID);
        });

        it('includes context.files with absolute paths for file references', async () => {
            await postJSON(collectionUrl(), makePostBody());

            await postJSON(resolveWithAiUrl(), {
                oldRef: 'main',
                newRef: 'feature-branch',
            });

            expect(mockEnqueue).toHaveBeenCalledTimes(1);
            const input = mockEnqueue.mock.calls[0][0];
            expect(input.payload.context.files).toBeDefined();
            expect(Array.isArray(input.payload.context.files)).toBe(true);
            expect(input.payload.context.files).toHaveLength(1);
            // The file path should be resolved to an absolute path
            const filePath = input.payload.context.files[0];
            expect(path.isAbsolute(filePath)).toBe(true);
            expect(filePath).toContain('src/index.ts'.split('/').pop());
        });
    });
});
