/**
 * `add_project_repo` end to end over the real project membership path
 * (`registerRepoGroupRoutes` → `updateRepoGroup`) with an in-memory store.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore, type WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { createAddProjectRepoTool } from '../../../src/server/llm-tools/add-project-repo-tool';
import { registerRepoGroupRoutes, type RepoGroupMembership } from '../../../src/server/workspaces/repo-group-handler';
import { createRepoGroup, readRepoGroup } from '../../../src/server/workspaces/repo-group-workspace';
import { createWorkspaceDirectory } from '../../../src/server/servers/workspace-directory';
import type { Route } from '../../../src/server/types';

describe('add_project_repo', () => {
    let dataDir: string;
    let store: SqliteProcessStore;
    let membership: RepoGroupMembership;
    let events: Array<{ workspaceId: string; action: string }>;
    let projectsChanged: number;
    let project: WorkspaceInfo;
    let other: WorkspaceInfo;

    async function register(id: string, name: string): Promise<WorkspaceInfo> {
        const ws = { id, name, rootPath: path.join(dataDir, 'checkouts', id) };
        fs.mkdirSync(ws.rootPath, { recursive: true });
        await store.registerWorkspace(ws);
        return ws;
    }

    function call(args: unknown, projectId = project.id) {
        const tool = createAddProjectRepoTool({ projectId, store, directory: createWorkspaceDirectory({ store }), membership });
        return tool.handler(args as never, {} as never) as Promise<any>;
    }

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'add-project-repo-'));
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        await register('repo-a', 'alpha');
        await register('repo-b', 'beta');
        events = [];
        projectsChanged = 0;
        const routes: Route[] = [];
        membership = registerRepoGroupRoutes(routes, store, dataDir, {
            getWsServer: () => ({ broadcastProcessEvent: (event: any) => { events.push(event); } }),
            onProjectsChanged: () => { projectsChanged++; },
        });
        project = await createRepoGroup(dataDir, store, { name: 'Main', members: ['repo-a'] });
        other = await createRepoGroup(dataDir, store, { name: 'Other', members: ['repo-a'] });
    });

    afterEach(() => {
        store.close?.();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('adds a repo by id with read-only and description, saves it and notifies dashboards', async () => {
        const result = await call({ workspaceId: 'repo-b', readOnly: true, description: '  Shared API  ' });
        expect(result).toEqual({
            added: { workspaceId: 'repo-b', name: 'beta' },
            members: [
                { workspaceId: 'repo-a', name: 'alpha', readOnly: false, stale: false },
                { workspaceId: 'repo-b', name: 'beta', readOnly: true, description: 'Shared API', stale: false },
            ],
        });
        const file = readRepoGroup(dataDir, project.id)!;
        expect(file.members).toEqual(['repo-a', 'repo-b']);
        expect(file.readOnlyMembers).toEqual(['repo-b']);
        expect(file.descriptions).toEqual({ 'repo-b': 'Shared API' });
        expect(events).toEqual([expect.objectContaining({ type: 'workspace-topology-changed', workspaceId: project.id, action: 'updated' })]);
        expect(projectsChanged).toBe(1);
    });

    it('adds a repo by case-insensitive name as read-write by default', async () => {
        const result = await call({ workspaceId: 'BETA' });
        expect(result.added).toEqual({ workspaceId: 'repo-b', name: 'beta' });
        expect(result.members[1]).toEqual({ workspaceId: 'repo-b', name: 'beta', readOnly: false, stale: false });
        expect(readRepoGroup(dataDir, project.id)!.readOnlyMembers).toBeUndefined();
    });

    it('rejects an unknown repo', async () => {
        expect(await call({ workspaceId: 'nope' })).toEqual({ error: expect.stringContaining("Unknown workspaceId: 'nope'") });
        expect(readRepoGroup(dataDir, project.id)!.members).toEqual(['repo-a']);
    });

    it('rejects a project (group) as a member, by id and by name', async () => {
        for (const ref of [other.id, 'Other', project.id]) {
            expect(await call({ workspaceId: ref })).toEqual({ error: expect.stringContaining('is not a repo workspace') });
        }
        expect(readRepoGroup(dataDir, project.id)!.members).toEqual(['repo-a']);
        expect(events).toEqual([]);
    });

    it('rejects a repo that is already a member without writing', async () => {
        expect(await call({ workspaceId: 'alpha', readOnly: true })).toEqual({ error: '"repo-a" is already a member of this project' });
        expect(readRepoGroup(dataDir, project.id)!.readOnlyMembers).toBeUndefined();
        expect(events).toEqual([]);
    });

    it('rejects a remote repo', async () => {
        expect(await call({ workspaceId: 'remote:srv-1:ws-x' })).toEqual({ error: expect.stringContaining('on another server') });
    });

    it('errors when the chat is not in a project', async () => {
        expect(await call({ workspaceId: 'repo-b' }, 'repo-a')).toEqual({ error: expect.stringContaining('not in a project') });
        expect(await call({ workspaceId: 'repo-b' }, 'group-missing')).toEqual({ error: 'Project not found' });
    });

    it('validates arguments', async () => {
        expect(await call({})).toEqual({ error: 'workspaceId must be a non-empty string' });
        expect(await call({ workspaceId: 'repo-b', readOnly: 'yes' })).toEqual({ error: 'readOnly must be a boolean' });
        expect(await call({ workspaceId: 'repo-b', description: 'x'.repeat(281) })).toEqual({ error: expect.stringContaining('exceeds 280') });
        expect(readRepoGroup(dataDir, project.id)!.members).toEqual(['repo-a']);
    });
});
