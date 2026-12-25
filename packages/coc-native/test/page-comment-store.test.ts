/**
 * `PageCommentStore` asks coc-server over the internal channel. A stand-in
 * coc-server answers here; the real one is covered by coc's rust-front
 * conformance tests.
 */

import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PageCommentStore } from '../src/comments';
import { configureInternalChannel } from '../src/internal-channel';

describe('PageCommentStore', () => {
    let server: http.Server;
    let calls: Array<{ url?: string; body: any }>;
    let answer: unknown;

    beforeEach(async () => {
        calls = [];
        server = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('end', () => {
                calls.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
                res.writeHead(200, { 'content-type': 'application/json', 'x-coc-internal-version': '1' });
                res.end(JSON.stringify({ result: answer }));
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        configureInternalChannel({ port: (server.address() as AddressInfo).port, secret: 's' });
    });
    afterEach(async () => {
        configureInternalChannel(undefined);
        await new Promise<void>(resolve => server.close(() => resolve()));
    });

    it('opens the store and calls its operations over the internal channel', async () => {
        const store = new PageCommentStore('/data');
        answer = null;
        await store.open();
        answer = 'null';
        await store.deleteChat('ws', 'chat');
        // The answer is JSON text, so its key order survives.
        answer = '{"z":1,"success":true}';
        expect(JSON.stringify(await store.agentReply('ws', 'chat', { id: 'a' }, 5))).toBe('{"z":1,"success":true}');
        expect(calls).toEqual([
            { url: '/__coc_internal/v1/store/comments/open', body: { dataDir: '/data' } },
            { url: '/__coc_internal/v1/store/comments/deleteChat', body: { dataDir: '/data', args: '{"ws":"ws","chat":"chat"}' } },
            { url: '/__coc_internal/v1/store/comments/agentReply', body: { dataDir: '/data', args: '{"ws":"ws","chat":"chat","args":{"id":"a"},"nowMs":5}' } },
        ]);
    });

    it('fails rather than opening the store here when coc-server is not there', async () => {
        configureInternalChannel(undefined);
        const store = new PageCommentStore('/data');
        await expect(store.open()).rejects.toMatchObject({ code: 'unavailable' });
        await expect(store.deleteChat('ws', 'chat')).rejects.toMatchObject({ code: 'unavailable' });
        expect(calls).toEqual([]);
    });
});
