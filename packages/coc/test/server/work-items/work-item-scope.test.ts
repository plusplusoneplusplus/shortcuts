import { describe, it, expect } from 'vitest';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import {
    bodyWorkspaceId,
    resolveWorkItemScope,
} from '../../../src/server/work-items/work-item-scope';

describe('bodyWorkspaceId', () => {
    it.each([undefined, null, false, 1, 'workspace-a', [], [{ workspaceId: 'workspace-a' }],
        {}, { workspaceId: 1 }, { workspaceId: null }, { workspaceId: ['workspace-a'] },
        { workspaceId: '' }, { workspaceId: ' \t\n' }])('ignores malformed or empty bodies: %j', body => {
        expect(bodyWorkspaceId(body)).toBeUndefined();
    });

    it('trims an id without changing case or interpreting its contents', () => {
        expect(bodyWorkspaceId({ workspaceId: ' \tWorkspace-A\n' })).toBe('Workspace-A');
    });

    it('leaves origin ownership validation to the scope resolver', async () => {
        const ctx = makeCtx([
            workspace({ id: 'clone-a', remoteUrl: 'https://github.com/owner/repo.git' }),
            workspace({ id: 'clone-b', remoteUrl: 'https://github.com/owner/other.git' }),
        ]);
        await expect(resolveWorkItemScope(ctx, 'origins', 'gh_owner_repo',
            bodyWorkspaceId({ workspaceId: ' clone-a ' }))).resolves.toMatchObject({ commandRepoId: 'clone-a' });
        await expect(resolveWorkItemScope(ctx, 'origins', 'gh_owner_repo',
            bodyWorkspaceId({ workspaceId: ' clone-b ' }))).rejects.toMatchObject({ statusCode: 400 });
        await expect(resolveWorkItemScope(ctx, 'origins', 'gh_owner_repo',
            bodyWorkspaceId({ workspaceId: ' missing ' }))).rejects.toMatchObject({ statusCode: 400 });
    });
});

function makeCtx(workspaces: WorkspaceInfo[]): { processStore: ProcessStore } {
    const store = {
        getWorkspaces: async () => workspaces,
        updateWorkspace: async (id: string, patch: Partial<WorkspaceInfo>) => {
            const ws = workspaces.find(entry => entry.id === id);
            if (!ws) return undefined;
            Object.assign(ws, patch);
            return ws;
        },
    } as unknown as ProcessStore;
    return { processStore: store };
}

function workspace(overrides: Partial<WorkspaceInfo> & { id: string }): WorkspaceInfo {
    return { name: overrides.id, rootPath: `/repos/${overrides.id}`, ...overrides } as WorkspaceInfo;
}

describe('resolveWorkItemScope', () => {
    it('resolves the workspaces family to a canonical storage id with the workspace as command repo', async () => {
        const ctx = makeCtx([workspace({ id: 'clone-a', remoteUrl: 'https://github.com/owner/repo.git' })]);
        const scope = await resolveWorkItemScope(ctx, 'workspaces', 'clone-a');
        expect(scope).toEqual({
            kind: 'workspaces',
            scopeId: 'clone-a',
            storageRepoId: 'gh_owner_repo',
            commandRepoId: 'clone-a',
            workspaceId: 'clone-a',
        });
    });

    it('keeps an unregistered workspaces id as its own storage id', async () => {
        const ctx = makeCtx([]);
        const scope = await resolveWorkItemScope(ctx, 'workspaces', 'gh_owner_repo');
        expect(scope.storageRepoId).toBe('gh_owner_repo');
        expect(scope.commandRepoId).toBe('gh_owner_repo');
    });

    it('uses the origin id directly when the origins family has no selected workspace', async () => {
        const ctx = makeCtx([workspace({ id: 'clone-a', remoteUrl: 'https://github.com/owner/repo.git' })]);
        const scope = await resolveWorkItemScope(ctx, 'origins', 'gh_owner_repo');
        expect(scope).toEqual({
            kind: 'origins',
            scopeId: 'gh_owner_repo',
            storageRepoId: 'gh_owner_repo',
            commandRepoId: 'gh_owner_repo',
        });
    });

    it('binds the selected workspace as command repo when it resolves to the origin', async () => {
        const ctx = makeCtx([workspace({ id: 'clone-a', remoteUrl: 'https://github.com/owner/repo.git' })]);
        const scope = await resolveWorkItemScope(ctx, 'origins', 'gh_owner_repo', 'clone-a');
        expect(scope).toEqual({
            kind: 'origins',
            scopeId: 'gh_owner_repo',
            storageRepoId: 'gh_owner_repo',
            commandRepoId: 'clone-a',
            workspaceId: 'clone-a',
        });
    });

    it('rejects an unregistered selected workspace', async () => {
        const ctx = makeCtx([]);
        await expect(resolveWorkItemScope(ctx, 'origins', 'gh_owner_repo', 'missing'))
            .rejects.toMatchObject({ statusCode: 400 });
    });

    it('rejects a selected workspace that resolves to a different origin', async () => {
        const ctx = makeCtx([workspace({ id: 'clone-a', remoteUrl: 'https://github.com/owner/other.git' })]);
        await expect(resolveWorkItemScope(ctx, 'origins', 'gh_owner_repo', 'clone-a'))
            .rejects.toMatchObject({ statusCode: 400 });
    });
});
