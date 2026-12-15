/**
 * Tests for the repo-group REST API endpoints:
 * - POST /api/repo-groups — create a group from registered repo workspaces
 * - GET /api/repo-groups/:id — membership file + registry-resolved members
 * - PATCH /api/repo-groups/:id — rename and/or replace membership
 * - DELETE /api/repo-groups/:id — deregister without wiping data on disk
 * - per-member descriptions and read-only flags carried on POST/GET/PATCH
 *
 * Uses direct handler registration without full server startup.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { registerRepoGroupRoutes } from '../../src/server/workspaces/repo-group-handler';
import { createRequestHandler } from '../../src/server/router';
import { RepoTreeService } from '../../src/server/repos/tree-service';
import type { Route } from '../../src/server/types';
import { SqliteProcessStore, type WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerProjectService } from '../../src/server/rpc/project-service';
import { isRepoGroupWireRequest, repoGroupRequest } from '../helpers/repo-group-rpc-request';
import { isProjectSearchWireRequest, projectSearchRequest } from '../helpers/project-search-rpc-request';
import { registerFileService } from '../../src/server/rpc/file-service';
import { createProjectSearchOps } from '../../src/server/workspaces/project-search-ops';
import { createProjectFileOps } from '../../src/server/workspaces/project-file-ops';
import { projectRpcListener } from './helpers/project-rpc-server';

// ============================================================================
// Test Helpers
// ============================================================================

function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; body: string }> {
    // Group CRUD, thread marks and access are ProjectService now; the old URLs are answered over it.
    if (isRepoGroupWireRequest(url, options.method)) {return repoGroupRequest(url, options);}
    // Project search is FileService on a project root now.
    if (isProjectSearchWireRequest(url, options.method)) {return projectSearchRequest(url);}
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
                        body: Buffer.concat(chunks).toString('utf-8'),
                    });
                });
            }
        );
        req.on('error', reject);
        if (options.body) req.write(options.body);
        req.end();
    });
}

function sendJSONBody(method: string) {
    return (url: string, data?: unknown) => request(url, {
        method,
        body: data !== undefined ? JSON.stringify(data) : undefined,
        headers: data !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    });
}

const postJSON = sendJSONBody('POST');
const patchJSON = sendJSONBody('PATCH');

// ============================================================================
// Tests
// ============================================================================

describe('Project Handler', () => {
    let dataDir: string;
    let store: SqliteProcessStore;
    let server: http.Server;
    let baseUrl: string;
    let repoA: WorkspaceInfo;
    let repoB: WorkspaceInfo;
    let repoTreeService: RepoTreeService;
    let broadcastEvents: Array<{ type: string; workspaceId: string; action: string }>;
    let registeredGroups: WorkspaceInfo[];
    let exclusiveWriterEnabled: boolean;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-group-handler-test-'));
        store = new SqliteProcessStore({ dbPath: ':memory:' });

        repoA = { id: 'repo-a', name: 'Repo A', rootPath: path.join(dataDir, 'checkouts', 'repo-a') };
        repoB = { id: 'repo-b', name: 'Repo B', rootPath: path.join(dataDir, 'checkouts', 'repo-b') };
        for (const ws of [repoA, repoB]) {
            fs.mkdirSync(ws.rootPath, { recursive: true });
            await store.registerWorkspace(ws);
        }
        repoTreeService = new RepoTreeService(dataDir, { fileListCacheTtlMs: 60_000 }, store);

        broadcastEvents = [];
        registeredGroups = [];
        exclusiveWriterEnabled = false;
        const routes: Route[] = [];
        registerRepoGroupRoutes(routes, store, dataDir, {
            getWsServer: () => ({
                broadcastProcessEvent: (event) => { broadcastEvents.push(event); },
            }),
            onGroupRegistered: async (ws) => { registeredGroups.push(ws); },
            getExclusiveWriterEnabled: () => exclusiveWriterEnabled,
        });
        const handler = createRequestHandler({ routes, spaHtml: () => '<html></html>' });
        const handleRpc = createRpcHandler(router => {
            registerFileService(router, {
                getLocalBaseUrl: () => baseUrl,
                notes: {} as never,
                repos: { tree: repoTreeService, isDeleteEnabled: () => true },
                projectFiles: createProjectFileOps({ dataDir }),
                projectSearch: createProjectSearchOps({ dataDir, store, tree: repoTreeService }),
            });
            registerProjectService(router, {
                dataDir,
                store,
                exclusiveWriter: () => exclusiveWriterEnabled,
                onProjectCreated: async (ws) => { registeredGroups.push(ws); },
                onProjectChanged: (workspaceId, action) => {
                    broadcastEvents.push({ type: 'workspace-topology-changed', workspaceId, action });
                },
            });
        });
        server = http.createServer((req, res) => { if (!handleRpc(req, res)) {handler(req, res);} });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
    });

    afterEach(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        fs.rmSync(dataDir, { recursive: true, force: true });
        vi.restoreAllMocks();
    });

    async function createGroup(name = 'Platform', members = [repoA.id, repoB.id]) {
        const res = await postJSON(`${baseUrl}/api/repo-groups`, { name, members });
        expect(res.status).toBe(201);
        return JSON.parse(res.body) as { workspace: WorkspaceInfo; members: any[] };
    }

    it('serves owning-server diagnostics before the generic group route and honors the live flag', async () => {
        const group = await createGroup('Writer', [repoA.id]);
        let response = await request(`${baseUrl}/api/repo-groups/access`);
        expect(response.status).toBe(200);
        expect(JSON.parse(response.body)).toEqual({ enabled: false, members: [] });
        exclusiveWriterEnabled = true;
        response = await request(`${baseUrl}/api/repo-groups/access?groupId=${group.workspace.id}`);
        expect(response.status).toBe(200);
        expect(JSON.parse(response.body).members.find((member: any) => member.workspaceId === repoA.id))
            .toMatchObject({ shared: false, writers: [{ writerGroupId: group.workspace.id, writerGroupName: 'Writer' }] });
        const events = broadcastEvents.length;
        response = await request(`${baseUrl}/api/repo-groups/access`);
        expect(JSON.parse(response.body).members.find((member: any) => member.workspaceId === repoA.id).shared).toBe(true);
        expect(broadcastEvents).toHaveLength(events);
        expect((await request(`${baseUrl}/api/repo-groups/access?groupId=group-missing`)).status).toBe(404);
    });

    it('enforces live exclusive-writer policy on POST/PATCH without mutating rejected drafts', async () => {
        exclusiveWriterEnabled = true;
        const first = await createGroup('First', [repoA.id]);
        const second = await createGroup('Second', [repoA.id]);
        expect(second.members[0].readOnly).toBe(true);
        const eventsBefore = broadcastEvents.length;
        const rejected = await patchJSON(`${baseUrl}/api/repo-groups/${second.workspace.id}`, {
            name: 'Rejected name', descriptions: { [repoA.id]: 'Rejected note' }, readOnly: { [repoA.id]: false },
        });
        expect(rejected.status).toBe(409);
        expect(JSON.parse(rejected.body)).toMatchObject({
            code: 'REPO_GROUP_WRITER_CONFLICT',
            details: { conflicts: [expect.objectContaining({
                workspaceId: repoA.id, writerGroupId: first.workspace.id,
                writerGroupLink: `#repos/${first.workspace.id}`,
            })] },
        });
        expect(broadcastEvents).toHaveLength(eventsBefore);
        const saved = JSON.parse((await request(`${baseUrl}/api/repo-groups/${second.workspace.id}`)).body);
        expect(saved.name).toBe('Second');
        expect(saved.members[0]).toMatchObject({ readOnly: true });
        expect(saved.members[0].description).toBeUndefined();
        expect((await postJSON(`${baseUrl}/api/repo-groups`, {
            name: 'Third', members: [repoA.id], readOnly: { [repoA.id]: false },
        })).status).toBe(409);
        expect((await patchJSON(`${baseUrl}/api/repo-groups/${first.workspace.id}`, {
            readOnly: { [repoA.id]: true },
        })).status).toBe(200);
        expect((await patchJSON(`${baseUrl}/api/repo-groups/${second.workspace.id}`, {
            readOnly: { [repoA.id]: false },
        })).status).toBe(200);
        exclusiveWriterEnabled = false;
        const third = await createGroup('Third', [repoA.id]);
        expect(third.members[0].readOnly).toBe(false);
    });

    it('closes overlapping defaults and returns atomic mixed-policy API errors on POST/PATCH', async () => {
        exclusiveWriterEnabled = true;
        const parent = { id: 'parent', name: 'Parent', rootPath: path.dirname(repoA.rootPath) };
        await store.registerWorkspace(parent);
        await createGroup('Owner', [repoA.id]);
        const group = await createGroup('Protected', [parent.id, repoB.id]);
        expect(group.members.map(member => member.readOnly)).toEqual([true, true]);
        const events = broadcastEvents.length;
        const before = (await request(`${baseUrl}/api/repo-groups/${group.workspace.id}`)).body;
        const rejected = await patchJSON(`${baseUrl}/api/repo-groups/${group.workspace.id}`, {
            name: 'Rejected', descriptions: { [repoB.id]: 'Draft' }, readOnly: { [repoB.id]: false },
        });
        expect(rejected.status).toBe(409);
        expect(JSON.parse(rejected.body)).toMatchObject({ code: 'REPO_GROUP_ACCESS_POLICY_CONFLICT' });
        const rejectedCreate = await postJSON(`${baseUrl}/api/repo-groups`, {
            name: 'Mixed', members: [parent.id, repoB.id], readOnly: { [parent.id]: true, [repoB.id]: false },
        });
        expect(rejectedCreate.status).toBe(409);
        expect(JSON.parse(rejectedCreate.body).code).toBe('REPO_GROUP_ACCESS_POLICY_CONFLICT');
        expect(broadcastEvents).toHaveLength(events);
        expect((await request(`${baseUrl}/api/repo-groups/${group.workspace.id}`)).body).toBe(before);
        expect((await store.getWorkspaces()).find(ws => ws.id === group.workspace.id)?.name).toBe('Protected');
    });

    // ------------------------------------------------------------------
    // POST /api/repo-groups
    // ------------------------------------------------------------------

    describe('POST /api/projects', () => {
        it('creates a group, registers the workspace, and resolves members', async () => {
            const { workspace, members } = await createGroup();

            expect(workspace.id).toBe('group-platform');
            expect(workspace.virtual).toBe(true);
            expect(members.map(m => m.workspaceId)).toEqual([repoA.id, repoB.id]);
            expect(members.every(m => m.stale === false)).toBe(true);

            const registered = await store.getWorkspaces();
            expect(registered.some(w => w.id === 'group-platform')).toBe(true);

            const file = JSON.parse(fs.readFileSync(
                path.join(dataDir, 'repos', 'group-platform', 'group.json'), 'utf-8'));
            expect(file).toEqual({ name: 'Platform', members: [repoA.id, repoB.id] });
        });

        it('invokes onGroupRegistered and broadcasts an added topology event', async () => {
            const { workspace } = await createGroup();
            expect(registeredGroups.map(w => w.id)).toEqual([workspace.id]);
            expect(broadcastEvents).toEqual([
                expect.objectContaining({
                    type: 'workspace-topology-changed',
                    action: 'added',
                    workspaceId: workspace.id,
                }),
            ]);
        });

        it('rejects an unregistered member with 400 and registers nothing', async () => {
            const res = await postJSON(`${baseUrl}/api/repo-groups`, {
                name: 'Bad', members: ['/tmp/arbitrary-path'],
            });
            expect(res.status).toBe(400);
            expect(JSON.parse(res.body).error).toContain('not a registered workspace');
            expect((await store.getWorkspaces()).every(w => !w.id.startsWith('group-'))).toBe(true);
            expect(broadcastEvents).toEqual([]);
        });

        it('rejects a virtual-workspace member with 400', async () => {
            await store.registerWorkspace({ id: 'my_work', name: 'My Work', rootPath: dataDir, virtual: true });
            const res = await postJSON(`${baseUrl}/api/repo-groups`, { name: 'Bad', members: ['my_work'] });
            expect(res.status).toBe(400);
            expect(JSON.parse(res.body).error).toContain('not a repo workspace');
        });

        it('rejects missing name/members with 400', async () => {
            expect((await postJSON(`${baseUrl}/api/repo-groups`, { members: [] })).status).toBe(400);
            expect((await postJSON(`${baseUrl}/api/repo-groups`, { name: 'X' })).status).toBe(400);
            expect((await postJSON(`${baseUrl}/api/repo-groups`, { name: '   ', members: [] })).status).toBe(400);
        });

        it('rejects non-string member entries with 400', async () => {
            const res = await postJSON(`${baseUrl}/api/repo-groups`, { name: 'X', members: [42] });
            expect(res.status).toBe(400);
            expect(JSON.parse(res.body).error).toContain('array of workspace IDs');
        });

        it('rejects an invalid JSON body with 400', async () => {
            const res = await request(`${baseUrl}/api/repo-groups`, {
                method: 'POST', body: '{nope', headers: { 'Content-Type': 'application/json' },
            });
            expect(res.status).toBe(400);
        });
    });

    // ------------------------------------------------------------------
    // GET /api/repo-groups/:id
    // ------------------------------------------------------------------

    describe('GET /api/projects/:id', () => {
        it('returns the group with resolved members', async () => {
            const { workspace } = await createGroup();
            const res = await request(`${baseUrl}/api/repo-groups/${workspace.id}`);
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.id).toBe(workspace.id);
            expect(body.name).toBe('Platform');
            expect(body.members).toEqual([
                { workspaceId: repoA.id, stale: false, name: 'Repo A', rootPath: repoA.rootPath, readOnly: false },
                { workspaceId: repoB.id, stale: false, name: 'Repo B', rootPath: repoB.rootPath, readOnly: false },
            ]);
        });

        describe('GET /api/projects/:id/search', () => {
            function write(workspace: WorkspaceInfo, relativePath: string): void {
                const target = path.join(workspace.rootPath, relativePath);
                fs.mkdirSync(path.dirname(target), { recursive: true });
                fs.writeFileSync(target, '');
            }

            it('returns one ranked list with member identity and public match fields', async () => {
                write(repoA, 'src/prompt.ts');
                write(repoB, 'lib/prompt-helper.ts');
                const { workspace } = await createGroup();

                const res = await request(`${baseUrl}/api/repo-groups/${workspace.id}/search?q=prompt`);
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

            it('merges with every native ranking key and membership order', async () => {
                const { workspace } = await createGroup();
                vi.spyOn(repoTreeService, 'searchFilesRanked').mockImplementation(async (repoId) => {
                    const ranked = (
                        pathValue: string,
                        score: number,
                        tier: number,
                        targetLen: number,
                        pathLen: number,
                        snapshotIndex: number,
                    ) => ({
                        path: pathValue,
                        score,
                        indices: [0],
                        ranking: { tier, targetLen, pathLen, snapshotIndex },
                    });
                    return repoId === repoA.id
                        ? [
                            ranked('a-score', 9, 2, 5, 10, 0),
                            ranked('a-target', 8, 2, 4, 20, 1),
                            ranked('a-path', 8, 2, 5, 10, 2),
                            ranked('a-member', 8, 2, 5, 20, 3),
                            ranked('a-snapshot-0', 7, 2, 5, 20, 0),
                            ranked('a-snapshot-1', 7, 2, 5, 20, 1),
                        ]
                        : [
                            ranked('b-tier', 100, 1, 1, 1, 0),
                            ranked('b-member', 8, 2, 5, 20, 0),
                        ];
                });

                const body = JSON.parse((
                    await request(`${baseUrl}/api/repo-groups/${workspace.id}/search?q=x`)
                ).body);
                expect(body.results.map((result: any) => result.path)).toEqual([
                    'a-score',
                    'a-target',
                    'a-path',
                    'a-member',
                    'b-member',
                    'a-snapshot-0',
                    'a-snapshot-1',
                    'b-tier',
                ]);
            });

            it('validates query controls and clamps numeric limits', async () => {
                const { workspace } = await createGroup();
                for (const suffix of ['', '?q=', '?q=a&q=b', '?q=a&limit=nope', '?q=a&limit=1.5', '?q=a&showIgnored=yes']) {
                    expect((await request(`${baseUrl}/api/repo-groups/${workspace.id}/search${suffix}`)).status).toBe(400);
                }
                const search = vi.spyOn(repoTreeService, 'searchFilesRanked');
                expect((await request(`${baseUrl}/api/repo-groups/${workspace.id}/search?q=a&limit=999`)).status).toBe(200);
                expect(search).toHaveBeenCalledTimes(2);
                expect(search.mock.calls.every(call => call[2]?.limit === 200)).toBe(true);
                search.mockClear();
                expect((await request(`${baseUrl}/api/repo-groups/${workspace.id}/search?q=a&limit=-1`)).status).toBe(200);
                expect(search.mock.calls.every(call => call[2]?.limit === 1)).toBe(true);
            });

            it.each([
                ['q=a&q=b&limit=bad&showIgnored=bad', 'Missing required query parameter: q'],
                ['q=a&limit=5&limit=5&showIgnored=bad', 'Invalid query parameter: limit'],
                ['q=a&limit=&showIgnored=bad', 'Invalid query parameter: limit'],
                ['q=a&showIgnored=false&showIgnored=false', 'Invalid query parameter: showIgnored'],
                ['q=a&showIgnored=', 'Invalid query parameter: showIgnored'],
            ])('preserves file-search errors for %s', async (query, message) => {
                const { workspace } = await createGroup();
                const search = vi.spyOn(repoTreeService, 'searchFilesRanked');
                const res = await request(`${baseUrl}/api/repo-groups/${workspace.id}/search?${query}`);
                expect(res.status).toBe(400);
                expect(JSON.parse(res.body).error).toBe(message);
                expect(search).not.toHaveBeenCalled();
            });

            it('honours showIgnored without searching a recursive file list', async () => {
                write(repoA, '.git/HEAD');
                write(repoA, '.gitignore');
                fs.writeFileSync(path.join(repoA.rootPath, '.gitignore'), 'ignored.ts\n');
                write(repoA, 'ignored.ts');
                const { workspace } = await createGroup('Solo', [repoA.id]);

                const hidden = JSON.parse((
                    await request(`${baseUrl}/api/repo-groups/${workspace.id}/search?q=ignored`)
                ).body);
                expect(hidden.results).toEqual([]);
                const shown = JSON.parse((
                    await request(`${baseUrl}/api/repo-groups/${workspace.id}/search?q=ignored&showIgnored=true`)
                ).body);
                expect(shown.results.map((result: any) => result.path)).toContain('ignored.ts');
            });

            it('reports stale members as partial while keeping healthy results', async () => {
                write(repoA, 'healthy.ts');
                const { workspace } = await createGroup();
                fs.rmSync(repoB.rootPath, { recursive: true, force: true });

                const body = JSON.parse((
                    await request(`${baseUrl}/api/repo-groups/${workspace.id}/search?q=healthy`)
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

            it('distinguishes an empty group from a failed search', async () => {
                const { workspace } = await createGroup('Empty', []);
                const empty = JSON.parse((
                    await request(`${baseUrl}/api/repo-groups/${workspace.id}/search?q=x`)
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

                const { workspace: populated } = await createGroup('Broken', [repoA.id]);
                vi.spyOn(repoTreeService, 'searchFilesRanked').mockRejectedValue(new Error('index failed'));
                const failed = JSON.parse((
                    await request(`${baseUrl}/api/repo-groups/${populated.id}/search?q=x`)
                ).body);
                expect(failed.status).toBe('failed');
                expect(failed.failedMemberCount).toBe(1);
            });

            it('keeps healthy matches when one member search fails', async () => {
                const { workspace } = await createGroup();
                vi.spyOn(repoTreeService, 'searchFilesRanked').mockImplementation(async (repoId) => {
                    if (repoId === repoB.id) throw new Error('member disappeared');
                    return [{
                        path: 'healthy.ts',
                        score: 10,
                        indices: [0],
                        ranking: { tier: 2, targetLen: 10, pathLen: 10, snapshotIndex: 0 },
                    }];
                });
                const body = JSON.parse((
                    await request(`${baseUrl}/api/repo-groups/${workspace.id}/search?q=h`)
                ).body);
                expect(body.status).toBe('partial');
                expect(body.failedMemberCount).toBe(1);
                expect(body.results).toEqual([
                    expect.objectContaining({ workspaceId: repoA.id, path: 'healthy.ts' }),
                ]);
            });

            it('bounds member-search concurrency', async () => {
                const members = [repoA, repoB];
                for (let index = 2; index < 8; index++) {
                    const workspace = {
                        id: `repo-${index}`,
                        name: `Repo ${index}`,
                        rootPath: path.join(dataDir, 'checkouts', `repo-${index}`),
                    };
                    fs.mkdirSync(workspace.rootPath, { recursive: true });
                    await store.registerWorkspace(workspace);
                    members.push(workspace);
                }
                const { workspace } = await createGroup('Large', members.map(member => member.id));
                let active = 0;
                let peak = 0;
                vi.spyOn(repoTreeService, 'searchFilesRanked').mockImplementation(async () => {
                    active++;
                    peak = Math.max(peak, active);
                    await new Promise(resolve => setTimeout(resolve, 5));
                    active--;
                    return [];
                });

                expect((await request(`${baseUrl}/api/repo-groups/${workspace.id}/search?q=x`)).status).toBe(200);
                expect(peak).toBe(4);
            });

            it('returns 404 for a missing or non-group id', async () => {
                expect((await request(`${baseUrl}/api/repo-groups/group-nope/search?q=x`)).status).toBe(404);
                expect((await request(`${baseUrl}/api/repo-groups/${repoA.id}/search?q=x`)).status).toBe(404);
            });
        });

        it('marks removed-workspace and missing-path members stale', async () => {
            const { workspace } = await createGroup();
            await store.removeWorkspace(repoA.id);
            fs.rmSync(repoB.rootPath, { recursive: true, force: true });

            const res = await request(`${baseUrl}/api/repo-groups/${workspace.id}`);
            const body = JSON.parse(res.body);
            expect(body.members).toEqual([
                { workspaceId: repoA.id, stale: true, staleReason: 'workspace-removed', readOnly: false },
                { workspaceId: repoB.id, stale: true, staleReason: 'path-missing', name: 'Repo B', rootPath: repoB.rootPath, readOnly: false },
            ]);
        });

        it('returns 404 for an unknown or non-group id', async () => {
            expect((await request(`${baseUrl}/api/repo-groups/group-nope`)).status).toBe(404);
            expect((await request(`${baseUrl}/api/repo-groups/repo-a`)).status).toBe(404);
        });
    });

    // ------------------------------------------------------------------
    // PATCH /api/repo-groups/:id
    // ------------------------------------------------------------------

    describe('PATCH /api/projects/:id', () => {
        it('renames the group and keeps the registered workspace name in sync', async () => {
            const { workspace } = await createGroup();
            const res = await patchJSON(`${baseUrl}/api/repo-groups/${workspace.id}`, { name: 'Platform Core' });
            expect(res.status).toBe(200);
            expect(JSON.parse(res.body).name).toBe('Platform Core');

            const registered = (await store.getWorkspaces()).find(w => w.id === workspace.id);
            expect(registered?.name).toBe('Platform Core');
            expect(broadcastEvents.at(-1)).toEqual(expect.objectContaining({
                action: 'updated', workspaceId: workspace.id,
            }));
        });

        it('replaces membership and persists it', async () => {
            const { workspace } = await createGroup();
            const res = await patchJSON(`${baseUrl}/api/repo-groups/${workspace.id}`, { members: [repoB.id] });
            expect(res.status).toBe(200);
            expect(JSON.parse(res.body).members.map((m: any) => m.workspaceId)).toEqual([repoB.id]);

            const file = JSON.parse(fs.readFileSync(
                path.join(dataDir, 'repos', workspace.id, 'group.json'), 'utf-8'));
            expect(file.members).toEqual([repoB.id]);
        });

        it('rejects an unregistered member with 400 and leaves the file untouched', async () => {
            const { workspace } = await createGroup();
            const res = await patchJSON(`${baseUrl}/api/repo-groups/${workspace.id}`, { members: ['nope'] });
            expect(res.status).toBe(400);

            const file = JSON.parse(fs.readFileSync(
                path.join(dataDir, 'repos', workspace.id, 'group.json'), 'utf-8'));
            expect(file.members).toEqual([repoA.id, repoB.id]);
        });

        it('rejects malformed name/members with 400', async () => {
            const { workspace } = await createGroup();
            expect((await patchJSON(`${baseUrl}/api/repo-groups/${workspace.id}`, { name: 42 })).status).toBe(400);
            expect((await patchJSON(`${baseUrl}/api/repo-groups/${workspace.id}`, { members: 'repo-a' })).status).toBe(400);
        });

        it('returns 404 for an unknown group', async () => {
            expect((await patchJSON(`${baseUrl}/api/repo-groups/group-nope`, { name: 'X' })).status).toBe(404);
        });

        it('sets, returns and clears the icon, color and archive state', async () => {
            const { workspace } = await createGroup();
            const url = `${baseUrl}/api/repo-groups/${workspace.id}`;
            const filePath = path.join(dataDir, 'repos', workspace.id, 'group.json');

            const set = await patchJSON(url, { icon: 'rocket', color: 'blue', archived: true });
            expect(set.status).toBe(200);
            const body = JSON.parse(set.body);
            expect(body).toMatchObject({ projectIcon: 'rocket', projectColor: 'blue' });
            expect(Number.isFinite(Date.parse(body.archivedAt))).toBe(true);
            const file = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
            expect(file).toMatchObject({ icon: 'rocket', color: 'blue', members: [repoA.id, repoB.id] });

            // Archiving again keeps the first time; unrelated patches keep the appearance.
            await patchJSON(url, { archived: true, name: 'Renamed' });
            const again = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
            expect(again.archivedAt).toBe(file.archivedAt);
            expect(again.icon).toBe('rocket');

            const get = JSON.parse((await request(url)).body);
            expect(get).toMatchObject({ projectIcon: 'rocket', projectColor: 'blue', archivedAt: file.archivedAt });

            const cleared = await patchJSON(url, { icon: null, color: null, archived: false });
            expect(cleared.status).toBe(200);
            const after = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
            expect(after.icon).toBeUndefined();
            expect(after.color).toBeUndefined();
            expect(after.archivedAt).toBeUndefined();
        });

        it('rejects a malformed icon, color or archived value with 400', async () => {
            const { workspace } = await createGroup();
            const url = `${baseUrl}/api/repo-groups/${workspace.id}`;
            expect((await patchJSON(url, { icon: 'Not A Key!' })).status).toBe(400);
            expect((await patchJSON(url, { color: 7 })).status).toBe(400);
            expect((await patchJSON(url, { archived: 'yes' })).status).toBe(400);
        });

        it('sets and returns project instructions, models and the usage-limit override', async () => {
            const { workspace } = await createGroup();
            const url = `${baseUrl}/api/repo-groups/${workspace.id}`;
            const models = { orchestrator: { provider: 'claude', effortTier: 'high' } };
            const set = await patchJSON(url, { instructions: 'Open PRs.', models, usageLimitAutoRetry: false });
            expect(set.status).toBe(200);
            expect(JSON.parse(set.body)).toMatchObject({ instructions: 'Open PRs.', models, usageLimitAutoRetry: false });
            expect(JSON.parse((await request(url)).body)).toMatchObject({ instructions: 'Open PRs.', models, usageLimitAutoRetry: false });

            expect((await patchJSON(url, { instructions: 5 })).status).toBe(400);
            expect((await patchJSON(url, { models: [] })).status).toBe(400);
            expect((await patchJSON(url, { usageLimitAutoRetry: 'no' })).status).toBe(400);
            expect((await patchJSON(url, { instructions: 'x'.repeat(16_001) })).status).toBe(400);

            const cleared = JSON.parse((await patchJSON(url, { instructions: null, models: { orchestrator: null }, usageLimitAutoRetry: null })).body);
            expect(cleared).not.toHaveProperty('instructions');
            expect(cleared).not.toHaveProperty('models');
            expect(cleared).not.toHaveProperty('usageLimitAutoRetry');
        });
    });

    // ------------------------------------------------------------------
    // DELETE /api/repo-groups/:id
    // ------------------------------------------------------------------

    // ------------------------------------------------------------------
    // Per-member descriptions (POST / GET / PATCH)
    // ------------------------------------------------------------------

    describe('member descriptions', () => {
        function readFile(groupId: string) {
            return JSON.parse(fs.readFileSync(
                path.join(dataDir, 'repos', groupId, 'group.json'), 'utf-8'));
        }

        it('persists descriptions supplied at create time and returns them per member', async () => {
            const res = await postJSON(`${baseUrl}/api/repo-groups`, {
                name: 'Platform',
                members: [repoA.id, repoB.id],
                descriptions: { [repoA.id]: 'the API server' },
            });
            expect(res.status).toBe(201);
            expect(JSON.parse(res.body).members).toEqual([
                { workspaceId: repoA.id, stale: false, name: 'Repo A', rootPath: repoA.rootPath, description: 'the API server', readOnly: false },
                { workspaceId: repoB.id, stale: false, name: 'Repo B', rootPath: repoB.rootPath, readOnly: false },
            ]);
            expect(readFile('group-platform').descriptions).toEqual({ [repoA.id]: 'the API server' });

            const get = await request(`${baseUrl}/api/repo-groups/group-platform`);
            expect(JSON.parse(get.body).members[0].description).toBe('the API server');
        });

        it('omits description from members that have none', async () => {
            const { workspace } = await createGroup();
            const body = JSON.parse((await request(`${baseUrl}/api/repo-groups/${workspace.id}`)).body);
            expect(body.members.every((m: any) => m.description === undefined)).toBe(true);
        });

        it('PATCH replaces only the supplied keys and leaves the rest intact', async () => {
            const { workspace } = await createGroup();
            await patchJSON(`${baseUrl}/api/repo-groups/${workspace.id}`, {
                descriptions: { [repoA.id]: 'API', [repoB.id]: 'UI' },
            });

            const res = await patchJSON(`${baseUrl}/api/repo-groups/${workspace.id}`, {
                descriptions: { [repoA.id]: 'API server' },
            });
            expect(res.status).toBe(200);
            expect(readFile(workspace.id).descriptions).toEqual({
                [repoA.id]: 'API server',
                [repoB.id]: 'UI',
            });
            const members = JSON.parse(res.body).members;
            expect(members.map((m: any) => m.description)).toEqual(['API server', 'UI']);
        });

        it('PATCH with an empty string clears one description without touching others', async () => {
            const { workspace } = await createGroup();
            await patchJSON(`${baseUrl}/api/repo-groups/${workspace.id}`, {
                descriptions: { [repoA.id]: 'API', [repoB.id]: 'UI' },
            });
            const res = await patchJSON(`${baseUrl}/api/repo-groups/${workspace.id}`, {
                descriptions: { [repoA.id]: '' },
            });
            expect(res.status).toBe(200);
            expect(readFile(workspace.id).descriptions).toEqual({ [repoB.id]: 'UI' });
        });

        it('drops the description of a member removed by the same PATCH', async () => {
            const { workspace } = await createGroup();
            await patchJSON(`${baseUrl}/api/repo-groups/${workspace.id}`, {
                descriptions: { [repoA.id]: 'API', [repoB.id]: 'UI' },
            });
            await patchJSON(`${baseUrl}/api/repo-groups/${workspace.id}`, { members: [repoB.id] });
            expect(readFile(workspace.id).descriptions).toEqual({ [repoB.id]: 'UI' });
        });

        it('rejects a non-object descriptions payload with 400', async () => {
            const { workspace } = await createGroup();
            for (const bad of [[], 'nope', 42]) {
                const res = await patchJSON(`${baseUrl}/api/repo-groups/${workspace.id}`, { descriptions: bad });
                expect(res.status).toBe(400);
                expect(JSON.parse(res.body).error).toContain('object of workspace ID to string');
            }
        });

        it('rejects a non-string description value with 400', async () => {
            const { workspace } = await createGroup();
            const res = await patchJSON(`${baseUrl}/api/repo-groups/${workspace.id}`, {
                descriptions: { [repoA.id]: 42 },
            });
            expect(res.status).toBe(400);
            expect(JSON.parse(res.body).error).toContain('object of workspace ID to string');
        });

        it('rejects a description longer than 280 characters with 400 and leaves the file untouched', async () => {
            const { workspace } = await createGroup();
            const res = await patchJSON(`${baseUrl}/api/repo-groups/${workspace.id}`, {
                descriptions: { [repoA.id]: 'x'.repeat(281) },
            });
            expect(res.status).toBe(400);
            expect(JSON.parse(res.body).error).toContain('280');
            expect(readFile(workspace.id).descriptions).toBeUndefined();

            const ok = await patchJSON(`${baseUrl}/api/repo-groups/${workspace.id}`, {
                descriptions: { [repoA.id]: 'x'.repeat(280) },
            });
            expect(ok.status).toBe(200);
        });

        it('rejects a description keyed by a non-member workspace with 400', async () => {
            const { workspace } = await createGroup('Solo', [repoA.id]);
            const res = await patchJSON(`${baseUrl}/api/repo-groups/${workspace.id}`, {
                descriptions: { [repoB.id]: 'not a member' },
            });
            expect(res.status).toBe(400);
            expect(JSON.parse(res.body).error).toContain('not a member of this project');
        });

        it('rejects a create-time description for a non-member with 400', async () => {
            const res = await postJSON(`${baseUrl}/api/repo-groups`, {
                name: 'Solo', members: [repoA.id], descriptions: { [repoB.id]: 'nope' },
            });
            expect(res.status).toBe(400);
            expect((await store.getWorkspaces()).every(w => !w.id.startsWith('group-'))).toBe(true);
        });
    });
    describe('read-only member policy', () => {
        it('returns readOnly false by default and patches one member at a time', async () => {
            const { workspace } = await createGroup();
            const initial = JSON.parse((await request(
                `${baseUrl}/api/repo-groups/${workspace.id}`,
            )).body);
            expect(initial.members.map((member: any) => member.readOnly)).toEqual([false, false]);

            const protectedResponse = await patchJSON(
                `${baseUrl}/api/repo-groups/${workspace.id}`,
                { readOnly: { [repoB.id]: true } },
            );
            expect(protectedResponse.status).toBe(200);
            expect(JSON.parse(protectedResponse.body).members.map((member: any) => member.readOnly))
                .toEqual([false, true]);

            const file = JSON.parse(fs.readFileSync(
                path.join(dataDir, 'repos', workspace.id, 'group.json'),
                'utf-8',
            ));
            expect(file.readOnlyMembers).toEqual([repoB.id]);
        });

        it('preserves descriptions and membership during a policy-only patch', async () => {
            const { workspace } = await createGroup();
            await patchJSON(`${baseUrl}/api/repo-groups/${workspace.id}`, {
                descriptions: { [repoA.id]: 'implementation target' },
            });

            const response = await patchJSON(`${baseUrl}/api/repo-groups/${workspace.id}`, {
                readOnly: { [repoB.id]: true },
            });

            const body = JSON.parse(response.body);
            expect(body.members.map((member: any) => member.workspaceId)).toEqual([repoA.id, repoB.id]);
            expect(body.members[0].description).toBe('implementation target');
        });

        it('rejects malformed policy maps and non-member keys', async () => {
            const { workspace } = await createGroup();
            for (const readOnly of [[], 'nope', 42, { [repoA.id]: 'yes' }]) {
                const response = await patchJSON(
                    `${baseUrl}/api/repo-groups/${workspace.id}`,
                    { readOnly },
                );
                expect(response.status).toBe(400);
                expect(JSON.parse(response.body).error).toContain('workspace ID to boolean');
            }

            const unknown = await patchJSON(`${baseUrl}/api/repo-groups/${workspace.id}`, {
                readOnly: { unknown: true },
            });
            expect(unknown.status).toBe(400);
            expect(JSON.parse(unknown.body).error).toContain('not a member');
        });
    });

    describe('POST /api/repo-groups/:id/threads', () => {
        it('adopts once, marks threads, and echoes both on GET', async () => {
            const { workspace } = await createGroup();
            const url = `${baseUrl}/api/repo-groups/${workspace.id}/threads`;
            const adopted = JSON.parse((await postJSON(url, { adopt: true })).body);
            expect(adopted.adoptedAt).toMatch(/^\d{4}-/);
            expect(JSON.parse((await postJSON(url, { adopt: true })).body).adoptedAt).toBe(adopted.adoptedAt);

            const marked = await postJSON(url, { threadId: 'queue_1', resolved: true });
            expect(marked.status).toBe(200);
            expect(JSON.parse(marked.body).threadMarks.queue_1.resolved).toBe(true);

            const details = JSON.parse((await request(`${baseUrl}/api/repo-groups/${workspace.id}`)).body);
            expect(details.adoptedAt).toBe(adopted.adoptedAt);
            expect(details.threadMarks.queue_1.resolved).toBe(true);
        });

        it('rejects a bad mark and 404s an unknown project', async () => {
            const { workspace } = await createGroup();
            expect((await postJSON(`${baseUrl}/api/repo-groups/${workspace.id}/threads`, { threadId: 'x' })).status).toBe(400);
            expect((await postJSON(`${baseUrl}/api/repo-groups/group-nope/threads`, { adopt: true })).status).toBe(404);
        });
    });

    describe('DELETE /api/projects/:id', () => {
        it('deregisters the workspace but leaves the group directory on disk', async () => {
            const { workspace } = await createGroup();
            const res = await request(`${baseUrl}/api/repo-groups/${workspace.id}`, { method: 'DELETE' });
            expect(res.status).toBe(204);

            expect((await store.getWorkspaces()).some(w => w.id === workspace.id)).toBe(false);
            expect(fs.existsSync(path.join(dataDir, 'repos', workspace.id, 'group.json'))).toBe(true);
            expect(broadcastEvents.at(-1)).toEqual(expect.objectContaining({
                action: 'removed', workspaceId: workspace.id,
            }));
        });

        it('returns 404 for an unknown or non-group id', async () => {
            expect((await request(`${baseUrl}/api/repo-groups/group-nope`, { method: 'DELETE' })).status).toBe(404);
            expect((await request(`${baseUrl}/api/repo-groups/repo-a`, { method: 'DELETE' })).status).toBe(404);
        });
    });

    // ------------------------------------------------------------------
    // Handler resilience
    // ------------------------------------------------------------------

    it('works without optional deps (no ws server, no registration hook)', async () => {
        const bareServer = http.createServer(projectRpcListener({ dataDir, store }));
        await new Promise<void>((resolve) => bareServer.listen(0, '127.0.0.1', resolve));
        const addr = bareServer.address() as { port: number };
        try {
            const res = await postJSON(`http://127.0.0.1:${addr.port}/api/repo-groups`, {
                name: 'Bare', members: [repoA.id],
            });
            expect(res.status).toBe(201);
        } finally {
            await new Promise<void>((resolve) => bareServer.close(() => resolve()));
        }
    });

    it('maps unexpected store failures to 500', async () => {
        vi.spyOn(store, 'getWorkspaces').mockRejectedValue(new Error('disk on fire'));
        const res = await postJSON(`${baseUrl}/api/repo-groups`, { name: 'X', members: [repoA.id] });
        expect(res.status).toBe(500);
    });
});
