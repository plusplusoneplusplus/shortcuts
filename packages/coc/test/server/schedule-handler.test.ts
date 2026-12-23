/**
 * Tests for the Schedule REST API endpoints:
 * CRUD, trigger, history.
 *
 * Uses port 0 (OS-assigned) for test isolation.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import { createExecutionServer } from '../../src/server/index';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { withScheduleRpc } from './helpers/schedule-rpc';

// ============================================================================
// Helpers
// ============================================================================

function rawRequest(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {}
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
            }
        );
        req.on('error', reject);
        if (options.body) {
            req.write(options.body);
        }
        req.end();
    });
}

const request = withScheduleRpc(rawRequest);

function postJSON(url: string, data: unknown) {
    return request(url, {
        method: 'POST',
        body: JSON.stringify(data),
        headers: { 'Content-Type': 'application/json' },
    });
}

function patchJSON(url: string, data: unknown) {
    return request(url, {
        method: 'PATCH',
        body: JSON.stringify(data),
        headers: { 'Content-Type': 'application/json' },
    });
}

function deleteRequest(url: string) {
    return request(url, { method: 'DELETE' });
}

function makeSchedule(overrides: Record<string, any> = {}) {
    return {
        name: 'Test Schedule',
        target: 'pipelines/test/pipeline.yaml',
        cron: '0 9 * * *',
        params: {},
        onFailure: 'notify',
        ...overrides,
    };
}

const WORKSPACE_ID = 'test-workspace-123';

// ============================================================================
// Tests
// ============================================================================

describe('Schedule Handler', () => {
    let server: ExecutionServer | undefined;
    let dataDir: string;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-handler-test-'));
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

    function schedulesUrl(wsId: string = WORKSPACE_ID): string {
        return `${server!.url}/api/workspaces/${encodeURIComponent(wsId)}/schedules`;
    }

    // ========================================================================
    // Create
    // ========================================================================

    describe('POST /api/workspaces/:id/schedules — Create', () => {
        it('should create a schedule and return it with an ID', async () => {
            await startServer();

            const res = await postJSON(schedulesUrl(), makeSchedule());
            expect(res.status).toBe(201);
            const body = JSON.parse(res.body);
            expect(body.schedule).toBeDefined();
            expect(body.schedule.id).toMatch(/^sch_/);
            expect(body.schedule.name).toBe('Test Schedule');
            expect(body.schedule.target).toBe('pipelines/test/pipeline.yaml');
            expect(body.schedule.cron).toBe('0 9 * * *');
            expect(body.schedule.status).toBe('active');
            expect(body.schedule.cronDescription).toBeDefined();
        });

        it('should reject invalid cron expression', async () => {
            await startServer();

            const res = await postJSON(schedulesUrl(), makeSchedule({ cron: 'not a cron' }));
            expect(res.status).toBe(400);
            const body = JSON.parse(res.body);
            expect(body.error).toContain('cron');
        });

        it('should accept optional params', async () => {
            await startServer();

            const res = await postJSON(schedulesUrl(), makeSchedule({ params: { env: 'prod' } }));
            expect(res.status).toBe(201);
            const body = JSON.parse(res.body);
            expect(body.schedule.params).toEqual({ env: 'prod' });
        });
    });

    // ========================================================================
    // List
    // ========================================================================

    describe('GET /api/workspaces/:id/schedules — List', () => {
        it('should return empty array when no schedules exist', async () => {
            await startServer();

            const res = await request(schedulesUrl());
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.schedules).toEqual([]);
        });

        it('should return all schedules for a workspace', async () => {
            await startServer();

            await postJSON(schedulesUrl(), makeSchedule({ name: 'Schedule A' }));
            await postJSON(schedulesUrl(), makeSchedule({ name: 'Schedule B' }));

            const res = await request(schedulesUrl());
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.schedules).toHaveLength(2);
        });

        it('should isolate schedules between workspaces', async () => {
            await startServer();

            await postJSON(schedulesUrl('ws-1'), makeSchedule({ name: 'WS1 Schedule' }));
            await postJSON(schedulesUrl('ws-2'), makeSchedule({ name: 'WS2 Schedule' }));

            const res1 = await request(schedulesUrl('ws-1'));
            const body1 = JSON.parse(res1.body);
            expect(body1.schedules).toHaveLength(1);
            expect(body1.schedules[0].name).toBe('WS1 Schedule');

            const res2 = await request(schedulesUrl('ws-2'));
            const body2 = JSON.parse(res2.body);
            expect(body2.schedules).toHaveLength(1);
            expect(body2.schedules[0].name).toBe('WS2 Schedule');
        });
    });

    // ========================================================================
    // Update
    // ========================================================================

    describe('PATCH /api/workspaces/:id/schedules/:scheduleId — Update', () => {
        it('should update schedule name', async () => {
            await startServer();

            const createRes = await postJSON(schedulesUrl(), makeSchedule());
            const id = JSON.parse(createRes.body).schedule.id;

            const res = await patchJSON(`${schedulesUrl()}/${id}`, { name: 'Updated Name' });
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.schedule.name).toBe('Updated Name');
        });

        it('should pause a schedule', async () => {
            await startServer();

            const createRes = await postJSON(schedulesUrl(), makeSchedule());
            const id = JSON.parse(createRes.body).schedule.id;

            const res = await patchJSON(`${schedulesUrl()}/${id}`, { status: 'paused' });
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.schedule.status).toBe('paused');
        });

        it('should resume a paused schedule', async () => {
            await startServer();

            const createRes = await postJSON(schedulesUrl(), makeSchedule());
            const id = JSON.parse(createRes.body).schedule.id;

            await patchJSON(`${schedulesUrl()}/${id}`, { status: 'paused' });
            const res = await patchJSON(`${schedulesUrl()}/${id}`, { status: 'active' });
            expect(res.status).toBe(200);
            expect(JSON.parse(res.body).schedule.status).toBe('active');
        });

        it('should reject invalid cron on update', async () => {
            await startServer();

            const createRes = await postJSON(schedulesUrl(), makeSchedule());
            const id = JSON.parse(createRes.body).schedule.id;

            const res = await patchJSON(`${schedulesUrl()}/${id}`, { cron: 'bad' });
            expect(res.status).toBe(400);
        });

        it('should return 404 for non-existent schedule', async () => {
            await startServer();

            const res = await patchJSON(`${schedulesUrl()}/nonexistent`, { name: 'X' });
            expect(res.status).toBe(404);
        });
    });

    // ========================================================================
    // Delete
    // ========================================================================

    describe('DELETE /api/workspaces/:id/schedules/:scheduleId — Delete', () => {
        it('should delete a schedule', async () => {
            await startServer();

            const createRes = await postJSON(schedulesUrl(), makeSchedule());
            const id = JSON.parse(createRes.body).schedule.id;

            const res = await deleteRequest(`${schedulesUrl()}/${id}`);
            expect(res.status).toBe(200);
            expect(JSON.parse(res.body).deleted).toBe(true);

            // Verify it's gone
            const listRes = await request(schedulesUrl());
            expect(JSON.parse(listRes.body).schedules).toHaveLength(0);
        });

        it('should return 404 for non-existent schedule', async () => {
            await startServer();

            const res = await deleteRequest(`${schedulesUrl()}/nonexistent`);
            expect(res.status).toBe(404);
        });
    });

    // ========================================================================
    // Trigger
    // ========================================================================

    describe('POST /api/workspaces/:id/schedules/:scheduleId/run — Trigger', () => {
        it('should trigger a schedule run', async () => {
            await startServer();

            const createRes = await postJSON(schedulesUrl(), makeSchedule());
            const id = JSON.parse(createRes.body).schedule.id;

            const res = await postJSON(`${schedulesUrl()}/${id}/run`, {});
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.run).toBeDefined();
            expect(body.run.scheduleId).toBe(id);
            expect(body.run.status).toMatch(/completed|running|failed/);
        });

        it('should return 404 for non-existent schedule', async () => {
            await startServer();

            const res = await postJSON(`${schedulesUrl()}/nonexistent/run`, {});
            expect(res.status).toBe(404);
        });
    });

    // ========================================================================
    // Triggers beyond cron: none, API token, fire
    // ========================================================================

    describe('Repo-event triggers', () => {
        const events = [{ event: 'pull_request', actions: ['opened'], filters: [{ field: 'base', op: 'equals', value: 'main' }] }];

        it('creates, updates and clears event triggers', async () => {
            await startServer();
            const created = await postJSON(schedulesUrl(), makeSchedule({ cron: undefined, events }));
            expect(created.status).toBe(201);
            const schedule = JSON.parse(created.body).schedule;
            expect(schedule.events).toEqual(events);

            const updated = await patchJSON(`${schedulesUrl()}/${schedule.id}`, { events: [{ event: 'release' }] });
            expect(JSON.parse(updated.body).schedule.events).toEqual([{ event: 'release' }]);
            const cleared = await patchJSON(`${schedulesUrl()}/${schedule.id}`, { events: null });
            expect(JSON.parse(cleared.body).schedule.events).toEqual([]);
        });

        it('reports the event source and skips, and 404 for an unknown schedule', async () => {
            await startServer();
            const created = await postJSON(schedulesUrl(), makeSchedule({ events }));
            const id = JSON.parse(created.body).schedule.id;
            const res = await request(`${schedulesUrl()}/${id}/events`);
            expect(res.status).toBe(200);
            expect(JSON.parse(res.body)).toEqual({ source: { state: 'idle' }, skips: [] });

            expect((await request(`${schedulesUrl()}/nope/events`)).status).toBe(404);
        });
    });

    describe('Schedules without cron and the API trigger', () => {
        async function createWithToken(): Promise<{ id: string; token: string }> {
            const created = await postJSON(schedulesUrl(), makeSchedule({ cron: undefined }));
            const id = JSON.parse(created.body).schedule.id;
            const res = await postJSON(`${schedulesUrl()}/${id}/api-token`, {});
            expect(res.status).toBe(201);
            return { id, token: JSON.parse(res.body).token };
        }

        function fire(id: string, token: string | undefined, body: unknown = {}) {
            return request(`${schedulesUrl()}/${id}/fire`, {
                method: 'POST',
                body: JSON.stringify(body),
                headers: {
                    'Content-Type': 'application/json',
                    ...(token ? { Authorization: `Bearer ${token}` } : {}),
                },
            });
        }

        it('creates a schedule with no cron and reports no recurring trigger', async () => {
            await startServer();
            const res = await postJSON(schedulesUrl(), makeSchedule({ cron: undefined }));
            expect(res.status).toBe(201);
            const schedule = JSON.parse(res.body).schedule;
            expect(schedule).toMatchObject({ cron: null, cronDescription: null, nextRun: null, api: null });
        });

        it('removes the cron with PATCH cron: null', async () => {
            await startServer();
            const created = await postJSON(schedulesUrl(), makeSchedule());
            const id = JSON.parse(created.body).schedule.id;
            const res = await patchJSON(`${schedulesUrl()}/${id}`, { cron: null });
            expect(res.status).toBe(200);
            expect(JSON.parse(res.body).schedule).toMatchObject({ cron: null, nextRun: null });
        });

        it('returns the token once and never exposes its hash', async () => {
            await startServer();
            const { id, token } = await createWithToken();
            expect(token).toMatch(/^coc_at_/);

            const list = await request(schedulesUrl());
            const schedule = JSON.parse(list.body).schedules.find((s: any) => s.id === id);
            expect(schedule.api).toEqual({ createdAt: expect.any(String) });
            expect(list.body).not.toContain(token);
            expect(list.body).not.toContain('tokenHash');
        });

        it('fires with the right token and records an api run', async () => {
            await startServer();
            const { id, token } = await createWithToken();

            const res = await fire(id, token, { text: 'Deploy 4821 finished' });
            expect(res.status).toBe(202);
            const body = JSON.parse(res.body);
            expect(body.status).toBe('started');
            expect(body.runId).toMatch(/^run_/);

            const history = JSON.parse((await request(`${schedulesUrl()}/${id}/history`)).body).history;
            expect(history[0]).toMatchObject({ id: body.runId, trigger: 'api', summary: 'Deploy 4821 finished' });
        });

        it('rejects a missing, wrong or revoked token with 401', async () => {
            await startServer();
            const { id, token } = await createWithToken();

            expect((await fire(id, undefined)).status).toBe(401);
            expect((await fire(id, token + 'x')).status).toBe(401);
            expect((await fire('nonexistent', token)).status).toBe(401);

            const rotated = JSON.parse((await postJSON(`${schedulesUrl()}/${id}/api-token`, {})).body).token;
            expect((await fire(id, token)).status).toBe(401);

            const off = await deleteRequest(`${schedulesUrl()}/${id}/api-token`);
            expect(off.status).toBe(200);
            expect(JSON.parse(off.body).schedule.api).toBeNull();
            expect((await fire(id, rotated)).status).toBe(401);
        });

        it('rejects a bad body and an oversized one', async () => {
            await startServer();
            const { id, token } = await createWithToken();

            expect((await fire(id, token, { text: 42 })).status).toBe(400);
            const big = await fire(id, token, { text: 'x'.repeat(70 * 1024) });
            expect(big.status).toBe(413);
        });

        it('refuses a fire on a paused schedule with 409', async () => {
            await startServer();
            const { id, token } = await createWithToken();
            await patchJSON(`${schedulesUrl()}/${id}`, { status: 'paused' });
            expect((await fire(id, token)).status).toBe(409);
        });

        it('returns 404 when creating a token for a missing schedule', async () => {
            await startServer();
            const res = await postJSON(`${schedulesUrl()}/nonexistent/api-token`, {});
            expect(res.status).toBe(404);
        });

        it('passes Run now text and tags the run manual', async () => {
            await startServer();
            const created = await postJSON(schedulesUrl(), makeSchedule());
            const id = JSON.parse(created.body).schedule.id;
            const res = await postJSON(`${schedulesUrl()}/${id}/run`, { text: 'check PR 12' });
            expect(res.status).toBe(200);
            expect(JSON.parse(res.body).run).toMatchObject({ trigger: 'manual', summary: 'check PR 12' });
        });
    });

    // ========================================================================
    // History
    // ========================================================================

    describe('GET /api/workspaces/:id/schedules/:scheduleId/history — History', () => {
        it('should return empty history when no runs exist', async () => {
            await startServer();

            const createRes = await postJSON(schedulesUrl(), makeSchedule());
            const id = JSON.parse(createRes.body).schedule.id;

            const res = await request(`${schedulesUrl()}/${id}/history`);
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.history).toEqual([]);
        });

        it('should return run history after trigger', async () => {
            await startServer();

            const createRes = await postJSON(schedulesUrl(), makeSchedule());
            const id = JSON.parse(createRes.body).schedule.id;

            await postJSON(`${schedulesUrl()}/${id}/run`, {});

            const res = await request(`${schedulesUrl()}/${id}/history`);
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.history.length).toBeGreaterThan(0);
            expect(body.history[0].scheduleId).toBe(id);
        });
    });

    // ========================================================================
    // Request Logs
    // ========================================================================

    describe('Request logs', () => {
        let stderrSpy: ReturnType<typeof import('vitest').vi.spyOn>;

        beforeEach(async () => {
            const { vi } = await import('vitest');
            stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        });

        afterEach(() => {
            stderrSpy.mockRestore();
        });

        function stderrLines(): string[] {
            return stderrSpy.mock.calls
                .map(([msg]) => (typeof msg === 'string' ? msg : ''))
                .filter(Boolean);
        }

        it('should log [Schedule] manual-run on POST .../run', async () => {
            const srv = await startServer();
            // Create a schedule first
            const createRes = await postJSON(schedulesUrl(), makeSchedule());
            const scheduleId = JSON.parse(createRes.body).schedule.id;
            stderrSpy.mockClear();

            await request(`${srv.url}/api/workspaces/${WORKSPACE_ID}/schedules/${scheduleId}/run`, { method: 'POST' });
            const lines = stderrLines();
            expect(lines.some(l => l.includes(`[Schedule] manual-run scheduleId=${scheduleId} repoId=${WORKSPACE_ID}`))).toBe(true);
        });
    });

    // ========================================================================
    // outputFolder
    // ========================================================================

    describe('outputFolder field', () => {
        it('should persist outputFolder across server restarts', async () => {
            const store = new SqliteProcessStore({ dbPath: ':memory:' });
            server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });

            await postJSON(schedulesUrl(), makeSchedule({ name: 'Output Folder Schedule', outputFolder: '~/.coc/repos/persist/tasks' }));

            await server.close();

            const store2 = new SqliteProcessStore({ dbPath: ':memory:' });
            server = await createExecutionServer({ port: 0, host: 'localhost', store: store2, dataDir });

            const listRes = await request(schedulesUrl());
            const body = JSON.parse(listRes.body);
            expect(body.schedules[0].outputFolder).toBe('~/.coc/repos/persist/tasks');
        });
    });

    // ========================================================================
    // model field
    // ========================================================================

    describe('model field', () => {
        it('should persist model across server restarts', async () => {
            const store = new SqliteProcessStore({ dbPath: ':memory:' });
            server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });

            await postJSON(schedulesUrl(), makeSchedule({ name: 'Model Schedule', model: 'claude-opus-4.6' }));

            await server.close();

            const store2 = new SqliteProcessStore({ dbPath: ':memory:' });
            server = await createExecutionServer({ port: 0, host: 'localhost', store: store2, dataDir });

            const listRes = await request(schedulesUrl());
            const body = JSON.parse(listRes.body);
            expect(body.schedules[0].model).toBe('claude-opus-4.6');
        });
    });

    // ========================================================================
    // mode field
    // ========================================================================

    describe('mode field', () => {
        it('should persist normalized legacy plan mode across server restarts', async () => {
            const store = new SqliteProcessStore({ dbPath: ':memory:' });
            server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });

            await postJSON(schedulesUrl(), makeSchedule({ name: 'Mode Schedule', mode: 'plan' }));

            await server.close();

            const store2 = new SqliteProcessStore({ dbPath: ':memory:' });
            server = await createExecutionServer({ port: 0, host: 'localhost', store: store2, dataDir });

            const listRes = await request(schedulesUrl());
            const body = JSON.parse(listRes.body);
            expect(body.schedules[0].mode).toBe('ask');
        });
    });

    // ========================================================================
    // provider field
    // ========================================================================

    describe('provider field', () => {
        it('should update provider via PATCH', async () => {
            await startServer();

            const createRes = await postJSON(schedulesUrl(), makeSchedule());
            const id = JSON.parse(createRes.body).schedule.id;

            const res = await patchJSON(`${schedulesUrl()}/${id}`, { provider: 'codex' });
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.schedule.provider).toBe('codex');
        });

        it('should persist provider across server restarts', async () => {
            const store = new SqliteProcessStore({ dbPath: ':memory:' });
            server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });

            await postJSON(schedulesUrl(), makeSchedule({ name: 'Provider Schedule', provider: 'claude' }));

            await server.close();

            const store2 = new SqliteProcessStore({ dbPath: ':memory:' });
            server = await createExecutionServer({ port: 0, host: 'localhost', store: store2, dataDir });

            const listRes = await request(schedulesUrl());
            const body = JSON.parse(listRes.body);
            expect(body.schedules[0].provider).toBe('claude');
        });
    });
});
