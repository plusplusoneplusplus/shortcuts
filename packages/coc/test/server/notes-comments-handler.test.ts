/**
 * Comprehensive tests for the Notes Comments REST API endpoints:
 * sidecar CRUD for threads and comments.
 *
 * Uses port 0 (OS-assigned) for test isolation.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createExecutionServer } from '../../src/server/index';
import { SqliteProcessStore, getRepoDataPath } from '@plusplusoneplusplus/forge';
import type { ExecutionServer } from '../../src/server/types';

// ============================================================================
// Request Helpers
// ============================================================================

function request(
    reqUrl: string,
    options: http.RequestOptions = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    return new Promise((resolve, reject) => {
        const req = http.request(reqUrl, { agent: false, ...options }, (res) => {
            let body = '';
            res.on('data', (chunk) => (body += chunk));
            res.on('end', () =>
                resolve({ status: res.statusCode!, headers: res.headers, body }),
            );
        });
        req.on('error', reject);
        if ((options as any).body) {
            req.write((options as any).body);
        }
        req.end();
    });
}

function postJSON(
    reqUrl: string,
    data: unknown,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    const body = JSON.stringify(data);
    return request(reqUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        body,
    } as any);
}

function putJSON(
    reqUrl: string,
    data: unknown,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    const body = JSON.stringify(data);
    return request(reqUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        body,
    } as any);
}

function patchJSON(
    reqUrl: string,
    data: unknown,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    const body = JSON.stringify(data);
    return request(reqUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        body,
    } as any);
}

function deleteRequest(
    reqUrl: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    return request(reqUrl, { method: 'DELETE' });
}

// ============================================================================
// Tests
// ============================================================================

describe('Notes Comments Handler', () => {
    let server: ExecutionServer | undefined;
    let dataDir: string;
    let workspaceDir: string;
    let wsId: string;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-comments-test-'));
        workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-comments-ws-'));
        wsId = 'test-ws-' + Date.now();
    });

    afterEach(async () => {
        if (server) {
            await server.close();
            server = undefined;
        }
        fs.rmSync(dataDir, { recursive: true, force: true });
        fs.rmSync(workspaceDir, { recursive: true, force: true });
    });

    async function startServer(): Promise<ExecutionServer> {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        server = await createExecutionServer({ port: 0, host: '127.0.0.1', store, dataDir });
        // The display URL uses localhost; connect directly to the bound address.
        return { ...server, url: `http://${server.host}:${server.port}` };
    }

    async function registerWorkspace(srv: ExecutionServer, rootPath: string): Promise<string> {
        const res = await postJSON(`${srv.url}/api/workspaces`, {
            id: wsId,
            name: 'Test Workspace',
            rootPath,
        });
        expect(res.status).toBe(201);
        return wsId;
    }

    function commentsUrl(srv: ExecutionServer, subpath: string = '', query: string = ''): string {
        const base = `${srv.url}/api/workspaces/${wsId}/notes/comments`;
        const full = subpath ? `${base}/${subpath}` : base;
        return query ? `${full}?${query}` : full;
    }

    async function createThread(
        srv: ExecutionServer,
        notePath: string = 'page.md',
        content: string = 'First comment',
        anchor = { quotedText: 'hello', prefix: '', suffix: '' },
    ) {
        const res = await postJSON(commentsUrl(srv, 'thread'), {
            path: notePath,
            thread: { anchor, comments: [{ content }] },
        });
        expect(res.status).toBe(201);
        return JSON.parse(res.body).thread;
    }

    it('uses a fresh IPv4 loopback connection for every request', async () => {
        const srv = await startServer();
        expect(srv.host).toBe('127.0.0.1');
        expect(new URL(srv.url).hostname).toBe(srv.host);
        const addresses: (string | undefined)[] = [];
        srv.server.on('connection', socket => { addresses.push(socket.remoteAddress); });

        await registerWorkspace(srv, workspaceDir);
        const url = commentsUrl(srv, '', 'path=page.md');
        expect((await request(url)).status).toBe(200);
        expect((await request(url)).status).toBe(200);
        expect(addresses).toEqual(['127.0.0.1', '127.0.0.1', '127.0.0.1']);
    });

    // ========================================================================
    // 1. GET returns empty threads for note with no comments
    // ========================================================================
    it('GET returns empty threads for note with no comments', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        const res = await request(commentsUrl(srv, '', 'path=page.md'));
        expect(res.status).toBe(200);
        const data = JSON.parse(res.body);
        expect(data).toEqual({ version: 1, threads: {} });
    });

    // ========================================================================
    // 2. POST creates a thread, GET returns it
    // ========================================================================
    it('POST creates a thread, GET returns it', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        const thread = await createThread(srv);
        expect(thread.id).toBeDefined();
        expect(thread.status).toBe('open');
        expect(thread.comments).toHaveLength(1);
        expect(thread.comments[0].id).toBeDefined();
        expect(thread.comments[0].content).toBe('First comment');
        expect(thread.createdAt).toBeDefined();
        expect(thread.anchor.quotedText).toBe('hello');

        const getRes = await request(commentsUrl(srv, '', 'path=page.md'));
        expect(getRes.status).toBe(200);
        const sidecar = JSON.parse(getRes.body);
        expect(sidecar.threads[thread.id]).toBeDefined();
        expect(sidecar.threads[thread.id].comments).toHaveLength(1);
    });

    // ========================================================================
    // 3. POST adds a comment to a thread
    // ========================================================================
    it('POST adds a comment to a thread', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        const thread = await createThread(srv);
        const addRes = await postJSON(commentsUrl(srv, `thread/${thread.id}/comment`), {
            path: 'page.md',
            content: 'Reply',
        });
        expect(addRes.status).toBe(201);
        const { comment } = JSON.parse(addRes.body);
        expect(comment.id).toBeDefined();
        expect(comment.content).toBe('Reply');

        const getRes = await request(commentsUrl(srv, '', 'path=page.md'));
        const sidecar = JSON.parse(getRes.body);
        expect(sidecar.threads[thread.id].comments).toHaveLength(2);
    });

    // ========================================================================
    // 4. PATCH resolves a thread, PATCH reopens it
    // ========================================================================
    it('PATCH resolves a thread, PATCH reopens it', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        const thread = await createThread(srv);

        // Resolve
        const resolveRes = await patchJSON(commentsUrl(srv, `thread/${thread.id}`), {
            path: 'page.md',
            status: 'resolved',
        });
        expect(resolveRes.status).toBe(200);
        const resolved = JSON.parse(resolveRes.body).thread;
        expect(resolved.status).toBe('resolved');
        expect(resolved.resolvedAt).toBeDefined();

        // Reopen
        const reopenRes = await patchJSON(commentsUrl(srv, `thread/${thread.id}`), {
            path: 'page.md',
            status: 'open',
        });
        expect(reopenRes.status).toBe(200);
        const reopened = JSON.parse(reopenRes.body).thread;
        expect(reopened.status).toBe('open');
        expect(reopened.resolvedAt).toBeUndefined();
    });

    // ========================================================================
    // 5. PATCH edits a comment
    // ========================================================================
    it('PATCH edits a comment', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        const thread = await createThread(srv);
        const commentId = thread.comments[0].id;

        const editRes = await patchJSON(commentsUrl(srv, `thread/${thread.id}/comment/${commentId}`), {
            path: 'page.md',
            content: 'Edited',
        });
        expect(editRes.status).toBe(200);
        const edited = JSON.parse(editRes.body).comment;
        expect(edited.content).toBe('Edited');
        expect(edited.updatedAt).toBeDefined();
    });

    // ========================================================================
    // 6. DELETE removes a comment
    // ========================================================================
    it('DELETE removes a comment', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        const thread = await createThread(srv);
        // Add a second comment
        const addRes = await postJSON(commentsUrl(srv, `thread/${thread.id}/comment`), {
            path: 'page.md',
            content: 'Second',
        });
        const secondComment = JSON.parse(addRes.body).comment;

        // Delete first comment
        const delRes = await deleteRequest(
            commentsUrl(srv, `thread/${thread.id}/comment/${thread.comments[0].id}`, 'path=page.md'),
        );
        expect(delRes.status).toBe(204);

        // Verify only second comment remains
        const getRes = await request(commentsUrl(srv, '', 'path=page.md'));
        const sidecar = JSON.parse(getRes.body);
        expect(sidecar.threads[thread.id].comments).toHaveLength(1);
        expect(sidecar.threads[thread.id].comments[0].id).toBe(secondComment.id);
    });

    // ========================================================================
    // 7. DELETE removes a thread
    // ========================================================================
    it('DELETE removes a thread', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        const thread = await createThread(srv);

        const delRes = await deleteRequest(
            commentsUrl(srv, `thread/${thread.id}`, 'path=page.md'),
        );
        expect(delRes.status).toBe(204);

        const getRes = await request(commentsUrl(srv, '', 'path=page.md'));
        const sidecar = JSON.parse(getRes.body);
        expect(sidecar.threads).toEqual({});
    });

    // ========================================================================
    // 8. 404 when thread does not exist
    // ========================================================================
    it('404 when thread does not exist', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        const patchRes = await patchJSON(commentsUrl(srv, 'thread/nonexistent'), {
            path: 'page.md',
            status: 'resolved',
        });
        expect(patchRes.status).toBe(404);

        const delRes = await deleteRequest(
            commentsUrl(srv, 'thread/nonexistent', 'path=page.md'),
        );
        expect(delRes.status).toBe(404);
    });

    // ========================================================================
    // 9. 404 when comment does not exist
    // ========================================================================
    it('404 when comment does not exist', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        const thread = await createThread(srv);

        const patchRes = await patchJSON(
            commentsUrl(srv, `thread/${thread.id}/comment/nonexistent`),
            { path: 'page.md', content: 'x' },
        );
        expect(patchRes.status).toBe(404);

        const delRes = await deleteRequest(
            commentsUrl(srv, `thread/${thread.id}/comment/nonexistent`, 'path=page.md'),
        );
        expect(delRes.status).toBe(404);
    });

    // ========================================================================
    // 10. 403 on path traversal attempts
    // ========================================================================
    it('403 on path traversal attempts', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        // GET with traversal
        const getRes = await request(
            commentsUrl(srv, '', 'path=../../etc/passwd'),
        );
        expect(getRes.status).toBe(403);

        // POST thread with traversal
        const postRes = await postJSON(commentsUrl(srv, 'thread'), {
            path: '../../evil',
            thread: { anchor: { quotedText: 'x', prefix: '', suffix: '' }, comments: [{ content: 'x' }] },
        });
        expect(postRes.status).toBe(403);

        // PUT with traversal
        const putRes = await putJSON(commentsUrl(srv), {
            path: '../../../etc/shadow',
            threads: {},
        });
        expect(putRes.status).toBe(403);
    });

    // ========================================================================
    // 11. 400 on missing required fields
    // ========================================================================
    it('400 on missing required fields', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        // GET without path
        const getRes = await request(commentsUrl(srv));
        expect(getRes.status).toBe(400);

        // POST thread without thread field
        const postRes1 = await postJSON(commentsUrl(srv, 'thread'), {
            path: 'page.md',
        });
        expect(postRes1.status).toBe(400);

        // POST thread without anchor
        const postRes2 = await postJSON(commentsUrl(srv, 'thread'), {
            path: 'page.md',
            thread: { comments: [{ content: 'x' }] },
        });
        expect(postRes2.status).toBe(400);

        // PATCH thread without status
        const thread = await createThread(srv);
        const patchRes = await patchJSON(commentsUrl(srv, `thread/${thread.id}`), {
            path: 'page.md',
        });
        expect(patchRes.status).toBe(400);

        // POST comment without content
        const commentRes = await postJSON(commentsUrl(srv, `thread/${thread.id}/comment`), {
            path: 'page.md',
        });
        expect(commentRes.status).toBe(400);
    });

    // ========================================================================
    // 11b. 400 on empty / whitespace-only comment content
    //
    // The non-empty rule used to live only in the Add Comment dialog's disabled
    // button, so a stale client could persist a thread whose only comment was an
    // empty string — which then rendered as an empty entry in the AI prompt.
    // ========================================================================
    it('400 when a new thread carries an empty comment body', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        const res = await postJSON(commentsUrl(srv, 'thread'), {
            path: 'page.md',
            thread: { anchor: { quotedText: 'hello', prefix: '', suffix: '' }, comments: [{ content: '' }] },
        });

        expect(res.status).toBe(400);
        expect(JSON.parse(res.body).error).toContain('non-empty');
    });

    it('400 when a new thread carries a whitespace-only comment body', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        const res = await postJSON(commentsUrl(srv, 'thread'), {
            path: 'page.md',
            thread: { anchor: { quotedText: 'hello', prefix: '', suffix: '' }, comments: [{ content: '   \n\t ' }] },
        });

        expect(res.status).toBe(400);
    });

    it('400 when any comment in a new thread has an empty body', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        const res = await postJSON(commentsUrl(srv, 'thread'), {
            path: 'page.md',
            thread: {
                anchor: { quotedText: 'hello', prefix: '', suffix: '' },
                comments: [{ content: 'real' }, { content: '  ' }],
            },
        });

        expect(res.status).toBe(400);
    });

    it('400 when adding or editing a comment with a whitespace-only body', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);
        const thread = await createThread(srv);

        const addRes = await postJSON(commentsUrl(srv, `thread/${thread.id}/comment`), {
            path: 'page.md',
            content: '   ',
        });
        expect(addRes.status).toBe(400);

        const editRes = await patchJSON(
            commentsUrl(srv, `thread/${thread.id}/comment/${thread.comments[0].id}`),
            { path: 'page.md', content: '\n ' },
        );
        expect(editRes.status).toBe(400);
    });

    it('still accepts a thread whose comment body has surrounding whitespace', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        const res = await postJSON(commentsUrl(srv, 'thread'), {
            path: 'page.md',
            thread: { anchor: { quotedText: 'hello', prefix: '', suffix: '' }, comments: [{ content: '  real feedback  ' }] },
        });

        expect(res.status).toBe(201);
        expect(JSON.parse(res.body).thread.comments[0].content).toBe('  real feedback  ');
    });

    // ========================================================================
    // 12. Verify sidecar file on disk
    // ========================================================================
    it('verify sidecar file on disk', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        const thread = await createThread(srv);

        // Read the raw sidecar file
        const sidecarFile = path.join(
            getRepoDataPath(dataDir, wsId, 'notes'),
            'page.md.comments.json',
        );
        expect(fs.existsSync(sidecarFile)).toBe(true);

        const raw = fs.readFileSync(sidecarFile, 'utf-8');
        const parsed = JSON.parse(raw);

        expect(parsed.version).toBe(1);
        expect(parsed.threads[thread.id]).toBeDefined();
        expect(parsed.threads[thread.id].status).toBe('open');
        expect(parsed.threads[thread.id].comments).toHaveLength(1);

        // Verify pretty-printed (2-space indent)
        expect(raw).toBe(JSON.stringify(parsed, null, 2));
    });

    // ========================================================================
    // 13. PUT full replace
    // ========================================================================
    it('PUT full replace overwrites existing threads', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        // Create a thread via POST
        const thread = await createThread(srv);

        // PUT with completely different threads
        const replacementThreads = {
            'custom-id': {
                id: 'custom-id',
                status: 'resolved' as const,
                createdAt: '2025-01-01T00:00:00.000Z',
                resolvedAt: '2025-01-02T00:00:00.000Z',
                anchor: { quotedText: 'replaced', prefix: 'pre', suffix: 'suf' },
                comments: [{ id: 'c1', content: 'Replaced comment', createdAt: '2025-01-01T00:00:00.000Z' }],
            },
        };

        const putRes = await putJSON(commentsUrl(srv), {
            path: 'page.md',
            threads: replacementThreads,
        });
        expect(putRes.status).toBe(200);

        // GET — should have only the PUT payload, not the original POST thread
        const getRes = await request(commentsUrl(srv, '', 'path=page.md'));
        const sidecar = JSON.parse(getRes.body);
        expect(sidecar.threads['custom-id']).toBeDefined();
        expect(sidecar.threads[thread.id]).toBeUndefined();
        expect(sidecar.threads['custom-id'].anchor.quotedText).toBe('replaced');
    });

    // ========================================================================
    // 14. Absolute paths — creates sidecar next to file
    // ========================================================================
    it('absolute path creates sidecar next to file inside wsDataDir', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        // Create a file inside the workspace data dir (wsDataDir = dataDir/repos/wsId)
        const wsDataDir = path.join(dataDir, 'repos', wsId);
        const tasksDir = path.join(wsDataDir, 'tasks');
        fs.mkdirSync(tasksDir, { recursive: true });
        const absNotePath = path.join(tasksDir, 'my-task.plan.md');
        fs.writeFileSync(absNotePath, '# Task\nhello world', 'utf-8');

        // Create a thread using the absolute path
        const thread = await createThread(srv, absNotePath);
        expect(thread.id).toBeDefined();
        expect(thread.status).toBe('open');

        // Verify sidecar file was created next to the note
        const expectedSidecar = absNotePath + '.comments.json';
        expect(fs.existsSync(expectedSidecar)).toBe(true);

        // GET should return the thread
        const getRes = await request(commentsUrl(srv, '', `path=${encodeURIComponent(absNotePath)}`));
        expect(getRes.status).toBe(200);
        const sidecar = JSON.parse(getRes.body);
        expect(sidecar.threads[thread.id]).toBeDefined();
    });

    // ========================================================================
    // 15. Absolute paths — full CRUD cycle
    // ========================================================================
    it('absolute path supports full CRUD (create, resolve, add comment, delete)', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        const wsDataDir = path.join(dataDir, 'repos', wsId);
        const notesDir = path.join(wsDataDir, 'notes');
        fs.mkdirSync(notesDir, { recursive: true });
        const absPath = path.join(notesDir, 'scratch.md');
        fs.writeFileSync(absPath, 'some content', 'utf-8');

        // Create thread
        const thread = await createThread(srv, absPath);

        // Add comment
        const addRes = await postJSON(commentsUrl(srv, `thread/${thread.id}/comment`), {
            path: absPath,
            content: 'Reply via absolute path',
        });
        expect(addRes.status).toBe(201);

        // Resolve
        const resolveRes = await patchJSON(commentsUrl(srv, `thread/${thread.id}`), {
            path: absPath,
            status: 'resolved',
        });
        expect(resolveRes.status).toBe(200);
        expect(JSON.parse(resolveRes.body).thread.status).toBe('resolved');

        // Delete thread
        const delRes = await deleteRequest(
            commentsUrl(srv, `thread/${thread.id}`, `path=${encodeURIComponent(absPath)}`),
        );
        expect(delRes.status).toBe(204);

        // Verify empty
        const getRes = await request(commentsUrl(srv, '', `path=${encodeURIComponent(absPath)}`));
        expect(JSON.parse(getRes.body).threads).toEqual({});
    });

    // ========================================================================
    // 16. Absolute paths outside allowed dirs return 403
    // ========================================================================
    it('absolute path outside allowed dirs returns 403', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        // Use an absolute path outside both wsDataDir and ~/.copilot
        const outsidePath = path.join(os.tmpdir(), 'evil-notes', 'secret.md');

        const getRes = await request(
            commentsUrl(srv, '', `path=${encodeURIComponent(outsidePath)}`),
        );
        expect(getRes.status).toBe(403);

        const postRes = await postJSON(commentsUrl(srv, 'thread'), {
            path: outsidePath,
            thread: { anchor: { quotedText: 'x', prefix: '', suffix: '' }, comments: [{ content: 'x' }] },
        });
        expect(postRes.status).toBe(403);
    });

    // ========================================================================
    // 16b. Absolute paths inside the workspace repo (chat scratchpad files)
    // ========================================================================
    it('absolute path inside the workspace repo stores the sidecar in the managed area', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        // A file the chat created inside the user's git repo, opened by the scratchpad.
        const repoFileDir = path.join(workspaceDir, 'docs');
        fs.mkdirSync(repoFileDir, { recursive: true });
        const absNotePath = path.join(repoFileDir, 'design.md');
        fs.writeFileSync(absNotePath, '# Design\nhello world', 'utf-8');

        const thread = await createThread(srv, absNotePath);
        expect(thread.id).toBeDefined();

        // The repo must stay clean — no sidecar next to the commented file.
        expect(fs.existsSync(absNotePath + '.comments.json')).toBe(false);
        expect(fs.readdirSync(repoFileDir)).toEqual(['design.md']);

        // The sidecar lives in the managed notes-comments area instead.
        const managedDir = path.join(dataDir, 'repos', wsId, 'notes-comments');
        const found: string[] = [];
        const walk = (dir: string) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) walk(full);
                else found.push(full);
            }
        };
        walk(managedDir);
        expect(found).toHaveLength(1);
        expect(found[0].endsWith(path.join('docs', 'design.md.comments.json'))).toBe(true);

        // And the thread reads back through the same path.
        const getRes = await request(commentsUrl(srv, '', `path=${encodeURIComponent(absNotePath)}`));
        expect(getRes.status).toBe(200);
        expect(JSON.parse(getRes.body).threads[thread.id]).toBeDefined();

        // Replies land in the same sidecar.
        const addRes = await postJSON(commentsUrl(srv, `thread/${thread.id}/comment`), {
            path: absNotePath,
            content: 'Reply on a repo file',
        });
        expect(addRes.status).toBe(201);
        expect(fs.existsSync(absNotePath + '.comments.json')).toBe(false);
    });

    // ========================================================================
    // 17. Relative paths still resolve under notesRoot
    // ========================================================================
    it('relative paths still resolve under notesRoot', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        // Create via relative path (existing behavior)
        const thread = await createThread(srv, 'subfolder/note.md');
        expect(thread.id).toBeDefined();

        // Verify sidecar is under notesRoot
        const notesRoot = path.join(dataDir, 'repos', wsId, 'notes');
        const expectedSidecar = path.join(notesRoot, 'subfolder', 'note.md.comments.json');
        expect(fs.existsSync(expectedSidecar)).toBe(true);
    });
});
