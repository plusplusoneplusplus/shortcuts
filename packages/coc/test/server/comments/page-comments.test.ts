/**
 * Web page comments over CommentService (`kind=page`) and the agent's `reply_page_comment`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { PageComment } from '@plusplusoneplusplus/coc-shared/coc';
import { createCommentOps, type CommentOps } from '../../../src/server/comments/comment-ops';
import { createPageCommentKind, PageCommentStore, setPageCommentListener } from '../../../src/server/comments/page-comments';
import { createReplyPageCommentTool } from '../../../src/server/llm-tools/page-comment-tools';
import { APIError } from '../../../src/server/errors';

const WS = 'page-comments-ws';
const CHAT = 'queue_1';
const PNG = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]).toString('base64')}`;
const query = new URLSearchParams();

const selection = (over: Record<string, unknown> = {}) => ({
    type: 'selection', kind: 'element', immediate: true, rect: { x: 1, y: 2, width: 30, height: 40 },
    page: { url: 'http://localhost:5173/settings', title: 'Settings', viewport: { width: 800, height: 600, devicePixelRatio: 2 } },
    element: { selector: '#save', shadowHosts: [], tag: 'button', id: 'save', classes: ['primary'], text: 'Save', outerHTML: '<button id="save">Save</button>' },
    ...over,
});

describe('page comments', () => {
    let dataDir: string;
    let ops: CommentOps;
    let changed: ReturnType<typeof vi.fn>;
    let sendMessage: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-page-comments-'));
        sendMessage = vi.fn(async () => ({ delivery: 'queued' }));
        changed = vi.fn();
        setPageCommentListener(dataDir, changed);
        ops = createCommentOps([createPageCommentKind({ dataDir, sendMessage })]);
    });
    afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

    const create = async (body: Record<string, unknown> = {}, key = CHAT) =>
        (await ops.create(WS, 'page', key, query, { comment: ' Make it wider ', selection: selection(), image: PNG, ...body })).comment as PageComment;
    const list = async () => await ops.list(WS, 'page', CHAT, query) as PageComment[];
    const imagePath = (id: string) => path.join(dataDir, 'repos', WS, 'page-comments', CHAT, `${id}.png`);

    it('keeps comments per chat with stable numbers, and returns the screenshot only from get', async () => {
        const first = await create({ scroll: { x: 0, y: 120 } });
        const second = await create({ image: undefined });
        expect(first).toMatchObject({ number: 1, comment: 'Make it wider', status: 'open', hasImage: true, scroll: { x: 0, y: 120 } });
        expect(second).toMatchObject({ number: 2, hasImage: false });
        expect((await list()).every(c => c.image === undefined)).toBe(true);
        expect(await ops.get(WS, 'page', CHAT, query, first.id)).toMatchObject({ image: PNG });
        expect(await ops.list(WS, 'page', 'queue_2', query)).toEqual([]);

        await ops.delete(WS, 'page', CHAT, query, first.id);
        expect(fs.existsSync(imagePath(first.id))).toBe(false);
        expect((await create()).number).toBe(3);
        expect(changed).toHaveBeenLastCalledWith(WS, CHAT);
    });

    it('refuses bad input', async () => {
        await expect(create({ comment: '  ' })).rejects.toMatchObject({ status: 400 });
        await expect(create({ selection: { kind: 'element' } })).rejects.toMatchObject({ status: 400 });
        await expect(create({ selection: selection({ page: { ...selection().page, url: 'file:///etc/passwd' } }) })).rejects.toMatchObject({ status: 400 });
        await expect(create({ image: 'data:image/png;base64,aGk=' })).rejects.toMatchObject({ status: 400 });
        await expect(create({}, '../escape')).rejects.toMatchObject({ status: 400 });
        const c = await create();
        await expect(ops.update(WS, 'page', CHAT, query, c.id, { status: 'nope' })).rejects.toMatchObject({ status: 400 });
    });

    it('bounds website data and never lets an update move the anchor', async () => {
        const c = await create({ selection: selection({ element: { ...selection().element, selector: 'x'.repeat(3000), outerHTML: 'y'.repeat(9000) } }) });
        expect(c.selection.element).toMatchObject({ selector: null });
        expect(c.selection.element!.outerHTML).toHaveLength(2048);
        const updated = await ops.update(WS, 'page', CHAT, query, c.id, { comment: 'Edited', selection: null, hasImage: false, number: 9 }) as PageComment;
        expect(updated).toMatchObject({ comment: 'Edited', number: 1, hasImage: true, selection: c.selection });
    });

    it('sends the open comments with their screenshots and marks them sent', async () => {
        const a = await create();
        const b = await create({ image: undefined });
        const resolved = await create();
        await ops.update(WS, 'page', CHAT, query, resolved.id, { status: 'resolved' });

        expect(await ops.resolve(WS, 'page', CHAT, query, {})).toEqual({ taskId: CHAT, totalCount: 2 });
        const [chat, body, ws] = sendMessage.mock.calls[0];
        expect([chat, ws]).toEqual([CHAT, WS]);
        expect(body).toMatchObject({ deliveryMode: 'enqueue', images: [PNG], attachments: [{ name: 'page-comment-1.png', mimeType: 'image/png', size: 10, dataUrl: PNG }] });
        expect(body.content).toContain('reply_page_comment');
        const items = JSON.parse(body.content.slice(body.content.indexOf('[')));
        expect(items.map((i: any) => i.commentId)).toEqual([a.id, b.id]);
        expect(items[0]).toMatchObject({ comment: 'Make it wider', screenshot: 'page-comment-1.png', target: { selector: '#save' } });
        expect((await list()).map(c => c.status)).toEqual(['sent', 'sent', 'resolved']);
        await expect(ops.resolve(WS, 'page', CHAT, query, {})).rejects.toMatchObject({ status: 409 });
    });

    it('sends only the named comments, and keeps them open when the chat refuses', async () => {
        const a = await create();
        const b = await create();
        sendMessage.mockRejectedValueOnce(new APIError(410, 'The AI session has ended.'));
        await expect(ops.resolve(WS, 'page', CHAT, query, { commentIds: [b.id] })).rejects.toMatchObject({ status: 410, message: 'The AI session has ended.' });
        expect((await list()).map(c => c.status)).toEqual(['open', 'open']);
        await ops.resolve(WS, 'page', CHAT, query, { commentIds: [b.id] });
        expect((await list()).map(c => [c.id, c.status])).toEqual([[a.id, 'open'], [b.id, 'sent']]);
    });

    it('sends once for a double click, and leaves a comment edited meanwhile open', async () => {
        const c = await create();
        let accept = () => {};
        sendMessage.mockImplementationOnce(() => new Promise<void>(resolve => { accept = resolve; }));
        const first = ops.resolve(WS, 'page', CHAT, query, {});
        await expect(ops.resolve(WS, 'page', CHAT, query, {})).rejects.toMatchObject({ status: 409 });
        await new Promise(resolve => setTimeout(resolve, 5));
        await ops.update(WS, 'page', CHAT, query, c.id, { comment: 'Changed my mind' });
        accept();
        await first;
        expect(sendMessage).toHaveBeenCalledTimes(1);
        expect((await list())[0]).toMatchObject({ status: 'open', comment: 'Changed my mind' });
    });

    it('lets the agent reply and mark fixed, and a user reply reopens it', async () => {
        const c = await create();
        const tool = createReplyPageCommentTool({ dataDir, workspaceId: WS, processId: CHAT });
        const call = (args: unknown) => (tool as any).handler(args);
        changed.mockClear();
        expect(await call({ commentId: c.id, text: 'Widened to 240px', fixed: true })).toMatchObject({ success: true, fixed: true });
        expect(changed).toHaveBeenCalledWith(WS, CHAT);
        expect((await list())[0]).toMatchObject({ status: 'fixed', replies: [{ author: 'AI', isAI: true, text: 'Widened to 240px' }] });

        await ops.addReply(WS, 'page', CHAT, query, c.id, { author: 'You', text: 'Still narrow on mobile' });
        expect((await list())[0].status).toBe('open');
        await ops.resolve(WS, 'page', CHAT, query, {});
        expect(sendMessage.mock.calls[0][1].content).toContain('Still narrow on mobile');

        await ops.update(WS, 'page', CHAT, query, c.id, { status: 'resolved' });
        await call({ commentId: c.id, text: 'Done', fixed: true });
        expect((await list())[0].status).toBe('resolved');

        expect(await call({ commentId: 'missing', text: 'x' })).toMatchObject({ success: false });
        const other = createReplyPageCommentTool({ dataDir, workspaceId: WS, processId: 'queue_2' });
        expect(await (other as any).handler({ commentId: c.id, text: 'x' })).toMatchObject({ success: false });
    });

    it('removes everything with the chat', async () => {
        const c = await create();
        const store = new PageCommentStore(dataDir);
        await store.deleteChat(WS, CHAT);
        expect(await store.read(WS, CHAT)).toEqual([]);
        expect(fs.existsSync(imagePath(c.id))).toBe(false);
    });
});
