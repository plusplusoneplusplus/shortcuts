/**
 * Task file, diff, note and artifact comments (`CommentService`) must be the
 * same whichever way a request comes: straight to coc-server, or through Node,
 * as from a phone. The answers must match, and so must what is stored.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CommentService, encodeCommentId } from '@plusplusoneplusplus/coc-api';
import { hashDiffContext } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { CanvasStore } from '../../src/server/canvas/canvas-store';
import { writeRepoPreferences } from '../../src/server/preferences-handler';
import { snapshotSteps } from './comment-steps';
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

const ANCHOR = { quotedText: 'x', prefix: 'a ', suffix: ' b' };
const note = (id: string, over: Loose = {}): Loose => ({ id, selectedText: 'x', comment: id, status: 'open', anchor: ANCHOR, ...TIMES, ...over });

describe.skipIf(why !== undefined)(`Rust front task, diff, note and artifact comments${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let store: SqliteProcessStore;
    let canvases: CanvasStore;
    let checkout: string;
    const inRepo = (...parts: string[]) => path.join(front.dataDir, 'repos', WS, ...parts);
    const write = (file: string, text: string) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
    };
    const put = (collection: string, key: string, comments: Loose[]) => store.getDatabase()
        .prepare('INSERT INTO documents (collection, workspace_id, id, json, updated_at) VALUES (?, ?, ?, ?, 1)').run(collection, WS, key, JSON.stringify({ comments }));
    const stored = (collection: string, key: string) => (store.getDatabase()
        .prepare('SELECT json FROM documents WHERE collection = ? AND workspace_id = ? AND id = ?').get(collection, WS, key) as { json: string } | undefined)?.json;
    const taskFile = (name: string, text: string) => write(inRepo('tasks', name), text);

    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server' });
        canvases = new CanvasStore(front.dataDir);
        checkout = path.join(front.dataDir, 'checkout');
        fs.mkdirSync(path.join(checkout, 'docs'), { recursive: true });
        writeRepoPreferences(front.dataDir, WS, { additionalNotesRoots: ['docs'] });
        store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        await store.registerWorkspace({ id: WS, name: 'Stored', rootPath: checkout });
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
        const same = (method: string, request: object) => sameServiceAnswer<Loose>(front.url, CommentService, method, request);
        const list = (target: object, over: object = {}) => same('listComments', { target: { repoId: WS, ...target }, ...over });
        const counts = { view: 'COMMENT_VIEW_COUNTS' }, totals = { view: 'COMMENT_VIEW_TOTALS' };

        expect((await list({ kind: 'file', key: 'plan.md' })).comments).toHaveLength(1);
        for (const key of ['old.md', 'gone.md', 'none.md', '../plan.md', undefined]) {await list({ kind: 'file', key });}
        await list({ kind: 'file', key: 'plan.md', params: { a: 'b' } });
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

    it('stay in their own workspace', async () => {
        const call = async (method: string, request: object) => (await oneServiceAnswer(front.url, CommentService, method, request)).body as Loose;
        const list = async (repoId: string, kind: string, key?: string) => (await call('listComments', { target: { repoId, kind, key } })).comments ?? [];
        const make = (repoId: string, comment: string) => call('createComment', {
            target: { repoId, kind: 'file', key: 'shared.md' }, data: { filePath: 'shared.md', selection: place(1), selectedText: 'x', comment },
        });
        const { comment: inA } = await make('ws-a', 'A');
        const { comment: inB } = await make('ws-b', 'B');
        await call('createComment', { target: { repoId: 'ws-a', kind: 'diff' }, data: { context: A, selection: place(1), selectedText: 'x', comment: 'on a diff' } });
        expect(await list('ws-b', 'diff')).toEqual([]);
        await call('updateComment', { comment: { id: inA.id, data: { comment: 'Changed' } }, updateMask: 'data' });
        expect(await list('ws-b', 'file', 'shared.md')).toEqual([inB]);
        await call('deleteComment', { id: inA.id });
        expect(await list('ws-a', 'file', 'shared.md')).toEqual([]);
        expect(await list('ws-b', 'file', 'shared.md')).toEqual([inB]);
    });

    it('on notes are read the same', async () => {
        const list = (target: object, over: object = {}) =>
            sameServiceAnswer<Loose>(front.url, CommentService, 'listComments', { target: { repoId: WS, kind: 'note', ...target }, ...over });
        const sidecar = (name: string, document: unknown) => write(inRepo('notes', `${name}.comments.json`), JSON.stringify(document));
        sidecar('a.md', { version: 2, comments: [note('n1', { replies: [{ id: 'r1', author: 'You', text: 'why?', createdAt: TIMES.createdAt }] }), note('n2', { status: 'resolved', resolvedAt: TIMES.updatedAt })] });
        const message = (id: string, content: string, over: Loose = {}) => ({ id, content, createdAt: TIMES.createdAt, ...over });
        sidecar('old.md', { threads: { t1: { id: 't1', anchor: ANCHOR, status: 'resolved', createdAt: TIMES.createdAt, comments: [message('m1', 'one'), message('m2', 'two', { updatedAt: TIMES.updatedAt })] } } });
        sidecar('odd.md', { version: 2, comments: [{ id: 5 }] });
        for (const [key, count] of [['a.md', 2], ['old.md', 1]] as const) {expect((await list({ key })).comments).toHaveLength(count);}
        expect((await list({ key: 'a.md', params: { root: 'default' } })).comments).toHaveLength(2);
        for (const target of [
            { key: 'none.md' }, { key: undefined }, { key: '../../../x.md' }, { key: 'a.md', repoId: 'ws-unknown' }, { key: 'a.md', repoId: 'a/b' },
            { key: 'page.md', params: { root: 'docs' } }, { key: '../page.md', params: { root: 'docs' } }, { key: 'page.md', params: { root: 'nope' } }, { key: 'a.md', params: { root: '' } },
            { key: path.join(checkout, 'src', 'read.md') }, { key: path.join(front.dataDir, 'config.yaml') }, { key: '/etc/passwd' },
        ]) {await list(target);}
        await list({ key: 'odd.md' });
        await list({ key: 'a.md', params: { root: 'docs', other: 'x' } });
        for (const view of ['COMMENT_VIEW_COUNTS', 'COMMENT_VIEW_TOTALS']) {await list({ key: 'a.md' }, { view });}
        for (const [key, commentId, replyId, params] of [['a.md', 'n1'], ['a.md', 'n1', 'r1'], ['a.md', 'n1', 'r9'], ['a.md', 'n9'], ['a.md', 'n1', undefined, { root: 'default' }], ['a.md', 'n1', undefined, { root: 'nope' }]] as Array<[string, string, string?, Record<string, string>?]>) {
            await sameServiceAnswer(front.url, CommentService, 'getComment', { id: encodeCommentId({ workspaceId: WS, kind: 'note', key, params: params ?? {}, commentId, replyId }) });
        }

        write(inRepo('notes', 'broken.md.comments.json'), '{oops');
        const broken = await oneServiceAnswer(front.url, CommentService, 'listComments', { target: { repoId: WS, kind: 'note', key: 'broken.md' } });
        expect(broken).toMatchObject({ status: 500, byFront: true, body: { code: 'internal', message: 'reading the comments failed: the comments file is not JSON' } });
    }, 60_000);

    it('on artifacts are read the same', async () => {
        const doc = canvases.createCanvas({ workspaceId: WS, title: 'Doc', content: 'alpha beta' });
        const uuid = '6f1b1f0e-7c1d-4a43-8f0e-2f7b1b3c9a10';
        canvases.updateComments(WS, doc.id, () => [{ id: uuid, selectedText: 'alpha', comment: 'x', status: 'sent', ...TIMES, replies: [{ id: 'r1', author: 'AI', isAI: true, text: 'Done', createdAt: TIMES.createdAt }] }] as any);
        const damaged = canvases.createCanvas({ workspaceId: WS, title: 'Damaged', content: 'x' });
        write(inRepo('artifacts', damaged.id, 'comments.json'), '{oops');
        const same = (method: string, request: object) => sameServiceAnswer<Loose>(front.url, CommentService, method, request);
        const list = (target: object, over: object = {}) => same('listComments', { target: { repoId: WS, kind: 'artifact', ...target }, ...over });
        expect((await list({ key: doc.id })).comments).toHaveLength(1);
        for (const target of [{ key: damaged.id }, { key: 'no-such-artifact' }, { key: 'A/../b' }, { key: undefined }, { key: doc.id, repoId: 'ws-unknown' }]) {await list(target);}
        await list({ key: doc.id, params: { a: 'b' } });
        await list({ key: doc.id }, { view: 'COMMENT_VIEW_COUNTS' });
        for (const [key, commentId, replyId] of [[doc.id, uuid], [doc.id, uuid, 'r1'], [doc.id, 'gone'], ['no-such-artifact', uuid]] as Array<[string, string, string?]>) {await same('getComment', { id: id('artifact', key, commentId, replyId) });}
    }, 60_000);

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

    /** Where a run's comments go: the target's key and params, fields of a new comment, and what is stored. */
    interface Written { key: string; params?: object; data: Loose; record: () => string | undefined }
    const readFile = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined);
    const files: Record<string, (n: number) => Written> = {
        file: n => ({ key: `new-${n}.md`, data: { filePath: `new-${n}.md` }, record: () => stored('tasks-comments', recordOf(`new-${n}.md`)) }),
        diff: n => {
            const at = context(`new-${n}.ts`, 'main', 'abc'), key = hashDiffContext(at);
            return { key, data: { context: at }, record: () => stored('diff-comments', key) };
        },
        note: n => ({ key: `new-${n}.md`, data: { anchor: { ...ANCHOR, extra: 1 } }, record: () => readFile(inRepo('notes', `new-${n}.md.comments.json`)) }),
        'note in a repo folder': n => ({
            key: `new-${n}.md`, params: { root: 'docs' }, data: { anchor: ANCHOR },
            record: () => {
                const names = fs.existsSync(inRepo('notes-comments')) ? fs.readdirSync(inRepo('notes-comments')) : [];
                return names.map(name => readFile(inRepo('notes-comments', name, `new-${n}.md.comments.json`))).find(Boolean);
            },
        }),
        artifact: n => {
            const { id: key } = canvases.createCanvas({ workspaceId: WS, title: `Art ${n}`, content: 'x' });
            return { key, data: {}, record: () => readFile(inRepo('artifacts', key, 'comments.json')) };
        },
    };

    it.each(Object.keys(files))('%s comments are written the same', async name => {
        const kind = name.split(' ')[0];
        const places = [1, 2].map(n => files[name](n));
        const run = async (n: number): Promise<string[]> => {
            const log: string[] = [];
            const { key, params, data: own, record } = places[n - 1];
            const call = async (method: string, request: object): Promise<Loose> => {
                const { status, body, byFront: ours } = await oneServiceAnswer(front.url, CommentService, method, request, n === 1);
                if (status === 200 && JSON.stringify(body) !== '{}') {expect(ours, method).toBe(n === 2);}
                const text = `${method} ${JSON.stringify(request)}\n${status} ${JSON.stringify(body)}\n${record()}`;
                log.push(named(text).replaceAll(key, 'KEY').replaceAll(`new-${n}`, 'new'));
                return body as Loose;
            };
            const target = { repoId: WS, kind, ...(kind === 'diff' ? {} : { key }), params };
            const data: Loose = {
                ...own,
                selection: { ...place(1), diffLineStart: 1, diffLineEnd: 1, side: 'added' }, selectedText: 'x', comment: ' One ', author: 'You', category: 'bug',
            };
            const first = (await call('createComment', { target, data })).comment;
            await call('createComment', { target, data: { ...data, comment: 'Two', status: 'resolved', id: 'no', replies: [] } });
            for (const odd of [{ comment: '' }, { selection: undefined }, { selectedText: undefined }, { context: undefined }, { filePath: undefined }, { replies: [{ id: 1 }] }, { comment: 5 }, { anchor: { quotedText: 'x' } }, { selectedText: 7 }]) {
                await call('createComment', { target, data: { ...data, ...odd } });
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
            if (kind !== 'diff') {await call('createComment', { target: { ...target, repoId: 'ws-unknown' }, data });}
            return log;
        };
        const viaNode = await run(1), rust = await run(2);
        expect(rust[0]).toMatch(/"comment": ?"(?: One |One)"/);
        expect(rust).toEqual(viaNode);
        expect(snapshotSteps(rust)).toMatchSnapshot();
        await sameServiceAnswer(front.url, CommentService, 'listComments', { target: { repoId: WS, kind, key: places[1].key, params: places[1].params } });
    }, 60_000);
});
