/**
 * What a whole server publishes to its change feed when its store or its
 * folders change, and the summary of a process in it.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createExecutionServer } from '../../src/server/index';
import { toProcessSummary } from '@plusplusoneplusplus/coc-server';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';
import type { AIProcess } from '@plusplusoneplusplus/forge';
import { resolveTaskRoot } from '@plusplusoneplusplus/coc-native';

// ============================================================================
// Helpers
// ============================================================================

/** Wait for a specific number of messages or timeout. */
function waitForMessages(messages: string[], count: number, timeoutMs = 2000): Promise<void> {
    return new Promise((resolve, reject) => {
        const start = Date.now();
        const check = () => {
            if (messages.length >= count) {
                resolve();
            } else if (Date.now() - start > timeoutMs) {
                reject(new Error(`Timed out waiting for ${count} messages, got ${messages.length}: ${JSON.stringify(messages)}`));
            } else {
                setTimeout(check, 20);
            }
        };
        check();
    });
}

/** Every event the server publishes to its change feed (EventService.Watch), serialized. */
function published(srv: ExecutionServer): string[] {
    const events: string[] = [];
    srv.wsServer.onProcessEvent(message => events.push(JSON.stringify(message)));
    return events;
}

function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/** Create a minimal process body for the store. */
function makeAIProcess(overrides: Partial<AIProcess> = {}): AIProcess {
    return {
        id: `proc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        promptPreview: 'Test prompt',
        fullPrompt: 'Full test prompt text',
        status: 'running',
        startTime: new Date(),
        type: 'clarification',
        ...overrides,
    } as AIProcess;
}

// ============================================================================
// Tests
// ============================================================================

describe('Published server events', () => {
    let server: ExecutionServer | undefined;
    let dataDir: string;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-test-'));
    });

    afterEach(async () => {
        if (server) {
            await server.close();
            server = undefined;
        }
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    async function startServer(): Promise<ExecutionServer> {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });
        return server;
    }

    describe('Process Events', () => {
        it('should publish process-added', async () => {
            const srv = await startServer();
            const events = published(srv);

            const proc = makeAIProcess();
            await srv.store.addProcess(proc);

            await waitForMessages(events, 1);
            const event = JSON.parse(events[0]);
            expect(event.type).toBe('process-added');
            expect(event.process.id).toBe(proc.id);
            expect(event.process.status).toBe('running');
        });

        it('should publish process-updated', async () => {
            const srv = await startServer();
            const proc = makeAIProcess();
            await srv.store.addProcess(proc);
            const events = published(srv);

            await srv.store.updateProcess(proc.id, { status: 'completed' });

            await waitForMessages(events, 1);
            expect(JSON.parse(events[0])).toMatchObject({ type: 'process-updated', process: { id: proc.id, status: 'completed' } });
        });

        it('should publish process-removed and processes-cleared', async () => {
            const srv = await startServer();
            const proc1 = makeAIProcess();
            const proc2 = makeAIProcess();
            await srv.store.addProcess(proc1);
            await srv.store.addProcess(proc2);
            const events = published(srv);

            await srv.store.removeProcess(proc1.id);
            await srv.store.clearProcesses();

            await waitForMessages(events, 2);
            expect(events.map(event => JSON.parse(event).type)).toEqual(['process-removed', 'processes-cleared']);
            expect(JSON.parse(events[0]).processId).toBe(proc1.id);
        });
    });

    // ========================================================================
    // toProcessSummary
    // ========================================================================

    describe('toProcessSummary', () => {
        it('should convert AIProcess to ProcessSummary', () => {
            const now = new Date();
            const proc = makeAIProcess({
                id: 'test-id',
                promptPreview: 'Test',
                status: 'completed',
                type: 'clarification',
                startTime: now,
                endTime: now,
                error: 'some error',
                metadata: { workspaceId: 'ws-1' },
            });

            const summary = toProcessSummary(proc);
            expect(summary.id).toBe('test-id');
            expect(summary.promptPreview).toBe('Test');
            expect(summary.status).toBe('completed');
            expect(summary.type).toBe('clarification');
            expect(summary.startTime).toBe(now.toISOString());
            expect(summary.endTime).toBe(now.toISOString());
            expect(summary.error).toBe('some error');
            expect(summary.workspaceId).toBe('ws-1');
        });
    });

    // ========================================================================
    // tasks-changed Message
    // ========================================================================

    describe('tasks-changed message', () => {
        it('should publish tasks-changed with its workspaceId', async () => {
            const srv = await startServer();
            const events = published(srv);

            // Create a temp workspace dir with a tasks folder for the TaskWatcher
            const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-tasks-bc-'));
            const tasksDir = resolveTaskRoot({ dataDir, rootPath: tmpRoot, workspaceId: 'ws-a' }).absolutePath;
            fs.mkdirSync(tasksDir, { recursive: true });

            // Register workspace — this triggers taskWatcher.watchWorkspace
            await srv.store.registerWorkspace({ id: 'ws-a', name: 'Workspace A', rootPath: tmpRoot });

            // Give TaskWatcher time to attach
            await delay(100);

            // Create a task file to trigger the watcher
            fs.writeFileSync(path.join(tasksDir, 'new-task.md'), '# New task');

            // Wait for debounce (300ms)
            await delay(800);

            const taskEvents = events.map(m => JSON.parse(m)).filter(m => m?.type === 'tasks-changed');
            expect(taskEvents.length).toBeGreaterThanOrEqual(1);
            expect(taskEvents[0].workspaceId).toBe('ws-a');
            expect(taskEvents[0].timestamp).toBeTypeOf('number');

            fs.rmSync(tmpRoot, { recursive: true, force: true });
        });
    });
});
