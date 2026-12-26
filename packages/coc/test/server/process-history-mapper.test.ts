/**
 * Covers:
 * - processToHistorySummary mapping from AIProcess → HistorySummary
 * - processToQueuedTask reconstruction for requeue fallback
 * - Store-backed GET /api/queue/history after server restart
 * - Requeue fallback when in-memory history is empty
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { processToQueuedTask } from '../../src/server/shared/process-history-mapper';
import { createExecutionServer, type RustServer } from '../helpers/rust-server';
import { safeRmSync } from '../helpers/safe-rm';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { AIProcess } from '@plusplusoneplusplus/forge';
import { isQueueWireRequest, queueRequest } from '../helpers/queue-rpc-request';

function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; body: string }> {
    // The queue read/control routes are gone: run the old wire over ChatService.
    if (isQueueWireRequest(url, options.method)) {return queueRequest(url, url, options).then(r => Object.assign({ headers: {} }, r));}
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
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () =>
                    resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf-8') })
                );
            }
        );
        req.on('error', reject);
        if (options.body) req.write(options.body);
        req.end();
    });
}

// ============================================================================
// Unit tests for processToQueuedTask
// ============================================================================

describe('processToQueuedTask', () => {
    it('should reconstruct a minimal QueuedTask from an AIProcess', () => {
        const proc: AIProcess = {
            id: 'queue_task-456',
            type: 'clarification',
            promptPreview: 'test',
            fullPrompt: 'test prompt',
            status: 'completed',
            startTime: new Date(),
            workingDirectory: '/repo/my-project',
            metadata: { type: 'clarification', workspaceId: 'ws-xyz', mode: 'autopilot' },
            title: 'My Chat',
        };
        const task = processToQueuedTask(proc);
        expect(task.id).toBe('task-456');
        expect(task.type).toBe('chat');
        expect(task.processId).toBe('queue_task-456');
        expect(task.displayName).toBe('My Chat');
        expect((task.payload as any).prompt).toBe('test prompt');
        expect((task.payload as any).workingDirectory).toBe('/repo/my-project');
        expect((task.payload as any).workspaceId).toBe('ws-xyz');
    });
});

// ============================================================================
// Integration: store-backed history survives server restart
// ============================================================================

describe('Store-backed history across restart', () => {
    let dataDir: string;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'history-store-'));
    });

    afterEach(() => {
        safeRmSync(dataDir);
    });

    it('GET /api/queue/history returns store-backed processes after restart', async () => {
        const dbPath = path.join(dataDir, 'processes.db');

        // Pre-populate the store with completed processes
        const preStore = new SqliteProcessStore({ dbPath });
        await preStore.registerWorkspace({ id: 'ws-1', name: 'test', rootPath: '/repo/test' });
        await preStore.addProcess({
            id: 'proc-1',
            type: 'clarification',
            promptPreview: 'First task',
            fullPrompt: 'First task prompt',
            status: 'completed',
            startTime: new Date('2026-01-01T00:00:00Z'),
            endTime: new Date('2026-01-01T00:01:00Z'),
            metadata: { type: 'clarification', workspaceId: 'ws-1' },
        } as any);
        await preStore.addProcess({
            id: 'proc-2',
            type: 'clarification',
            promptPreview: 'Second task',
            fullPrompt: 'Second task prompt',
            status: 'failed',
            startTime: new Date('2026-01-02T00:00:00Z'),
            endTime: new Date('2026-01-02T00:01:00Z'),
            error: 'timeout',
            metadata: { type: 'clarification', workspaceId: 'ws-1' },
        } as any);
        await preStore.addProcess({
            id: 'queue_dream-task-1',
            type: 'dream-run',
            promptPreview: 'Dream Run: Manual',
            fullPrompt: 'Dream Run: Manual',
            status: 'completed',
            startTime: new Date('2026-01-02T01:00:00Z'),
            endTime: new Date('2026-01-02T01:05:00Z'),
            result: JSON.stringify({
                response: 'Dream run dream-run-1 completed.',
                processes: {
                    analyzerProcessId: 'queue_dream-analyzer-1',
                    criticProcessId: 'queue_dream-critic-1',
                },
            }),
            metadata: {
                type: 'dream-run',
                workspaceId: 'ws-1',
                provider: 'claude',
                model: 'claude-sonnet-4.6',
                reasoningEffort: 'high',
                dream: {
                    workspaceId: 'ws-1',
                    trigger: 'manual',
                    timeoutMs: 3_600_000,
                    analyzerProcessId: 'queue_dream-analyzer-1',
                    criticProcessId: 'queue_dream-critic-1',
                },
            },
        } as any);
        await preStore.addProcess({
            id: 'queue_dream-analyzer-1',
            type: 'dream-analyzer',
            promptPreview: 'Analyze these conversations.',
            fullPrompt: 'Analyze these conversations.',
            status: 'completed',
            startTime: new Date('2026-01-02T01:01:00Z'),
            endTime: new Date('2026-01-02T01:02:00Z'),
            metadata: {
                type: 'dream-analyzer',
                workspaceId: 'ws-1',
                dreamStep: {
                    kind: 'analyzer',
                    workspaceId: 'ws-1',
                    runId: 'dream-run-1',
                    readOnly: true,
                    toolsEnabled: false,
                    mcpEnabled: false,
                },
            },
        } as any);
        await preStore.addProcess({
            id: 'queue_dream-critic-1',
            type: 'dream-critic',
            promptPreview: 'Critic candidates.',
            fullPrompt: 'Critic candidates.',
            status: 'completed',
            startTime: new Date('2026-01-02T01:03:00Z'),
            endTime: new Date('2026-01-02T01:04:00Z'),
            metadata: {
                type: 'dream-critic',
                workspaceId: 'ws-1',
                dreamStep: {
                    kind: 'critic',
                    workspaceId: 'ws-1',
                    runId: 'dream-run-1',
                    analyzerProcessId: 'queue_dream-analyzer-1',
                    readOnly: true,
                    toolsEnabled: false,
                    mcpEnabled: false,
                },
            },
        } as any);
        // Also add a running process — should NOT appear in history
        await preStore.addProcess({
            id: 'proc-running',
            type: 'clarification',
            promptPreview: 'Running task',
            fullPrompt: 'Running task prompt',
            status: 'running',
            startTime: new Date('2026-01-03T00:00:00Z'),
            metadata: { type: 'clarification', workspaceId: 'ws-1' },
        } as any);
        preStore.close();

        // Start server with the pre-populated store
        const store = new SqliteProcessStore({ dbPath });
        let server: RustServer | undefined;
        try {
            server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });

            const res = await request(`${server.url}/api/queue/history`);
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.history.length).toBeGreaterThanOrEqual(2);

            const ids = body.history.map((t: any) => t.id ?? t.processId);
            expect(ids).toContain('proc-1');
            expect(ids).toContain('proc-2');
            // proc-running was orphaned by the previous (simulated) crash; the
            // startup sweep finalizes it as 'failed' so it now appears in
            // history with an explanatory error, rather than silently
            // remaining stuck in 'running'.
            expect(ids).toContain('proc-running');
            const orphanEntry = body.history.find((t: any) => (t.id ?? t.processId) === 'proc-running');
            expect(orphanEntry.status).toBe('failed');
            expect(typeof orphanEntry.error).toBe('string');

            const failedEntry = body.history.find((t: any) => (t.id ?? t.processId) === 'proc-2');
            expect(failedEntry.status).toBe('failed');
            expect(failedEntry.error).toBe('timeout');

            const dreamEntry = body.history.find((t: any) => t.id === 'dream-task-1');
            const migratedWorkspace = (await store.getWorkspaces()).find(workspace => workspace.name === 'test');
            expect(migratedWorkspace).toBeDefined();
            const migratedWorkspaceId = migratedWorkspace!.id;
            expect(dreamEntry).toMatchObject({
                type: 'dream-run',
                repoId: migratedWorkspaceId,
                payload: {
                    kind: 'dream-run',
                    trigger: 'manual',
                    provider: 'claude',
                    model: 'claude-sonnet-4.6',
                    reasoningEffort: 'high',
                    timeoutMs: 3_600_000,
                    processes: {
                        analyzerProcessId: 'queue_dream-analyzer-1',
                        criticProcessId: 'queue_dream-critic-1',
                    },
                },
            });
            await expect(store.getProcess(dreamEntry.payload.processes.analyzerProcessId, migratedWorkspaceId)).resolves.toMatchObject({
                type: 'dream-analyzer',
                metadata: {
                    workspaceId: migratedWorkspaceId,
                    dreamStep: {
                        kind: 'analyzer',
                        readOnly: true,
                        toolsEnabled: false,
                        mcpEnabled: false,
                    },
                },
            });
            await expect(store.getProcess(dreamEntry.payload.processes.criticProcessId, migratedWorkspaceId)).resolves.toMatchObject({
                type: 'dream-critic',
                metadata: {
                    workspaceId: migratedWorkspaceId,
                    dreamStep: {
                        kind: 'critic',
                        analyzerProcessId: 'queue_dream-analyzer-1',
                    },
                },
            });
        } finally {
            if (server) await server.close();
            store.close();
        }
    });

    it('DELETE /api/queue/history removes store-backed processes', async () => {
        const dbPath = path.join(dataDir, 'processes.db');

        const preStore = new SqliteProcessStore({ dbPath });
        await preStore.addProcess({
            id: 'proc-del-1',
            type: 'clarification',
            promptPreview: 'Delete me',
            fullPrompt: 'Delete me prompt',
            status: 'completed',
            startTime: new Date(),
            endTime: new Date(),
        } as any);
        preStore.close();

        const store = new SqliteProcessStore({ dbPath });
        let server: RustServer | undefined;
        try {
            server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });

            const clearRes = await request(`${server.url}/api/queue/history`, { method: 'DELETE' });
            expect(clearRes.status).toBe(200);

            // Verify the process is gone from the store
            const proc = await store.getProcess('proc-del-1');
            expect(proc).toBeUndefined();
        } finally {
            if (server) await server.close();
            store.close();
        }
    });

    // ------------------------------------------------------------------
    // GET /api/queue/:id — process-store fallback
    // ------------------------------------------------------------------

    it('GET /api/queue/:id returns store-backed task when not in memory', async () => {
        const dbPath = path.join(dataDir, 'processes.db');

        const preStore = new SqliteProcessStore({ dbPath });
        await preStore.addProcess({
            id: 'queue_fallback-task-1',
            type: 'clarification',
            promptPreview: 'Fallback task',
            fullPrompt: 'Fallback task full prompt',
            status: 'completed',
            startTime: new Date('2026-02-01T00:00:00Z'),
            endTime: new Date('2026-02-01T00:05:00Z'),
            workingDirectory: '/repo/test',
            title: 'My Completed Task',
            metadata: { type: 'clarification', workspaceId: 'ws-fb', mode: 'autopilot', model: 'gpt-4' },
        } as any);
        preStore.close();

        const store = new SqliteProcessStore({ dbPath });
        let server: RustServer | undefined;
        try {
            server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });

            const res = await request(`${server.url}/api/queue/fallback-task-1`);
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.task).toBeDefined();
            expect(body.task.id).toBe('fallback-task-1');
            expect(body.task.status).toBe('completed');
            expect(body.task.displayName).toBe('My Completed Task');
            expect(body.task.processId).toBe('queue_fallback-task-1');
            expect(body.task.payload?.mode).toBe('autopilot');
            expect(body.task.completedAt).toBe(new Date('2026-02-01T00:05:00Z').getTime());
            expect(body.task.config?.model).toBe('gpt-4');
        } finally {
            if (server) await server.close();
            store.close();
        }
    });

    it('GET /api/queue/:id returns dream internal process links after restart', async () => {
        const dbPath = path.join(dataDir, 'processes.db');

        const preStore = new SqliteProcessStore({ dbPath });
        await preStore.addProcess({
            id: 'queue_dream-task-detail',
            type: 'dream-run',
            promptPreview: 'Dream Run: Manual',
            fullPrompt: 'Dream Run: Manual',
            status: 'completed',
            startTime: new Date('2026-02-02T00:00:00Z'),
            endTime: new Date('2026-02-02T00:05:00Z'),
            result: JSON.stringify({
                response: 'Dream run completed.',
                processes: {
                    analyzerProcessId: 'queue_dream-analyzer-detail',
                },
            }),
            metadata: {
                type: 'dream-run',
                workspaceId: 'ws-dream-detail',
                provider: 'claude',
                model: 'claude-sonnet-4.6',
                dream: {
                    workspaceId: 'ws-dream-detail',
                    trigger: 'manual',
                    timeoutMs: 3_600_000,
                },
            },
        } as any);
        preStore.close();

        const store = new SqliteProcessStore({ dbPath });
        let server: RustServer | undefined;
        try {
            server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });

            const res = await request(`${server.url}/api/queue/dream-task-detail`);
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.task).toMatchObject({
                id: 'dream-task-detail',
                type: 'dream-run',
                status: 'completed',
                payload: {
                    kind: 'dream-run',
                    trigger: 'manual',
                    processes: {
                        analyzerProcessId: 'queue_dream-analyzer-detail',
                    },
                },
            });
        } finally {
            if (server) await server.close();
            store.close();
        }
    });

    it('GET /api/queue/:id returns 404 when task not in memory or store', async () => {
        const dbPath = path.join(dataDir, 'processes.db');
        const store = new SqliteProcessStore({ dbPath });
        let server: RustServer | undefined;
        try {
            server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });

            const res = await request(`${server.url}/api/queue/nonexistent-task`);
            expect(res.status).toBe(404);
        } finally {
            if (server) await server.close();
            store.close();
        }
    });

    it('GET /api/queue/:id reconstructed task has correct failed status', async () => {
        const dbPath = path.join(dataDir, 'processes.db');

        const preStore = new SqliteProcessStore({ dbPath });
        await preStore.addProcess({
            id: 'queue_failed-task-1',
            type: 'code-review',
            promptPreview: 'Failed task',
            fullPrompt: 'Failed task prompt',
            status: 'failed',
            startTime: new Date('2026-02-02T00:00:00Z'),
            endTime: new Date('2026-02-02T00:01:00Z'),
            error: 'Model unavailable',
            metadata: { type: 'code-review', workspaceId: 'ws-fb' },
        } as any);
        preStore.close();

        const store = new SqliteProcessStore({ dbPath });
        let server: RustServer | undefined;
        try {
            server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });

            const res = await request(`${server.url}/api/queue/failed-task-1`);
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.task.status).toBe('failed');
            expect(body.task.error).toBe('Model unavailable');
            expect(body.task.type).toBe('code-review');
        } finally {
            if (server) await server.close();
            store.close();
        }
    });

    it('GET /api/queue/:id finds task by bare id without queue_ prefix', async () => {
        const dbPath = path.join(dataDir, 'processes.db');

        const preStore = new SqliteProcessStore({ dbPath });
        await preStore.addProcess({
            id: 'bare-id-task',
            type: 'clarification',
            promptPreview: 'Bare ID',
            fullPrompt: 'Bare ID prompt',
            status: 'completed',
            startTime: new Date('2026-02-03T00:00:00Z'),
            endTime: new Date('2026-02-03T00:01:00Z'),
            metadata: { type: 'clarification' },
        } as any);
        preStore.close();

        const store = new SqliteProcessStore({ dbPath });
        let server: RustServer | undefined;
        try {
            server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });

            const res = await request(`${server.url}/api/queue/bare-id-task`);
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.task).toBeDefined();
            expect(body.task.id).toBe('bare-id-task');
        } finally {
            if (server) await server.close();
            store.close();
        }
    });
});
