/**
 * End-to-end tests validating the full server lifecycle, multi-workspace
 * isolation, concurrent access, and error handling.
 *
 * Uses port 0 (OS-assigned) for test isolation.
 */

import { chatSettingsRequest } from '../helpers/chat-settings-rpc-request';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createExecutionServer } from '../../src/server/index';
import { safeRm, safeRmSync } from '../helpers/safe-rm';
import { patchProcess, seedProcess } from '../helpers/seed-process';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';
import { createMockSDKService } from '../helpers/mock-sdk-service';
import { isWorkspaceWireRequest, workspaceRequest } from '../helpers/workspace-rpc-request';
import { chatReadsRequest } from '../helpers/chat-reads-rpc-request';

// ============================================================================
// Helpers
// ============================================================================

/** Make an HTTP request and return status, headers, and body. */
function requestHttp(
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
                headers: {
                    'Content-Type': 'application/json',
                    ...options.headers,
                },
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
        if (options.body) { req.write(options.body); }
        req.end();
    });
}

function makeProcessBody(id: string, overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
        id,
        promptPreview: `prompt-${id}`,
        fullPrompt: `Full prompt for ${id}`,
        status: 'running',
        startTime: new Date().toISOString(),
        type: 'clarification',
        ...overrides,
    });
}

function makeWorkspaceBody(id: string, name: string): string {
    return JSON.stringify({ id, name, rootPath: `/ws/${name}` });
}

// ============================================================================
// Test Suite
// ============================================================================

