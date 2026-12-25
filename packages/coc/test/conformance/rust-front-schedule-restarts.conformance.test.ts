/**
 * Covers Section 6 of test-plan-schedule-system.md:
 * Persistence Across Server Restart — schedule restoration, nextRun
 * recalculation, run history preservation, and disabled-schedule behaviour.
 *
 * Uses the HTTP server stop()+start() pattern with a shared dataDir.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as http from 'http';
import { createCocClient, createCocTransport, ProjectService } from '@plusplusoneplusplus/coc-api';
import { withScheduleRpc } from '../server/helpers/schedule-rpc';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

// ============================================================================
// Helpers
// ============================================================================

function createTempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'sched-restart-'));
}

function cleanupDir(dir: string): void {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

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
                headers: { 'Content-Type': 'application/json', ...options.headers },
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (c: Buffer) => chunks.push(c));
                res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString() }));
            }
        );
        req.on('error', reject);
        if (options.body) req.write(options.body);
        req.end();
    });
}

const request = withScheduleRpc(rawRequest);

function postJSON(url: string, data: unknown) {
    return request(url, { method: 'POST', body: JSON.stringify(data) });
}

function patchJSON(url: string, data: unknown) {
    return request(url, { method: 'PATCH', body: JSON.stringify(data) });
}

// ============================================================================
// Tests
// ============================================================================

const why = rustFrontUnavailable();

describe.skipIf(why !== undefined)(`Schedule Persistence Across Restart (Section 6)${why ? ` [skipped: ${why}]` : ''}`, () => {
    let server: RustFront;
    let dir: string;
    // One server for all tests, each with a repo of its own.
    let ws = 0;
    let WORKSPACE_ID = 'test-ws-0';

    const start = async () => { server = await startWithoutNode(dir, WORKSPACE_ID); };
    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-restarts-')));
        await start();
    }, 120_000);
    beforeEach(async () => {
        WORKSPACE_ID = `test-ws-${++ws}`;
        const rootPath = path.join(dir, WORKSPACE_ID);
        fs.mkdirSync(rootPath);
        await createCocClient(ProjectService, createCocTransport({ baseUrl: server.url })).createRepo({ id: WORKSPACE_ID, rootPath, name: 'Test' });
    });
    afterAll(async () => {
        await server?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    function schedulesUrl() {
        return `${server.url}/api/workspaces/${WORKSPACE_ID}/schedules`;
    }

    // ========================================================================

    it('nextRun is defined and in the future after restart', async () => {
        await postJSON(schedulesUrl(), {
            name: 'NextRun Test',
            target: 'pipelines/test.yaml',
            cron: '* * * * *', // every minute
            params: {},
            onFailure: 'notify',
        });

        await server.kill();
        await start();
        const listRes = await request(schedulesUrl());
        const { schedules } = JSON.parse(listRes.body);
        const schedule = schedules[0];

        expect(schedule.status).toBe('active');
        expect(schedule.nextRun).not.toBeNull();

        // nextRun should be in the future (UTC ISO)
        const nextRunDate = new Date(schedule.nextRun);
        expect(nextRunDate.getTime()).toBeGreaterThan(Date.now());
    });

    it('multiple schedules all restored after restart', async () => {
        await postJSON(schedulesUrl(), { name: 'Schedule 1', target: 'a.yaml', cron: '0 9 * * *', params: {}, onFailure: 'notify' });
        await postJSON(schedulesUrl(), { name: 'Schedule 2', target: 'b.yaml', cron: '0 10 * * *', params: {}, onFailure: 'notify' });
        await postJSON(schedulesUrl(), { name: 'Schedule 3', target: 'c.yaml', cron: '0 11 * * *', params: {}, onFailure: 'notify' });

        await server.kill();
        await start();
        const listRes = await request(schedulesUrl());
        const { schedules } = JSON.parse(listRes.body);
        expect(schedules).toHaveLength(3);
        const names = schedules.map((s: any) => s.name).sort();
        expect(names).toEqual(['Schedule 1', 'Schedule 2', 'Schedule 3']);
    });

    it('disabled (paused) schedule remains paused after restart and does not fire', async () => {
        const cr = await postJSON(schedulesUrl(), {
            name: 'Paused Schedule',
            target: 'pipelines/test.yaml',
            cron: '* * * * *',
            params: {},
            onFailure: 'notify',
        });
        const id = JSON.parse(cr.body).schedule.id;

        // Pause it
        await patchJSON(`${schedulesUrl()}/${id}`, { status: 'paused' });

        await server.kill();
        await start();
        const listRes = await request(schedulesUrl());
        const { schedules } = JSON.parse(listRes.body);
        const restored = schedules.find((s: any) => s.id === id);
        expect(restored).toBeDefined();
        expect(restored.status).toBe('paused');
        // Paused schedule should have no nextRun
        expect(restored.nextRun).toBeNull();
    });

    it('run history is preserved across restart', async () => {
        const cr = await postJSON(schedulesUrl(), {
            name: 'History Test',
            target: 'pipelines/test.yaml',
            cron: '0 9 * * *',
            params: {},
            onFailure: 'notify',
        });
        const id = JSON.parse(cr.body).schedule.id;

        // Trigger some runs
        await postJSON(`${schedulesUrl()}/${id}/run`, {});
        await postJSON(`${schedulesUrl()}/${id}/run`, {});

        const histBefore = JSON.parse(
            (await request(`${schedulesUrl()}/${id}/history`)).body
        ).history;
        expect(histBefore).toHaveLength(2);

        // Restart
        await server.kill();
        await start();
        const histAfter = JSON.parse(
            (await request(`${schedulesUrl()}/${id}/history`)).body
        ).history;
        expect(histAfter).toHaveLength(2);
        // Most recent run should match
        expect(histAfter[0].scheduleId).toBe(id);
        expect(histAfter[0].id).toBe(histBefore[0].id);
    });
});
