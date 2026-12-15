/**
 * Tests for admin endpoints: data stats and wipe (ServerService), export and
 * import (REST, application/json only), version (ServerService).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createExecutionServer } from '../../src/server/index';
import { seedProcess } from '../helpers/seed-process';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';
import { registerAdminRoutes } from '../../src/server/admin/admin-handler';
import { createRouter } from '../../src/server/shared/router';
import type { Route } from '../../src/server/types';
import type { IAvailabilityResult } from '@plusplusoneplusplus/coc-agent-sdk';
import { SDKServiceRegistry } from '@plusplusoneplusplus/coc-agent-sdk';
import { createMockSDKService } from '../helpers/mock-sdk-service';
import { isWorkspaceWireRequest, workspaceRequest } from '../helpers/workspace-rpc-request';
import { chatReadsRequest, isChatReadUrl } from '../helpers/chat-reads-rpc-request';

// ============================================================================
// Helpers
// ============================================================================

function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    if (isWorkspaceWireRequest(url, options.method)) {return workspaceRequest(url, options) as never;}
    if (isChatReadUrl(url, options.method)) {return chatReadsRequest(url, options) as never;}
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const req = http.request(
            {
                // srv.url advertises localhost even for an explicit IPv4 bind.
                hostname: parsed.hostname === 'localhost' ? '127.0.0.1' : parsed.hostname,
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
            },
        );
        req.on('error', reject);
        if (options.body) { req.write(options.body); }
        req.end();
    });
}

/** POSTs a Connect JSON call to /rpc/coc.v1.<method>. */
function rpc(baseUrl: string, method: string, body: unknown = {}) {
    return request(`${baseUrl}/rpc/coc.v1.${method}`, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json' },
    });
}

// ============================================================================
// Tests
// ============================================================================

