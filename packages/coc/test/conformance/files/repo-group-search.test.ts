/** Searching file names across a project's repos (FileService on a project root). */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore, type WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { createRepoGroup } from '../../../src/server/workspaces/repo-group-workspace';
import { projectSearchRequest } from '../../helpers/project-search-rpc-request';
import { rustFrontUnavailable } from '../targets';
import { startFilesServer } from '../without-node';

describe.skipIf(rustFrontUnavailable())('project file search', () => {
    let dataDir: string;
    let store: SqliteProcessStore;
    let server: Awaited<ReturnType<typeof startFilesServer>>;
    let repoA: WorkspaceInfo;
    let repoB: WorkspaceInfo;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-group-search-test-'));
        store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        repoA = { id: 'repo-a', name: 'Repo A', rootPath: path.join(dataDir, 'checkouts', 'repo-a') };
        repoB = { id: 'repo-b', name: 'Repo B', rootPath: path.join(dataDir, 'checkouts', 'repo-b') };
        for (const ws of [repoA, repoB]) {
            fs.mkdirSync(ws.rootPath, { recursive: true });
            await store.registerWorkspace(ws);
        }
        server = await startFilesServer(dataDir);
    });

    afterEach(async () => {
        store.close();
        await server.close();
    });

    const createGroup = async (name = 'Platform', members = [repoA.id, repoB.id]) =>
        ({ workspace: await createRepoGroup(dataDir, store, { name, members }) });

    function write(workspace: WorkspaceInfo, relativePath: string): void {
        const target = path.join(workspace.rootPath, relativePath);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, '');
    }

    it('returns one ranked list with member identity and public match fields', async () => {
        write(repoA, 'src/prompt.ts');
        write(repoB, 'lib/prompt-helper.ts');
        const { workspace } = await createGroup();

        const res = await projectSearchRequest(`${server.url}/api/repo-groups/${workspace.id}/search?q=prompt`);
        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.status).toBe('complete');
        expect(body.results.map((result: any) => result.workspaceId)).toEqual([repoA.id, repoB.id]);
        expect(body.results).toEqual([
            expect.objectContaining({
                workspaceId: repoA.id,
                repoName: repoA.name,
                path: 'src/prompt.ts',
                score: expect.any(Number),
                indices: [4, 5, 6, 7, 8, 9],
            }),
            expect.objectContaining({
                workspaceId: repoB.id,
                repoName: repoB.name,
                path: 'lib/prompt-helper.ts',
                score: expect.any(Number),
                indices: [4, 5, 6, 7, 8, 9],
            }),
        ]);
        expect(Object.keys(body.results[0]).sort()).toEqual([
            'indices', 'path', 'repoName', 'score', 'workspaceId',
        ]);
    });

    it('honours showIgnored without searching a recursive file list', async () => {
        write(repoA, '.git/HEAD');
        write(repoA, '.gitignore');
        fs.writeFileSync(path.join(repoA.rootPath, '.gitignore'), 'ignored.ts\n');
        write(repoA, 'ignored.ts');
        const { workspace } = await createGroup('Solo', [repoA.id]);

        const hidden = JSON.parse((
            await projectSearchRequest(`${server.url}/api/repo-groups/${workspace.id}/search?q=ignored`)
        ).body);
        expect(hidden.results).toEqual([]);
        const shown = JSON.parse((
            await projectSearchRequest(`${server.url}/api/repo-groups/${workspace.id}/search?q=ignored&showIgnored=true`)
        ).body);
        expect(shown.results.map((result: any) => result.path)).toContain('ignored.ts');
    });

    it('reports stale members as partial while keeping healthy results', async () => {
        write(repoA, 'healthy.ts');
        const { workspace } = await createGroup();
        fs.rmSync(repoB.rootPath, { recursive: true, force: true });

        const body = JSON.parse((
            await projectSearchRequest(`${server.url}/api/repo-groups/${workspace.id}/search?q=healthy`)
        ).body);
        expect(body).toEqual(expect.objectContaining({
            status: 'partial',
            memberCount: 2,
            searchableMemberCount: 1,
            searchedMemberCount: 1,
            unavailableMemberCount: 1,
            failedMemberCount: 0,
        }));
        expect(body.results.map((result: any) => result.workspaceId)).toEqual([repoA.id]);
    });

    it('tells an empty group from a search without matches', async () => {
        const { workspace } = await createGroup('Empty', []);
        const empty = JSON.parse((
            await projectSearchRequest(`${server.url}/api/repo-groups/${workspace.id}/search?q=x`)
        ).body);
        expect(empty).toEqual({
            status: 'no-searchable-members',
            results: [],
            memberCount: 0,
            searchableMemberCount: 0,
            searchedMemberCount: 0,
            unavailableMemberCount: 0,
            failedMemberCount: 0,
        });
    });

    it('merges the matches of every repo best first, up to the limit', async () => {
        write(repoA, 'a/long/way/down/apps.ts');
        write(repoB, 'app.ts');
        const { workspace } = await createGroup();
        const search = async (limit: number) => JSON.parse(
            (await projectSearchRequest(`${server.url}/api/repo-groups/${workspace.id}/search?q=app.ts&limit=${limit}`)).body,
        ).results.map((result: any) => result.path);
        expect(await search(50)).toEqual(['app.ts', 'a/long/way/down/apps.ts']);
        expect(await search(1)).toEqual(['app.ts']);
    });
});
