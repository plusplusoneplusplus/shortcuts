import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useWorkspaceSkillsController } from '../../../src/react/features/skills/useWorkspaceSkillsController';

// The skill calls, answered by the fake on the client each was made through.
vi.mock('../../../src/react/features/skills/skillExtensions', () => {
    const on = (client: any) => client.skills;
    return {
        listSkills: (c: any, repoId: string) => on(c).listSkills(repoId),
        listSkillConflicts: (c: any, repoId: string) => on(c).listSkillConflicts(repoId),
        getSkillSettings: (c: any, repoId: string) => on(c).getSkillSettings(repoId),
        setSkillSettings: (c: any, repoId: string, next: unknown) => on(c).setSkillSettings(repoId, next),
        getSkill: (c: any, repoId: string, name: string) => (repoId ? on(c).detailWorkspace(repoId, name) : on(c).detailGlobal(name)),
        deleteSkill: (c: any, repoId: string, name: string) => on(c).deleteSkill(repoId, name),
        readSkillFile: (c: any, repoId: string, name: string, filePath: string) => on(c).readSkillFile(repoId, name, filePath),
        getRepoSkillFolder: (c: any, repoId: string) => on(c).getRepoSkillFolder(repoId),
    };
});

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

function createClient() {
    return {
        skills: {
            listSkills: vi.fn().mockResolvedValue([]),
            listSkillConflicts: vi.fn().mockResolvedValue([]),
            getSkillSettings: vi.fn().mockResolvedValue({ disabledSkills: [], extraSkillFolders: [] }),
            setSkillSettings: vi.fn().mockResolvedValue(undefined),
            /** getSkill with no repo id. */
            detailGlobal: vi.fn().mockResolvedValue(null),
            /** getSkill for a repo. */
            detailWorkspace: vi.fn().mockResolvedValue(null),
            deleteSkill: vi.fn().mockResolvedValue(undefined),
            readSkillFile: vi.fn(),
            getRepoSkillFolder: vi.fn(),
        },
        preferences: {
            getRepo: vi.fn().mockResolvedValue({}),
            patchRepo: vi.fn().mockResolvedValue({}),
        },
    };
}