describe('Admin Handler', () => {
    let server: ExecutionServer | undefined;
    let sqliteStore: SqliteProcessStore | undefined;
    let dataDir: string;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-handler-test-'));
    });

    afterEach(async () => {
        if (server) {
            await server.close();
            server = undefined;
        }
        // Windows cannot remove a directory holding an open SQLite file.
        sqliteStore?.close();
        sqliteStore = undefined;
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    async function startServer(): Promise<ExecutionServer> {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        server = await createExecutionServer({ port: 0, host: '127.0.0.1', store, dataDir });
        return server;
    }

    // ========================================================================
    // ServerService.GetServer data_stats
    // ========================================================================

    describe('ServerService.GetServer data_stats', () => {
        it('should return what a wipe would delete and the storage backend', async () => {
            const srv = await startServer();

            // Seed some data
            await seedProcess(srv.store, {
                id: 'p1',
                promptPreview: 'test',
                fullPrompt: 'test',
                status: 'completed',
                startTime: new Date().toISOString(),
                type: 'clarification',
            });

            const res = await rpc(srv.url, 'ServerService/GetServer', { readMask: 'dataStats' });
            expect(res.status).toBe(200);

            const body = JSON.parse(res.body).server.dataStats;
            expect(body.stats.processes).toBe('1');
            expect(body.stats.workspaces).toBe('2'); // includes auto-registered global + my_work workspaces
            expect(body.stats.errors ?? []).toEqual([]);
            expect(body.backend).toBe('sqlite');
        });
    });

    // ========================================================================
    // ServerService.WipeData
    // ========================================================================

    describe('ServerService.WipeData', () => {
        it('should wipe data', async () => {
            const srv = await startServer();

            // Seed process
            await seedProcess(srv.store, {
                id: 'p1',
                promptPreview: 'test',
                fullPrompt: 'test',
                status: 'completed',
                startTime: new Date().toISOString(),
                type: 'clarification',
            });

            // Seed workspace
            await request(`${srv.url}/api/workspaces`, {
                method: 'POST',
                body: JSON.stringify({
                    id: 'ws1',
                    name: 'Test Workspace',
                    rootPath: dataDir,
                }),
                headers: { 'Content-Type': 'application/json' },
            });

            const wipeRes = await rpc(srv.url, 'ServerService/WipeData');

            expect(wipeRes.status).toBe(200);
            const result = JSON.parse(wipeRes.body).deleted;
            expect(result.processes).toBe('1');
            expect(result.workspaces).toBe('3'); // ws1 + auto-registered global + my_work workspaces
            expect(result.errors ?? []).toEqual([]);

            // Verify data is gone
            const processRes = await request(`${srv.url}/api/processes`);
            const processBody = JSON.parse(processRes.body);
            expect(processBody.processes).toHaveLength(0);

            const wsRes = await request(`${srv.url}/api/workspaces`);
            const wsBody = JSON.parse(wsRes.body);
            expect(wsBody.workspaces).toHaveLength(0);
        });

        it('should delete preferences when wiping', async () => {
            const srv = await startServer();

            const prefsPath = path.join(dataDir, 'preferences.json');
            fs.writeFileSync(prefsPath, JSON.stringify({ lastModel: 'gpt-4' }), 'utf-8');

            const wipeRes = await rpc(srv.url, 'ServerService/WipeData');

            expect(wipeRes.status).toBe(200);
            expect(JSON.parse(wipeRes.body).deleted.preferences).toBe(true);
            expect(fs.existsSync(prefsPath)).toBe(false);
        });

        it('should delete queue rows when wiping', async () => {
            // Use SqliteProcessStore so queue rows are counted/deleted from SQLite
            sqliteStore = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
            server = await createExecutionServer({ port: 0, host: '127.0.0.1', store: sqliteStore, dataDir });
            const srv = server;

            // Seed a queue task row directly in SQLite
            const db = sqliteStore.getDatabase();
            db.prepare(
                `INSERT INTO queue_tasks (id, repo_id, type, priority, status, created_at)
                 VALUES (?, ?, ?, ?, ?, ?)`,
            ).run('t1', 'abc123', 'chat', 'normal', 'queued', Date.now());

            const stats = JSON.parse((await rpc(srv.url, 'ServerService/GetServer', { readMask: 'dataStats' })).body).server.dataStats;
            expect(stats.dbPath).toBe(path.join(dataDir, 'processes.db'));

            const wipeRes = await rpc(srv.url, 'ServerService/WipeData');

            expect(wipeRes.status).toBe(200);
            expect(Number(JSON.parse(wipeRes.body).deleted.queues)).toBeGreaterThanOrEqual(1);
        });

        it('should preserve config.yaml', async () => {
            const srv = await startServer();

            const configPath = path.join(dataDir, 'config.yaml');
            fs.writeFileSync(configPath, 'model: gpt-4\n', 'utf-8');

            await rpc(srv.url, 'ServerService/WipeData');

            expect(fs.existsSync(configPath)).toBe(true);
        });
    });

    // ========================================================================
    // GET /api/admin/export
    // ========================================================================

    describe('GET /api/admin/export', () => {
        it('should return 200 with JSON body', async () => {
            const srv = await startServer();
            const res = await request(`${srv.url}/api/admin/export`);

            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.version).toBeDefined();
            expect(body.exportedAt).toBeDefined();
            expect(body.metadata).toBeDefined();
        });

        it('should have Content-Disposition header with attachment and .json filename', async () => {
            const srv = await startServer();
            const res = await request(`${srv.url}/api/admin/export`);

            expect(res.status).toBe(200);
            const disposition = res.headers['content-disposition'];
            expect(disposition).toBeDefined();
            expect(disposition).toContain('attachment');
            expect(disposition).toMatch(/filename="coc-export-.*\.json"/);
        });

        it('should return valid CoCExportPayload structure', async () => {
            const srv = await startServer();
            const res = await request(`${srv.url}/api/admin/export`);

            const body = JSON.parse(res.body);
            expect(typeof body.version).toBe('number');
            expect(typeof body.exportedAt).toBe('string');
            expect(typeof body.metadata).toBe('object');
            expect(body.metadata.processCount).toBe(0);
            expect(body.metadata.workspaceCount).toBe(2); // auto-registered global + my_work workspaces
            expect(Array.isArray(body.processes)).toBe(true);
            expect(Array.isArray(body.workspaces)).toBe(true);
            expect(body).not.toHaveProperty('wikis');
            expect(Array.isArray(body.queueHistory)).toBe(true);
            expect(typeof body.preferences).toBe('object');
        });

        it('should include seeded process in export response', async () => {
            const srv = await startServer();

            // Seed a process
            await seedProcess(srv.store, {
                id: 'export-p1',
                promptPreview: 'export test',
                fullPrompt: 'export test prompt',
                status: 'completed',
                startTime: new Date().toISOString(),
                type: 'clarification',
            });

            const res = await request(`${srv.url}/api/admin/export`);
            expect(res.status).toBe(200);

            const body = JSON.parse(res.body);
            expect(body.metadata.processCount).toBe(1);
            expect(body.processes).toHaveLength(1);
            expect(body.processes[0].id).toBe('export-p1');
        });
    });

    // ========================================================================
    // POST /api/admin/import
    // ========================================================================

    describe('POST /api/admin/import', () => {
        function validPayload() {
            return {
                version: 1,
                exportedAt: new Date().toISOString(),
                metadata: { processCount: 1, workspaceCount: 1, queueFileCount: 0 },
                processes: [
                    { id: 'imported-p1', promptPreview: 'imported', fullPrompt: 'imported full', status: 'completed', startTime: new Date().toISOString(), type: 'clarification' },
                ],
                workspaces: [{ id: 'imported-ws1', name: 'Imported WS', rootPath: '/tmp/imported' }],
                queueHistory: [],
                preferences: {},
            };
        }

        it('should reject a body that is not application/json', async () => {
            const srv = await startServer();
            const res = await request(`${srv.url}/api/admin/import`, {
                method: 'POST',
                body: JSON.stringify(validPayload()),
                headers: { 'Content-Type': 'text/plain' },
            });

            expect(res.status).toBe(415);
            expect(JSON.parse(res.body).error).toContain('application/json');
            const processRes = await request(`${srv.url}/api/processes`);
            expect(JSON.parse(processRes.body).processes).toHaveLength(0);
        });

        it('should execute import (replace mode)', async () => {
            const srv = await startServer();

            // Seed existing process
            await seedProcess(srv.store, {
                id: 'existing-p1',
                promptPreview: 'existing',
                fullPrompt: 'existing full',
                status: 'completed',
                startTime: new Date().toISOString(),
                type: 'clarification',
            });

            // Execute import (default mode = replace)
            const importRes = await request(`${srv.url}/api/admin/import`, {
                method: 'POST',
                body: JSON.stringify(validPayload()),
                headers: { 'Content-Type': 'application/json' },
            });

            expect(importRes.status).toBe(200);
            const result = JSON.parse(importRes.body);
            expect(result.importedProcesses).toBe(1);
            expect(result.importedWorkspaces).toBe(1);
            expect(result.errors).toEqual([]);

            // Verify imported data exists and old data is gone
            const processRes = await request(`${srv.url}/api/processes`);
            const processBody = JSON.parse(processRes.body);
            expect(processBody.processes).toHaveLength(1);
            expect(processBody.processes[0].id).toBe('imported-p1');

            const wsRes = await request(`${srv.url}/api/workspaces`);
            const wsBody = JSON.parse(wsRes.body);
            expect(wsBody.workspaces).toHaveLength(1);
            expect(wsBody.workspaces[0].id).toBe('imported-ws1');
        });

        it('should execute import with merge mode', async () => {
            const srv = await startServer();

            // Seed existing process
            await seedProcess(srv.store, {
                id: 'existing-p1',
                promptPreview: 'existing',
                fullPrompt: 'existing full',
                status: 'completed',
                startTime: new Date().toISOString(),
                type: 'clarification',
            });

            // Execute import (merge mode)
            const importRes = await request(`${srv.url}/api/admin/import?mode=merge`, {
                method: 'POST',
                body: JSON.stringify(validPayload()),
                headers: { 'Content-Type': 'application/json' },
            });

            expect(importRes.status).toBe(200);
            const result = JSON.parse(importRes.body);
            expect(result.importedProcesses).toBe(1);

            // Verify both old and new data exist
            const processRes = await request(`${srv.url}/api/processes`);
            const processBody = JSON.parse(processRes.body);
            expect(processBody.processes).toHaveLength(2);
            const ids = processBody.processes.map((p: any) => p.id).sort();
            expect(ids).toEqual(['existing-p1', 'imported-p1']);
        });

        it('should reject an invalid payload', async () => {
            const srv = await startServer();

            const res = await request(`${srv.url}/api/admin/import`, {
                method: 'POST',
                body: JSON.stringify({ version: 999 }),
                headers: { 'Content-Type': 'application/json' },
            });

            expect(res.status).toBe(400);
            const body = JSON.parse(res.body);
            expect(body.error).toContain('Invalid payload');
        });
    });

    // ========================================================================
    // ServerService.GetServer (version and commit)
    // ========================================================================

    describe('ServerService.GetServer', () => {
        it('should return version, commit and chat count', async () => {
            const srv = await startServer();
            const res = await rpc(srv.url, 'ServerService/GetServer');

            expect(res.status).toBe(200);
            const { server: info } = JSON.parse(res.body);
            expect(typeof info.version).toBe('string');
            expect(info.version.length).toBeGreaterThan(0);
            expect(typeof info.commit).toBe('string');
            expect(info.commit.length).toBeGreaterThan(0);
            expect(info.chatCount ?? '0').toBe('0');
        });
    });
});
