/**
 * Tests per-message pin and archive (ChatService.UpdateMessage) and the pinned turns route.
 * Uses a real SqliteProcessStore for integration testing.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { createExecutionServer } from '../../src/server/index';
import type { ExecutionServer } from '../../src/server/types';
import { Code } from '@connectrpc/connect';
import { ChatService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';

// ============================================================================
// HTTP helpers
// ============================================================================

function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const req = http.request(
            {
                hostname: parsed.hostname,
                port: parsed.port,
                path: parsed.pathname + parsed.search,
                method: options.method || 'GET',
                headers: options.headers,
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () => {
                    resolve({
                        status: res.statusCode || 0,
                        headers: res.headers,
                        body: Buffer.concat(chunks).toString('utf-8'),
                    });
                });
            }
        );
        req.on('error', reject);
        if (options.body) req.write(options.body);
        req.end();
    });
}

function getJSON(url: string) {
    return request(url);
}

function patchJSON(url: string, data: unknown) {
    return request(url, {
        method: 'PATCH',
        body: JSON.stringify(data),
        headers: { 'Content-Type': 'application/json' },
    });
}

function deleteReq(url: string) {
    return request(url, { method: 'DELETE' });
}

// ============================================================================
// Tests
// ============================================================================

describe('Turn Actions REST API', () => {
    let server: ExecutionServer;
    let baseUrl: string;
    let tmpDir: string;
    let store: SqliteProcessStore;

    const wsId = 'ws-turn-test';

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-turn-actions-'));
        store = new SqliteProcessStore({ dbPath: path.join(tmpDir, 'test.db') });

        await store.registerWorkspace({
            id: wsId,
            name: 'Test Workspace',
            rootPath: '/tmp/test-repo',
        });

        server = await createExecutionServer({ port: 0, dataDir: tmpDir, store });
        baseUrl = server.url;
    });

    afterEach(async () => {
        await server.close();
        store.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    async function addProcessWithTurns(id: string, turnCount: number = 3) {
        await store.addProcess({
            id,
            type: 'ai',
            promptPreview: 'test',
            fullPrompt: 'test',
            status: 'completed',
            startTime: new Date('2024-01-01T00:00:00Z'),
            endTime: new Date('2024-01-01T00:01:00Z'),
            metadata: { type: 'ai', workspaceId: wsId },
        });
        for (let i = 0; i < turnCount; i++) {
            await store.appendConversationTurn(id, (idx) => ({
                role: i % 2 === 0 ? 'user' : 'assistant',
                content: `message-${idx}`,
                timestamp: new Date(),
                turnIndex: idx,
                timeline: [],
            }));
        }
    }

    // ── Removed delete/restore routes ──────────────────────────────────

    describe('removed per-turn delete routes', () => {
        it('no longer exposes DELETE /api/processes/:id/turns/:turnIndex', async () => {
            await addProcessWithTurns('p1');

            const res = await deleteReq(`${baseUrl}/api/processes/p1/turns/0`);
            expect(res.status).toBe(404);

            // The turn is untouched in the store.
            const proc = await store.getProcess('p1');
            const turn0 = proc!.conversationTurns!.find(t => t.turnIndex === 0);
            expect(turn0?.deletedAt).toBeUndefined();
        });

        it('no longer exposes PATCH /api/processes/:id/turns/:turnIndex/restore', async () => {
            await addProcessWithTurns('p1');

            const res = await patchJSON(`${baseUrl}/api/processes/p1/turns/0/restore`, {});
            expect(res.status).toBe(404);
        });
    });

    // ── Pin and archive over ChatService.UpdateMessage ─────────────────

    function rpc() {
        return createCocClient(ChatService, createCocTransport({ baseUrl }));
    }

    describe('ChatService.UpdateMessage', () => {
        it('pins a turn and answers the message with pinnedAt', async () => {
            await addProcessWithTurns('p1');

            const { message } = await rpc().updateMessage({ message: { id: 't1', chatId: 'p1', pinned: true }, updateMask: { paths: ['pinned'] } });
            expect(message?.id).toBe('t1');
            expect(message?.pinned).toBe(true);
            expect(message?.pinnedAt).toBeDefined();
            expect(store.getPinnedTurns('p1').map(t => t.turnIndex)).toEqual([1]);
        });

        it('unpins a turn', async () => {
            await addProcessWithTurns('p1');
            store.pinTurn('p1', 1, new Date().toISOString());

            const { message } = await rpc().updateMessage({ message: { id: 't1', chatId: 'p1', pinned: false }, updateMask: { paths: ['pinned'] } });
            expect(message?.pinned).toBe(false);
            expect(message?.pinnedAt).toBeUndefined();
            expect(store.getPinnedTurns('p1')).toEqual([]);
        });

        it('archives and unarchives a turn', async () => {
            await addProcessWithTurns('p1');

            const archived = await rpc().updateMessage({ message: { id: 't0', chatId: 'p1', archived: true }, updateMask: { paths: ['archived'] } });
            expect(archived.message?.archived).toBe(true);
            expect((await store.getProcess('p1'))!.conversationTurns!.find(t => t.turnIndex === 0)?.archived).toBe(true);

            const restored = await rpc().updateMessage({ message: { id: 't0', chatId: 'p1', archived: false }, updateMask: { paths: ['archived'] } });
            expect(restored.message?.archived).toBe(false);
        });

        it('answers NotFound for an unknown chat or message, InvalidArgument for other masks', async () => {
            await addProcessWithTurns('p1');
            await expect(rpc().updateMessage({ message: { id: 't0', chatId: 'nonexistent', pinned: true }, updateMask: { paths: ['pinned'] } }))
                .rejects.toMatchObject({ code: Code.NotFound });
            await expect(rpc().updateMessage({ message: { id: 't9', chatId: 'p1', pinned: true }, updateMask: { paths: ['pinned'] } }))
                .rejects.toMatchObject({ code: Code.NotFound });
            await expect(rpc().updateMessage({ message: { id: 't0', chatId: 'p1' }, updateMask: { paths: ['parts'] } }))
                .rejects.toMatchObject({ code: Code.InvalidArgument });
        });

        it('no longer exposes the PATCH pin and archive routes', async () => {
            await addProcessWithTurns('p1');
            expect((await patchJSON(`${baseUrl}/api/processes/p1/turns/1/pin`, { pinned: true })).status).toBe(404);
            expect((await patchJSON(`${baseUrl}/api/processes/p1/turns/1/archive`, { archived: true })).status).toBe(404);
        });
    });

    // ── GET pinned turns ───────────────────────────────────────────────

    describe('GET /api/processes/:id/turns/pinned', () => {
        it('returns pinned turns for a process', async () => {
            await addProcessWithTurns('p1');
            store.pinTurn('p1', 0, '2026-04-01T12:00:00.000Z');
            store.pinTurn('p1', 2, '2026-04-02T12:00:00.000Z');

            const res = await getJSON(`${baseUrl}/api/processes/p1/turns/pinned`);
            expect(res.status).toBe(200);

            const body = JSON.parse(res.body);
            expect(body.turns).toHaveLength(2);
            // Newest pinned first
            expect(body.turns[0].turnIndex).toBe(2);
            expect(body.turns[1].turnIndex).toBe(0);
        });

        it('returns empty array when nothing is pinned', async () => {
            await addProcessWithTurns('p1');

            const res = await getJSON(`${baseUrl}/api/processes/p1/turns/pinned`);
            expect(res.status).toBe(200);

            const body = JSON.parse(res.body);
            expect(body.turns).toEqual([]);
        });

        it('returns 404 for non-existent process', async () => {
            const res = await getJSON(`${baseUrl}/api/processes/nonexistent/turns/pinned`);
            expect(res.status).toBe(404);
        });
    });
});
