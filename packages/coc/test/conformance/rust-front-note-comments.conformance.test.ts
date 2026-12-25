/**
 * Note comments (`CommentService`, `kind=note`): CRUD, replies, validation,
 * where the sidecar goes and who may write it, multi-root notes (`root`) and
 * version 1 sidecars. Every test has a workspace of its own on one server.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getRepoDataPath, SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { writeRepoPreferences } from '../../src/server/preferences-handler';
import { encodeRootPath } from '@plusplusoneplusplus/coc-native';
import { commentsUrl, commentUrl, commentActionUrl } from '../helpers/comment-urls';
import { commentRequest } from '../helpers/comment-rpc-request';
import { safeRm } from '../helpers/safe-rm';
import { notesRequest } from '../helpers/notes-rpc-request';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const request = (url: string, method = 'GET', data?: unknown) =>
    commentRequest(url, { method, body: data === undefined ? undefined : JSON.stringify(data) });

const ANCHOR = { quotedText: 'hello', prefix: 'say ', suffix: ' world' };
const REPO_ROOT = 'docs/notes';

describe.skipIf(why !== undefined)(`Rust front note comments${why ? ` [skipped: ${why}]` : ''}`, { timeout: 30_000 }, () => {
    let front: RustFront;
    let store: SqliteProcessStore;
    let workspaces = 0;
    let base: string;
    let dataDir: string;
    let workspaceDir: string;
    let wsId: string;

    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server' });
        ({ dataDir, url: base } = front);
        store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
    }, 180_000);
    afterAll(async () => { store?.close(); await front?.close(); });

    beforeEach(async () => {
        workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'note-comments-ws-'));
        wsId = `note-ws-${++workspaces}`;
        fs.mkdirSync(path.join(workspaceDir, REPO_ROOT), { recursive: true });
        fs.writeFileSync(path.join(workspaceDir, REPO_ROOT, 'page.md'), '# Hello', 'utf-8');
        await store.registerWorkspace({ id: wsId, name: 'Notes', rootPath: workspaceDir });
    });
    afterEach(() => safeRm(workspaceDir));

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
        expect(await getAll()).toEqual([]);
    });

    it('creates a comment in a co-located v2 sidecar', async () => {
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
        expect((await request(commentActionUrl(base, wsId, 'counts', 'note'))).status).toBe(400);
    });

    it('answers 404 for an unknown workspace', async () => {
        const res = await request(commentsUrl(base, 'no-such-ws', 'note', 'page.md'));
        expect(res.status).toBe(404);
    });

    it('rejects paths that escape the notes root', async () => {
        expect((await request(list('../../etc/passwd'))).status).toBe(403);
        expect((await request(list('../../evil'), 'POST', { anchor: ANCHOR, comment: 'x' })).status).toBe(403);
        const outside = path.join(os.tmpdir(), 'evil-notes', 'secret.md');
        expect((await request(list(outside))).status).toBe(403);
        expect((await request(list(outside), 'POST', { anchor: ANCHOR, comment: 'x' })).status).toBe(403);
    });

    it('keeps the sidecar next to an absolute path inside the workspace data dir', async () => {
        const tasksDir = path.join(dataDir, 'repos', wsId, 'tasks');
        fs.mkdirSync(tasksDir, { recursive: true });
        const abs = path.join(tasksDir, 'my-task.plan.md');
        fs.writeFileSync(abs, '# Task\nhello', 'utf-8');

        const c = await create(abs);
        expect(fs.existsSync(abs + '.comments.json')).toBe(true);
        expect((await getAll(abs)).map(x => x.id)).toEqual([c.id]);
    });

    it('stores comments on a file inside the workspace repo in the managed area', async () => {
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

        const roots = JSON.parse((await notesRequest(`${base}/api/workspaces/${wsId}/notes/roots`, { method: 'GET' })).body).roots;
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
});
