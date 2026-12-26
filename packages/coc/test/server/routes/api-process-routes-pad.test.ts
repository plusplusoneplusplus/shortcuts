import { registerChatSettingsTestRoutes } from '../helpers/chat-settings-routes';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { createRouter } from '../../../src/server/shared/router';
import { ChatPadStore } from '@plusplusoneplusplus/coc-native';
import type { Route } from '../../../src/server/types';

describe('Chat Pad process routes', () => {
    let dataDir: string;
    let store: SqliteProcessStore;
    let padStore: ChatPadStore;
    let server: http.Server;
    let baseUrl: string;
    let enabled: boolean | undefined;

    const addChat = (id: string, workspaceId?: string) => store.addProcess({
        id, type: 'chat', status: 'completed', startTime: new Date(), promptPreview: id,
        metadata: { type: 'chat', workspaceId, mode: 'ask' },
    } as any);
    const url = (id: string, workspace?: string) => `/api/processes/${id}/pad${workspace ? `?workspace=${workspace}` : ''}`;
    const request = async (urlPath: string, options?: RequestInit) => {
        const response = await fetch(baseUrl + urlPath, { ...options, signal: AbortSignal.timeout(10000) });
        return { status: response.status, body: await response.json() };
    };
    const get = (id = 'chat-a', workspace = 'ws-a') => request(url(id, workspace));
    const put = (body: unknown, id = 'chat-a', workspace = 'ws-a') => request(url(id, workspace), {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const input = (value = 'req-123', expectedRevision = 0) => ({
        rows: [{ key: 'Request ID', value }], note: 'On call', expectedRevision,
    });

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-pad-routes-'));
        store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        padStore = new ChatPadStore(store.getDatabase(), dataDir);
        enabled = true;
        await addChat('chat-a', 'ws-a');
        await addChat('chat-b', 'ws-b');
        await addChat('group-chat', 'group-ws');
        const routes: Route[] = [];
        registerChatSettingsTestRoutes(routes, ({
            routes, store, dataDir, gitOpsStore: {} as any,
            getLiveFeatureFlags: () => ({ chatPadEnabled: enabled } as any),
        }) as any);
        server = http.createServer(createRouter({ routes }));
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });

    afterEach(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        store.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('reads empty and round-trips ordered rows, note and user attribution', async () => {
        expect(await get()).toEqual({ status: 200, body: { rows: [], note: '', revision: 0 } });
        const body = input();
        body.rows.push({ key: 'Region', value: '<west>\n  plain text' });
        const saved = await put(body);
        expect(saved.status).toBe(200);
        const pad = saved.body;
        expect(pad).toMatchObject({ revision: 1, note: 'On call', rows: [
            { key: 'Request ID', value: 'req-123', updatedBy: 'user' },
            { key: 'Region', value: '<west>\n  plain text', updatedBy: 'user' },
        ] });
        expect(pad.rows[0].id).toEqual(expect.any(String));
        expect(pad.rows[0].updatedAt).toEqual(expect.any(String));
        expect((await get()).body).toEqual(pad);
        expect(new ChatPadStore(store.getDatabase(), dataDir).getPad('ws-a', 'chat-a')).toEqual(pad);
        const edited = await put({ ...pad, rows: [{ ...pad.rows[0], key: 'Correlation ID', value: 'next' }], expectedRevision: 1 });
        expect(edited.status).toBe(200);
        expect(edited.body).toMatchObject({ revision: 2, rows: [{ id: pad.rows[0].id, key: 'Correlation ID', value: 'next' }] });
        expect((await put({ rows: [], note: '', expectedRevision: 2 })).body).toEqual({ rows: [], note: '', revision: 3 });
    });

    it('returns current pad on stale save without overwriting an AI update', async () => {
        const first = (await put(input())).body;
        const current = padStore.setValue('ws-a', 'chat-a', 'request_id', 'AI update').pad;
        const conflict = await put({ ...first, note: 'unsaved draft', expectedRevision: first.revision });
        expect(conflict.status).toBe(409);
        expect(conflict.body).toEqual({ error: expect.any(String), code: 'revision-conflict', ...current });
        expect((await get()).body).toEqual(current);
        const retry = await put({ rows: current.rows, note: 'unsaved draft', expectedRevision: current.revision });
        expect(retry.status).toBe(200);
        expect(retry.body).toMatchObject({ note: 'unsaved draft', revision: 3 });
    });

    it('emits pad-updated for successful user saves only', async () => {
        const emit = vi.spyOn(store, 'emitProcessEvent');
        const saved = (await put(input())).body;
        expect(emit).toHaveBeenCalledTimes(1);
        expect(emit).toHaveBeenCalledWith('chat-a', { type: 'pad-updated', padUpdate: { ...saved, editor: 'user', changedRowIds: [] } });
        expect((await put(input('stale', 0))).status).toBe(409);
        expect((await put({ rows: [{ key: '', value: 'x' }], note: '', expectedRevision: 1 })).status).toBe(400);
        expect(emit).toHaveBeenCalledTimes(1);
    });

    it('scopes access to the owner and isolates chat and repo-group pads', async () => {
        await put(input('one'));
        await put(input('two'), 'chat-b', 'ws-b');
        await put(input('group'), 'group-chat', 'group-ws');
        expect((await get()).body.rows[0].value).toBe('one');
        expect((await get('chat-b', 'ws-b')).body.rows[0].value).toBe('two');
        expect((await get('group-chat', 'group-ws')).body.rows[0].value).toBe('group');
        // Chat ids name one chat on the server, so the workspace query no longer scopes access.
        for (const [id, ws] of [['missing', 'ws-a']]) {
            expect((await get(id, ws)).status).toBe(404);
            expect((await put(input('intruder'), id, ws)).status).toBe(404);
        }
        expect((await get('chat-b', 'ws-b')).body.revision).toBe(1);
        // Unscoped callers still use the process's owning workspace.
        expect((await request(url('chat-b'))).body.rows[0].value).toBe('two');
        await store.forkProcess('chat-a', 'forked');
        expect((await get('forked')).body).toEqual({ rows: [], note: '', revision: 0 });
    });

    it('uses the canonical ID for queue_ aliases', async () => {
        expect((await put(input(), 'queue_chat-a')).status).toBe(200);
        expect((await get()).body).toEqual((await get('queue_chat-a')).body);
        expect(padStore.getPad('ws-a', 'queue_chat-a').revision).toBe(0);
    });

    it('rejects malformed bodies, invalid rows and length limits without writing', async () => {
        for (const body of [null, [], {}, { ...input(), expectedRevision: '0' },
            { ...input(), note: 1 }, { ...input(), note: 'x'.repeat(2001) },
            { ...input(), rows: [null] }, { ...input(), rows: [{ key: ' ', value: 'x' }] },
            { ...input(), rows: [{ key: 'x'.repeat(65), value: 'x' }] },
            { ...input(), rows: [{ key: 'ID', value: 'x'.repeat(2001) }] },
            { ...input(), rows: [{ key: 'ID', value: 5 }] },
            { ...input(), rows: [{ key: 'Request ID', value: 'a' }, { key: 'request_id', value: 'b' }] },
        ]) {
            expect((await put(body)).status, JSON.stringify(body)).toBe(400);
        }
        expect((await request(url('chat-a', 'ws-a'), { method: 'PUT', body: '{bad' })).status).toBe(400);
        expect((await get()).body.revision).toBe(0);
        expect((await put({ rows: [{ key: 'x'.repeat(64), value: 'x'.repeat(2000) }], note: 'x'.repeat(2000), expectedRevision: 0 })).status).toBe(200);
    });

    it('gates reads and writes live, defaults off, and preserves pads', async () => {
        await put(input());
        for (const flag of [false, undefined]) {
            enabled = flag;
            const off = await get();
            expect(off.status).toBe(404);
            expect(off.body.code).toBe('CHAT_PAD_DISABLED');
            expect((await put(input('changed', 1))).status).toBe(404);
        }
        enabled = true;
        expect((await get()).body).toMatchObject({ revision: 1, rows: [{ value: 'req-123' }] });
    });

    it('rejects a process without an owning workspace', async () => {
        await addChat('ownerless');
        expect((await request(url('ownerless'))).status).toBe(404);
        expect((await request(url('ownerless'), { method: 'PUT', body: JSON.stringify(input()) })).status).toBe(404);
    });

    it('finds the chat without reading its messages', async () => {
        const full = vi.spyOn(store, 'getProcess');
        const info = vi.spyOn(store, 'getProcessInfo');
        expect((await get()).status).toBe(200);
        expect((await put(input())).status).toBe(200);
        expect((await get('queue_chat-a')).status).toBe(200);
        expect((await get('missing')).status).toBe(404);
        expect((await request(url('ownerless-none'))).status).toBe(404);
        await addChat('ownerless');
        expect((await request(url('ownerless'))).status).toBe(404);
        expect(info).toHaveBeenCalledWith('queue_chat-a');
        expect(info).toHaveBeenCalledWith('chat-a');
        expect(full).not.toHaveBeenCalled();
    });
});
