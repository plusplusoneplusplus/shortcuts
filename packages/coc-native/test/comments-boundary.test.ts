/**
 * N-API boundary tests for the comment logic (`src/comments.ts`).
 *
 * `rust/core/tests/comments.rs` pins the Rust core against the TypeScript it
 * replaced (coc's `server/comments/*.ts`). This replays the same golden
 * through the wrapper, so JSON values, `{ error, status }` answers, Buffers
 * and both `path` flavours cross as callers send them.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    buildCommentResolutionTask,
    diffCommentResolveItem,
    enqueueCommentResolution,
    formatPageCommentsMessage,
    isValidPageCommentProcessId,
    mutateComments,
    noteCommentResolveItem,
    PageCommentStore,
    parsePageCommentUpdate,
    taskCommentResolveItem,
    type CommentMutation,
} from '../src/comments';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(readGolden());
function readGolden(): string {
    return fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'comments', 'golden.json'), 'utf8');
}

/** Undefined fields dropped, NaN as the golden spells it. */
const plain = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'number' && Number.isNaN(x) ? '__NaN__' : x)));

describe('comments golden (through the wrapper)', () => {
    let dataDir: string;
    beforeEach(() => { dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-comments-'))); });
    afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

    it('checks page comment updates, process ids and messages', () => {
        for (const c of golden.update) expect(parsePageCommentUpdate(c.input)).toEqual(c.output);
        for (const c of golden.processId) expect(isValidPageCommentProcessId(c.input)).toBe(c.output);
        for (const c of golden.message) expect(formatPageCommentsMessage(c.input)).toBe(c.output);
    });

    it('creates page comments as the TypeScript did', async () => {
        const store = new PageCommentStore(dataDir);
        for (const [i, c] of golden.create.entries()) {
            const key = c.noKey ? undefined : `chat_${i}`;
            const got = await store.create('ws', key, c.body, 'uuid-1', golden.now);
            expect(got, JSON.stringify(c.body)).toEqual('error' in c.output ? { status: 400, ...c.output } : c.output);
        }
    });

    it('applies comment edits as the TypeScript did', () => {
        for (const c of golden.ops) {
            const [a, b] = c.args;
            const mutation: CommentMutation = ({
                update: { op: 'update', updates: a },
                delete: { op: 'delete' },
                addReply: { op: 'addReply', replyId: 'uuid-1', body: a },
                updateReply: { op: 'updateReply', replyId: a, text: b },
                deleteReply: { op: 'deleteReply', replyId: a },
                askAI: { op: 'aiReply', replyId: 'uuid-1', text: 'AI says hi' },
            } as Record<string, CommentMutation>)[c.op];
            const got: any = mutateComments(c.before, c.commentId, mutation, golden.now);
            if (c.error) {
                expect(got, JSON.stringify(c)).toEqual({ error: c.error.message, status: c.error.status });
                continue;
            }
            // Only a page comment reopens on a reply; the store test below covers it.
            if (c.onReply && c.op === 'addReply' && !got.reply.isAI && ['fixed', 'sent'].includes(got.comment.status)) {
                got.comments[got.index].status = 'open';
            }
            expect(got.comments, JSON.stringify(c)).toEqual(c.after);
        }
    });

    it('builds resolve items', () => {
        for (const c of golden.items.task) expect(plain(taskCommentResolveItem(c.input))).toEqual(c.output);
        for (const c of golden.items.diff) expect(plain(diffCommentResolveItem(c.input))).toEqual(c.output);
        for (const c of golden.items.note) expect(plain(noteCommentResolveItem(c.input))).toEqual(c.output);
    });

    it('builds the resolve chat task in both path flavours', () => {
        for (const c of golden.taskInput) {
            expect(buildCommentResolutionTask(c.run, c.flavour === 'win32' ? 'win32' : 'linux', '/cwd'), c.flavour).toEqual(c.output);
        }
        let enqueued: any;
        const queues = { getOrCreateBridge: () => undefined, registry: { getQueueForRepo: () => ({ enqueue: (input: any) => { enqueued = input; return 't1'; } }) } };
        const run = golden.taskInput[0].run;
        expect(enqueueCommentResolution(queues, run)).toBe('t1');
        expect(enqueued).toEqual(buildCommentResolutionTask(run));
    });

    it('keeps screenshots with their comments and sends open ones once', async () => {
        const store = new PageCommentStore<any>(dataDir);
        const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
        const created: any = await store.create('ws', 'chat', { ...golden.create[0].body, image: `data:image/png;base64,${png.toString('base64')}` });
        expect(created.comment).toMatchObject({ number: 1, hasImage: true });
        const imageFile = path.join(dataDir, 'repos', 'ws', 'page-comments', 'chat', `${created.comment.id}.png`);
        expect(fs.readFileSync(imageFile)).toEqual(png);
        expect(await store.readImage('ws', 'chat', created.comment)).toBe(`data:image/png;base64,${png.toString('base64')}`);

        expect(await store.prepareSend('ws', 'chat', 'x')).toEqual({ error: 'commentIds must be a list', status: 400 });
        const prepared: any = await store.prepareSend('ws', 'chat', undefined);
        expect(prepared.attachments).toEqual([{ name: 'page-comment-1.png', mimeType: 'image/png', size: png.length, dataUrl: expect.any(String) }]);
        await store.markSent('ws', 'chat', prepared.sent);
        expect((await store.read('ws', 'chat'))[0].status).toBe('sent');
        expect(await store.prepareSend('ws', 'chat', undefined)).toEqual({ error: 'No open comments to send', status: 409 });

        // A user reply reopens a sent comment; the agent's own does not.
        const id = created.comment.id;
        const reply = (body: object): Promise<any> => store.mutate('ws', 'chat', id, { op: 'addReply', replyId: 'r', body }, 'later');
        expect((await reply({ text: 'ai', isAI: true })).comment.status).toBe('sent');
        expect(await reply({ text: 'no' })).toMatchObject({ comment: { status: 'open', updatedAt: 'later' }, reply: { text: 'no' } });
        expect((await store.read('ws', 'chat'))[0].status).toBe('open');
        expect(await store.agentReply('ws', 'chat', { commentId: id, text: ' done ', fixed: true }, 0)).toEqual({ success: true, commentId: id, fixed: true });
        expect((await store.read('ws', 'chat'))[0]).toMatchObject({ status: 'fixed', updatedAt: '1970-01-01T00:00:00.000Z' });
        expect(await store.agentReply('ws', 'chat', { commentId: 'x', text: 'y' })).toEqual({ success: false, error: 'No page comment x in this chat' });

        expect(await store.mutate('ws', 'chat', id, { op: 'delete' })).toEqual({});
        expect(await store.mutate('ws', 'chat', id, { op: 'delete' })).toEqual({ error: 'Comment not found', status: 404 });
        expect(fs.existsSync(imageFile)).toBe(false);
        await store.deleteChat('ws', 'chat');
        expect(await store.read('ws', 'chat')).toEqual([]);
        await expect(store.read('ws', '..')).resolves.toEqual([]);
    });
});
