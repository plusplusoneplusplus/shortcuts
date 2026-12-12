/**
 * Artifact and canvas comments through the shared comment routes (`kind=artifact`).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { createRouter } from '../../../src/server/shared/router';
import { registerCommentRoutes } from '../../../src/server/comments/comment-routes';
import { createArtifactCommentKind } from '../../../src/server/canvas/canvas-comments-handler';
import { CanvasStore } from '../../../src/server/canvas/canvas-store';
import type { Route } from '../../../src/server/types';
import { commentsUrl, commentUrl, commentActionUrl } from '../../helpers/comment-urls';

const WS = 'artifact-comments-ws';

function request(handler: ReturnType<typeof createRouter>, method: string, url: string, body?: unknown): Promise<{ status: number; body: any }> {
    return new Promise((resolve, reject) => {
        const server = http.createServer(handler);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            if (!address || typeof address === 'string') return server.close(() => reject(new Error('Server did not bind')));
            const payload = body === undefined ? undefined : JSON.stringify(body);
            const req = http.request({
                hostname: '127.0.0.1', port: address.port, path: url, method,
                headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : undefined,
            }, res => {
                const chunks: Buffer[] = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => server.close(() => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : undefined });
                }));
            });
            req.on('error', error => server.close(() => reject(error)));
            if (payload) req.write(payload);
            req.end();
        });
    });
}

describe('artifact comments (kind=artifact)', () => {
    let dataDir: string;
    let store: CanvasStore;
    let handler: ReturnType<typeof createRouter>;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-artifact-comments-'));
        store = new CanvasStore(dataDir);
        const routes: Route[] = [];
        registerCommentRoutes(routes, [createArtifactCommentKind(dataDir, store)]);
        handler = createRouter({ routes, spaHtml: '' });
    });

    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const list = (id: string) => commentsUrl('', WS, 'artifact', id);
    const item = (id: string, cid: string, suffix = '') => commentUrl('', WS, 'artifact', id, cid, suffix);

    it('adds, lists, marks sent, replies to and deletes comments', async () => {
        const doc = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'alpha beta' });

        const created = await request(handler, 'POST', list(doc.id), { selectedText: 'alpha', comment: ' rename this ' });
        expect(created.status).toBe(201);
        const c = created.body.comment;
        expect(c).toMatchObject({ selectedText: 'alpha', comment: 'rename this', status: 'open' });

        expect((await request(handler, 'GET', list(doc.id))).body.comments).toEqual([c]);

        const sent = await request(handler, 'PATCH', item(doc.id, c.id), { status: 'sent' });
        expect(sent.body.comment.status).toBe('sent');

        const reply = await request(handler, 'POST', item(doc.id, c.id, '/replies'), { text: 'Done', author: 'AI' });
        expect(reply.status).toBe(201);
        expect(store.readComments(WS, doc.id)![0].replies).toEqual([expect.objectContaining({ text: 'Done' })]);

        expect((await request(handler, 'DELETE', item(doc.id, c.id))).status).toBe(204);
        expect(store.readComments(WS, doc.id)).toEqual([]);
    });

    it('works on canvas records too, such as an Excalidraw scene', async () => {
        const scene = store.createCanvas({ workspaceId: WS, title: 'Arch', type: 'excalidraw', content: '{"type":"excalidraw","elements":[]}' });
        const created = await request(handler, 'POST', list(scene.id), { selectedText: 'box1', comment: 'tweak this box' });
        expect(created.status).toBe(201);
        expect((await request(handler, 'GET', list(scene.id))).body.comments[0].comment).toBe('tweak this box');
    });

    it('truncates oversized anchors and comments', async () => {
        const doc = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'text' });
        const created = await request(handler, 'POST', list(doc.id), { selectedText: 'x'.repeat(2000), comment: 'y'.repeat(10000) });
        expect(created.body.comment.selectedText).toHaveLength(500);
        expect(created.body.comment.comment).toHaveLength(4000);
    });

    it('validates payloads and unknown targets', async () => {
        const doc = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'text' });
        expect((await request(handler, 'POST', list(doc.id), { selectedText: 'text' })).status).toBe(400);
        expect((await request(handler, 'POST', list(doc.id), { comment: 'no anchor' })).status).toBe(400);
        expect((await request(handler, 'POST', list('missing-000000'), { selectedText: 'a', comment: 'b' })).status).toBe(404);
        expect((await request(handler, 'GET', list('missing-000000'))).status).toBe(404);
        expect((await request(handler, 'GET', list('BAD..ID'))).status).toBe(400);
        expect((await request(handler, 'PATCH', item(doc.id, '00000000-0000-4000-8000-000000000000'), { status: 'sent' })).status).toBe(404);
        expect((await request(handler, 'POST', commentActionUrl('', WS, 'resolve', 'artifact', doc.id), { documentContent: 'x' })).status).toBe(400);
    });

    it('addresses comments written before the shared model by their converted id', async () => {
        const doc = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'text' });
        fs.writeFileSync(path.join(dataDir, 'repos', WS, 'artifacts', doc.id, 'comments.json'), JSON.stringify([
            { id: 'abcdef012345', anchorText: 'text', body: 'old', status: 'open', createdAt: 'a', updatedAt: 'a' },
        ]));
        const [old] = (await request(handler, 'GET', list(doc.id))).body.comments;
        expect(old).toMatchObject({ selectedText: 'text', comment: 'old' });

        expect((await request(handler, 'PATCH', item(doc.id, old.id), { status: 'resolved' })).status).toBe(200);
        const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'repos', WS, 'artifacts', doc.id, 'comments.json'), 'utf8'));
        expect(stored).toEqual([expect.objectContaining({ id: old.id, selectedText: 'text', comment: 'old', status: 'resolved' })]);
        expect(stored[0].anchorText).toBeUndefined();
    });
});
