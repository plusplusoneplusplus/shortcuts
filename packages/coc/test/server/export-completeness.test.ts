/**
 * Section 7: Calls GET /api/admin/export and verifies that all seeded
 * processes are present in a valid payload, with the JSON content type.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createExecutionServer } from '../../src/server/index';
import { seedProcess } from '../helpers/seed-process';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';
import { validateExportPayload } from '@plusplusoneplusplus/coc-server';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';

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
                res.on('data', (c: Buffer) => chunks.push(c));
                res.on('end', () => resolve({
                    status: res.statusCode || 0,
                    headers: res.headers,
                    body: Buffer.concat(chunks).toString('utf-8'),
                }));
            },
        );
        req.on('error', reject);
        if (options.body !== undefined) { req.write(options.body); }
        req.end();
    });
}

// ============================================================================
// Tests
// ============================================================================

describe('Export Completeness — Section 7', () => {
    let server: ExecutionServer | undefined;
    let dataDir: string;
    let baseUrl: string;
    let store: SqliteProcessStore;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-completeness-test-'));
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });
        baseUrl = server.url;
    });

    afterEach(async () => {
        if (server) { await server.close(); server = undefined; }
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    // ========================================================================
    // HTTP Headers
    // ========================================================================

    describe('HTTP response headers', () => {
        it('GET /api/admin/export has Content-Type: application/json', async () => {
            const res = await request(`${baseUrl}/api/admin/export`);
            expect(res.status).toBe(200);
            const ct = res.headers['content-type'];
            expect(ct).toBeDefined();
            expect(ct).toContain('application/json');
        });
    });

    // ========================================================================
    // Process completeness
    // ========================================================================

    describe('process completeness', () => {
        it('export includes all seeded processes (count matches what was inserted)', async () => {
            // Seed 3 processes
            for (const id of ['ep1', 'ep2', 'ep3']) {
                await seedProcess(store, {
                    id, type: 'clarification', promptPreview: `prompt ${id}`,
                    fullPrompt: `full ${id}`, status: 'completed',
                    startTime: new Date().toISOString(),
                });
            }

            const res = await request(`${baseUrl}/api/admin/export`);
            const body = JSON.parse(res.body);
            expect(body.metadata.processCount).toBe(3);
            expect(body.processes).toHaveLength(3);
            const ids = body.processes.map((p: any) => p.id).sort();
            expect(ids).toEqual(['ep1', 'ep2', 'ep3']);
        });
    });

    // ========================================================================
    // Payload validity
    // ========================================================================

    describe('payload validity', () => {
        it('export payload passes validateExportPayload()', async () => {
            const res = await request(`${baseUrl}/api/admin/export`);
            const body = JSON.parse(res.body);
            const result = validateExportPayload(body);
            expect(result.valid).toBe(true);
        });
    });
});
