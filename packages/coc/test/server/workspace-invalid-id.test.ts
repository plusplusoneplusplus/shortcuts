/**
 * Workspace Invalid ID Tests — Section 4
 *
 * Guards against error-handler regressions where a missing workspace causes
 * an unhandled exception (500) instead of a clean 404.
 *
 * Every endpoint that accepts a workspace ID must return 404 NOT 500 when the
 * workspace does not exist.
 *
 * Uses port 0 (OS-assigned) for test isolation.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createExecutionServer } from '../../src/server/index';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';
import { withScheduleRpc } from './helpers/schedule-rpc';
import { mcpRequest } from './helpers/mcp-rpc-routes';
import { gitInfoWireRequest, isGitInfoUrl } from './helpers/git-info-rpc';

// ============================================================================
// Helpers
// ============================================================================

function rawRequest(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; body: string }> {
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

const scheduleRequest = withScheduleRpc(rawRequest);
// git-info moved to ProjectService.ListRepos; keep the old wire's scenarios.
const request: typeof scheduleRequest = (url, options) => isGitInfoUrl(url) ? gitInfoWireRequest(url, options) : scheduleRequest(url, options);

function postJSON(url: string, data: unknown) {
    return request(url, {
        method: 'POST',
        body: JSON.stringify(data),
        headers: { 'Content-Type': 'application/json' },
    });
}

// ============================================================================
// Tests
// ============================================================================

describe('Invalid Workspace ID → 404 NOT 500', () => {
    let server: ExecutionServer;
    let dataDir: string;
    const nonexistent = 'nonexistent-ws-id';

    beforeAll(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-invalid-id-'));
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });
    });

    afterAll(async () => {
        await server.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    // Helper that asserts exactly 404 (not 500, not 400)
    async function assert404(method: string, url: string, body?: unknown) {
        const res = body !== undefined
            ? await postJSON(url, body)
            : await request(url, { method });
        expect(
            res.status,
            `Expected 404 but got ${res.status} for ${method} ${url}\nBody: ${res.body}`
        ).toBe(404);
        expect(res.status).not.toBe(500);
    }

    it('GET /api/workspaces/:id/git/commits → 404', async () => {
        await assert404('GET', `${server.url}/api/workspaces/${nonexistent}/git/commits`);
    });

    it('GET /api/workspaces/:id/git/branches → 404', async () => {
        await assert404('GET', `${server.url}/api/workspaces/${nonexistent}/git/branches`);
    });

    it('GET /api/workspaces/:id/git-info → 404', async () => {
        await assert404('GET', `${server.url}/api/workspaces/${nonexistent}/git-info`);
    });

    it('GET /api/workspaces/:id/tasks → 404', async () => {
        await assert404('GET', `${server.url}/api/workspaces/${nonexistent}/tasks`);
        const res = await request(`${server.url}/api/workspaces/${nonexistent}/tasks`);
        const body = JSON.parse(res.body);
        expect(body.error).toBeDefined();
    });

    it('MCP servers (ExtensionService) for an unknown repo → 404', async () => {
        expect((await mcpRequest(`${server.url}/api/workspaces/${nonexistent}/mcp-config`)).status).toBe(404);
    });
});
