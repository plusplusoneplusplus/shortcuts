/**
 * Verifies that published queue-updated events name the repo whose queue
 * changed, and only that one.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createExecutionServer } from '../../src/server/index';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';
import { safeRmSync } from '../helpers/safe-rm';
import { isQueueWireRequest, queueRequest } from '../helpers/queue-rpc-request';
import { isWorkspaceWireRequest, workspaceRequest } from '../helpers/workspace-rpc-request';

// ============================================================================
// Helpers
// ============================================================================

function postJSON(
    url: string,
    data: unknown
): Promise<{ status: number; body: string }> {
    // The queue control routes are gone: run the old wire over ChatService.
    if (isQueueWireRequest(url, 'POST')) {return queueRequest(url, url, { method: 'POST', body: JSON.stringify(data) });}
    if (isWorkspaceWireRequest(url, 'POST')) {return workspaceRequest(url, { method: 'POST', body: data });}
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const body = JSON.stringify(data);
        const req = http.request(
            {
                hostname: parsed.hostname,
                port: parsed.port,
                path: parsed.pathname + parsed.search,
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (c: Buffer) => chunks.push(c));
                res.on('end', () =>
                    resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf-8') })
                );
            }
        );
        req.on('error', reject);
        req.write(body);
        req.end();
    });
}

function makeTask(workingDirectory: string, displayName: string) {
    return {
        type: 'chat',
        priority: 'normal',
        displayName,
        payload: { kind: 'chat', mode: 'autopilot', prompt: 'test', workingDirectory },
        config: {},
    };
}

/** The server under test (its published events are what clients re-read on). */
let publisher: ExecutionServer | undefined;

/**
 * Collect the events the server publishes to its change feed (EventService.Watch),
 * parsed. Returns a handle whose close() stops collecting, and the events array.
 */
function connectWS(_port: number): Promise<{ ws: { close(): void }; messages: any[] }> {
    const messages: any[] = [];
    const stop = publisher!.wsServer.onProcessEvent(message => messages.push(JSON.parse(JSON.stringify(message))));
    return Promise.resolve({ ws: { close: stop }, messages });
}

// ============================================================================
// Test Suite
// ============================================================================

describe('Per-Repo WebSocket Events', () => {
    let server: ExecutionServer;
    let baseUrl: string;
    let tmpDir: string;

    beforeAll(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'per-repo-ws-'));
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        server = await createExecutionServer({
            port: 0,
            host: '127.0.0.1',
            dataDir: tmpDir,
            store,
        });
        baseUrl = server.url;
        publisher = server;
    });

    afterAll(async () => {
        await server.close();
        safeRmSync(tmpDir);
    }, 10_000);

    it('should emit queue-updated with correct repoId when a task is enqueued for repo A', async () => {
        const repoA = path.resolve('/tmp/test-repo-ws-a');
        const expectedRepoId = 'ws-repo-a';

        // Register workspace so bridge maps repoId correctly
        await postJSON(`${baseUrl}/api/workspaces`, { id: expectedRepoId, name: expectedRepoId, rootPath: repoA });

        const parsed = new URL(baseUrl);
        const { ws, messages } = await connectWS(Number(parsed.port));


        // Pause queue to prevent auto-execution (keeps tasks in queued state)
        await postJSON(`${baseUrl}/api/queue/pause`, {});

        // Enqueue task for repoA
        const res = await postJSON(`${baseUrl}/api/queue`, makeTask(repoA, 'WS Test A'));
        expect(res.status).toBe(201);

        const signal = { type: 'queue-updated', repoId: expectedRepoId };
        await vi.waitFor(() => expect(messages).toContainEqual(signal), 5000);

        ws.close();

        // Resume queue for cleanup
        await postJSON(`${baseUrl}/api/queue/resume`, {});
    });

    it('should NOT emit queue-updated with repoId matching repo B when task is enqueued for repo A', async () => {
        const repoA = path.resolve('/tmp/test-repo-ws-a2');
        const repoB = path.resolve('/tmp/test-repo-ws-b2');
        const repoBId = 'ws-repo-b2';

        // Register workspace for repoB so its repoId is predictable
        await postJSON(`${baseUrl}/api/workspaces`, { id: 'ws-repo-a2', name: 'ws-repo-a2', rootPath: repoA });
        await postJSON(`${baseUrl}/api/workspaces`, { id: repoBId, name: repoBId, rootPath: repoB });

        await postJSON(`${baseUrl}/api/queue/pause`, {});

        const parsed = new URL(baseUrl);
        const { ws, messages } = await connectWS(Number(parsed.port));

        // Enqueue task for repoA only
        await postJSON(`${baseUrl}/api/queue`, makeTask(repoA, 'WS Test A2'));

        await vi.waitFor(() => expect(messages).toContainEqual({ type: 'queue-updated', repoId: 'ws-repo-a2' }), 5000);
        expect(messages).not.toContainEqual({ type: 'queue-updated', repoId: repoBId });

        ws.close();
        await postJSON(`${baseUrl}/api/queue/resume`, {});
    });
});
