/**
 * Tests for schedule handler repo-schedule enforcement.
 *
 * Covers: source field in API response, 403 on delete/edit,
 * status-only patch allowed.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createCocClient, createCocTransport, ProjectService } from '@plusplusoneplusplus/coc-api';
import { withScheduleRpc } from '../server/helpers/schedule-rpc';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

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

const request = withScheduleRpc(rawRequest);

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

let WORKSPACE_ID = 'test-ws-0';

const why = rustFrontUnavailable();

describe.skipIf(why !== undefined)(`Schedule Handler — repo schedule enforcement${why ? ` [skipped: ${why}]` : ''}`, () => {
    let server: RustFront;
    let dir: string;
    // One server for all tests, each with a repo of its own.
    let ws = 0;
    let workspaceRoot: string;

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'repo-schedules-')));
        server = await startWithoutNode(dir, WORKSPACE_ID);
    }, 120_000);
    beforeEach(async () => {
        WORKSPACE_ID = `test-ws-${++ws}`;
        workspaceRoot = path.join(dir, WORKSPACE_ID);
        fs.mkdirSync(workspaceRoot);
        await createCocClient(ProjectService, createCocTransport({ baseUrl: server.url })).createRepo({ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'Test' });
    });
    afterAll(async () => {
        await server?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    function writeRepoSchedule(filename: string, content: string): void {
        const dir = path.join(workspaceRoot, '.github', 'schedules');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, filename), content, 'utf-8');
    }

    function schedulesUrl(): string {
        return `${server.url}/api/workspaces/${encodeURIComponent(WORKSPACE_ID)}/schedules`;
    }

    function scheduleUrl(id: string): string {
        return `${server.url}/api/workspaces/${encodeURIComponent(WORKSPACE_ID)}/schedules/${encodeURIComponent(id)}`;
    }

    it('GET /schedules includes repo schedules with source: "repo"', async () => {
        writeRepoSchedule('daily.yaml', 'name: Daily\non:\n  schedule: "0 0 * * *"');
        const res = await request(schedulesUrl());
        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.schedules).toBeDefined();

        const repoSched = body.schedules.find((s: any) => s.id === 'repo:daily');
        expect(repoSched).toBeDefined();
        expect(repoSched.source).toBe('repo');
        expect(repoSched.name).toBe('Daily');
    });

    it('DELETE repo schedule succeeds and removes the file', async () => {
        writeRepoSchedule('daily.yaml', 'name: Daily\non:\n  schedule: "0 0 * * *"');
        await request(schedulesUrl());

        const res = await deleteRequest(scheduleUrl('repo:daily'));
        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.deleted).toBe(true);

        // Verify file was removed
        const yamlPath = path.join(workspaceRoot, '.github', 'schedules', 'daily.yaml');
        expect(fs.existsSync(yamlPath)).toBe(false);

        // Verify schedule no longer appears in list
        const listRes = await request(schedulesUrl());
        const list = JSON.parse(listRes.body).schedules;
        const found = list.find((s: any) => s.id === 'repo:daily');
        expect(found).toBeUndefined();
    });

    it('PATCH repo schedule with non-status fields writes to YAML and returns 200', async () => {
        writeRepoSchedule('daily.yaml', 'name: Daily\non:\n  schedule: "0 0 * * *"\ntarget: old.yaml');
        await request(schedulesUrl());

        const res = await patchJSON(scheduleUrl('repo:daily'), { name: 'New Name', target: 'new.yaml' });
        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.schedule.name).toBe('New Name');
        expect(body.schedule.target).toBe('new.yaml');

        // Verify YAML file was updated
        const yamlPath = path.join(workspaceRoot, '.github', 'schedules', 'daily.yaml');
        const content = fs.readFileSync(yamlPath, 'utf-8');
        expect(content).toContain('New Name');
        expect(content).toContain('new.yaml');
    });

    it('PATCH repo schedule cron writes updated cron to YAML', async () => {
        writeRepoSchedule('daily.yaml', 'name: Daily\non:\n  schedule: "0 0 * * *"\ntarget: t.yaml');
        await request(schedulesUrl());

        const res = await patchJSON(scheduleUrl('repo:daily'), { cron: '30 6 * * *' });
        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.schedule.cron).toBe('30 6 * * *');

        const yamlPath = path.join(workspaceRoot, '.github', 'schedules', 'daily.yaml');
        const content = fs.readFileSync(yamlPath, 'utf-8');
        expect(content).toContain('30 6 * * *');
    });

    it('PATCH repo schedule events writes an on: block and refuses two triggers of one kind', async () => {
        writeRepoSchedule('daily.yaml', 'name: Daily\non:\n  schedule: "0 0 * * *"\ntarget: t.yaml');
        await request(schedulesUrl());

        const dup = await patchJSON(scheduleUrl('repo:daily'), { events: [{ event: 'issues' }, { event: 'issues', actions: ['opened'] }] });
        expect(dup.status).toBe(400);
        expect(JSON.parse(dup.body).error).toContain('on.issues');

        const res = await patchJSON(scheduleUrl('repo:daily'), { events: [{ event: 'release', actions: ['published'] }] });
        expect(res.status).toBe(200);
        const content = fs.readFileSync(path.join(workspaceRoot, '.github', 'schedules', 'daily.yaml'), 'utf-8');
        expect(content).toMatch(/^on:\n  schedule: 0 0 \* \* \*\n  release:\n    types:\n      - published\n/m);
    });

    it('PATCH repo schedule with status and fields updates both', async () => {
        writeRepoSchedule('daily.yaml', 'name: Daily\non:\n  schedule: "0 0 * * *"\ntarget: t.yaml');
        await request(schedulesUrl());

        const res = await patchJSON(scheduleUrl('repo:daily'), { status: 'paused', name: 'Nightly' });
        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.schedule.status).toBe('paused');
        expect(body.schedule.name).toBe('Nightly');

        const yamlPath = path.join(workspaceRoot, '.github', 'schedules', 'daily.yaml');
        const content = fs.readFileSync(yamlPath, 'utf-8');
        expect(content).toContain('Nightly');
    });

    it('user schedules still work normally when repo schedules exist', async () => {
        writeRepoSchedule('daily.yaml', 'name: Daily\non:\n  schedule: "0 0 * * *"');
        // Create a user schedule
        const createRes = await request(schedulesUrl(), {
            method: 'POST',
            body: JSON.stringify({ name: 'User', target: 'test.yaml', cron: '0 9 * * *', params: {} }),
            headers: { 'Content-Type': 'application/json' },
        });
        expect(createRes.status).toBe(201);
        const created = JSON.parse(createRes.body).schedule;
        expect(created.source).toBe('user');

        // List includes both
        const listRes = await request(schedulesUrl());
        const list = JSON.parse(listRes.body).schedules;
        expect(list.length).toBeGreaterThanOrEqual(2);
    });
});
