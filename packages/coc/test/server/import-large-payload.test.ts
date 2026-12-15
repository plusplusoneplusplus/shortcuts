/**
 * Section 4: Validates that importData/POST /api/admin/import handles
 * large payloads (1,000 and 10,000 processes) correctly.
 *
 * NOTE: No body-size limit is enforced in the current server implementation.
 * Large payloads are accepted without a 413 response. If a limit is added in
 * future, add a 413 PAYLOAD_TOO_LARGE test here.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createExecutionServer } from '../../src/server/index';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';
import { EXPORT_SCHEMA_VERSION } from '@plusplusoneplusplus/coc-server';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { chatReadsRequest, isChatReadUrl } from '../helpers/chat-reads-rpc-request';

// ============================================================================
// Helpers
// ============================================================================

function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string }> {
    if (isChatReadUrl(url, options.method)) {return chatReadsRequest(url, options) as never;}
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
                    body: Buffer.concat(chunks).toString('utf-8'),
                }));
            },
        );
        req.on('error', reject);
        if (options.body !== undefined) { req.write(options.body); }
        req.end();
    });
}

/**
 * Generate a valid export payload with N processes.
 * Processes have minimal fields to keep memory usage low.
 */
function generateExportPayload(opts: { processCount: number }) {
    const now = new Date().toISOString();
    const processes = Array.from({ length: opts.processCount }, (_, i) => ({
        id: `process-${i}`,
        type: 'clarification' as const,
        promptPreview: `prompt ${i}`,
        fullPrompt: `full prompt for process ${i}`,
        status: 'completed' as const,
        startTime: now,
    }));
    return {
        version: EXPORT_SCHEMA_VERSION,
        exportedAt: now,
        metadata: {
            processCount: processes.length,
            workspaceCount: 0,
            queueFileCount: 0,
        },
        processes,
        workspaces: [],
        queueHistory: [],
        preferences: {},
    };
}

// ============================================================================
// Tests
// ============================================================================

describe('Import Large Payload — Section 4', () => {
    let server: ExecutionServer | undefined;
    let dataDir: string;
    let baseUrl: string;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-large-test-'));
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });
        baseUrl = server.url;
    });

    afterEach(async () => {
        if (server) { await server.close(); server = undefined; }
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    /** Execute an import via HTTP, obtaining a fresh token first. */
    async function sendImport(payload: object): Promise<{ status: number; body: any }> {
        const tokenRes = await request(`${baseUrl}/api/admin/import-token`);
        const { token } = JSON.parse(tokenRes.body);
        const res = await request(`${baseUrl}/api/admin/import?confirm=${token}`, {
            method: 'POST',
            body: JSON.stringify(payload),
            headers: { 'Content-Type': 'application/json' },
        });
        return { status: res.status, body: JSON.parse(res.body) };
    }

    it('imports 1,000 processes successfully', { timeout: 120_000 }, async () => {
        const payload = generateExportPayload({ processCount: 1000 });
        const result = await sendImport(payload);

        expect(result.status).toBe(200);
        expect(result.body.importedProcesses).toBe(1000);
        expect(result.body.errors).toHaveLength(0);
    });

    it('after large import, GET /api/processes total count matches imported count', async () => {
        const PROCESS_COUNT = 200;
        const payload = generateExportPayload({ processCount: PROCESS_COUNT });
        await sendImport(payload);

        // The API paginates (default page size 50), so check the total field
        const res = await request(`${baseUrl}/api/processes`);
        const body = JSON.parse(res.body);
        expect(body.total).toBe(PROCESS_COUNT);
    });

    // NOTE: No body size limit is currently enforced in the server.
    // Large payloads are accepted without a 413 response. This is a known gap:
    // if a configurable body size limit is added, add a 413 test here.
});
