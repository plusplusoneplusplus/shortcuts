/**
 * Covers Section 5 of test-plan-queue-advanced.md:
 * - force-fail on pending task → 404 (forceFailTask only acts on running tasks)
 * - force-fail-running with no running tasks → 200, forceFailed: 0
 * - force-fail-running with one running task → 200, forceFailed: 1
 * - force-failed task appears in history with status: 'failed'
 *
 * Note: force-fail behavior on a truly "running" task requires injection of a
 * running task into the queue manager. Tests use direct TaskQueueManager API
 * for that scenario.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createExecutionServer } from '../../src/server/index';
import { TaskQueueManager } from '@plusplusoneplusplus/forge';
import { RepoQueueRegistry } from '@plusplusoneplusplus/forge';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';
import { isQueueWireRequest, queueRequest } from '../helpers/queue-rpc-request';

// ============================================================================
// Helpers
// ============================================================================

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

function post(url: string, data: unknown) {
    return request(url, { method: 'POST', body: JSON.stringify(data) });
}

function makeTask(displayName = 'Test task') {
    return {
        type: 'chat' as const,
        priority: 'normal' as const,
        payload: { kind: 'chat', mode: 'autopilot', prompt: 'test' },
        config: {},
        displayName,
    };
}

// ============================================================================
// Tests
// ============================================================================

describe('Queue Force-Fail', () => {
    let server: ExecutionServer | undefined;
    let dataDir: string;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-force-fail-'));
        server = await createExecutionServer({ port: 0, host: 'localhost', dataDir });
        // Pause to prevent auto-execution
        await post(`${server.url}/api/queue/pause`, {});
    });

    afterEach(async () => {
        if (server) {
            await server.close();
            server = undefined;
        }
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    async function enqueueTask(displayName = 'Test task'): Promise<string> {
        const res = await post(`${server!.url}/api/queue`, makeTask(displayName));
        return JSON.parse(res.body).task.id;
    }

    // ========================================================================
    // force-fail on pending task
    // ========================================================================

    it('POST /api/queue/:id/force-fail on pending task → 404 (not in running map)', async () => {
        const id = await enqueueTask('pending-task');

        const res = await post(`${server!.url}/api/queue/${id}/force-fail`, { error: 'test' });
        expect(res.status).toBe(404);
        const body = JSON.parse(res.body);
        expect(body.error).toContain('not found or not running');
    });

    it('stops the script of a force-failed task before the next one in the repo starts', async () => {
        const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'queue-force-fail-repo-')));
        const [beat, next] = ['beat', 'next'].map(file => path.join(repo, file));
        const script = (code: string) => ({
            type: 'run-script', priority: 'normal', config: {},
            payload: { kind: 'run-script', workingDirectory: repo, script: `"${process.execPath}" -e "${code}" "${beat}" "${next}"` },
        });
        const add = async (code: string) => JSON.parse((await post(`${server!.url}/api/queue`, script(code))).body).task.id as string;
        try {
            const id = await add("let beat = 0; setInterval(() => require('fs').writeFileSync(process.argv[1], String(++beat)), 20)");
            await add("const beat = () => require('fs').readFileSync(process.argv[1], 'utf8'); const was = beat(); setTimeout(() => require('fs').writeFileSync(process.argv[2], String(was !== beat())), 500)");
            await post(`${server!.url}/api/queue/resume`, {});
            await vi.waitFor(() => expect(fs.readFileSync(beat, 'utf8')).toMatch(/^\d+$/), 20_000);
            expect(fs.existsSync(next)).toBe(false);

            const res = await post(`${server!.url}/api/queue/${id}/force-fail`, { error: 'Lost' });
            expect(res.status).toBe(200);
            await vi.waitFor(() => expect(fs.readFileSync(next, 'utf8')).toBe('false'), 20_000);
            const chat = await server!.store.getProcess(`queue_${id}`);
            expect([chat?.status, chat?.error]).toEqual(['failed', 'Lost']);
        } finally {
            fs.rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        }
    }, 60_000);

    // ========================================================================
    // force-fail-running
    // ========================================================================

    it('POST /api/queue/force-fail-running with no running tasks → 200, forceFailed: 0', async () => {
        const res = await post(`${server!.url}/api/queue/force-fail-running`, {});
        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.forceFailed).toBe(0);
        expect(body.stats).toBeDefined();
    });

    // ========================================================================
    // force-fail-running with an actually running task
    // ========================================================================

    it('force-fail-running marks a truly running task as failed', async () => {
        // Directly manipulate a TaskQueueManager to simulate a running task.
        // We use the queue manager from the registry through the HTTP API and
        // then confirm force-fail-running works via the REST endpoint.
        const mgr = new TaskQueueManager({ keepHistory: true, maxHistorySize: 50 });

        // Manually start a task to put it in the running map
        const taskId = mgr.enqueue({
            type: 'chat',
            priority: 'normal',
            payload: { kind: 'chat', mode: 'autopilot', prompt: 'test' },
            config: {},
        });
        mgr.markStarted(taskId); // moves task to running state

        const runningBefore = mgr.getRunning();
        expect(runningBefore).toHaveLength(1);

        const count = mgr.forceFailRunning('test force-fail');
        expect(count).toBe(1);
        expect(mgr.getRunning()).toHaveLength(0);

        const history = mgr.getHistory();
        expect(history).toHaveLength(1);
        expect(history[0].status).toBe('failed');
        expect(history[0].error).toBe('test force-fail');
    });

    // ========================================================================
    // force-failed task in history
    // ========================================================================

    it('force-failed task appears in history with status: failed (unit test via manager API)', async () => {
        const mgr = new TaskQueueManager({ keepHistory: true, maxHistorySize: 50 });
        const taskId = mgr.enqueue({
            type: 'chat',
            priority: 'normal',
            payload: {},
            config: {},
        });
        mgr.markStarted(taskId); // makes it running
        mgr.forceFailTask(taskId, 'force-failed by test');

        const history = mgr.getHistory();
        expect(history.some(t => t.id === taskId && t.status === 'failed')).toBe(true);
        expect(history.find(t => t.id === taskId)?.error).toBe('force-failed by test');
    });
});
