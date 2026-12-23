/**
 * Task file and diff comments (`CommentService`, `kind=file` and `kind=diff`)
 * must be the same whoever serves them: coc-server's and Node's answers over
 * the database they share must match, and so must what each of them stores.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CommentService, encodeCommentId } from '@plusplusoneplusplus/coc-api';
import { hashDiffContext } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { oneServiceAnswer, sameServiceAnswer } from './front-parity';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const WS = 'ws-stored';
type Loose = Record<string, any>;

/** The record a task file's comments are in. */
const recordOf = (file: string) => crypto.createHash('sha256').update(file).digest('hex');

const TIMES = { createdAt: '2026-03-01T10:00:00.000Z', updatedAt: '2026-03-01T10:00:00.120Z' };
const place = (line: number) => ({ startLine: line, startColumn: 1, endLine: line, endColumn: 12 });
const anchored = (id: string, text: string, line: number): Loose => ({
    id, filePath: 'plan.md', selection: place(line), selectedText: text, comment: `on "${text}" \u2028 😀`, status: 'open', ...TIMES,
    anchor: { selectedText: text, contextBefore: '', contextAfter: '', originalLine: line, textHash: 'h' },
    replies: [{ id: 'r1', author: 'You', text: 'why?', createdAt: TIMES.createdAt }, { id: 'r2', author: 'AI', isAI: true, text: 'so', createdAt: TIMES.createdAt }],
});
const context = (filePath: string, oldRef: string, newRef: string) => ({ repositoryId: 'r', filePath, oldRef, newRef });
const A = context('a.ts', 'main', 'abc'), B = context('b.ts', 'main', 'def'), WORKING = context('a.ts', 'HEAD', 'working-tree');
const onDiff = (id: string, at: Loose, status: string): Loose => ({ id, context: at, selection: { side: 'added', diffLineStart: 1, diffLineEnd: 2, 7: 'x' }, selectedText: 'x', comment: id, status, ...TIMES });

