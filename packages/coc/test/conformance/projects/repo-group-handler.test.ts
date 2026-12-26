/**
 * Tests for the repo-group REST API endpoints:
 * - POST /api/repo-groups — create a group from registered repo workspaces
 * - GET /api/repo-groups/:id — membership file + registry-resolved members
 * - PATCH /api/repo-groups/:id — rename and/or replace membership
 * - DELETE /api/repo-groups/:id — deregister without wiping data on disk
 * - per-member descriptions and read-only flags carried on POST/GET/PATCH
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fromJson } from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import { SettingScopeKind, SettingService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore, type WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { rustFrontUnavailable } from '../targets';
import { startFilesServer } from '../without-node';
import { isRepoGroupWireRequest, repoGroupRequest } from '../../helpers/repo-group-rpc-request';
import { waitForChange } from '../../helpers/watch-changes';

// ============================================================================
// Test Helpers
// ============================================================================

function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; body: string }> {
    // Group CRUD, thread marks and access are ProjectService now; the old URLs are answered over it.
    if (isRepoGroupWireRequest(url, options.method)) {return repoGroupRequest(url, options);}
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

describe.skipIf(rustFrontUnavailable())('Project Handler', { timeout: 30_000 }, () => {
    let dataDir: string;
    let store: SqliteProcessStore;
    let server: Awaited<ReturnType<typeof startFilesServer>>;
    let baseUrl: string;
    let repoA: WorkspaceInfo;
    let repoB: WorkspaceInfo;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-group-handler-test-'));
        server = await startFilesServer(dataDir);
        baseUrl = server.url;
        store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });

        repoA = { id: 'repo-a', name: 'Repo A', rootPath: path.join(dataDir, 'checkouts', 'repo-a') };
        repoB = { id: 'repo-b', name: 'Repo B', rootPath: path.join(dataDir, 'checkouts', 'repo-b') };
        for (const ws of [repoA, repoB]) {
            fs.mkdirSync(ws.rootPath, { recursive: true });
            await store.registerWorkspace(ws);
        }
    });

    afterEach(async () => {
        store?.close();
        await server?.close();
    });

    async function setExclusiveWriter(on: boolean) {
        await createCocClient(SettingService, createCocTransport({ baseUrl })).updateSettings({
            scope: { kind: SettingScopeKind.SERVER }, values: { 'features.repoGroupExclusiveWriter': fromJson(ValueSchema, on) },
        });
    }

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
        await setExclusiveWriter(true);
        response = await request(`${baseUrl}/api/repo-groups/access?groupId=${group.workspace.id}`);
        expect(response.status).toBe(200);
        expect(JSON.parse(response.body).members.find((member: any) => member.workspaceId === repoA.id))
            .toMatchObject({ shared: false, writers: [{ writerGroupId: group.workspace.id, writerGroupName: 'Writer' }] });
        response = await request(`${baseUrl}/api/repo-groups/access`);
        expect(JSON.parse(response.body).members.find((member: any) => member.workspaceId === repoA.id).shared).toBe(true);
        expect((await request(`${baseUrl}/api/repo-groups/access?groupId=group-missing`)).status).toBe(404);
    });

    it('enforces live exclusive-writer policy on POST/PATCH without mutating rejected drafts', async () => {
        await setExclusiveWriter(true);
        const first = await createGroup('First', [repoA.id]);
        const second = await createGroup('Second', [repoA.id]);
        expect(second.members[0].readOnly).toBe(true);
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
        await setExclusiveWriter(false);
        const third = await createGroup('Third', [repoA.id]);
        expect(third.members[0].readOnly).toBe(false);
    });

    it('closes overlapping defaults and returns atomic mixed-policy API errors on POST/PATCH', async () => {
        await setExclusiveWriter(true);
        const parent = { id: 'parent', name: 'Parent', rootPath: path.dirname(repoA.rootPath) };
        await store.registerWorkspace(parent);
        await createGroup('Owner', [repoA.id]);
        const group = await createGroup('Protected', [parent.id, repoB.id]);
        expect(group.members.map(member => member.readOnly)).toEqual([true, true]);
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

        it('rejects an unregistered member with 400 and registers nothing', async () => {
            const res = await postJSON(`${baseUrl}/api/repo-groups`, {
                name: 'Bad', members: ['/tmp/arbitrary-path'],
            });
            expect(res.status).toBe(400);
            expect(JSON.parse(res.body).error).toContain('not a registered workspace');
            expect((await store.getWorkspaces()).every(w => !w.id.startsWith('group-'))).toBe(true);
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

        it('rejects a non-object descriptions payload with 400', async () => {
            const { workspace } = await createGroup();
            for (const bad of [[], 'nope', 42]) {
                const res = await patchJSON(`${baseUrl}/api/repo-groups/${workspace.id}`, { descriptions: bad });
                expect(res.status).toBe(400);
                expect(JSON.parse(res.body).error).toContain('object of workspace ID to string');
            }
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
        });

        it('returns 404 for an unknown or non-group id', async () => {
            expect((await request(`${baseUrl}/api/repo-groups/group-nope`, { method: 'DELETE' })).status).toBe(404);
            expect((await request(`${baseUrl}/api/repo-groups/repo-a`, { method: 'DELETE' })).status).toBe(404);
        });
    });

    it('tells open pages of a new, changed and deleted project', async () => {
        let id = '';
        const changed = (trigger: () => Promise<unknown>) => waitForChange(baseUrl, 'projects', trigger);
        await changed(async () => { id = (await createGroup()).workspace.id; });
        await changed(() => patchJSON(`${baseUrl}/api/repo-groups/${id}`, { name: 'Renamed' }));
        await changed(() => request(`${baseUrl}/api/repo-groups/${id}`, { method: 'DELETE' }));
    });
});