describe('useWorkspaceSkillsController', () => {
    beforeEach(() => vi.clearAllMocks());

    it('loads list, config, and linked-repo preferences through the injected workspace client', async () => {
        const client = createClient();
        client.skills.listSkills.mockResolvedValue([{ name: 'impl' }]);
        client.skills.listSkillConflicts.mockResolvedValue([{ name: 'impl', source: '/global', shadowedBy: '/repo' }]);
        client.skills.getSkillSettings.mockResolvedValue({ disabledSkills: ['impl'], extraSkillFolders: ['/shared'] });
        client.preferences.getRepo.mockResolvedValue({ linkedRepoIds: ['repo-b'] });
        const resolveClient = vi.fn(() => client as any);
        const { result } = renderHook(() => useWorkspaceSkillsController({
            workspaceId: 'ws-a',
            resolveClient,
            loadLinkedRepoPreferences: true,
        }));

        await waitFor(() => expect(result.current.skillsLoading).toBe(false));

        expect(result.current.skills.map(skill => skill.name)).toEqual(['impl']);
        expect(result.current.skillConflicts).toEqual([{ name: 'impl', source: '/global', shadowedBy: '/repo' }]);
        expect(result.current.disabledSkills).toEqual(['impl']);
        expect(result.current.extraSkillFolders).toEqual(['/shared']);
        expect(result.current.linkedRepoIds).toEqual(['repo-b']);
        expect(client.skills.listSkills).toHaveBeenCalledWith('ws-a');
        expect(client.preferences.getRepo).toHaveBeenCalledWith('ws-a');
    });

    it('ignores late list and config responses after a workspace switch', async () => {
        const client = createClient();
        const oldList = deferred<any[]>();
        const oldConfig = deferred<{ disabledSkills: string[]; extraSkillFolders: string[] }>();
        client.skills.listSkills.mockImplementation((workspaceId: string) => (
            workspaceId === 'old' ? oldList.promise : Promise.resolve([{ name: 'new-skill' }])
        ));
        client.skills.getSkillSettings.mockImplementation((workspaceId: string) => (
            workspaceId === 'old'
                ? oldConfig.promise
                : Promise.resolve({ disabledSkills: ['new-skill'], extraSkillFolders: ['/new'] })
        ));
        const resolveClient = () => client as any;
        const { result, rerender } = renderHook(
            ({ workspaceId }) => useWorkspaceSkillsController({ workspaceId, resolveClient }),
            { initialProps: { workspaceId: 'old' } },
        );

        rerender({ workspaceId: 'new' });
        await waitFor(() => expect(result.current.skills.map(skill => skill.name)).toEqual(['new-skill']));

        await act(async () => {
            oldList.resolve([{ name: 'old-skill' }]);
            oldConfig.resolve({ disabledSkills: [], extraSkillFolders: ['/old'] });
            await Promise.all([oldList.promise, oldConfig.promise]);
        });

        expect(result.current.skills.map(skill => skill.name)).toEqual(['new-skill']);
        expect(result.current.extraSkillFolders).toEqual(['/new']);
    });

    it('ignores a late detail response after the card closes', async () => {
        const client = createClient();
        client.skills.listSkills.mockResolvedValue([{ name: 'impl', version: '1.0.0' }]);
        const detail = deferred<{ name: string; version: string }>();
        client.skills.detailWorkspace.mockReturnValue(detail.promise);
        const { result } = renderHook(() => useWorkspaceSkillsController({
            workspaceId: 'ws-a',
            resolveClient: () => client as any,
        }));
        await waitFor(() => expect(result.current.skillsLoading).toBe(false));

        act(() => { void result.current.expandSkill('impl'); });
        await waitFor(() => expect(result.current.expandedSkill).toBe('impl'));
        await act(async () => { await result.current.expandSkill('impl'); });
        detail.resolve({ name: 'impl', version: '9.9.9' });
        await act(async () => { await detail.promise; });

        expect(result.current.expandedSkill).toBeNull();
        expect(result.current.skillDetail).toBeNull();
        expect(result.current.detailLoading).toBe(false);
    });

    it('routes managed-global detail correctly and loads every other source body on demand', async () => {
        const client = createClient();
        client.skills.listSkills.mockResolvedValue([
            { name: 'global', source: 'global' },
            { name: 'shared', source: 'linked-repo' },
            { name: 'folder', source: 'extra-folder' },
        ]);
        client.skills.detailGlobal.mockResolvedValue({ name: 'global', source: 'global', promptBody: 'Global body' });
        client.skills.detailWorkspace.mockImplementation(async (_ws: string, name: string) => ({ name, promptBody: `${name} body` }));
        const { result } = renderHook(() => useWorkspaceSkillsController({
            workspaceId: 'ws-a',
            resolveClient: () => client as any,
        }));
        await waitFor(() => expect(result.current.skillsLoading).toBe(false));

        await act(async () => { await result.current.expandSkill('global'); });
        expect(client.skills.detailGlobal).toHaveBeenCalledWith('global');
        expect(client.skills.detailWorkspace).not.toHaveBeenCalled();
        expect(result.current.skillDetail?.promptBody).toBe('Global body');

        // Lists carry no SKILL.md bodies, so read-only sources load theirs too.
        await act(async () => { await result.current.expandSkill('shared'); });
        expect(client.skills.detailWorkspace).toHaveBeenLastCalledWith('ws-a', 'shared');
        expect(result.current.skillDetail?.promptBody).toBe('shared body');
        await act(async () => { await result.current.expandSkill('folder'); });
        expect(client.skills.detailWorkspace).toHaveBeenLastCalledWith('ws-a', 'folder');
        expect(result.current.skillDetail?.promptBody).toBe('folder body');
    });

    it('rolls an optimistic toggle back and reports the mutation error', async () => {
        const client = createClient();
        const notify = vi.fn();
        client.skills.listSkills.mockResolvedValue([{ name: 'impl' }]);
        client.skills.setSkillSettings.mockRejectedValue(new Error('save failed'));
        const { result } = renderHook(() => useWorkspaceSkillsController({
            workspaceId: 'ws-a',
            resolveClient: () => client as any,
            notify,
        }));
        await waitFor(() => expect(result.current.skillsLoading).toBe(false));

        await act(async () => { await result.current.toggleSkill('impl', false); });

        expect(result.current.disabledSkills).toEqual([]);
        expect(result.current.skillToggleSaving).toBe(false);
        expect(notify).toHaveBeenCalledWith('save failed', 'error');
    });

    it('keeps existing skill data visible when a config refresh fails', async () => {
        const client = createClient();
        client.skills.listSkills.mockResolvedValue([{ name: 'impl' }]);
        client.skills.getSkillSettings.mockRejectedValue(new Error('config unavailable'));
        const { result } = renderHook(() => useWorkspaceSkillsController({
            workspaceId: 'ws-a',
            resolveClient: () => client as any,
        }));

        await waitFor(() => expect(result.current.skillsLoading).toBe(false));

        expect(result.current.skills.map(skill => skill.name)).toEqual(['impl']);
        expect(result.current.skillsError).toBe('config unavailable');
    });

    it('removes the configured root when the listed skill uses a nested candidate folder', async () => {
        const client = createClient();
        client.skills.listSkills.mockResolvedValue([
            { name: 'shared', source: 'extra-folder', folderPath: '/shared/.github/skills' },
        ]);
        client.skills.getSkillSettings.mockResolvedValue({ disabledSkills: [], extraSkillFolders: ['/shared'] });
        const { result } = renderHook(() => useWorkspaceSkillsController({
            workspaceId: 'ws-a',
            resolveClient: () => client as any,
        }));
        await waitFor(() => expect(result.current.skillsLoading).toBe(false));

        await act(async () => { await result.current.removeExtraSkillFolder('/shared/.github/skills'); });

        expect(client.skills.setSkillSettings).toHaveBeenCalledWith('ws-a', {
            disabledSkills: [],
            extraSkillFolders: [],
        });
    });

    it('rolls linked-folder and preference state back when linking fails', async () => {
        const client = createClient();
        const notify = vi.fn();
        client.skills.getRepoSkillFolder.mockResolvedValue({ path: '/repo-b/.github/skills', skillCount: 2, accessible: true });
        client.preferences.patchRepo.mockRejectedValue(new Error('preference save failed'));
        const { result } = renderHook(() => useWorkspaceSkillsController({
            workspaceId: 'ws-a',
            resolveClient: () => client as any,
            repos: [{ workspace: { id: 'repo-b', name: 'Repo B', rootPath: '/repo-b' } } as any],
            loadLinkedRepoPreferences: true,
            notify,
        }));
        await waitFor(() => expect(result.current.skillsLoading).toBe(false));

        let linked = true;
        await act(async () => { linked = await result.current.linkRepo({ id: 'repo-b', name: 'Repo B', rootPath: '/repo-b' }); });

        expect(linked).toBe(false);
        expect(result.current.extraSkillFolders).toEqual([]);
        expect(result.current.linkedRepoIds).toEqual([]);
        expect(notify).toHaveBeenCalledWith('preference save failed', 'error');
    });
});
