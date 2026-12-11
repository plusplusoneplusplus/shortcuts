import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import type { Route } from '../../../src/server/types';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { TeamsAttemptStore } from '../../../src/server/messaging/teams-attempt-store';
import { ensureDocumentsTable } from '../../../src/server/storage/document-collection';
import { TeamsMessagingManager } from '../../../src/server/messaging/teams-messaging-manager';
import { registerTeamsMessagingRoutes } from '../../../src/server/messaging/teams-messaging-handler';

describe('normal Teams bridge history API', () => {
    const directories: string[] = [];
    const databases: SqliteProcessStore[] = [];
    afterEach(() => {
        for (const db of databases.splice(0)) db.close();
        for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    });

    async function setup(enabled: boolean, count: number) {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teams-history-api-'));
        directories.push(dataDir);
        const db = new SqliteProcessStore({ dbPath: ':memory:' });
        databases.push(db);
        if (count) {
            const history = new TeamsAttemptStore(db.getDatabase(), dataDir);
            for (let i = 0; i < count; i++) {
                const id = history.start();
                history.phase(id, 'authenticating');
                history.finish(id, 'failed', 'authentication');
            }
        }
        const manager = new TeamsMessagingManager(dataDir, {
            homeDir: path.join(dataDir, 'home'),
            getObservabilityEnabled: () => enabled,
            getDatabase: () => db.getDatabase(),
        });
        const routes: Route[] = [];
        registerTeamsMessagingRoutes(routes, { dataDir, manager, getObservabilityEnabled: () => enabled });
        const server = http.createServer((req, res) => {
            const pathname = new URL(req.url!, 'http://localhost').pathname;
            const route = routes.find(r => r.method === req.method && r.pattern.test(pathname));
            if (route) void Promise.resolve(route.handler(req, res, pathname.match(route.pattern)!));
            else { res.writeHead(404); res.end(); }
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/messaging/teams`;
        return {
            base,
            legacyFile: path.join(dataDir, 'teams-attempts.json'),
            /** Stored attempt records, newest first. */
            rows: (): any[] => {
                ensureDocumentsTable(db.getDatabase());
                return db.getDatabase()
                    .prepare(`SELECT json FROM documents WHERE collection = 'teams-attempts'`).all<{ json: string }>()
                    .map(row => JSON.parse(row.json)).sort((a, b) => b.seq - a.seq);
            },
            /** Overwrite the stored records, as a tampered database would hold them. */
            setRows: (rows: Array<{ id: string }>) => {
                const update = db.getDatabase().prepare(`UPDATE documents SET json = ? WHERE collection = 'teams-attempts' AND id = ?`);
                for (const row of rows) update.run(JSON.stringify(row), row.id);
            },
            close: () => new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())),
        };
    }

    it('returns explicit unavailability and never creates history with the flag off', async () => {
        const api = await setup(false, 0);
        try {
            const status = await (await fetch(api.base + '/status')).json();
            expect(status.teamsBridgeObservabilityEnabled).toBe(false);
            expect((await fetch(api.base + '/attempts')).status).toBe(404);
            expect((await fetch(api.base + '/attempts/00000000-0000-4000-8000-000000000001')).status).toBe(404);
            expect(api.rows()).toEqual([]);
        } finally { await api.close(); }
    });

    it('provides safe newest-first pages and bounded detail with no transport data', async () => {
        const api = await setup(true, 3);
        try {
            const status = await (await fetch(api.base + '/status')).json();
            expect(status.teamsBridgeObservabilityEnabled).toBe(true);
            const page = await (await fetch(api.base + '/attempts?offset=0&limit=2')).json();
            expect(page).toMatchObject({ total: 3, nextOffset: 2 });
            expect(page.attempts).toHaveLength(2);
            const stored = api.rows();
            expect(page.attempts.map((attempt: { id: string }) => attempt.id))
                .toEqual(stored.slice(0, 2).map((attempt: { id: string }) => attempt.id));
            expect(page.attempts[0]).toMatchObject({
                result: 'failed', stage: 'authenticating', failureCategory: 'authentication',
            });
            expect(page.attempts[0].startedAt).toEqual(expect.any(String));
            expect(page.attempts[0].phases).toBeUndefined();
            const next = await (await fetch(api.base + '/attempts?offset=2&limit=2')).json();
            expect(next).toMatchObject({ total: 3, nextOffset: null });
            expect(next.attempts).toHaveLength(1);
            const detail = await (await fetch(api.base + `/attempts/${page.attempts[0].id}`)).json();
            expect(detail.attempt).toMatchObject({
                id: page.attempts[0].id, result: 'failed',
                phases: [{ stage: 'started' }, { stage: 'authenticating' }],
            });
            expect(JSON.stringify({ page, detail })).not.toMatch(/home|serverUrl|teamName|channelId|token|messageId|error/);
        } finally { await api.close(); }
    });

    it('returns safe errors for invalid pagination and unknown or malformed attempt IDs', async () => {
        const api = await setup(true, 0);
        try {
            for (const query of ['offset=-1', 'offset=1.5', 'limit=0', 'limit=101', 'limit=oops']) {
                const response = await fetch(`${api.base}/attempts?${query}`);
                expect(response.status).toBe(400);
                expect(JSON.stringify(await response.json())).not.toMatch(/home|serverUrl|teamName/);
            }
            expect((await fetch(api.base + '/attempts/not-a-valid-id')).status).toBe(400);
            expect((await fetch(api.base + '/attempts/00000000-0000-4000-8000-000000000001')).status).toBe(404);
        } finally { await api.close(); }
    });

    it('strips unexpected stored fields and never returns provider data or raw parse errors', async () => {
        const api = await setup(true, 1);
        try {
            const records = api.rows();
            records[0].serverUrl = 'https://secret.example.test/path';
            records[0].token = 'secret-auth-token';
            records[0].phases[0].message = 'private inbound content';
            api.setRows(records);
            const page = await (await fetch(api.base + '/attempts')).json();
            const detail = await (await fetch(`${api.base}/attempts/${page.attempts[0].id}`)).json();
            expect(JSON.stringify({ page, detail })).not.toMatch(/secret|private inbound/);
        } finally { await api.close(); }

        const corrupt = await setup(true, 0);
        try {
            fs.writeFileSync(corrupt.legacyFile, '{');
            const response = await fetch(corrupt.base + '/attempts');
            expect(response.status).toBe(200);
            const body = await response.json();
            expect(body).toMatchObject({ total: 0, attempts: [] });
            expect(JSON.stringify(body)).not.toMatch(/JSON|Unexpected|position/);
            expect(fs.existsSync(corrupt.legacyFile)).toBe(true);
        } finally { await corrupt.close(); }
    });
});
