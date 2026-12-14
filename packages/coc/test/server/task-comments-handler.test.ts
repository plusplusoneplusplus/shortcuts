/**
 * Comprehensive tests for the task comments REST API:
 * - TaskCommentsManager unit tests (CRUD, hashing, storage)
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
import { TaskCommentsManager } from '../../src/server/tasks/comments/task-comments-handler';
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

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-comments-unit-'));
        manager = new TaskCommentsManager(sharedTestDatabase(tmpDir), tmpDir);
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // -- File Path Hashing --

    describe('File Path Hashing', () => {
        it('generates consistent hashes for same path', () => {
            const hash1 = manager.hashFilePath('feature/task1.md');
            const hash2 = manager.hashFilePath('feature/task1.md');
            expect(hash1).toBe(hash2);
        });

        it('generates different hashes for different paths', () => {
            const hash1 = manager.hashFilePath('feature/task1.md');
            const hash2 = manager.hashFilePath('feature/task2.md');
            expect(hash1).not.toBe(hash2);
        });

        it('handles special characters in paths', () => {
            const hash = manager.hashFilePath('path/with spaces/file (1).md');
            expect(hash).toBeTruthy();
            expect(hash).toHaveLength(64); // SHA-256 hex length
        });

        it('handles absolute paths', () => {
            const hash = manager.hashFilePath('/Users/test/project/task.md');
            expect(hash).toHaveLength(64);
        });

        it('produces hex string output', () => {
            const hash = manager.hashFilePath('test.md');
            expect(hash).toMatch(/^[0-9a-f]{64}$/);
        });
    });

    // -- Comment CRUD Operations --

    describe('Comment CRUD Operations', () => {
        it('creates a new comment with generated ID and timestamps', async () => {
            const data = makeCommentData();
            const comment = await manager.addComment('ws1', 'task.md', data);
            expect(comment.id).toBeTruthy();
            expect(comment.id).toMatch(/^[0-9a-f]{8}-/); // UUID format
            expect(comment.createdAt).toBeTruthy();
            expect(comment.updatedAt).toBeTruthy();
            expect(comment.comment).toBe('This needs clarification');
            expect(comment.status).toBe('open');
        });

        it('retrieves all comments for a file', async () => {
            await manager.addComment('ws1', 'task.md', makeCommentData({ comment: 'First' }));
            await manager.addComment('ws1', 'task.md', makeCommentData({ comment: 'Second' }));
            const comments = await manager.getComments('ws1', 'task.md');
            expect(comments).toHaveLength(2);
            expect(comments[0].comment).toBe('First');
            expect(comments[1].comment).toBe('Second');
        });

        it('returns empty array for file with no comments', async () => {
            const comments = await manager.getComments('ws1', 'nonexistent.md');
            expect(comments).toEqual([]);
        });

        it('updates comment fields and timestamp', async () => {
            const created = await manager.addComment('ws1', 'task.md', makeCommentData());
            const originalUpdatedAt = created.updatedAt;

            // Small delay to ensure timestamp changes
            await new Promise(r => setTimeout(r, 10));

            const updated = await manager.updateComment('ws1', 'task.md', created.id, {
                comment: 'Updated text',
                status: 'resolved',
            });
            expect(updated).not.toBeNull();
            expect(updated!.comment).toBe('Updated text');
            expect(updated!.status).toBe('resolved');
            expect(updated!.updatedAt).not.toBe(originalUpdatedAt);
        });

        it('does not update createdAt timestamp', async () => {
            const created = await manager.addComment('ws1', 'task.md', makeCommentData());
            await new Promise(r => setTimeout(r, 10));
            const updated = await manager.updateComment('ws1', 'task.md', created.id, {
                comment: 'Changed',
            });
            expect(updated!.createdAt).toBe(created.createdAt);
        });

        it('does not allow updating id via updates object', async () => {
            const created = await manager.addComment('ws1', 'task.md', makeCommentData());
            const updated = await manager.updateComment('ws1', 'task.md', created.id, {
                id: 'hacked-id',
            } as any);
            expect(updated!.id).toBe(created.id);
        });

        it('deletes a comment by ID', async () => {
            const c1 = await manager.addComment('ws1', 'task.md', makeCommentData({ comment: 'Keep' }));
            const c2 = await manager.addComment('ws1', 'task.md', makeCommentData({ comment: 'Delete' }));
            const deleted = await manager.deleteComment('ws1', 'task.md', c2.id);
            expect(deleted).toBe(true);
            const remaining = await manager.getComments('ws1', 'task.md');
            expect(remaining).toHaveLength(1);
            expect(remaining[0].id).toBe(c1.id);
        });

        it('returns false when deleting non-existent comment', async () => {
            const deleted = await manager.deleteComment('ws1', 'task.md', 'nonexistent-id');
            expect(deleted).toBe(false);
        });

        it('gets single comment by ID', async () => {
            const created = await manager.addComment('ws1', 'task.md', makeCommentData());
            const found = await manager.getComment('ws1', 'task.md', created.id);
            expect(found).not.toBeNull();
            expect(found!.id).toBe(created.id);
            expect(found!.comment).toBe(created.comment);
        });

        it('returns null for non-existent comment', async () => {
            const found = await manager.getComment('ws1', 'task.md', 'nonexistent');
            expect(found).toBeNull();
        });

        it('stores comment without status (caller must provide or default)', async () => {
            const dataWithoutStatus = {
                filePath: 'feature/task1.md',
                selection: { startLine: 1, startColumn: 0, endLine: 1, endColumn: 10 },
                selectedText: '# Task One',
                comment: 'No status provided',
            } as any;
            const comment = await manager.addComment('ws1', 'task.md', dataWithoutStatus);
            expect(comment.id).toBeTruthy();
            expect(comment.comment).toBe('No status provided');
            expect(comment.status).toBeUndefined();
        });

        it('deletes all comments for a task file', async () => {
            await manager.addComment('ws1', 'task.md', makeCommentData());
            await manager.addComment('ws1', 'task.md', makeCommentData());
            await manager.deleteAllComments('ws1', 'task.md');
            const comments = await manager.getComments('ws1', 'task.md');
            expect(comments).toEqual([]);
        });
    });

    // -- Storage and Persistence --

    describe('Storage and Persistence', () => {
        it('persists comments across manager instances', async () => {
            await manager.addComment('ws1', 'task.md', makeCommentData());
            // Verify by creating a new manager pointing to the same dir
            const manager2 = new TaskCommentsManager(sharedTestDatabase(tmpDir), tmpDir);
            const comments = await manager2.getComments('ws1', 'task.md');
            expect(comments).toHaveLength(1);
        });

        it('imports legacy comment files once and keeps them as a backup folder', async () => {
            const wsDir = path.join(tmpDir, 'repos', 'ws1', 'tasks-comments');
            fs.mkdirSync(wsDir, { recursive: true });
            const legacy = { ...makeCommentData({ comment: 'From file' }), id: 'legacy-1', createdAt: 't', updatedAt: 't' };
            fs.writeFileSync(path.join(wsDir, `${manager.hashFilePath('task.md')}.json`), JSON.stringify({ comments: [legacy], settings: {} }), 'utf8');

            expect((await manager.getComments('ws1', 'task.md')).map(c => c.comment)).toEqual(['From file']);
            expect(fs.existsSync(wsDir)).toBe(false);
            expect(fs.existsSync(`${wsDir}.imported`)).toBe(true);

            await manager.deleteAllComments('ws1', 'task.md');
            const fresh = new TaskCommentsManager(sharedTestDatabase(tmpDir), tmpDir);
            expect(await fresh.getComments('ws1', 'task.md')).toEqual([]);
        });

        it('maintains comment order', async () => {
            await manager.addComment('ws1', 'task.md', makeCommentData({ comment: 'A' }));
            await manager.addComment('ws1', 'task.md', makeCommentData({ comment: 'B' }));
            await manager.addComment('ws1', 'task.md', makeCommentData({ comment: 'C' }));
            const comments = await manager.getComments('ws1', 'task.md');
            expect(comments.map(c => c.comment)).toEqual(['A', 'B', 'C']);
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
        it('handles corrupted JSON gracefully', async () => {
            const hash = manager.hashFilePath('task.md');
            const wsDir = path.join(tmpDir, 'repos', 'ws1', 'tasks-comments');
            fs.mkdirSync(wsDir, { recursive: true });
            fs.writeFileSync(path.join(wsDir, `${hash}.json`), '{{invalid json', 'utf8');
            const comments = await manager.getComments('ws1', 'task.md');
            expect(comments).toEqual([]);
        });

        it('handles missing comments field in storage', async () => {
            const hash = manager.hashFilePath('task.md');
            const wsDir = path.join(tmpDir, 'repos', 'ws1', 'tasks-comments');
            fs.mkdirSync(wsDir, { recursive: true });
            fs.writeFileSync(path.join(wsDir, `${hash}.json`), JSON.stringify({ settings: {} }), 'utf8');
            const comments = await manager.getComments('ws1', 'task.md');
            expect(comments).toEqual([]);
        });

        it('deleteAllComments is safe for non-existent file', async () => {
            // Should not throw
            await manager.deleteAllComments('ws1', 'nonexistent.md');
        });
    });

    // -- getCommentCounts --

    describe('getCommentCounts', () => {
        it('returns empty object for workspace with no comments', async () => {
            const counts = await manager.getCommentCounts('ws1');
            expect(counts).toEqual({});
        });

        it('returns counts for multiple files', async () => {
            await manager.addComment('ws1', 'task1.md', makeCommentData({ filePath: 'task1.md', comment: 'A' }));
            await manager.addComment('ws1', 'task1.md', makeCommentData({ filePath: 'task1.md', comment: 'B' }));
            await manager.addComment('ws1', 'task2.md', makeCommentData({ filePath: 'task2.md', comment: 'C' }));
            const counts = await manager.getCommentCounts('ws1');
            expect(counts['task1.md']).toBe(2);
            expect(counts['task2.md']).toBe(1);
        });

        it('isolates counts per workspace', async () => {
            await manager.addComment('ws1', 'task.md', makeCommentData({ filePath: 'task.md', comment: 'WS1' }));
            await manager.addComment('ws2', 'task.md', makeCommentData({ filePath: 'task.md', comment: 'WS2' }));
            await manager.addComment('ws2', 'task.md', makeCommentData({ filePath: 'task.md', comment: 'WS2b' }));
            const counts1 = await manager.getCommentCounts('ws1');
            const counts2 = await manager.getCommentCounts('ws2');
            expect(counts1['task.md']).toBe(1);
            expect(counts2['task.md']).toBe(2);
        });

        it('skips corrupted legacy JSON files on import', async () => {
            const wsDir = path.join(tmpDir, 'repos', 'ws1', 'tasks-comments');
            fs.mkdirSync(wsDir, { recursive: true });
            fs.writeFileSync(path.join(wsDir, 'bad.json'), '{{broken', 'utf8');
            await manager.addComment('ws1', 'good.md', makeCommentData({ filePath: 'good.md' }));
            const counts = await manager.getCommentCounts('ws1');
            expect(counts['good.md']).toBe(1);
            expect(Object.keys(counts)).toHaveLength(1);
        });

        it('skips files with empty comments array', async () => {
            const wsDir = path.join(tmpDir, 'repos', 'ws1', 'tasks-comments');
            fs.mkdirSync(wsDir, { recursive: true });
            fs.writeFileSync(path.join(wsDir, 'empty.json'), JSON.stringify({ comments: [], settings: {} }), 'utf8');
            const counts = await manager.getCommentCounts('ws1');
            expect(Object.keys(counts)).toHaveLength(0);
        });
    });

    // -- Reply Operations --

    describe('Reply Operations', () => {
        it('adds a reply to a comment', async () => {
            const comment = await manager.addComment('ws1', 'task.md', makeCommentData());
            const reply = await manager.addReply('ws1', 'task.md', comment.id, {
                author: 'Bob',
                text: 'Good point!',
            });
            expect(reply).not.toBeNull();
            expect(reply!.id).toMatch(/^[0-9a-f]{8}-/);
            expect(reply!.author).toBe('Bob');
            expect(reply!.text).toBe('Good point!');
            expect(reply!.createdAt).toBeTruthy();
        });

        it('stores reply on the comment', async () => {
            const comment = await manager.addComment('ws1', 'task.md', makeCommentData());
            await manager.addReply('ws1', 'task.md', comment.id, {
                author: 'Bob',
                text: 'Reply 1',
            });
            const updated = await manager.getComment('ws1', 'task.md', comment.id);
            expect(updated!.replies).toHaveLength(1);
            expect(updated!.replies![0].text).toBe('Reply 1');
        });

        it('adds multiple replies in order', async () => {
            const comment = await manager.addComment('ws1', 'task.md', makeCommentData());
            await manager.addReply('ws1', 'task.md', comment.id, { author: 'A', text: 'First' });
            await manager.addReply('ws1', 'task.md', comment.id, { author: 'B', text: 'Second' });
            const updated = await manager.getComment('ws1', 'task.md', comment.id);
            expect(updated!.replies).toHaveLength(2);
            expect(updated!.replies![0].text).toBe('First');
            expect(updated!.replies![1].text).toBe('Second');
        });

        it('returns null for non-existent comment', async () => {
            const result = await manager.addReply('ws1', 'task.md', 'nonexistent', {
                author: 'A',
                text: 'Test',
            });
            expect(result).toBeNull();
        });

        it('marks AI replies', async () => {
            const comment = await manager.addComment('ws1', 'task.md', makeCommentData());
            const reply = await manager.addReply('ws1', 'task.md', comment.id, {
                author: 'AI',
                text: 'AI response',
                isAI: true,
            });
            expect(reply!.isAI).toBe(true);
        });

        it('updates comment timestamp when adding reply', async () => {
            const comment = await manager.addComment('ws1', 'task.md', makeCommentData());
            const originalUpdatedAt = comment.updatedAt;
            await new Promise(r => setTimeout(r, 10));
            await manager.addReply('ws1', 'task.md', comment.id, {
                author: 'Bob',
                text: 'Reply',
            });
            const updated = await manager.getComment('ws1', 'task.md', comment.id);
            expect(updated!.updatedAt).not.toBe(originalUpdatedAt);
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
            // Manually write a file under the legacy hash key
            const legacyPath = '.vscode/tasks/feature/plan.md';
            const legacyHash = manager.hashFilePath(legacyPath);
            const wsDir = path.join(tmpDir, 'repos', 'ws1', 'tasks-comments');
            fs.mkdirSync(wsDir, { recursive: true });
            const legacyStorage = {
                comments: [{
                    id: 'legacy-id',
                    filePath: legacyPath,
                    selection: { startLine: 1, startColumn: 0, endLine: 1, endColumn: 10 },
                    selectedText: '# Legacy',
                    comment: 'Legacy comment',
                    status: 'open',
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                }],
                settings: { showResolved: true, highlightColor: '#ffeb3b' },
            };
            fs.writeFileSync(path.join(wsDir, `${legacyHash}.json`), JSON.stringify(legacyStorage), 'utf8');

            // Also manually write a file under the new hash key
            const newHash = manager.hashFilePath('feature/plan.md');
            const newStorage = {
                comments: [{
                    id: 'new-id',
                    filePath: 'feature/plan.md',
                    selection: { startLine: 1, startColumn: 0, endLine: 1, endColumn: 10 },
                    selectedText: '# New',
                    comment: 'New comment',
                    status: 'open',
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                }],
                settings: { showResolved: true, highlightColor: '#ffeb3b' },
            };
            fs.writeFileSync(path.join(wsDir, `${newHash}.json`), JSON.stringify(newStorage), 'utf8');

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

            const found = await manager.getComment('ws1', 'feature/task.md', created.id);
            expect(found).not.toBeNull();
            expect(found!.comment).toBe('Findme');
        });

        it('deleteComment works with legacy fallback and migrates', async () => {
            const legacyPath = '.vscode/tasks/feature/task.md';
            const c1 = await manager.addComment('ws1', legacyPath, makeCommentData({ comment: 'Keep' }));
            await manager.addComment('ws1', legacyPath, makeCommentData({ comment: 'Remove' }));

            const comments = await manager.getComments('ws1', 'feature/task.md');
            const toDelete = comments.find(c => c.comment === 'Remove')!;
            const deleted = await manager.deleteComment('ws1', 'feature/task.md', toDelete.id);
            expect(deleted).toBe(true);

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
        it('returns empty array for task with no comments', async () => {
            const res = await getJSON(commentsUrl());
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.comments).toEqual([]);
        });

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

        it('returns JSON content type', async () => {
            const res = await getJSON(commentsUrl());
            expect(res.headers['content-type']).toContain('application/json');
        });

        it('includes CORS headers', async () => {
            const res = await getJSON(commentsUrl());
            // AC-02: no wildcard ACAO; a no-Origin request gets no ACAO header.
            expect(res.headers['access-control-allow-origin']).toBeUndefined();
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

        it('generates UUID for new comment', async () => {
            const res = await postJSON(commentsUrl(), makeCommentData());
            const body = JSON.parse(res.body);
            expect(body.comment.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
        });

        it('sets createdAt and updatedAt timestamps', async () => {
            const res = await postJSON(commentsUrl(), makeCommentData());
            const body = JSON.parse(res.body);
            expect(body.comment.createdAt).toBeTruthy();
            expect(body.comment.updatedAt).toBeTruthy();
            // Timestamps should be valid ISO strings
            expect(new Date(body.comment.createdAt).toISOString()).toBe(body.comment.createdAt);
        });

        it('returns 400 for missing required fields', async () => {
            const res = await postJSON(commentsUrl(), { comment: 'Only comment' });
            expect(res.status).toBe(400);
            const body = JSON.parse(res.body);
            expect(body.error).toContain('Missing required field');
        });

        it('returns 400 for missing filePath', async () => {
            const data = { ...makeCommentData() };
            delete (data as any).filePath;
            const res = await postJSON(commentsUrl(), data);
            expect(res.status).toBe(400);
            expect(JSON.parse(res.body).error).toContain('filePath');
        });

        it('returns 400 for missing selection', async () => {
            const data = { ...makeCommentData() };
            delete (data as any).selection;
            const res = await postJSON(commentsUrl(), data);
            expect(res.status).toBe(400);
            expect(JSON.parse(res.body).error).toContain('selection');
        });

        it('returns 400 for invalid JSON', async () => {
            const res = await request(commentsUrl(), {
                method: 'POST',
                body: '{{invalid',
                headers: { 'Content-Type': 'application/json' },
            });
            expect(res.status).toBe(400);
        });

        it('preserves optional fields (author, tags)', async () => {
            const data = makeCommentData({ author: 'tester', tags: ['bug', 'priority'] } as any);
            const res = await postJSON(commentsUrl(), data);
            const body = JSON.parse(res.body);
            expect(body.comment.author).toBe('tester');
            expect(body.comment.tags).toEqual(['bug', 'priority']);
        });

        it('defaults status to open when not provided', async () => {
            const { status: _, ...dataWithoutStatus } = makeCommentData();
            const res = await postJSON(commentsUrl(), dataWithoutStatus);
            expect(res.status).toBe(201);
            const body = JSON.parse(res.body);
            expect(body.comment.status).toBe('open');
        });

        it('accepts explicit status when provided', async () => {
            const res = await postJSON(commentsUrl(), makeCommentData({ status: 'resolved' }));
            expect(res.status).toBe(201);
            const body = JSON.parse(res.body);
            expect(body.comment.status).toBe('resolved');
        });

        it('defaults status to open for client-style payload (no status, with category)', async () => {
            const clientPayload = {
                filePath: 'feature/task1.md',
                selection: { startLine: 3, startColumn: 1, endLine: 3, endColumn: 20 },
                selectedText: 'Some selected text',
                comment: 'A review comment',
                category: 'suggestion',
            };
            const res = await postJSON(commentsUrl(), clientPayload);
            expect(res.status).toBe(201);
            const body = JSON.parse(res.body);
            expect(body.comment.status).toBe('open');
            expect(body.comment.category).toBe('suggestion');
            expect(body.comment.comment).toBe('A review comment');
        });

        it('creates comment with anchor data and no status', async () => {
            const payload = {
                filePath: 'feature/task1.md',
                selection: { startLine: 1, startColumn: 1, endLine: 2, endColumn: 5 },
                selectedText: 'Test anchor',
                comment: 'Anchored comment',
                anchor: {
                    selectedText: 'Test anchor',
                    contextBefore: 'before text',
                    contextAfter: 'after text',
                    originalLine: 1,
                    textHash: 'abc123',
                },
            };
            const res = await postJSON(commentsUrl(), payload);
            expect(res.status).toBe(201);
            const body = JSON.parse(res.body);
            expect(body.comment.status).toBe('open');
            expect(body.comment.anchor).toBeDefined();
            expect(body.comment.anchor.selectedText).toBe('Test anchor');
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

        it('updates updatedAt timestamp', async () => {
            const createRes = await postJSON(commentsUrl(), makeCommentData());
            const { comment } = JSON.parse(createRes.body);
            await new Promise(r => setTimeout(r, 10));
            const res = await patchJSON(commentUrl(comment.id), { comment: 'Changed' });
            const body = JSON.parse(res.body);
            expect(body.comment.updatedAt).not.toBe(comment.updatedAt);
        });

        it('preserves non-updated fields', async () => {
            const createRes = await postJSON(commentsUrl(), makeCommentData());
            const { comment } = JSON.parse(createRes.body);
            const res = await patchJSON(commentUrl(comment.id), { status: 'resolved' });
            const body = JSON.parse(res.body);
            expect(body.comment.comment).toBe('This needs clarification');
            expect(body.comment.selectedText).toBe('# Task One');
        });

        it('does not allow updating id or createdAt', async () => {
            const createRes = await postJSON(commentsUrl(), makeCommentData());
            const { comment } = JSON.parse(createRes.body);
            const res = await patchJSON(commentUrl(comment.id), {
                id: 'hacked-id',
                createdAt: '2000-01-01T00:00:00.000Z',
            });
            const body = JSON.parse(res.body);
            expect(body.comment.id).toBe(comment.id);
            expect(body.comment.createdAt).toBe(comment.createdAt);
        });

        it('returns 404 for non-existent comment', async () => {
            const res = await patchJSON(commentUrl('00000000-0000-0000-0000-000000000000'), {
                comment: 'Updated',
            });
            expect(res.status).toBe(404);
        });

        it('returns 400 for invalid JSON', async () => {
            const createRes = await postJSON(commentsUrl(), makeCommentData());
            const { comment } = JSON.parse(createRes.body);
            const res = await request(commentUrl(comment.id), {
                method: 'PATCH',
                body: 'not-json',
                headers: { 'Content-Type': 'application/json' },
            });
            expect(res.status).toBe(400);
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

        it('accepts valid workspace IDs with hyphens and underscores', async () => {
            const res = await getJSON(api.commentsUrl(baseUrl, 'my-workspace_01', 'file', 'task.md'));
            expect(res.status).toBe(200);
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

        it('returns empty counts for workspace with no comments', async () => {
            const res = await getJSON(countsUrl());
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.counts).toEqual({});
        });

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

        it('returns 400 when text is missing', async () => {
            const createRes = await postJSON(commentsUrl(), makeCommentData());
            const commentId = JSON.parse(createRes.body).comment.id;

            const replyRes = await postJSON(
                commentUrl(commentId, TASK_PATH, '/replies'),
                { author: 'Bob' }
            );
            expect(replyRes.status).toBe(400);
        });

        it('defaults author to Anonymous', async () => {
            const createRes = await postJSON(commentsUrl(), makeCommentData());
            const commentId = JSON.parse(createRes.body).comment.id;

            const replyRes = await postJSON(
                commentUrl(commentId, TASK_PATH, '/replies'),
                { text: 'No author' }
            );
            const reply = JSON.parse(replyRes.body).reply;
            expect(reply.author).toBe('Anonymous');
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
        const { registerCommentRoutes } = await import('../../src/server/comments/comment-ops');
        registerCommentRoutes(routes, [createTaskCommentKind(tmpDir, mockBridge, { getDatabase: () => sharedTestDatabase(tmpDir), getWorkspaces: async () => [] } as any)]);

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

        it('returns 202 with taskId when open comments exist', async () => {
            await postJSON(commentsUrl(), makeCommentData());

            const res = await postJSON(batchResolveUrl(), {
                documentContent: '# Task One\nSome content',
            });

            expect(res.status).toBe(202);
            const body = JSON.parse(res.body);
            expect(body.taskId).toBe('task-456');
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

        it('resolves only the named comment when commentId is given', async () => {
            const first = JSON.parse((await postJSON(commentsUrl(), makeCommentData())).body).comment;
            await postJSON(commentsUrl(), makeCommentData({ comment: 'Other' }));

            const res = await postJSON(batchResolveUrl(), { documentContent: '# Task One', commentId: first.id });

            expect(res.status).toBe(202);
            const input = mockEnqueue.mock.calls[0][0];
            expect(input.payload.context.resolveComments.commentIds).toEqual([first.id]);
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
