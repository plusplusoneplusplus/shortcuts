/**
 * Tests for the Projects shell's writes: empty projects, attaching folders and
 * repos, and detaching, all through the repo-group and workspace services.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const browseFolders = vi.fn();
vi.mock('../../../../src/react/api/cocClient', () => ({
    getCocClientFor: () => ({ workspaces: { browseFolders } }),
}));
const createRepoGroup = vi.fn();
const getRepoGroup = vi.fn();
const updateRepoGroup = vi.fn();
const listRepos = vi.fn();
vi.mock('../../../../src/react/repos/repoGroupService', async (importOriginal) => ({
    ...(await (await import('../../../helpers/project-rpc')).repoGroupServiceWith(importOriginal, {
        get: (...a: unknown[]) => getRepoGroup(...a), update: (...a: unknown[]) => updateRepoGroup(...a),
    })),
    createRepoGroup: (...args: unknown[]) => createRepoGroup(...args),
    projectRpc: () => ({ listRepos: (...args: unknown[]) => listRepos(...args) }),
}));
const registerWorkspace = vi.fn();
vi.mock('../../../../src/react/repos/repositoryService', () => ({
    registerWorkspace: (...args: unknown[]) => registerWorkspace(...args),
}));

import {
    attachToProject,
    createProject,
    detachFromProject,
    registerFolder,
} from '../../../../src/react/features/projects-shell/projectActions';

beforeEach(() => {
    vi.clearAllMocks();
    getRepoGroup.mockResolvedValue({ id: 'group-p', name: 'P', members: [{ workspaceId: 'ws-a' }, { workspaceId: 'ws-b' }] });
    listRepos.mockResolvedValue({ repos: [] });
});

describe('projectActions', () => {
    it('creates an empty project as a repo group with no members', async () => {
        createRepoGroup.mockResolvedValue({ id: 'group-p', name: 'P' });
        await expect(createProject('  P  ', [])).resolves.toEqual({ id: 'group-p', name: 'P', rootPath: '', virtual: true });
        expect(createRepoGroup).toHaveBeenCalledWith({ name: 'P', repoIds: [], runServerId: 'local' }, undefined);
        expect(listRepos).toHaveBeenCalledWith({ ids: ['group-p'], all: true });
    });

    it('leaves a remote server\'s new project on its default', async () => {
        createRepoGroup.mockResolvedValue({ id: 'group-p', name: 'P' });
        await createProject('P', [], 'http://remote:4000');
        expect(createRepoGroup).toHaveBeenCalledWith({ name: 'P', repoIds: [] }, 'http://remote:4000');
    });

    it('refuses a blank project name', async () => {
        await expect(createProject('   ', [])).rejects.toThrow('Enter a project name.');
        expect(createRepoGroup).not.toHaveBeenCalled();
    });

    it('checks a folder exists before registering it under its leaf name', async () => {
        browseFolders.mockResolvedValue({ entries: [] });
        registerWorkspace.mockResolvedValue({ id: 'ws-new' });
        await registerFolder(' /src/notes/ ');
        expect(browseFolders).toHaveBeenCalledWith('/src/notes/');
        expect(registerWorkspace).toHaveBeenCalledWith({ name: 'notes', rootPath: '/src/notes/' }, undefined);
    });

    it('does not register a folder the server cannot list', async () => {
        browseFolders.mockRejectedValue(new Error('path does not exist'));
        await expect(registerFolder('/missing')).rejects.toThrow('path does not exist');
        expect(registerWorkspace).not.toHaveBeenCalled();
        await expect(registerFolder('  ')).rejects.toThrow('Enter a folder path.');
    });

    it('attaches new members after the current ones, without duplicates', async () => {
        await attachToProject('group-p', ['ws-b', 'ws-c'], 'http://devbox');
        expect(getRepoGroup).toHaveBeenCalledWith('group-p', 'http://devbox');
        expect(updateRepoGroup).toHaveBeenCalledWith('group-p', { members: ['ws-a', 'ws-b', 'ws-c'] }, 'http://devbox');
    });

    it('detaches one member and keeps the rest', async () => {
        await detachFromProject('group-p', 'ws-a');
        expect(updateRepoGroup).toHaveBeenCalledWith('group-p', { members: ['ws-b'] }, undefined);
    });
});
