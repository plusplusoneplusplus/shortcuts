/** GitService.Run stage / unstage with several paths. */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRouter } from '../../src/server/shared/router';
import { registerApiRoutes } from '../../src/server/core/api-handler';
import type { Route } from '../../src/server/types';
import { createMockProcessStore } from './helpers/mock-process-store';
import type { MockProcessStore } from './helpers/mock-process-store';
import { gitRun, withGitRpc } from './helpers/git-rpc';
import { safeRm } from '../helpers/safe-rm';

// ============================================================================
// Tests
// ============================================================================

describe('GitService.Run stage/unstage with several paths', () => {
    let server: http.Server;
    let baseUrl: string;
    let store: MockProcessStore;
    let repo: string;
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf-8' });

    beforeAll(async () => {
        repo = fs.mkdtempSync(path.join(os.tmpdir(), 'git-batch-'));
        git('init', '-q');
        fs.mkdirSync(path.join(repo, 'src'));
        for (const file of ['a.ts', 'b.ts']) { fs.writeFileSync(path.join(repo, 'src', file), 'one\n'); }
        store = createMockProcessStore({ initialWorkspaces: [{ id: 'ws-1', name: 'project-a', rootPath: repo }] });

        const routes: Route[] = [];
        registerApiRoutes(routes, store);

        server = http.createServer(withGitRpc(createRouter({ routes, spaHtml: '<html></html>' }), { store }));
        await new Promise<void>((resolve) => {
            server.listen(0, '127.0.0.1', () => resolve());
        });
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await safeRm(repo);
    });

    it('stages multiple files and returns result', async () => {
        const res = await gitRun(baseUrl, 'ws-1', { stage: { paths: ['src/a.ts', 'src/b.ts'] } });

        expect(res.status).toBe(200);
        expect(res.run).toMatchObject({ success: true, fileCount: 2, errors: [] });
        expect(git('diff', '--cached', '--name-only')).toBe('src/a.ts\nsrc/b.ts\n');
    });

    it('unstages multiple files and returns result', async () => {
        const res = await gitRun(baseUrl, 'ws-1', { unstage: { paths: ['src/a.ts', 'src/b.ts'] } });

        expect(res.status).toBe(200);
        expect(res.run).toMatchObject({ success: true, fileCount: 2, errors: [] });
        expect(git('diff', '--cached', '--name-only')).toBe('');
    });

    it.each([['stage'], ['unstage']])('answers NotFound for an unknown repo (%s)', async (op) => {
        const res = await gitRun(baseUrl, 'ws-unknown', { [op]: { paths: ['src/a.ts'] } });

        expect(res.status).toBe(404);
    });

    it.each([['stage'], ['unstage']])('rejects paths that are not a list (%s)', async (op) => {
        const res = await gitRun(baseUrl, 'ws-1', { [op]: { paths: 'not-an-array' } });

        expect(res.status).toBe(400);
    });
});
