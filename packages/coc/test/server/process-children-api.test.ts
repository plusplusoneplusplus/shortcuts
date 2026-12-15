/**
 * API Handler — Child Process Routes Tests
 *
 * Verifies GET /api/processes/:id returns embedded children and
 * GET /api/processes?parentProcessId=X query parameter support.
 * Also verifies that the old /children sub-route no longer exists.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as http from 'http';
import { createRouter } from '../../src/server/shared/router';
import { registerApiRoutes } from '../../src/server/core/api-handler';
import type { QueueExecutorBridge } from '../../src/server/core/api-handler';
import type { Route } from '../../src/server/types';
import { createMockProcessStore, createProcessFixture } from './helpers/mock-process-store';
import type { MockProcessStore } from './helpers/mock-process-store';
import { registerChatReadTestRoutes } from '../helpers/chat-read-routes';

// ============================================================================
// Test Helpers
// ============================================================================

function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string; json: () => any }> {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const req = http.request(
            {
                hostname: parsed.hostname,
                port: parsed.port,
                path: parsed.pathname + parsed.search,
                method: options.method || 'GET',
                headers: { 'Content-Type': 'application/json', ...options.headers },
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk) => chunks.push(chunk));
                res.on('end', () => {
                    const bodyStr = Buffer.concat(chunks).toString('utf-8');
                    resolve({
                        status: res.statusCode || 0,
                        body: bodyStr,
                        json: () => JSON.parse(bodyStr),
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
// Test Fixtures
// ============================================================================

function seedProcesses(store: MockProcessStore) {
    const parent = createProcessFixture({
        id: 'parent-1',
        type: 'pipeline',
        status: 'running',
        promptPreview: 'parent pipeline',
    });

    const child1 = createProcessFixture({
        id: 'parent-1-m0',
        type: 'pipeline-item' as any,
        status: 'completed',
        parentProcessId: 'parent-1',
        promptPreview: 'child 0',
        conversationTurns: [
            { role: 'user', content: 'hello', timestamp: new Date(), turnIndex: 0, timeline: [] },
            { role: 'assistant', content: 'world', timestamp: new Date(), turnIndex: 1, timeline: [] },
        ],
    });

    const child2 = createProcessFixture({
        id: 'parent-1-m1',
        type: 'pipeline-item' as any,
        status: 'failed',
        parentProcessId: 'parent-1',
        promptPreview: 'child 1',
        conversationTurns: [
            { role: 'user', content: 'request', timestamp: new Date(), turnIndex: 0, timeline: [] },
        ],
    });

    const unrelated = createProcessFixture({
        id: 'unrelated-1',
        type: 'clarification',
        status: 'completed',
        promptPreview: 'unrelated process',
    });

    store.processes.set(parent.id, parent);
    store.processes.set(child1.id, child1);
    store.processes.set(child2.id, child2);
    store.processes.set(unrelated.id, unrelated);
}

// ============================================================================
// Tests
// ============================================================================

describe('Child process API routes', () => {
    let server: http.Server;
    let baseUrl: string;
    let store: MockProcessStore;
    let bridge: QueueExecutorBridge;

    beforeAll(async () => {
        store = createMockProcessStore();
        seedProcesses(store);

        bridge = {
            executeFollowUp: vi.fn(async () => {}),
            isSessionAlive: vi.fn(async () => false),
        };

        const routes: Route[] = [];
        registerApiRoutes(routes, store, bridge);
        registerChatReadTestRoutes(routes, { store: store, bridge: bridge });

        const handler = createRouter({ routes, spaHtml: '<html></html>' });
        server = http.createServer(handler);
        await new Promise<void>((resolve) => {
            server.listen(0, '127.0.0.1', () => resolve());
        });
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    // ========================================================================
    // GET /api/processes/:id — children embed is opt-in via ?include=children
    // ========================================================================

    describe('GET /api/processes/:id (embedded children)', () => {
        it('omits children by default (children embed is opt-in)', async () => {
            const resp = await request(`${baseUrl}/api/processes/parent-1`);
            expect(resp.status).toBe(200);

            const data = resp.json();
            expect(data.process).toBeDefined();
            expect(data.process.id).toBe('parent-1');
            // Children query is skipped on the hot path to avoid an extra SQL
            // round-trip; callers must opt back in with ?include=children.
            expect(data.children).toEqual([]);
            expect(data.total).toBe(0);
        });

        it('returns process with embedded children array and total when ?include=children is set', async () => {
            const resp = await request(`${baseUrl}/api/processes/parent-1?include=children`);
            expect(resp.status).toBe(200);

            const data = resp.json();
            expect(data.process).toBeDefined();
            expect(data.process.id).toBe('parent-1');
            expect(data.total).toBe(2);
            expect(data.children).toHaveLength(2);

            const ids = data.children.map((c: any) => c.id).sort();
            expect(ids).toEqual(['parent-1-m0', 'parent-1-m1']);
        });

        it('returns empty children array for a process with no children even when ?include=children is set', async () => {
            const resp = await request(`${baseUrl}/api/processes/unrelated-1?include=children`);
            expect(resp.status).toBe(200);

            const data = resp.json();
            expect(data.process.id).toBe('unrelated-1');
            expect(data.children).toEqual([]);
            expect(data.total).toBe(0);
        });

        it('strips conversationTurns from children when ?include=children is set', async () => {
            const resp = await request(`${baseUrl}/api/processes/parent-1?include=children`);
            expect(resp.status).toBe(200);

            const data = resp.json();
            for (const child of data.children) {
                expect(child.conversationTurns).toBeUndefined();
            }
        });

        it('returns 404 for non-existent process', async () => {
            const resp = await request(`${baseUrl}/api/processes/no-such-id`);
            expect(resp.status).toBe(404);
        });
    });

    // ========================================================================
    // GET /api/processes/:id/children — deleted route
    // ========================================================================

    describe('GET /api/processes/:id/children (deleted)', () => {
        it('no longer exists (returns 404)', async () => {
            const resp = await request(`${baseUrl}/api/processes/parent-1/children`);
            expect(resp.status).toBe(404);
        });
    });

    // ========================================================================
    // GET /api/processes?parentProcessId=X
    // ========================================================================

    describe('GET /api/processes?parentProcessId=X', () => {
        it('returns matching children via query parameter', async () => {
            const resp = await request(`${baseUrl}/api/processes?parentProcessId=parent-1`);
            expect(resp.status).toBe(200);

            const data = resp.json();
            expect(data.processes).toHaveLength(2);

            const ids = data.processes.map((p: any) => p.id).sort();
            expect(ids).toEqual(['parent-1-m0', 'parent-1-m1']);
        });
    });
});
