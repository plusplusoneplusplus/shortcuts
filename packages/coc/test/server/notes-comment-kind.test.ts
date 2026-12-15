/**
 * Note comments through the shared comment routes (`kind=note`):
 * CRUD, replies, validation, sidecar placement and access control, multi-root
 * notes (`root` query), v1 sidecar conversion and Resolve with AI.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore, getRepoDataPath } from '@plusplusoneplusplus/forge';
import { createExecutionServer } from '../../src/server/index';
import type { ExecutionServer } from '../../src/server/types';
import { writeRepoPreferences } from '../../src/server/preferences-handler';
import { encodeRootPath } from '../../src/server/notes/notes-root-resolver';
import { commentsUrl, commentUrl, commentActionUrl } from '../helpers/comment-urls';
import { commentRequest, isCommentUrl } from '../helpers/comment-rpc-request';
import { isQueueWireRequest, queueRequest } from '../helpers/queue-rpc-request';
import { safeRm } from '../helpers/safe-rm';
import { isWorkspaceWireRequest, workspaceRequest } from '../helpers/workspace-rpc-request';
import { isNotesFileUrl, notesRequest } from '../helpers/notes-rpc-request';

type Res = { status: number; body: string };

function httpRequest(url: string, method = 'GET', data?: unknown): Promise<Res> {
    return new Promise((resolve, reject) => {
        const body = data === undefined ? undefined : JSON.stringify(data);
        const req = http.request(url, {
            method,
            headers: body ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) } : undefined,
        }, res => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf-8') }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

/** Comment URLs run over CommentService (the REST comment routes are gone). */
function request(url: string, method = 'GET', data?: unknown): Promise<Res> {
    if (isWorkspaceWireRequest(url, method)) {return workspaceRequest(url, { method, body: data });}
    const body = data === undefined ? undefined : JSON.stringify(data);
    if (isQueueWireRequest(url, method)) {return queueRequest(url, url, { method, body }) as Promise<Res>;}
    if (isCommentUrl(url)) {return commentRequest(url, { method, body });}
    if (isNotesFileUrl(url)) {return notesRequest(url, { method, body }) as Promise<Res>;}
    return httpRequest(url, method, data);
}

const ANCHOR = { quotedText: 'hello', prefix: 'say ', suffix: ' world' };
const REPO_ROOT = 'docs/notes';

