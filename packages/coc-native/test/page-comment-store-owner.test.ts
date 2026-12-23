/**
 * `PageCommentStore` runs its operations where the `comments` store is owned:
 * in this process, or in coc-server over the internal channel. The owner is
 * stubbed here (it is read once per process) and a stand-in coc-server
 * answers; the real one is covered by coc's rust-front conformance tests.
 */

import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const owner = vi.hoisted(() => ({ value: 'server' }));
vi.mock('../src/store-owner', () => ({ storeOwner: () => owner.value }));

import { PageCommentStore } from '../src/comments';
import { configureInternalChannel } from '../src/internal-channel';

describe('PageCommentStore owned by coc-server', () => {
    let server: http.Server;
    let calls: Array<{ url?: string; body: any }>;
    let answer: unknown;

    beforeEach(async () => {
        owner.value = 'server';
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
        // The answer is JSON text, so its key order survives.
        answer = '[{"z":1,"id":"a"}]';
        expect(JSON.stringify(await store.read('ws', 'chat'))).toBe('[{"z":1,"id":"a"}]');
        expect(await store.readImage('ws', 'chat', { id: 'a' })).toBeUndefined();
        expect(calls).toEqual([
            { url: '/__coc_internal/v1/store/comments/open', body: { dataDir: '/data' } },
            { url: '/__coc_internal/v1/store/comments/list', body: { dataDir: '/data', args: '{"ws":"ws","chat":"chat"}' } },
        ]);
    });

    it('fails rather than opening the store here when coc-server is not there', async () => {
        configureInternalChannel(undefined);
        const store = new PageCommentStore('/data');
        await expect(store.open()).rejects.toMatchObject({ code: 'unavailable' });
        await expect(store.read('ws', 'chat')).rejects.toMatchObject({ code: 'unavailable' });
        expect(calls).toEqual([]);
    });

    it('has nothing to open when Node owns the store', async () => {
        owner.value = 'node';
        await new PageCommentStore('/data').open();
        expect(calls).toEqual([]);
    });
});
