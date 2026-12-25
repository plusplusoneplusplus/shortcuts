/**
 * Artifact and canvas comments (`CommentService`, `kind=artifact`).
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { CanvasStore } from '../../src/server/canvas/canvas-store';
import { commentsUrl, commentUrl, commentActionUrl } from '../helpers/comment-urls';
import { commentRequest } from '../helpers/comment-rpc-request';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const WS = 'artifact-comments-ws';

describe.skipIf(why !== undefined)(`Rust front artifact comments${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let store: CanvasStore;

    beforeAll(async () => {
        front = await startRustFront('127.0.0.1');
        store = new CanvasStore(front.dataDir);
    }, 180_000);
    afterAll(async () => { await front?.close(); });

    async function request(method: string, url: string, body?: unknown): Promise<{ status: number; body: any }> {
        const res = await commentRequest(url, { method, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: res.status, body: res.body ? JSON.parse(res.body) : undefined };
    }

    const list = (id: string) => commentsUrl(front.url, WS, 'artifact', id);
    const item = (id: string, cid: string, suffix = '') => commentUrl(front.url, WS, 'artifact', id, cid, suffix);

    it('adds, lists, marks sent, replies to and deletes comments', async () => {
        const doc = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'alpha beta' });

        const created = await request('POST', list(doc.id), { selectedText: 'alpha', comment: ' rename this ' });
        expect(created.status).toBe(201);
        const c = created.body.comment;
        expect(c).toMatchObject({ selectedText: 'alpha', comment: 'rename this', status: 'open' });

        expect((await request('GET', list(doc.id))).body.comments).toEqual([c]);

        const sent = await request('PATCH', item(doc.id, c.id), { status: 'sent' });
        expect(sent.body.comment.status).toBe('sent');

        const reply = await request('POST', item(doc.id, c.id, '/replies'), { text: 'Done', author: 'AI' });
        expect(reply.status).toBe(201);
        expect(store.readComments(WS, doc.id)![0].replies).toEqual([expect.objectContaining({ text: 'Done' })]);

        expect((await request('DELETE', item(doc.id, c.id))).status).toBe(204);
        expect(store.readComments(WS, doc.id)).toEqual([]);
    });

    it('works on canvas records too, such as an Excalidraw scene', async () => {
        const scene = store.createCanvas({ workspaceId: WS, title: 'Arch', type: 'excalidraw', content: '{"type":"excalidraw","elements":[]}' });
        const created = await request('POST', list(scene.id), { selectedText: 'box1', comment: 'tweak this box' });
        expect(created.status).toBe(201);
        expect((await request('GET', list(scene.id))).body.comments[0].comment).toBe('tweak this box');
    });

    it('truncates oversized anchors and comments', async () => {
        const doc = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'text' });
        const created = await request('POST', list(doc.id), { selectedText: 'x'.repeat(2000), comment: 'y'.repeat(10000) });
        expect(created.body.comment.selectedText).toHaveLength(500);
        expect(created.body.comment.comment).toHaveLength(4000);
    });

    it('creates a whole-document comment when no text is quoted', async () => {
        const doc = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'text' });
        const created = await request('POST', list(doc.id), { comment: 'add a summary' });
        expect(created.status).toBe(201);
        expect(created.body.comment).toMatchObject({ selectedText: '', comment: 'add a summary', status: 'open' });
        const blank = await request('POST', list(doc.id), { selectedText: '   ', comment: 'also whole doc' });
        expect(blank.body.comment.selectedText).toBe('');
    });

    it('validates payloads and unknown targets', async () => {
        const doc = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'text' });
        expect((await request('POST', list(doc.id), { selectedText: 'text' })).status).toBe(400);
        expect((await request('POST', list(doc.id), { selectedText: 42, comment: 'bad anchor' })).status).toBe(400);
        expect((await request('POST', list('missing-000000'), { selectedText: 'a', comment: 'b' })).status).toBe(404);
        expect((await request('GET', list('missing-000000'))).status).toBe(404);
        expect((await request('GET', list('BAD..ID'))).status).toBe(400);
        expect((await request('PATCH', item(doc.id, '00000000-0000-4000-8000-000000000000'), { status: 'sent' })).status).toBe(404);
        expect((await request('POST', commentActionUrl(front.url, WS, 'resolve', 'artifact', doc.id), { documentContent: 'x' })).status).toBe(400);
    });

    it('addresses comments written before the shared model by their converted id', async () => {
        const doc = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'text' });
        fs.writeFileSync(path.join(front.dataDir, 'repos', WS, 'artifacts', doc.id, 'comments.json'), JSON.stringify([
            { id: 'abcdef012345', anchorText: 'text', body: 'old', status: 'open', createdAt: 'a', updatedAt: 'a' },
        ]));
        const [old] = (await request('GET', list(doc.id))).body.comments;
        expect(old).toMatchObject({ selectedText: 'text', comment: 'old' });

        expect((await request('PATCH', item(doc.id, old.id), { status: 'resolved' })).status).toBe(200);
        const stored = JSON.parse(fs.readFileSync(path.join(front.dataDir, 'repos', WS, 'artifacts', doc.id, 'comments.json'), 'utf8'));
        expect(stored).toEqual([expect.objectContaining({ id: old.id, selectedText: 'text', comment: 'old', status: 'resolved' })]);
        expect(stored[0].anchorText).toBeUndefined();
    });
});
