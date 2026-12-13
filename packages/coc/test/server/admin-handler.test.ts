/**
 * Tests for admin API endpoints: wipe token generation, data stats,
 * and data wipe with token confirmation.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createExecutionServer } from '../../src/server/index';
import { resetWipeToken, resetImportToken } from '@plusplusoneplusplus/coc-server';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';
import { registerAdminRoutes } from '../../src/server/admin/admin-handler';
import { createRouter } from '../../src/server/shared/router';
import type { Route } from '../../src/server/types';
import type { IAvailabilityResult } from '@plusplusoneplusplus/coc-agent-sdk';
import { SDKServiceRegistry } from '@plusplusoneplusplus/coc-agent-sdk';
import { createMockSDKService } from '../helpers/mock-sdk-service';

// ============================================================================
// Helpers
// ============================================================================

function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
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

// ============================================================================
// Tests
// ============================================================================

describe('Admin Handler', () => {
    let server: ExecutionServer | undefined;
    let sqliteStore: SqliteProcessStore | undefined;
    let dataDir: string;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-handler-test-'));
        resetWipeToken();
        resetImportToken();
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
        resetWipeToken();
        resetImportToken();
    });

    async function startServer(): Promise<ExecutionServer> {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        server = await createExecutionServer({ port: 0, host: '127.0.0.1', store, dataDir });
        return server;
    }

    // ========================================================================
    // GET /api/admin/data/wipe-token
    // ========================================================================

    describe('GET /api/admin/data/wipe-token', () => {
        it('should return a token and expiry', async () => {
            const srv = await startServer();
            const res = await request(`${srv.url}/api/admin/data/wipe-token`);

            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.token).toBeDefined();
            expect(typeof body.token).toBe('string');
            expect(body.token.length).toBeGreaterThan(0);
            expect(body.expiresIn).toBe(300);
        });

        it('should return a different token each time', async () => {
            const srv = await startServer();
            const res1 = await request(`${srv.url}/api/admin/data/wipe-token`);
            const res2 = await request(`${srv.url}/api/admin/data/wipe-token`);

            const body1 = JSON.parse(res1.body);
            const body2 = JSON.parse(res2.body);
            expect(body1.token).not.toBe(body2.token);
        });
    });

    // ========================================================================
    // GET /api/admin/data/stats
    // ========================================================================

    describe('GET /api/admin/data/stats', () => {
        it('should return storage statistics', async () => {
            const srv = await startServer();

            // Seed some data
            await request(`${srv.url}/api/processes`, {
                method: 'POST',
                body: JSON.stringify({
                    id: 'p1',
                    promptPreview: 'test',
                    fullPrompt: 'test',
                    status: 'completed',
                    startTime: new Date().toISOString(),
                    type: 'clarification',
                }),
                headers: { 'Content-Type': 'application/json' },
            });

            const res = await request(`${srv.url}/api/admin/data/stats`);
            expect(res.status).toBe(200);

            const body = JSON.parse(res.body);
            expect(body.deletedProcesses).toBe(1);
            expect(body.deletedWorkspaces).toBe(3); // includes auto-registered global + my_work + my_life workspaces
            expect(body).not.toHaveProperty('deletedWikis');
            expect(body.errors).toEqual([]);
        });
    });

    // ========================================================================
    // DELETE /api/admin/data
    // ========================================================================

    describe('DELETE /api/admin/data', () => {
        it('should reject without confirmation token', async () => {
            const srv = await startServer();
            const res = await request(`${srv.url}/api/admin/data`, { method: 'DELETE' });

            expect(res.status).toBe(400);
            const body = JSON.parse(res.body);
            expect(body.error).toContain('Missing confirmation token');
        });

        it('should reject with invalid token', async () => {
            const srv = await startServer();
            const res = await request(`${srv.url}/api/admin/data?confirm=invalid-token`, {
                method: 'DELETE',
            });

            expect(res.status).toBe(403);
            const body = JSON.parse(res.body);
            expect(body.error).toContain('Invalid or expired');
        });

        it('should wipe data with valid token', async () => {
            const srv = await startServer();

            // Seed process
            await request(`${srv.url}/api/processes`, {
                method: 'POST',
                body: JSON.stringify({
                    id: 'p1',
                    promptPreview: 'test',
                    fullPrompt: 'test',
                    status: 'completed',
                    startTime: new Date().toISOString(),
                    type: 'clarification',
                }),
                headers: { 'Content-Type': 'application/json' },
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

            const tokenRes = await request(`${srv.url}/api/admin/data/wipe-token`);
            const { token } = JSON.parse(tokenRes.body);

            const wipeRes = await request(`${srv.url}/api/admin/data?confirm=${token}`, {
                method: 'DELETE',
            });

            expect(wipeRes.status).toBe(200);
            const result = JSON.parse(wipeRes.body);
            expect(result.deletedProcesses).toBe(1);
            expect(result.deletedWorkspaces).toBe(4); // ws1 + auto-registered global + my_work + my_life workspaces
            expect(result.errors).toEqual([]);

            // Verify data is gone
            const processRes = await request(`${srv.url}/api/processes`);
            const processBody = JSON.parse(processRes.body);
            expect(processBody.processes).toHaveLength(0);

            const wsRes = await request(`${srv.url}/api/workspaces`);
            const wsBody = JSON.parse(wsRes.body);
            expect(wsBody.workspaces).toHaveLength(0);
        });

        it('should not allow token reuse', async () => {
            const srv = await startServer();

            const tokenRes = await request(`${srv.url}/api/admin/data/wipe-token`);
            const { token } = JSON.parse(tokenRes.body);

            // Use once — succeeds
            const wipeRes1 = await request(`${srv.url}/api/admin/data?confirm=${token}`, {
                method: 'DELETE',
            });
            expect(wipeRes1.status).toBe(200);

            // Use again — fails
            const wipeRes2 = await request(`${srv.url}/api/admin/data?confirm=${token}`, {
                method: 'DELETE',
            });
            expect(wipeRes2.status).toBe(403);
        });

        it('should delete preferences when wiping', async () => {
            const srv = await startServer();

            const prefsPath = path.join(dataDir, 'preferences.json');
            fs.writeFileSync(prefsPath, JSON.stringify({ lastModel: 'gpt-4' }), 'utf-8');

            // Get token and wipe
            const tokenRes = await request(`${srv.url}/api/admin/data/wipe-token`);
            const { token } = JSON.parse(tokenRes.body);

            const wipeRes = await request(`${srv.url}/api/admin/data?confirm=${token}`, {
                method: 'DELETE',
            });

            expect(wipeRes.status).toBe(200);
            const result = JSON.parse(wipeRes.body);
            expect(result.deletedPreferences).toBe(true);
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

            // Get token and wipe
            const tokenRes = await request(`${srv.url}/api/admin/data/wipe-token`);
            const { token } = JSON.parse(tokenRes.body);

            const wipeRes = await request(`${srv.url}/api/admin/data?confirm=${token}`, {
                method: 'DELETE',
            });

            expect(wipeRes.status).toBe(200);
            const result = JSON.parse(wipeRes.body);
            expect(result.deletedQueues).toBeGreaterThanOrEqual(1);
        });

        it('should preserve config.yaml', async () => {
            const srv = await startServer();

            const configPath = path.join(dataDir, 'config.yaml');
            fs.writeFileSync(configPath, 'model: gpt-4\n', 'utf-8');

            const tokenRes = await request(`${srv.url}/api/admin/data/wipe-token`);
            const { token } = JSON.parse(tokenRes.body);

            await request(`${srv.url}/api/admin/data?confirm=${token}`, { method: 'DELETE' });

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
            expect(body.metadata.workspaceCount).toBe(3); // auto-registered global + my_work + my_life workspaces
            expect(Array.isArray(body.processes)).toBe(true);
            expect(Array.isArray(body.workspaces)).toBe(true);
            expect(body).not.toHaveProperty('wikis');
            expect(Array.isArray(body.queueHistory)).toBe(true);
            expect(typeof body.preferences).toBe('object');
        });

        it('should include seeded process in export response', async () => {
            const srv = await startServer();

            // Seed a process
            await request(`${srv.url}/api/processes`, {
                method: 'POST',
                body: JSON.stringify({
                    id: 'export-p1',
                    promptPreview: 'export test',
                    fullPrompt: 'export test prompt',
                    status: 'completed',
                    startTime: new Date().toISOString(),
                    type: 'clarification',
                }),
                headers: { 'Content-Type': 'application/json' },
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
    // GET /api/admin/prompts
    // ========================================================================

    describe('GET /api/admin/prompts', () => {
        it('should return all built-in prompts with 200', async () => {
            const srv = await startServer();
            const res = await request(`${srv.url}/api/admin/prompts`);

            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(Object.keys(body).sort()).toEqual([
                'follow-up-suggestions',
                'plan-generation',
                'read-only-mode',
                'skill-prompt-wrapper',
                'task-creation',
            ]);
            expect(body).not.toHaveProperty('diff-classification-user');
            expect(body['read-only-mode']).toBeDefined();
            expect(body['read-only-mode'].title).toBe('Read-only Mode');
            expect(body['read-only-mode'].group).toBe('Pipeline');
            expect(typeof body['read-only-mode'].text).toBe('string');
        });
    });

    describe('GET /api/admin/import-token', () => {
        it('should return a token and expiry', async () => {
            const srv = await startServer();
            const res = await request(`${srv.url}/api/admin/import-token`);

            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.token).toBeDefined();
            expect(typeof body.token).toBe('string');
            expect(body.token.length).toBeGreaterThan(0);
            expect(body.expiresIn).toBe(300);
        });

        it('should return a different token each time', async () => {
            const srv = await startServer();
            const res1 = await request(`${srv.url}/api/admin/import-token`);
            const res2 = await request(`${srv.url}/api/admin/import-token`);

            const body1 = JSON.parse(res1.body);
            const body2 = JSON.parse(res2.body);
            expect(body1.token).not.toBe(body2.token);
        });

        it('should return a token different from wipe token', async () => {
            const srv = await startServer();
            const wipeRes = await request(`${srv.url}/api/admin/data/wipe-token`);
            const importRes = await request(`${srv.url}/api/admin/import-token`);

            const wipeBody = JSON.parse(wipeRes.body);
            const importBody = JSON.parse(importRes.body);
            expect(wipeBody.token).not.toBe(importBody.token);
        });
    });

    // ========================================================================
    // POST /api/admin/import/preview
    // ========================================================================

    describe('POST /api/admin/import/preview', () => {
        function validPayload() {
            return {
                version: 1,
                exportedAt: new Date().toISOString(),
                metadata: { processCount: 2, workspaceCount: 1, queueFileCount: 0 },
                processes: [
                    { id: 'p1', promptPreview: 'test1', fullPrompt: 'f1', status: 'completed', startTime: new Date().toISOString(), type: 'clarification' },
                    { id: 'p2', promptPreview: 'test2', fullPrompt: 'f2', status: 'completed', startTime: new Date().toISOString(), type: 'clarification' },
                ],
                workspaces: [{ id: 'ws1', name: 'WS1', rootPath: '/tmp/ws1' }],
                queueHistory: [],
                preferences: {},
            };
        }

        it('should return 200 and preview for valid payload', async () => {
            const srv = await startServer();
            const res = await request(`${srv.url}/api/admin/import/preview`, {
                method: 'POST',
                body: JSON.stringify(validPayload()),
                headers: { 'Content-Type': 'application/json' },
            });

            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.valid).toBe(true);
            expect(body.preview.processCount).toBe(2);
            expect(body.preview.workspaceCount).toBe(1);
            expect(body.preview).not.toHaveProperty('wikiCount');
            expect(body.preview.queueFileCount).toBe(0);
            expect(body.preview.sampleProcessIds).toEqual(['p1', 'p2']);
        });

        it('should return 400 and error for invalid payload', async () => {
            const srv = await startServer();
            const res = await request(`${srv.url}/api/admin/import/preview`, {
                method: 'POST',
                body: JSON.stringify({ version: 999 }),
                headers: { 'Content-Type': 'application/json' },
            });

            expect(res.status).toBe(400);
            const body = JSON.parse(res.body);
            expect(body.valid).toBe(false);
            expect(body.error).toBeDefined();
        });

// ============================================================================
// GET /api/admin/codex/availability — unit tests (direct route registration)
// ============================================================================

function makeRegistryWith(services: Record<string, IAvailabilityResult>): SDKServiceRegistry {
    const registry = new SDKServiceRegistry();
    for (const [name, avail] of Object.entries(services)) {
        registry.register(name, createMockSDKService({ available: avail }).service);
    }
    return registry;
}

function makeAvailabilityServer(sdkServiceRegistry?: SDKServiceRegistry): http.Server {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-avail-test-'));
    const routes: Route[] = [];
    registerAdminRoutes(routes, {
        store: new SqliteProcessStore({ dbPath: ':memory:' }),
        dataDir: tmpDir,
        sdkServiceRegistry,
    });
    const handler = createRouter({ routes, spaHtml: '' });
    return http.createServer(handler);
}

async function startHttpServer(srv: http.Server): Promise<string> {
    return new Promise((resolve, reject) => {
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address() as { port: number };
            resolve(`http://127.0.0.1:${addr.port}`);
        });
    });
}

describe('GET /api/admin/providers/availability', () => {
    let srv: http.Server;
    let baseUrl: string;

    afterEach(async () => {
        await new Promise<void>(r => srv.close(() => r()));
    });

    it('returns empty object when no registry is injected', async () => {
        srv = makeAvailabilityServer(undefined);
        baseUrl = await startHttpServer(srv);
        const res = await fetch(`${baseUrl}/api/admin/providers/availability`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toEqual({});
    });

    it('returns available:true for a registered available provider', async () => {
        srv = makeAvailabilityServer(makeRegistryWith({ copilot: { available: true } }));
        baseUrl = await startHttpServer(srv);
        const res = await fetch(`${baseUrl}/api/admin/providers/availability`);
        expect(res.status).toBe(200);
        const body = await res.json() as Record<string, { available: boolean; error?: string }>;
        expect(body.copilot.available).toBe(true);
        expect(body.copilot.error).toBeUndefined();
    });

    it('returns available:false with install hint for unavailable codex provider', async () => {
        const error = 'Codex SDK not installed (~280 MB). To enable Codex, run:\n  npm install -g @openai/codex-sdk\nThen restart CoC.';
        srv = makeAvailabilityServer(makeRegistryWith({ codex: { available: false, error } }));
        baseUrl = await startHttpServer(srv);
        const res = await fetch(`${baseUrl}/api/admin/providers/availability`);
        expect(res.status).toBe(200);
        const body = await res.json() as Record<string, { available: boolean; error?: string }>;
        expect(body.codex.available).toBe(false);
        expect(body.codex.error).toContain('Codex SDK not installed');
        expect(body.codex.error).toContain('npm install');
    });

    it('returns multiple providers in a single response', async () => {
        const registry = makeRegistryWith({
            copilot: { available: true },
            codex: { available: false, error: 'not installed' },
        });
        srv = makeAvailabilityServer(registry);
        baseUrl = await startHttpServer(srv);
        const res = await fetch(`${baseUrl}/api/admin/providers/availability`);
        const body = await res.json() as Record<string, { available: boolean; error?: string }>;
        expect(body.copilot.available).toBe(true);
        expect(body.codex.available).toBe(false);
        expect(body.codex.error).toBe('not installed');
    });
});


        it('should return 400 for invalid JSON body', async () => {
            const srv = await startServer();
            const res = await request(`${srv.url}/api/admin/import/preview`, {
                method: 'POST',
                body: 'not json',
                headers: { 'Content-Type': 'application/json' },
            });

            expect(res.status).toBe(400);
        });

        it('should limit sampleProcessIds to 5', async () => {
            const srv = await startServer();
            const payload = validPayload();
            payload.metadata.processCount = 7;
            for (let i = 3; i <= 7; i++) {
                payload.processes.push({
                    id: `p${i}`, promptPreview: `test${i}`, fullPrompt: `f${i}`,
                    status: 'completed', startTime: new Date().toISOString(), type: 'clarification',
                } as any);
            }
            const res = await request(`${srv.url}/api/admin/import/preview`, {
                method: 'POST',
                body: JSON.stringify(payload),
                headers: { 'Content-Type': 'application/json' },
            });

            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.preview.sampleProcessIds).toHaveLength(5);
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

        it('should reject without confirmation token', async () => {
            const srv = await startServer();
            const res = await request(`${srv.url}/api/admin/import`, {
                method: 'POST',
                body: JSON.stringify(validPayload()),
                headers: { 'Content-Type': 'application/json' },
            });

            expect(res.status).toBe(400);
            const body = JSON.parse(res.body);
            expect(body.error).toContain('Missing confirmation token');
        });

        it('should reject with invalid token', async () => {
            const srv = await startServer();
            const res = await request(`${srv.url}/api/admin/import?confirm=invalid-token`, {
                method: 'POST',
                body: JSON.stringify(validPayload()),
                headers: { 'Content-Type': 'application/json' },
            });

            expect(res.status).toBe(403);
            const body = JSON.parse(res.body);
            expect(body.error).toContain('Invalid or expired');
        });

        it('should reject wipe token used for import', async () => {
            const srv = await startServer();
            // Get wipe token (not import token)
            const wipeTokenRes = await request(`${srv.url}/api/admin/data/wipe-token`);
            const { token } = JSON.parse(wipeTokenRes.body);

            const res = await request(`${srv.url}/api/admin/import?confirm=${token}`, {
                method: 'POST',
                body: JSON.stringify(validPayload()),
                headers: { 'Content-Type': 'application/json' },
            });

            expect(res.status).toBe(403);
        });

        it('should execute import with valid token (replace mode)', async () => {
            const srv = await startServer();

            // Seed existing process
            await request(`${srv.url}/api/processes`, {
                method: 'POST',
                body: JSON.stringify({
                    id: 'existing-p1',
                    promptPreview: 'existing',
                    fullPrompt: 'existing full',
                    status: 'completed',
                    startTime: new Date().toISOString(),
                    type: 'clarification',
                }),
                headers: { 'Content-Type': 'application/json' },
            });

            const tokenRes = await request(`${srv.url}/api/admin/import-token`);
            const { token } = JSON.parse(tokenRes.body);

            // Execute import (default mode = replace)
            const importRes = await request(`${srv.url}/api/admin/import?confirm=${token}`, {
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
            await request(`${srv.url}/api/processes`, {
                method: 'POST',
                body: JSON.stringify({
                    id: 'existing-p1',
                    promptPreview: 'existing',
                    fullPrompt: 'existing full',
                    status: 'completed',
                    startTime: new Date().toISOString(),
                    type: 'clarification',
                }),
                headers: { 'Content-Type': 'application/json' },
            });

            const tokenRes = await request(`${srv.url}/api/admin/import-token`);
            const { token } = JSON.parse(tokenRes.body);

            // Execute import (merge mode)
            const importRes = await request(`${srv.url}/api/admin/import?confirm=${token}&mode=merge`, {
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

        it('should not allow import token reuse', async () => {
            const srv = await startServer();

            const tokenRes = await request(`${srv.url}/api/admin/import-token`);
            const { token } = JSON.parse(tokenRes.body);

            // First use — succeeds
            const res1 = await request(`${srv.url}/api/admin/import?confirm=${token}`, {
                method: 'POST',
                body: JSON.stringify(validPayload()),
                headers: { 'Content-Type': 'application/json' },
            });
            expect(res1.status).toBe(200);

            // Second use — fails
            const res2 = await request(`${srv.url}/api/admin/import?confirm=${token}`, {
                method: 'POST',
                body: JSON.stringify(validPayload()),
                headers: { 'Content-Type': 'application/json' },
            });
            expect(res2.status).toBe(403);
        });

        it('should reject invalid payload even with valid token', async () => {
            const srv = await startServer();

            const tokenRes = await request(`${srv.url}/api/admin/import-token`);
            const { token } = JSON.parse(tokenRes.body);

            const res = await request(`${srv.url}/api/admin/import?confirm=${token}`, {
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
    // Section 9: Wipe Token Security (edge cases)
    // ========================================================================

    describe('Token Security — Section 9', () => {
        it('wipe with expired token is rejected (uses short TTL server)', async () => {
            // Start a server with a 1 ms token TTL so tokens expire immediately
            const shortTtlStore = new SqliteProcessStore({ dbPath: ':memory:' });
            const shortTtlServer = await createExecutionServer({
                port: 0, host: '127.0.0.1', store: shortTtlStore, dataDir, tokenTtlMs: 1,
            });
            try {
                const tokenRes = await request(`${shortTtlServer.url}/api/admin/data/wipe-token`);
                const { token } = JSON.parse(tokenRes.body);

                // Wait for token to expire
                await new Promise(r => setTimeout(r, 10));

                const wipeRes = await request(`${shortTtlServer.url}/api/admin/data?confirm=${token}`, {
                    method: 'DELETE',
                });
                expect(wipeRes.status).toBe(403);
                const body = JSON.parse(wipeRes.body);
                expect(body.error).toContain('Invalid or expired');
            } finally {
                await shortTtlServer.close();
            }
        });

        it('wipe with import token (wrong type) → 403', async () => {
            const srv = await startServer();
            // Get an import token and try to use it for wipe
            const importTokenRes = await request(`${srv.url}/api/admin/import-token`);
            const { token } = JSON.parse(importTokenRes.body);

            const wipeRes = await request(`${srv.url}/api/admin/data?confirm=${token}`, {
                method: 'DELETE',
            });
            expect(wipeRes.status).toBe(403);
            const body = JSON.parse(wipeRes.body);
            expect(body.error).toContain('Invalid or expired');
        });

        it('import with wipe token (wrong type) → 403', async () => {
            const srv = await startServer();
            // Covered in POST /api/admin/import tests above, but also verified here for clarity.
            const wipeTokenRes = await request(`${srv.url}/api/admin/data/wipe-token`);
            const { token } = JSON.parse(wipeTokenRes.body);

            const validPayload = {
                version: 1,
                exportedAt: new Date().toISOString(),
                metadata: { processCount: 0, workspaceCount: 0, queueFileCount: 0 },
                processes: [], workspaces: [], queueHistory: [], preferences: {},
            };

            const importRes = await request(`${srv.url}/api/admin/import?confirm=${token}`, {
                method: 'POST',
                body: JSON.stringify(validPayload),
                headers: { 'Content-Type': 'application/json' },
            });
            expect(importRes.status).toBe(403);
            const body = JSON.parse(importRes.body);
            expect(body.error).toContain('Invalid or expired');
        });

        it('two concurrent wipe requests with same token: only one succeeds, second gets 403', async () => {
            const srv = await startServer();
            const tokenRes = await request(`${srv.url}/api/admin/data/wipe-token`);
            const { token } = JSON.parse(tokenRes.body);

            // Send both simultaneously
            const [r1, r2] = await Promise.all([
                request(`${srv.url}/api/admin/data?confirm=${token}`, { method: 'DELETE' }),
                request(`${srv.url}/api/admin/data?confirm=${token}`, { method: 'DELETE' }),
            ]);

            const statuses = [r1.status, r2.status].sort();
            // Exactly one 200 and one 403
            expect(statuses).toContain(200);
            expect(statuses).toContain(403);
        });
    });

    // ========================================================================
    // GET /api/admin/version
    // ========================================================================

    describe('GET /api/admin/version', () => {
        it('should return version and commit as non-empty strings', async () => {
            const srv = await startServer();
            const res = await request(`${srv.url}/api/admin/version`);

            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(typeof body.version).toBe('string');
            expect(body.version.length).toBeGreaterThan(0);
            expect(typeof body.commit).toBe('string');
            expect(body.commit.length).toBeGreaterThan(0);
        });

        it('should include version and commit keys in the response', async () => {
            const srv = await startServer();
            const res = await request(`${srv.url}/api/admin/version`);

            const body = JSON.parse(res.body);
            expect(body).toHaveProperty('version');
            expect(body).toHaveProperty('commit');
        });
    });
});
