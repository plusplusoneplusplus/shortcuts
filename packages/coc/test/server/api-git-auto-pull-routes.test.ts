/**
 * GET /api/workspaces/:id/git/auto-pull (GitService.GetStatus `auto_pull`): the
 * client sees the schedule, the preference and the persisted outcome of the
 * last run without owning a timer of its own, and a changed setting counts at once.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fromJson } from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import { createCocClient, createCocTransport, SettingScopeKind, SettingService } from '@plusplusoneplusplus/coc-api';
import { writeAutoPullState } from '@plusplusoneplusplus/coc-native';
import { createRouter } from '../../src/server/shared/router';
import { registerGitRestRoutes } from './helpers/git-rest-routes';
import { closeGitServers, gitServer } from './helpers/git-server';
import type { Route } from '../../src/server/types';
import { createMockProcessStore } from '../helpers/mock-process-store';
import { safeRm } from '../helpers/safe-rm';

function get(url: string): Promise<{ status: number; json: () => any }> {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const req = http.request(
            { hostname: parsed.hostname, port: parsed.port, path: parsed.pathname, method: 'GET' },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => {
                    const body = Buffer.concat(chunks).toString('utf-8');
                    resolve({ status: res.statusCode || 0, json: () => JSON.parse(body) });
                });
            },
        );
        req.on('error', reject);
        req.end();
    });
}

describe('GET /api/workspaces/:id/git/auto-pull', () => {
    let server: http.Server;
    let port: number;
    let dataDir: string;
    let rpcUrl: string;

    beforeAll(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-pull-route-'));
        const store = createMockProcessStore({ initialWorkspaces: ['ws-1', 'ws-2', 'ws-3'].map(id => ({ id, name: id, rootPath: path.join(dataDir, id) })) });
        const routes: Route[] = [];
        registerGitRestRoutes(routes, { store, dataDir });
        rpcUrl = (await gitServer({ store, dataDir })).url;
        server = http.createServer(createRouter({ routes, spaHtml: '<html></html>' }));
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        port = (server.address() as any).port;
    });

    afterAll(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        await closeGitServers();
        await safeRm(dataDir);
    });

    const status = (repo: string) => get(`http://127.0.0.1:${port}/api/workspaces/${repo}/git/auto-pull`);
    const set = (id: string, autoPull: { enabled: boolean; intervalMinutes: number }) =>
        createCocClient(SettingService, createCocTransport({ baseUrl: rpcUrl })).updateSettings({
            scope: { kind: SettingScopeKind.WORKSPACE, id },
            values: { autoPull: fromJson(ValueSchema, autoPull) },
        });

    it('reports auto-pull as disabled when the repo has no preference', async () => {
        const res = await status('ws-1');
        expect(res.status).toBe(200);
        expect(res.json()).toEqual({ enabled: false });
    });

    it('reports the interval and the next scheduled run once the setting is on, and neither once it is off', async () => {
        await set('ws-2', { enabled: true, intervalMinutes: 30 });
        await expect.poll(async () => (await status('ws-2')).json().nextRunAt).toBeDefined();
        const body = (await status('ws-2')).json();
        expect(body).toMatchObject({ enabled: true, intervalMinutes: 30 });
        expect(Date.parse(body.nextRunAt)).toBeGreaterThan(Date.now());

        await set('ws-2', { enabled: false, intervalMinutes: 30 });
        await expect.poll(async () => (await status('ws-2')).json().nextRunAt).toBeUndefined();
        expect((await status('ws-2')).json().enabled).toBe(false);
    });

    it('surfaces the last run outcome and message from persisted state', async () => {
        const lastRunAt = new Date(Date.now() - 60_000).toISOString();
        writeAutoPullState(dataDir, 'ws-3', { lastRunAt, outcome: 'skipped-dirty', message: 'Skipped — uncommitted changes' });
        expect((await status('ws-3')).json()).toMatchObject({ lastRunAt, outcome: 'skipped-dirty', message: 'Skipped — uncommitted changes' });
    });

    it('404s for an unknown workspace', async () => {
        expect((await status('nope')).status).toBe(404);
    });
});
