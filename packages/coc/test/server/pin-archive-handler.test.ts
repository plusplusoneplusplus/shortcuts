/**
 * Tests pinning, archiving and resolving chats through ChatService.UpdateChat,
 * and the pinned-list REST route.
 * Uses a real SqliteProcessStore for integration testing.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Code } from '@connectrpc/connect';
import { ChatService, ChatState, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { createExecutionServer } from '../../src/server/index';
import type { ExecutionServer } from '../../src/server/types';
import { repoChatListRequest, isRepoChatListUrl } from '../helpers/repo-chat-list-rpc-request';
import { chatReadsRequest, isChatReadUrl } from '../helpers/chat-reads-rpc-request';

// ============================================================================
// HTTP helpers
// ============================================================================

function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    if (isChatReadUrl(url, options.method)) {return chatReadsRequest(url, options) as never;}
    if (isRepoChatListUrl(url)) {return repoChatListRequest(url, options).then(r => ({ headers: {}, ...r })) as never;}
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

// ============================================================================
// Tests
// ============================================================================

describe('Pin & Archive REST API', () => {
    let server: ExecutionServer;
    let baseUrl: string;
    let tmpDir: string;
    let store: SqliteProcessStore;

    const wsId = 'ws-pin-test';

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-pin-archive-'));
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

    async function addProcess(id: string, workspaceId = wsId, parentProcessId?: string) {
        await store.addProcess({
            id,
            type: 'ai',
            promptPreview: 'test',
            fullPrompt: 'test',
            status: 'completed',
            startTime: new Date('2024-01-01T00:00:00Z'),
            endTime: new Date('2024-01-01T00:01:00Z'),
            parentProcessId,
            metadata: { type: 'ai', workspaceId },
        });
    }

    const chats = () => createCocClient(ChatService, createCocTransport({ baseUrl }));
    const update = (id: string, chat: Record<string, unknown>, paths: string[]) => chats().updateChat({ chat: { id, ...chat }, updateMask: { paths } });

    describe('UpdateChat state (resolve)', () => {
        it('stores the mark on the chat, keeps its metadata, and lists it in summaries', async () => {
            await addProcess('chat-1');
            await update('chat-1', { state: ChatState.DONE }, ['state']);
            const stored = await store.getProcess('chat-1');
            const resolution = (stored?.metadata as { threadResolution?: { resolved: boolean } }).threadResolution;
            expect(resolution?.resolved).toBe(true);
            expect(stored?.metadata).toEqual(expect.objectContaining({ workspaceId: wsId, threadResolution: resolution }));

            const summaries = JSON.parse((await getJSON(`${baseUrl}/api/processes/summaries?workspace=${wsId}`)).body).summaries;
            expect(summaries.find((s: any) => s.id === 'chat-1').resolution).toEqual(resolution);

            await update('chat-1', { state: ChatState.IDLE }, ['state']);
            expect(((await store.getProcess('chat-1'))?.metadata as { threadResolution?: { resolved: boolean } }).threadResolution?.resolved).toBe(false);
        });

        it('rejects other states and an unknown chat', async () => {
            await addProcess('chat-2');
            await expect(update('chat-2', { state: ChatState.WORKING }, ['state'])).rejects.toMatchObject({ code: Code.InvalidArgument });
            await expect(update('nope', { state: ChatState.DONE }, ['state'])).rejects.toMatchObject({ code: Code.NotFound });
        });
    });

    // ── Pin tests ──────────────────────────────────────────────────────

    describe('UpdateChat pinned', () => {
        it('persists independent parent and child pins without crossing workspaces or changing their relationship', async () => {
            await addProcess('parent');
            await addProcess('child', wsId, 'parent');
            await addProcess('other-parent', 'ws-other');
            for (const id of ['parent', 'child', 'other-parent']) {
                await update(id, { pinned: true }, ['pinned']);
            }

            // A fresh database reader sees durable pins, independently of UI state.
            const restored = new SqliteProcessStore({ dbPath: path.join(tmpDir, 'test.db') });
            try {
                expect(restored.getPinnedProcesses(wsId).map(p => p.id).sort()).toEqual(['child', 'parent']);
                expect(restored.getPinnedProcesses('ws-other').map(p => p.id)).toEqual(['other-parent']);
                expect((await restored.getProcess('child'))?.parentProcessId).toBe('parent');
            } finally {
                restored.close();
            }

            await update('parent', { pinned: false }, ['pinned']);
            expect(store.getPinnedProcesses(wsId).map(p => p.id)).toEqual(['child']);
            expect((await store.getProcess('child'))?.parentProcessId).toBe('parent');
            expect(store.getPinnedProcesses('ws-other').map(p => p.id)).toEqual(['other-parent']);
        });

        it('pins a chat and returns it pinned', async () => {
            await addProcess('p1');
            const { chat } = await update('p1', { pinned: true }, ['pinned']);
            expect(chat?.pinned).toBe(true);
            expect((await store.getProcess('p1'))!.pinnedAt).toBeTruthy();
        });

        it('auto-unarchives an archived chat when pinning', async () => {
            await addProcess('p-arch');
            store.archiveProcess('p-arch');
            const { chat } = await update('p-arch', { pinned: true }, ['pinned']);
            expect(chat).toMatchObject({ pinned: true, archived: false });
            const proc = await store.getProcess('p-arch');
            expect(proc!.pinnedAt).toBeTruthy();
            expect(proc!.archived).toBeUndefined();
        });

        it('unpins a chat', async () => {
            await addProcess('p2');
            store.pinProcess('p2', new Date().toISOString());
            const { chat } = await update('p2', { pinned: false }, ['pinned']);
            expect(chat?.pinned).toBe(false);
            expect((await store.getProcess('p2'))!.pinnedAt).toBeUndefined();
        });
    });

    // ── Archive tests ──────────────────────────────────────────────────

    describe('UpdateChat archived', () => {
        it('archives and unarchives a chat', async () => {
            await addProcess('a1');
            expect((await update('a1', { archived: true }, ['archived'])).chat?.archived).toBe(true);
            expect((await store.getProcess('a1'))!.archived).toBe(true);
            expect((await update('a1', { archived: false }, ['archived'])).chat?.archived).toBe(false);
            expect((await store.getProcess('a1'))!.archived).toBeUndefined();
        });
    });

    it('no longer serves the old pin, archive and resolve routes', async () => {
        await addProcess('old');
        for (const [method, url] of [['PATCH', '/api/processes/old/pin'], ['PATCH', '/api/processes/old/archive'], ['PATCH', '/api/processes/old/resolve'], ['POST', '/api/processes/archive'], ['POST', '/api/processes/unarchive']]) {
            const res = await request(`${baseUrl}${url}`, { method, body: '{}', headers: { 'Content-Type': 'application/json' } });
            expect(res.status, `${method} ${url}`).toBe(404);
        }
    });

    // ── GET pinned processes ───────────────────────────────────────────

    describe('GET /api/workspaces/:id/pinned', () => {
        it('projects current chat modes and Ralph identity without assigning modes to non-chat pins', async () => {
            for (const [id, type, mode, ralph] of [
                ['ask-pin', 'chat', 'ask', undefined],
                ['ralph-pin', 'chat', 'ask', { sessionId: 'session-one', phase: 'grilling' }],
                ['unknown-pin', 'chat', 'future-mode', undefined],
                ['script-pin', 'run-script', 'autopilot', undefined],
            ] as const) {
                await store.addProcess({ id, type, status: 'completed', startTime: new Date(),
                    metadata: { type, workspaceId: wsId, mode, ralph } });
                store.pinProcess(id, '2026-04-01T12:00:00.000Z');
            }
            const response = await getJSON(`${baseUrl}/api/workspaces/${wsId}/pinned`);
            expect(response.status).toBe(200);
            const entries = JSON.parse(response.body).entries;
            expect(entries.find((entry: { id: string }) => entry.id === 'ask-pin').executionMode).toBe('ask');
            expect(entries.find((entry: { id: string }) => entry.id === 'ralph-pin').executionMode).toBe('ralph');
            expect(entries.find((entry: { id: string }) => entry.id === 'unknown-pin').executionMode).toBeNull();
            expect(entries.find((entry: { id: string }) => entry.id === 'script-pin')).not.toHaveProperty('executionMode');
        });

        it('returns pinned processes for workspace', async () => {
            await addProcess('gp1');
            await addProcess('gp2');

            store.pinProcess('gp1', '2026-04-01T12:00:00.000Z');
            store.pinProcess('gp2', '2026-04-02T12:00:00.000Z');

            const res = await getJSON(`${baseUrl}/api/workspaces/${wsId}/pinned`);
            expect(res.status).toBe(200);

            const body = JSON.parse(res.body);
            expect(body.entries).toHaveLength(2);
            // Newest first
            expect(body.entries[0].id).toBe('gp2');
            expect(body.entries[1].id).toBe('gp1');
        });

        it('returns empty array when nothing is pinned', async () => {
            const res = await getJSON(`${baseUrl}/api/workspaces/${wsId}/pinned`);
            expect(res.status).toBe(200);

            const body = JSON.parse(res.body);
            expect(body.entries).toEqual([]);
        });
    });
});