describe('Note comments (kind=note)', { timeout: 30_000 }, () => {
    let server: ExecutionServer | undefined;
    let base: string;
    let dataDir: string;
    let workspaceDir: string;
    let wsId: string;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'note-comments-data-'));
        workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'note-comments-ws-'));
        wsId = 'note-ws-' + Date.now();
        fs.mkdirSync(path.join(workspaceDir, REPO_ROOT), { recursive: true });
        fs.writeFileSync(path.join(workspaceDir, REPO_ROOT, 'page.md'), '# Hello', 'utf-8');
    });

    afterEach(async () => {
        if (server) {
            await server.close();
            server = undefined;
        }
        safeRm(dataDir);
        safeRm(workspaceDir);
    });

    async function start(): Promise<void> {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        server = await createExecutionServer({ port: 0, host: '127.0.0.1', store, dataDir });
        base = `http://${server.host}:${server.port}`;
        const res = await request(`${base}/api/workspaces`, 'POST', { id: wsId, name: 'Notes', rootPath: workspaceDir });
        expect(res.status).toBe(201);
    }

    const list = (key: string, extra?: Record<string, string>) => commentsUrl(base, wsId, 'note', key, extra);
    const item = (key: string, id: string, suffix = '', extra?: Record<string, string>) => commentUrl(base, wsId, 'note', key, id, suffix, extra);

    async function create(key = 'page.md', comment = 'First', extra?: Record<string, string>) {
        const res = await request(list(key, extra), 'POST', { anchor: ANCHOR, comment });
        expect(res.status, res.body).toBe(201);
        return JSON.parse(res.body).comment;
    }

    async function getAll(key = 'page.md', extra?: Record<string, string>) {
        const res = await request(list(key, extra));
        expect(res.status, res.body).toBe(200);
        return JSON.parse(res.body).comments as any[];
    }

    const coLocated = (rel: string) => path.join(dataDir, 'repos', wsId, 'notes', rel + '.comments.json');

    it('lists nothing for a note without comments', async () => {
        await start();
        expect(await getAll()).toEqual([]);
    });

    it('creates a comment in a co-located v2 sidecar', async () => {
        await start();
        const c = await create('sub/page.md', 'Tighten this');
        expect(c).toMatchObject({ comment: 'Tighten this', selectedText: 'hello', status: 'open', anchor: ANCHOR });

        const stored = JSON.parse(fs.readFileSync(coLocated('sub/page.md'), 'utf-8'));
        // The RPC always answers a replies list; the sidecar stores none until a reply.
        const { replies, ...storedShape } = c;
        expect(replies).toEqual([]);
        expect(stored).toEqual({ version: 2, comments: [storedShape] });
        expect(await getAll('sub/page.md')).toEqual([c]);
    });

    it('edits, resolves, reopens and deletes a comment', async () => {
        await start();
        const c = await create();

        let res = await request(item('page.md', c.id), 'PATCH', { comment: 'Edited', id: 'nope', createdAt: 'x' });
        expect(res.status).toBe(200);
        expect(JSON.parse(res.body).comment).toMatchObject({ id: c.id, createdAt: c.createdAt, comment: 'Edited' });

        res = await request(item('page.md', c.id), 'PATCH', { status: 'resolved', resolvedAt: '2026-01-01T00:00:00.000Z' });
        expect(JSON.parse(res.body).comment.status).toBe('resolved');
        res = await request(item('page.md', c.id), 'PATCH', { status: 'open', resolvedAt: null });
        expect(JSON.parse(res.body).comment.status).toBe('open');

        res = await request(item('page.md', c.id));
        expect(JSON.parse(res.body).comment.comment).toBe('Edited');

        res = await request(item('page.md', c.id), 'DELETE');
        expect(res.status).toBe(204);
        expect(await getAll()).toEqual([]);
        res = await request(item('page.md', c.id), 'DELETE');
        expect(res.status).toBe(404);
    });

    it('adds, edits and deletes replies', async () => {
        await start();
        const c = await create();

        let res = await request(item('page.md', c.id, '/replies'), 'POST', { text: 'Agreed', author: 'You' });
        expect(res.status).toBe(201);
        const reply = JSON.parse(res.body).reply;
        expect(reply).toMatchObject({ text: 'Agreed', author: 'You' });

        res = await request(item('page.md', c.id, `/replies/${reply.id}`), 'PATCH', { text: 'Agreed, ship it' });
        expect(res.status).toBe(200);
        expect(JSON.parse(res.body).reply).toMatchObject({ id: reply.id, text: 'Agreed, ship it' });
        expect(JSON.parse(res.body).reply.updatedAt).toBeDefined();
        expect((await getAll())[0].replies).toEqual([expect.objectContaining({ id: reply.id, text: 'Agreed, ship it' })]);

        res = await request(item('page.md', c.id, `/replies/${reply.id}`), 'PATCH', { text: '   ' });
        expect(res.status).toBe(400);

        res = await request(item('page.md', c.id, `/replies/${reply.id}`), 'DELETE');
        expect(res.status).toBe(204);
        expect((await getAll())[0].replies).toEqual([]);

        res = await request(item('page.md', c.id, `/replies/${reply.id}`), 'DELETE');
        expect(res.status).toBe(404);
    });

    it('rejects invalid creates and unknown comments', async () => {
        await start();
        const bad = [
            { comment: 'no anchor' },
            { anchor: { quotedText: 'x' }, comment: 'partial anchor' },
            { anchor: ANCHOR },
            { anchor: ANCHOR, comment: '   ' },
        ];
        for (const body of bad) {
            const res = await request(list('page.md'), 'POST', body);
            expect(res.status, JSON.stringify(body)).toBe(400);
        }
        expect((await request(commentsUrl(base, wsId, 'note'), 'POST', { anchor: ANCHOR, comment: 'x' })).status).toBe(400);
        expect((await request(list(''))).status).toBe(400);

        const missing = '00000000-0000-4000-8000-000000000000';
        expect((await request(item('page.md', missing))).status).toBe(404);
        expect((await request(item('page.md', missing), 'PATCH', { comment: 'x' })).status).toBe(404);
        expect((await request(item('page.md', missing, '/replies'), 'POST', { text: 'x' })).status).toBe(404);
    });

    it('has no counts for notes', async () => {
        await start();
        expect((await request(commentActionUrl(base, wsId, 'counts', 'note'))).status).toBe(400);
    });

    it('answers 404 for an unknown workspace', async () => {
        await start();
        const res = await request(commentsUrl(base, 'no-such-ws', 'note', 'page.md'));
        expect(res.status).toBe(404);
    });

    it('rejects paths that escape the notes root', async () => {
        await start();
        expect((await request(list('../../etc/passwd'))).status).toBe(403);
        expect((await request(list('../../evil'), 'POST', { anchor: ANCHOR, comment: 'x' })).status).toBe(403);
        const outside = path.join(os.tmpdir(), 'evil-notes', 'secret.md');
        expect((await request(list(outside))).status).toBe(403);
        expect((await request(list(outside), 'POST', { anchor: ANCHOR, comment: 'x' })).status).toBe(403);
    });

    it('keeps the sidecar next to an absolute path inside the workspace data dir', async () => {
        await start();
        const tasksDir = path.join(dataDir, 'repos', wsId, 'tasks');
        fs.mkdirSync(tasksDir, { recursive: true });
        const abs = path.join(tasksDir, 'my-task.plan.md');
        fs.writeFileSync(abs, '# Task\nhello', 'utf-8');

        const c = await create(abs);
        expect(fs.existsSync(abs + '.comments.json')).toBe(true);
        expect((await getAll(abs)).map(x => x.id)).toEqual([c.id]);
    });

    it('stores comments on a file inside the workspace repo in the managed area', async () => {
        await start();
        const repoDir = path.join(workspaceDir, 'docs');
        const abs = path.join(repoDir, 'design.md');
        fs.writeFileSync(abs, '# Design', 'utf-8');

        const c = await create(abs);
        expect(fs.existsSync(abs + '.comments.json')).toBe(false);

        const found: string[] = [];
        const walk = (dir: string) => {
            for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, e.name);
                if (e.isDirectory()) walk(full); else found.push(full);
            }
        };
        walk(path.join(dataDir, 'repos', wsId, 'notes-comments'));
        expect(found).toHaveLength(1);
        expect(found[0].endsWith(path.join('docs', 'design.md.comments.json'))).toBe(true);
        expect((await getAll(abs)).map(x => x.id)).toEqual([c.id]);
    });

    it('keeps comments on a repo-folder root separate and out of the repo', async () => {
        await start();
        writeRepoPreferences(dataDir, wsId, { additionalNotesRoots: [REPO_ROOT] });
        const root = { root: REPO_ROOT };

        const onDefault = await create('page.md', 'Default root');
        const onRepo = await create('page.md', 'Repo root', root);

        expect(fs.existsSync(path.join(workspaceDir, REPO_ROOT, 'page.md.comments.json'))).toBe(false);
        const managed = path.join(dataDir, 'repos', wsId, 'notes-comments', encodeRootPath(REPO_ROOT), 'page.md.comments.json');
        expect(JSON.parse(fs.readFileSync(managed, 'utf-8')).comments.map((c: any) => c.id)).toEqual([onRepo.id]);

        expect((await getAll('page.md')).map(c => c.id)).toEqual([onDefault.id]);
        expect((await getAll('page.md', root)).map(c => c.id)).toEqual([onRepo.id]);

        // Item routes honor the root too.
        expect((await request(item('page.md', onRepo.id))).status).toBe(404);
        expect((await request(item('page.md', onRepo.id, '', root), 'DELETE')).status).toBe(204);
        expect(await getAll('page.md', root)).toEqual([]);
    });

    it('rejects an unconfigured root with 400', async () => {
        await start();
        const root = { root: 'unconfigured/path' };
        expect((await request(list('page.md', root))).status).toBe(400);
        expect((await request(list('page.md', root), 'POST', { anchor: ANCHOR, comment: 'x' })).status).toBe(400);
    });

    it('rejects task-root paths that escape through traversal or symlinks', async () => {
        const primaryRoot = getRepoDataPath(dataDir, wsId, 'tasks');
        const outsideRoot = getRepoDataPath(dataDir, wsId, 'outside-comments-root');
        fs.mkdirSync(primaryRoot, { recursive: true });
        fs.mkdirSync(outsideRoot, { recursive: true });
        fs.writeFileSync(path.join(primaryRoot, 'page.md'), '# Task plan', 'utf-8');
        fs.writeFileSync(path.join(outsideRoot, 'secret.md'), '# Secret', 'utf-8');
        const linkType = process.platform === 'win32' ? 'junction' : 'dir';
        fs.symlinkSync(outsideRoot, path.join(primaryRoot, 'escape'), linkType);

        await start();
        const roots = JSON.parse((await request(`${base}/api/workspaces/${wsId}/notes/roots`)).body).roots;
        const rootId = roots.find((r: any) => r.label === 'Task Plans')?.rootId;
        expect(rootId).toMatch(/^task:[a-f0-9]{64}$/);
        const root = { root: rootId };

        for (const bad of ['escape/secret.md', '../secret.md', '..\\secret.md', 'C:\\outside\\secret.md', '\\\\server\\share\\secret.md']) {
            const res = await request(list(bad, root), 'POST', { anchor: ANCHOR, comment: 'Must not escape' });
            expect(res.status, bad).toBe(403);
        }
        expect(fs.existsSync(path.join(outsideRoot, 'secret.md.comments.json'))).toBe(false);

        const sidecarLink = path.join(dataDir, 'repos', wsId, 'notes-comments', encodeRootPath(rootId));
        fs.mkdirSync(path.dirname(sidecarLink), { recursive: true });
        fs.symlinkSync(outsideRoot, sidecarLink, linkType);
        const res = await request(list('page.md', root), 'POST', { anchor: ANCHOR, comment: 'Stay managed' });
        expect(res.status).toBe(403);
        expect(fs.existsSync(path.join(outsideRoot, 'page.md.comments.json'))).toBe(false);
    });

    it('reads a v1 thread sidecar and rewrites it as v2 on the next change', async () => {
        await start();
        const file = coLocated('old.md');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const id = '11111111-1111-4111-8111-111111111111';
        const m1 = '22222222-2222-4222-8222-222222222222';
        const m2 = '33333333-3333-4333-8333-333333333333';
        fs.writeFileSync(file, JSON.stringify({
            version: 1,
            threads: {
                [id]: {
                    id, status: 'resolved', createdAt: '2026-01-01T00:00:00.000Z', resolvedAt: '2026-01-03T00:00:00.000Z', anchor: ANCHOR,
                    comments: [
                        { id: m2, content: 'Reply', createdAt: '2026-01-02T00:00:00.000Z' },
                        { id: m1, content: 'Original', createdAt: '2026-01-01T00:00:00.000Z' },
                    ],
                },
            },
        }), 'utf-8');

        const [c] = await getAll('old.md');
        expect(c).toMatchObject({
            id, comment: 'Original', selectedText: 'hello', status: 'resolved', resolvedAt: '2026-01-03T00:00:00.000Z', anchor: ANCHOR,
            replies: [{ id: m2, author: 'You', text: 'Reply', createdAt: '2026-01-02T00:00:00.000Z' }],
        });

        const res = await request(item('old.md', id), 'PATCH', { status: 'open' });
        expect(res.status).toBe(200);
        const stored = JSON.parse(fs.readFileSync(file, 'utf-8'));
        expect(stored.version).toBe(2);
        expect(stored.comments[0]).toMatchObject({ id, status: 'open', comment: 'Original' });
    });

    describe('Resolve with AI', () => {
        const resolveUrl = (key?: string) => commentActionUrl(base, wsId, 'resolve', 'note', key);

        async function queuedPayload(taskId: string) {
            const res = await request(`${base}/api/queue/${encodeURIComponent(taskId)}`);
            expect(res.status).toBe(200);
            const task = JSON.parse(res.body);
            return task.payload ?? task.task?.payload;
        }

        it('validates the request', async () => {
            await start();
            expect((await request(resolveUrl(), 'POST', { documentContent: 'x' })).status).toBe(400);
            expect((await request(resolveUrl('page.md'), 'POST', { documentContent: 'x' })).status).toBe(400); // no open comments
            await create();
            expect((await request(resolveUrl('page.md'), 'POST', {})).status).toBe(400);
            expect((await request(resolveUrl('page.md'), 'POST', { documentContent: '' })).status).toBe(400);
            expect((await request(resolveUrl('page.md'), 'POST', { documentContent: 'x', commentId: 'missing' })).status).toBe(404);
            expect((await request(resolveUrl('../../evil'), 'POST', { documentContent: 'x' })).status).toBe(403);
        });

        it('enqueues every open comment with the server-built prompt', async () => {
            await start();
            const a = await create('nested/page.md', 'Tighten this paragraph');
            const b = await create('nested/page.md', 'Second');
            const done = await create('nested/page.md', 'Done already');
            await request(item('nested/page.md', done.id), 'PATCH', { status: 'resolved' });
            await request(item('nested/page.md', a.id, '/replies'), 'POST', { text: 'Agreed', author: 'You' });

            const res = await request(resolveUrl('nested/page.md'), 'POST', { documentContent: '# Doc\nBody', userContext: 'Be brief' });
            expect(res.status).toBe(202);
            const { taskId, totalCount } = JSON.parse(res.body);
            expect(totalCount).toBe(2);

            const payload = await queuedPayload(taskId);
            expect(payload.tools).toContain('resolve-comments');
            expect(payload.context.resolveComments).toMatchObject({
                documentUri: 'nested/page.md', commentIds: [a.id, b.id], documentContent: '# Doc\nBody', wsId,
            });
            expect(payload.prompt).toContain(`**ID:** \`${a.id}\``);
            expect(payload.prompt).toContain('**Comment:** Tighten this paragraph');
            expect(payload.prompt).toContain('> You: Agreed');
            expect(payload.prompt).toContain('Be brief');
            expect(payload.prompt).not.toContain(done.id);
        });

        it('resolves one comment when commentId is given', async () => {
            await start();
            await create('page.md', 'One');
            const b = await create('page.md', 'Two');
            const res = await request(resolveUrl('page.md'), 'POST', { documentContent: 'x', commentId: b.id });
            expect(res.status).toBe(202);
            const payload = await queuedPayload(JSON.parse(res.body).taskId);
            expect(payload.context.resolveComments.commentIds).toEqual([b.id]);
        });
    });
});