describe('Server Integration', () => {
    let server: ExecutionServer;
    let stubServer: ExecutionServer;
    let store: SqliteProcessStore;
    let baseUrl: string;
    let stubBaseUrl: string;
    let tmpDir: string;
    let stubTmpDir: string;

    beforeAll(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'integ-'));
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        const { service: mockAiService } = createMockSDKService();
        server = await createExecutionServer({ store, port: 0, host: '127.0.0.1', dataDir: tmpDir, fileConfig: {}, aiService: mockAiService as any });
        baseUrl = server.url;

        // Create a second server using the default stub store (no store option)
        stubTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'integ-stub-'));
        const { service: stubMockAiService } = createMockSDKService();
        stubServer = await createExecutionServer({ port: 0, host: '127.0.0.1', dataDir: stubTmpDir, fileConfig: {}, aiService: stubMockAiService as any });
        stubBaseUrl = stubServer.url;
    });

    afterAll(async () => {
        // Force-close all connections before closing the servers
        await server.close();
        await stubServer.close();
        safeRmSync(tmpDir);
        safeRmSync(stubTmpDir);
    }, 10_000);

    // ------------------------------------------------------------------
    // Full Lifecycle
    // ------------------------------------------------------------------
    describe('full lifecycle', () => {
        const wsId = 'ws-lifecycle';
        const procId = 'lifecycle-proc-1';

        it('should register workspace → 201', async () => {
            const res = await request(`${baseUrl}/api/workspaces`, {
                method: 'POST',
                body: makeWorkspaceBody(wsId, 'lifecycle'),
            });
            expect(res.status).toBe(201);
        });

        it('should seed a process', async () => {
            const created = await seedProcess(store, JSON.parse(makeProcessBody(procId, { workspaceId: wsId })));
            expect(created.id).toBe(procId);
        });

        it('should get process → 200 with correct data', async () => {
            const res = await request(`${baseUrl}/api/processes/${procId}`);
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.process.id).toBe(procId);
        });

        it('should read a raw field write back', async () => {
            await patchProcess(store, procId, { status: 'completed', result: 'done' });
            const res = await request(`${baseUrl}/api/processes/${procId}`);
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.process.status).toBe('completed');
        });

        it('should list processes → 200 with array', async () => {
            const res = await request(`${baseUrl}/api/processes?workspace=${wsId}`);
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.processes.length).toBeGreaterThanOrEqual(1);
        });

        it('should delete process → 204', async () => {
            const res = await request(`${baseUrl}/api/processes/${procId}`, { method: 'DELETE' });
            expect(res.status).toBe(204);
        });

        it('should return 404 for deleted process', async () => {
            const res = await request(`${baseUrl}/api/processes/${procId}`);
            expect(res.status).toBe(404);
        });
    });

    // ------------------------------------------------------------------
    // Settings
    // ------------------------------------------------------------------
    describe('settings', () => {
        it('uses explicit fixture defaults independently of ambient configuration', async () => {
            for (const url of [baseUrl, stubBaseUrl]) {
                const res = await request(`${url}/rpc/coc.v1.ServerService/GetServer`, {
                    method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' },
                });
                expect(res.status).toBe(200);
                const { features } = JSON.parse(res.body).server;
                expect(features.chatHistoryPagingEnabled).toBe(true);
                expect(features.browserControlEnabled).toBe(false);
            }
        });
    });

    // ------------------------------------------------------------------
    // Multi-Workspace Isolation
    // ------------------------------------------------------------------
    describe('multi-workspace', () => {
        beforeEach(async () => {
            // Clean slate
            await store.clearProcesses();
        });

        it('should isolate processes by workspace', async () => {
            // Register workspaces
            await request(`${baseUrl}/api/workspaces`, {
                method: 'POST',
                body: makeWorkspaceBody('ws-a', 'A'),
            });
            await request(`${baseUrl}/api/workspaces`, {
                method: 'POST',
                body: makeWorkspaceBody('ws-b', 'B'),
            });

            // Create processes in each
            await seedProcess(store, JSON.parse(makeProcessBody('pa1', { workspaceId: 'ws-a' })));
            await seedProcess(store, JSON.parse(makeProcessBody('pa2', { workspaceId: 'ws-a' })));
            await seedProcess(store, JSON.parse(makeProcessBody('pb1', { workspaceId: 'ws-b' })));

            // Query workspace A
            const resA = await request(`${baseUrl}/api/processes?workspace=ws-a`);
            const bodyA = JSON.parse(resA.body);
            expect(bodyA.processes).toHaveLength(2);

            // Query workspace B
            const resB = await request(`${baseUrl}/api/processes?workspace=ws-b`);
            const bodyB = JSON.parse(resB.body);
            expect(bodyB.processes).toHaveLength(1);

            // Query all
            const resAll = await request(`${baseUrl}/api/processes`);
            const bodyAll = JSON.parse(resAll.body);
            expect(bodyAll.processes).toHaveLength(3);
        });
    });

    // ------------------------------------------------------------------
    // Concurrent Requests
    // ------------------------------------------------------------------
    describe('concurrent', () => {
        beforeEach(async () => {
            await store.clearProcesses();
        });

        it('should handle 10 simultaneous seeds', async () => {
            const results = await Promise.all(
                Array.from({ length: 10 }, (_, i) =>
                    seedProcess(store, JSON.parse(makeProcessBody(`conc-${i}`)))
                )
            );

            // All IDs should be unique
            const ids = results.map(r => r.id);
            expect(new Set(ids).size).toBe(10);

            // List should contain all 10
            const listRes = await request(`${baseUrl}/api/processes`);
            const body = JSON.parse(listRes.body);
            expect(body.processes).toHaveLength(10);
        });
    });

    // ------------------------------------------------------------------
    // SqliteProcessStore Persistence
    // ------------------------------------------------------------------
    describe('process store persistence', () => {
        it('should survive server restart with SqliteProcessStore', async () => {
            const restartDir = fs.mkdtempSync(path.join(os.tmpdir(), 'integ-restart-'));

            // --- First server lifecycle ---
            const dbPath = path.join(restartDir, 'processes.db');
            const store1 = new SqliteProcessStore({ dbPath });
            const { service: s1MockAi } = createMockSDKService();
            const server1 = await createExecutionServer({ store: store1, port: 0, host: '127.0.0.1', dataDir: restartDir, fileConfig: {}, aiService: s1MockAi as any });

            await seedProcess(store1, JSON.parse(makeProcessBody('restart-1', { status: 'completed', result: 'done' })));
            await seedProcess(store1, JSON.parse(makeProcessBody('restart-2', { status: 'running' })));

            await server1.close();
            store1.close();

            // --- Second server lifecycle (same database) ---
            const store2 = new SqliteProcessStore({ dbPath });
            const { service: s2MockAi } = createMockSDKService();
            const server2 = await createExecutionServer({ store: store2, port: 0, host: '127.0.0.1', dataDir: restartDir, fileConfig: {}, aiService: s2MockAi as any });

            try {
                const listRes = await request(`${server2.url}/api/processes`);
                expect(listRes.status).toBe(200);
                const body = JSON.parse(listRes.body);
                const ids = body.processes.map((p: any) => p.id);
                expect(ids).toContain('restart-1');
                expect(ids).toContain('restart-2');
            } finally {
                await server2.close();
                store2.close();
                safeRmSync(restartDir);
            }
        });
    });
});/** Chat-settings routes now go over ChatService; everything else is plain HTTP. */
async function request(url: string, options: { method?: string; body?: string; headers?: Record<string, string> } = {}): Promise<any> {
    if (isWorkspaceWireRequest(url, options.method)) {return workspaceRequest(url, options) as never;}
    return (await chatReadsRequest(url, options)) ?? (await chatSettingsRequest(url, options)) ?? requestHttp(url, options);
}