describe.skipIf(why !== undefined)(`Rust front task and diff comments${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let store: SqliteProcessStore;
    const put = (collection: string, key: string, comments: Loose[]) => store.getDatabase()
        .prepare('INSERT INTO documents (collection, workspace_id, id, json, updated_at) VALUES (?, ?, ?, ?, 1)').run(collection, WS, key, JSON.stringify({ comments }));
    const stored = (collection: string, key: string) => (store.getDatabase()
        .prepare('SELECT json FROM documents WHERE collection = ? AND workspace_id = ? AND id = ?').get(collection, WS, key) as { json: string } | undefined)?.json;
    const taskFile = (name: string, text: string) => {
        const file = path.join(front.dataDir, 'repos', WS, 'tasks', name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
    };

    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_COMMENTS: 'server', COC_SERVICE_OWNER_COMMENT_SERVICE: 'server' });
        store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        await store.registerWorkspace({ id: WS, name: 'Stored', rootPath: front.dataDir });
        put('tasks-comments', recordOf('plan.md'), [anchored('t1', 'Second line here', 2)]);
        put('tasks-comments', recordOf('.vscode/tasks/old.md'), [{ id: 'o1', ...TIMES }]);
        put('tasks-comments', recordOf('gone.md'), [{ ...anchored('t2', 'Not there', 4), filePath: 'gone.md' }]);
        taskFile('plan.md', 'First line\nSecond line here\n');
        put('diff-comments', hashDiffContext(A), [onDiff('d1', A, 'open'), onDiff('d2', A, 'resolved')]);
        put('diff-comments', hashDiffContext(B), [onDiff('d3', B, 'open')]);
        put('diff-comments', hashDiffContext(WORKING), [onDiff('d4', WORKING, 'open')]);
    }, 180_000);
    afterAll(async () => { store?.close(); await front?.close(); });

    const id = (kind: string, key: string, commentId: string, replyId?: string) => encodeCommentId({ workspaceId: WS, kind, key, params: {}, commentId, replyId });

    it('are read the same', async () => {
        const same = (method: string, request: object, byFront = true) => sameServiceAnswer<Loose>(front.url, CommentService, method, request, byFront);
        const list = (target: object, over: object = {}, byFront = true) => same('listComments', { target: { repoId: WS, ...target }, ...over }, byFront);
        const counts = { view: 'COMMENT_VIEW_COUNTS' }, totals = { view: 'COMMENT_VIEW_TOTALS' };

        expect((await list({ kind: 'file', key: 'plan.md' })).comments).toHaveLength(1);
        for (const key of ['old.md', 'gone.md', 'none.md', '../plan.md', undefined]) {await list({ kind: 'file', key });}
        await list({ kind: 'file', key: 'plan.md', params: { a: 'b' } }, {}, false);
        await list({ kind: 'file', key: 'plan.md', repoId: 'a/b' });
        await list({ kind: 'file', key: 'plan.md', repoId: 'ws-unknown' });
        expect((await list({ kind: 'file' }, counts)).counts).toMatchObject({ 'plan.md': '1' });
        await list({ kind: 'file' }, totals);

        const key = hashDiffContext(A);
        expect((await list({ kind: 'diff', key })).comments).toHaveLength(2);
        await list({ kind: 'diff', key, params: { oldRef: 'main' } });
        for (const bad of ['x', key.toUpperCase(), '0'.repeat(64)]) {await list({ kind: 'diff', key: bad });}
        expect((await list({ kind: 'diff' })).comments).toHaveLength(4);
        for (const params of [{ oldRef: 'main', newRef: 'abc' }, { newRef: 'def' }, { oldRef: 'main' }, { oldRef: '', newRef: '' }]) {
            await list({ kind: 'diff', params });
            await list({ kind: 'diff', params }, counts);
        }
        expect((await list({ kind: 'diff', params: { status: ' open ,,resolved' } }, counts)).counts).toMatchObject({ [key]: '2' });
        expect((await list({ kind: 'diff', params: { status: 'resolved' } }, counts)).counts).toEqual({ [key]: '1' });
        expect((await list({ kind: 'diff', params: { commits: 'abc, def,zzz' } }, totals)).counts).toEqual({ abc: '2', def: '1' });
        await list({ kind: 'diff', params: { commits: 'abc,def', status: 'open' } }, totals);
        await list({ kind: 'diff' }, totals);

        for (const [kind, at, commentId, replyId] of [
            ['file', 'plan.md', 't1'], ['file', 'plan.md', 't1', 'r2'], ['file', 'plan.md', 't1', 'r9'], ['file', 'plan.md', 't9'],
            ['diff', key, 'd1'], ['diff', key, 'd9'], ['diff', 'x', 'd1'],
        ] as Array<[string, string, string, string?]>) {await same('getComment', { id: id(kind, at, commentId, replyId) });}
    }, 120_000);

    it('follow their text the same way when the file changes', async () => {
        for (const node of [true, false]) {
            const key = node ? 'moved-1.md' : 'moved-2.md';
            put('tasks-comments', recordOf(key), [anchored('t1', 'Second line here', 2), { id: 'plain', ...TIMES }]);
            taskFile(key, 'First line\nNew\nNew\nSecond line here\n');
            const { body } = await oneServiceAnswer(front.url, CommentService, 'listComments', { target: { repoId: WS, kind: 'file', key } }, node);
            expect((body as Loose).comments[0].data.selection.startLine).toBe(4);
        }
        expect(stored('tasks-comments', recordOf('moved-2.md'))).toBe(stored('tasks-comments', recordOf('moved-1.md')));
    });

    /** `text` with random ids and times named in order of appearance. */
    function named(text: string): string {
        const seen = new Map<string, string>();
        const name = (value: string) => seen.get(value) ?? (seen.set(value, `#${seen.size}`), seen.get(value)!);
        return text
            .replace(/"([A-Za-z0-9_-]{60,})"/g, (all, value: string) => /^[0-9a-f]{64}$/.test(value) ? all : Buffer.from(value, 'base64url').toString())
            .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, name)
            .replace(/20\d\d-\d\d-\d\dT[\d:.]+Z/g, 'TIME');
    }

    it.each([
        ['file', (n: number) => ({ key: `new-${n}.md` }), (n: number) => `new-${n}.md`],
        ['diff', () => ({}), (n: number) => hashDiffContext(context(`new-${n}.ts`, 'main', 'abc'))],
    ] as Array<[string, (n: number) => object, (n: number) => string]>)('%s comments are written the same', async (kind, over, keyOf) => {
        const run = async (n: number): Promise<string[]> => {
            const log: string[] = [];
            const key = keyOf(n);
            const call = async (method: string, request: object, byFront = true): Promise<Loose> => {
                const { status, body, byFront: ours } = await oneServiceAnswer(front.url, CommentService, method, request, n === 1);
                if (status === 200 && JSON.stringify(body) !== '{}') {expect(ours, method).toBe(n === 2 && byFront);}
                const text = `${method} ${JSON.stringify(request)}\n${status} ${JSON.stringify(body)}\n${kind === 'file' ? stored('tasks-comments', recordOf(key)) : stored('diff-comments', key)}`;
                log.push(named(text).replaceAll(key, 'KEY').replaceAll(`new-${n}`, 'new'));
                return body as Loose;
            };
            const target = { repoId: WS, kind, ...over(n) };
            const data: Loose = {
                ...(kind === 'file' ? { filePath: `new-${n}.md` } : { context: context(`new-${n}.ts`, 'main', 'abc') }),
                selection: { ...place(1), diffLineStart: 1, diffLineEnd: 1, side: 'added' }, selectedText: 'x', comment: ' One ', author: 'You', category: 'bug',
            };
            const first = (await call('createComment', { target, data })).comment;
            await call('createComment', { target, data: { ...data, comment: 'Two', status: 'resolved', id: 'no', replies: [] } });
            // Values Node stores as they come.
            for (const odd of [{ comment: '' }, { selection: undefined }, { selectedText: undefined }, { context: undefined }, { filePath: undefined }, { replies: [{ id: 1 }] }, { comment: 5 }]) {
                await call('createComment', { target, data: { ...data, ...odd } }, !('replies' in odd));
            }
            await call('createComment', { target });
            await call('createComment', { target: { ...target, key: undefined }, data: { ...data, comment: '' } });
            const reply = (await call('createComment', { parentId: first.id, data: { text: ' why? ', author: 'You' } })).comment;
            await call('createComment', { parentId: first.id, data: { text: 'bot', isAI: true } });
            await call('createComment', { parentId: first.id, data: {} });
            await call('updateComment', { comment: { id: reply.id, text: 'why not?' }, updateMask: 'text' });
            await call('updateComment', { comment: { id: first.id, data: { status: 'resolved', id: 'no', comment: ' Uno ', extra: { b: 1, a: 2 } } }, updateMask: 'data' });
            await call('updateComment', { comment: { id: first.id, data: { status: 'open' } }, updateMask: 'data.status' });
            await call('updateComment', { comment: { id: first.id }, updateMask: 'text' });
            await call('getComment', { id: first.id });
            await call('deleteComment', { id: reply.id });
            await call('deleteComment', { id: reply.id });
            await call('deleteComment', { id: first.id });
            await call('getComment', { id: first.id });
            return log;
        };
        const node = await run(1), rust = await run(2);
        expect(rust[0]).toContain('{"comments":[{');
        expect(rust).toEqual(node);
        // The reply with a number for an id is left to Node.
        await sameServiceAnswer(front.url, CommentService, 'listComments', { target: { repoId: WS, kind, key: keyOf(2) } }, false);
    }, 60_000);
});
