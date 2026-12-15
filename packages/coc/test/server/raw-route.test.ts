/**
 * `GET /api/raw`: dispatch on `root`, and the project files root (the repo,
 * notes and artifact roots have their own suites).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { createRouter } from '../../src/server/shared/router';
import { registerRawRoot } from '../../src/server/raw/raw-route';
import { registerProjectFilesRoutes } from '../../src/server/workspaces/project-files-handler';
import { createRepoGroup, projectFilesRoot } from '../../src/server/workspaces/repo-group-workspace';
import type { Route } from '../../src/server/types';

describe('GET /api/raw', () => {
    let dataDir: string;
    let server: http.Server;
    let baseUrl: string;
    let routes: Route[];

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-raw-route-'));
        routes = [];
        registerProjectFilesRoutes(routes, dataDir);
        const handler = createRouter({ routes, spaHtml: '' });
        server = http.createServer((req, res) => { void handler(req, res); });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });

    afterEach(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const raw = (query: Record<string, string>) => fetch(`${baseUrl}/api/raw?${new URLSearchParams(query)}`);

    it('mounts one route for every root kind and 400s an unknown root', async () => {
        registerRawRoot(routes, 'repo', (_req, res) => { res.writeHead(204); res.end(); });
        expect(routes.filter(r => r.pattern === '/api/raw')).toHaveLength(1);
        expect((await raw({ root: 'repo' })).status).toBe(204);
        const unknown = await raw({ root: 'nope', id: 'x', path: 'a' });
        expect(unknown.status).toBe(400);
        expect((await unknown.json()).error).toContain('Unknown root "nope"');
    });

    it('serves project files inline or as a download, and 404s unknown projects and files', async () => {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-raw-route-repo-'));
        try {
            await store.registerWorkspace({ id: 'member', name: 'Member', rootPath: repoDir });
            const group = await createRepoGroup(dataDir, store, { name: 'Raw project', members: ['member'] });
            const filesDir = projectFilesRoot(dataDir, group.id);
            fs.mkdirSync(path.join(filesDir, 'docs'), { recursive: true });
            fs.writeFileSync(path.join(filesDir, 'docs', 'brief.md'), '# Brief\n');

            const inline = await raw({ root: 'project-files', id: group.id, path: 'docs/brief.md' });
            expect(inline.status).toBe(200);
            expect(inline.headers.get('content-disposition')).toBeNull();
            expect(await inline.text()).toBe('# Brief\n');

            const download = await raw({ root: 'project-files', id: group.id, download: '1', path: 'docs/brief.md' });
            expect(download.headers.get('content-disposition')).toBe("attachment; filename*=UTF-8''brief.md");

            expect((await raw({ root: 'project-files', id: group.id, path: 'docs/missing.md' })).status).toBe(404);
            expect((await raw({ root: 'project-files', id: 'no-such-project', path: 'docs/brief.md' })).status).toBe(404);
            expect((await raw({ root: 'project-files', id: group.id, path: '../escape.md' })).status).toBe(400);
        } finally {
            store.close?.();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });
});
