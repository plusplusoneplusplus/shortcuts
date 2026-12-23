/**
 * Workspace CRUD Lifecycle Tests — Section 6
 *
 * Tests for the full lifecycle of workspace CRUD:
 * - POST /api/workspaces → create
 * - GET /api/workspaces → list
 * - GET /api/workspaces/:id → get by id
 * - PATCH /api/workspaces/:id → update
 * - DELETE /api/workspaces/:id → remove
 *
 * Also covers path/name edge cases (spaces, Unicode, Windows-style paths).
 *
 * Uses port 0 (OS-assigned) for test isolation.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createExecutionServer } from '../../src/server/index';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';
import { isWorkspaceWireRequest, workspaceRequest } from '../helpers/workspace-rpc-request';

// ============================================================================
// HTTP Helpers
// ============================================================================

function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; body: string }> {
    if (isWorkspaceWireRequest(url, options.method)) {return workspaceRequest(url, options) as never;}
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
                    resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf-8') });
                });
            }
        );
        req.on('error', reject);
        if (options.body) req.write(options.body);
        req.end();
    });
}

function jsonReq(url: string, method: string, data?: unknown) {
    const body = data !== undefined ? JSON.stringify(data) : undefined;
    return request(url, { method, body, headers: { 'Content-Type': 'application/json' } });
}

// ============================================================================
// Tests
// ============================================================================

describe('Workspace CRUD Lifecycle', () => {
    let server: ExecutionServer | undefined;
    let dataDir: string;
    let wsDir: string;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-crud-test-'));
        wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-crud-dir-'));
    });

    afterEach(async () => {
        if (server) {
            await server.close();
            server = undefined;
        }
        fs.rmSync(dataDir, { recursive: true, force: true });
        fs.rmSync(wsDir, { recursive: true, force: true });
    });

    async function startServer(): Promise<ExecutionServer> {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });
        return server;
    }

    // ========================================================================
    // Create
    // ========================================================================

    describe('POST /api/workspaces — Create', () => {
        it('POST with same ID twice → second call upserts (200-family, no crash)', async () => {
            const srv = await startServer();
            await jsonReq(`${srv.url}/api/workspaces`, 'POST', {
                id: 'ws-same-id',
                name: 'First',
                rootPath: wsDir,
            });
            const res = await jsonReq(`${srv.url}/api/workspaces`, 'POST', {
                id: 'ws-same-id',
                name: 'Updated name',
                rootPath: wsDir,
            });
            // Registration is idempotent — no error, returns 201
            expect(res.status).toBe(201);
        });
    });

    // ========================================================================
    // Path/name edge cases
    // ========================================================================

    describe('Edge cases', () => {
        it('Workspace with path containing spaces → CRUD succeeds', async () => {
            const spaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws path with spaces-'));
            try {
                const srv = await startServer();
                const createRes = await jsonReq(`${srv.url}/api/workspaces`, 'POST', {
                    id: 'ws-spaces-1',
                    name: 'Space Path',
                    rootPath: spaceDir,
                });
                expect(createRes.status).toBe(201);

                const listRes = await request(`${srv.url}/api/workspaces`);
                const listBody = JSON.parse(listRes.body);
                const ws = (listBody.workspaces ?? []).find((w: any) => w.id === 'ws-spaces-1');
                expect(ws).toBeDefined();
                expect(ws.rootPath).toBe(spaceDir);
            } finally {
                fs.rmSync(spaceDir, { recursive: true, force: true });
            }
        });

        it('Workspace with Unicode name → stored and retrieved correctly', async () => {
            const srv = await startServer();
            const unicodeName = 'プロジェクト ABC 🚀';
            const createRes = await jsonReq(`${srv.url}/api/workspaces`, 'POST', {
                id: 'ws-unicode-1',
                name: unicodeName,
                rootPath: wsDir,
            });
            expect(createRes.status).toBe(201);

            const listRes = await request(`${srv.url}/api/workspaces`);
            const listBody = JSON.parse(listRes.body);
            const ws = (listBody.workspaces ?? []).find((w: any) => w.id === 'ws-unicode-1');
            expect(ws).toBeDefined();
            expect(ws.name).toBe(unicodeName);
        });
    });
});
