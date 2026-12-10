/**
 * Tests for GET /api/admin/storage/status.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createExecutionServer } from '../../src/server/index';
import { resetWipeToken, resetImportToken } from '@plusplusoneplusplus/coc-server';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';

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
            },
        );
        req.on('error', reject);
        if (options.body) { req.write(options.body); }
        req.end();
    });
}

/** Collect an SSE response as raw body text. */
describe('Admin Storage Routes', () => {
    let server: ExecutionServer | undefined;
    let dataDir: string;

    let exitSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-storage-routes-test-'));
        resetWipeToken();
        resetImportToken();
        exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {}) as any);
    });

    afterEach(async () => {
        if (server) {
            await server.close();
            server = undefined;
        }
        // Wait for any scheduled process.exit timeouts to fire (500ms delay in handler)
        await new Promise((resolve) => setTimeout(resolve, 600));
        exitSpy.mockRestore();
        fs.rmSync(dataDir, { recursive: true, force: true });
        resetWipeToken();
        resetImportToken();
    });

    async function startServer(opts?: { tokenTtlMs?: number }): Promise<ExecutionServer> {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        server = await createExecutionServer({
            port: 0,
            host: 'localhost',
            store,
            dataDir,
            tokenTtlMs: opts?.tokenTtlMs,
        });
        return server;
    }

    // ========================================================================
    // GET /api/admin/storage/status
    // ========================================================================

    describe('GET /api/admin/storage/status', () => {
        it('should return correct backend and stats', async () => {
            const srv = await startServer();

            const res = await request(`${srv.url}/api/admin/storage/status`);

            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.backend).toBe('sqlite');
            expect(typeof body.stats.processes).toBe('number');
            expect(typeof body.stats.workspaces).toBe('number');
        });

        it('should return dbPath when sqlite backend and db exists', async () => {
            // Create a fake db file
            const dbPath = path.join(dataDir, 'processes.db');
            fs.writeFileSync(dbPath, '');

            // Create a config file that specifies sqlite backend
            const configPath = path.join(dataDir, 'config.yaml');
            fs.writeFileSync(configPath, 'store:\n  backend: sqlite\n');

            const store = new SqliteProcessStore({ dbPath: ':memory:' });
            server = await createExecutionServer({
                port: 0, host: 'localhost', store, dataDir, configPath,
            });
            const res = await request(`${server.url}/api/admin/storage/status`);

            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.backend).toBe('sqlite');
            expect(body.dbPath).toBe(dbPath);
        });

        it('reports the active SQLite backend when config requests file', async () => {
            const configPath = path.join(dataDir, 'config.yaml');
            fs.writeFileSync(configPath, 'store:\n  backend: file\n');
            const srv = await startServer({ tokenTtlMs: 300_000 });
            const res = await request(`${srv.url}/api/admin/storage/status`);
            expect(res.status).toBe(200);
            expect(JSON.parse(res.body).backend).toBe('sqlite');
        });
    });
});
