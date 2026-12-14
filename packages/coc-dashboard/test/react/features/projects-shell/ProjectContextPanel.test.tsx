/**
 * Tests for the Context tab's folders and repos list and its repo pickers.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';

const service = vi.hoisted(() => ({
    listProjectContext: vi.fn(),
    addProjectRepos: vi.fn(),
    updateProjectContextItem: vi.fn(),
    removeProjectContextItem: vi.fn(),
    cloneProjectContextItem: vi.fn(),
    pinProjectContextFile: vi.fn(),
    listGitHubRepos: vi.fn(),
    listAdoOrganizations: vi.fn(),
    listAdoProjects: vi.fn(),
    listAdoRepos: vi.fn(),
}));
vi.mock('../../../../src/react/features/projects-shell/projectContextService', () => service);
vi.mock('../../../../src/react/api/cocClient', () => ({
    getSpaCocClientErrorMessage: (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback),
}));
vi.mock('../../../../src/react/features/projects-shell/ProjectDialogs', () => ({
    AttachDialog: ({ open }: { open: boolean }) => (open ? <div data-testid="attach-dialog" /> : null),
}));

import { ProjectContextPanel, contextItemStatus, CONTEXT_CLONE_POLL_MS } from '../../../../src/react/features/projects-shell/ProjectContextPanel';
import type { ProjectContextItem } from '../../../../src/react/features/projects-shell/projectContextService';
import { buildProjectSections } from '../../../../src/react/features/projects-shell/projectsModel';

const project = buildProjectSections([{ id: 'group-a', name: 'A', virtual: true }])[0].projects[0];

const folder: ProjectContextItem = { id: 'ws-1', kind: 'folder', name: 'notes', workspaceId: 'ws-1', rootPath: '/work/notes', readOnly: false, checkout: 'own' };
const repo: ProjectContextItem = {
    id: 'repo:github.com/o/r', kind: 'github', name: 'o/r', url: 'https://github.com/o/r', webUrl: 'https://github.com/o/r',
    readOnly: true, checkout: 'none', note: 'API only',
};

function rows() {
    return screen.getAllByTestId('projects-context-item');
}

function openRowMenu(id: string, action: string) {
    const row = rows().find(r => r.getAttribute('data-id') === id)!;
    fireEvent.click(within(row).getByTestId('projects-context-item-menu'));
    fireEvent.click(screen.getByTestId(`projects-context-item-${action}`));
}

function openAdd(source: string) {
    fireEvent.click(screen.getByTestId('projects-context-add'));
    fireEvent.click(screen.getByTestId(`projects-context-add-${source}`));
}

describe('contextItemStatus', () => {
    it('says only what the row does not already show', () => {
        expect(contextItemStatus(folder)).toBe('');
        expect(contextItemStatus({ ...repo, checkout: 'managed' })).toBe('');
        expect(contextItemStatus(repo)).toBe('Cloned on first use');
        expect(contextItemStatus({ ...repo, checkout: 'cloning' })).toBe('Cloning…');
        expect(contextItemStatus({ ...repo, checkout: 'failed', checkoutError: 'auth' })).toBe('Clone failed: auth');
        expect(contextItemStatus({ ...folder, missing: true })).toBe('Folder not found');
    });
});

describe('ProjectContextPanel', () => {
    beforeEach(() => {
        Object.values(service).forEach(fn => fn.mockReset());
        service.listProjectContext.mockResolvedValue([folder, repo]);
    });
    afterEach(() => vi.useRealTimers());

    it('lists folders and repos with their status', async () => {
        render(<ProjectContextPanel project={project} canEdit />);
        await screen.findAllByTestId('projects-context-item');
        expect(rows().map(r => r.getAttribute('data-id'))).toEqual(['ws-1', 'repo:github.com/o/r']);
        expect(rows()[0].textContent).toContain('/work/notes');
        expect(rows()[1].textContent).toContain('read-only');
        expect(rows()[1].textContent).toContain('API only');
        expect(within(rows()[1]).getByTestId('projects-context-status').textContent).toBe('Cloned on first use');
        expect(service.listProjectContext).toHaveBeenCalledWith('group-a', undefined);
    });

    it('shows no edit controls on a project it cannot edit', async () => {
        render(<ProjectContextPanel project={project} canEdit={false} />);
        await screen.findAllByTestId('projects-context-item');
        expect(screen.queryByTestId('projects-context-add')).toBeNull();
        expect(screen.queryByTestId('projects-context-item-menu')).toBeNull();
    });

    it('toggles read-only, clones now and removes from the row menu', async () => {
        const onChanged = vi.fn();
        service.updateProjectContextItem.mockResolvedValue([folder, { ...repo, readOnly: false }]);
        service.cloneProjectContextItem.mockResolvedValue([folder, { ...repo, readOnly: false, checkout: 'managed' }]);
        service.removeProjectContextItem.mockResolvedValue([folder]);
        render(<ProjectContextPanel project={project} canEdit onChanged={onChanged} />);
        await screen.findAllByTestId('projects-context-item');

        openRowMenu(repo.id, 'readOnly');
        await waitFor(() => expect(rows()[1].textContent).not.toContain('read-only'));
        expect(service.updateProjectContextItem).toHaveBeenCalledWith('group-a', repo.id, { readOnly: false }, undefined);

        openRowMenu(repo.id, 'clone');
        await waitFor(() => expect(within(rows()[1]).queryByTestId('projects-context-status')).toBeNull());
        expect(service.cloneProjectContextItem).toHaveBeenCalledWith('group-a', repo.id, undefined);

        openRowMenu(repo.id, 'remove');
        await waitFor(() => expect(rows()).toHaveLength(1));
        expect(onChanged).toHaveBeenCalledTimes(3);
    });

    it('offers a branch only for repos and saves an empty branch as the default', async () => {
        service.updateProjectContextItem.mockResolvedValue([folder, { ...repo, branch: 'dev' }]);
        render(<ProjectContextPanel project={project} canEdit />);
        await screen.findAllByTestId('projects-context-item');

        fireEvent.click(within(rows()[0]).getByTestId('projects-context-item-menu'));
        expect(screen.queryByTestId('projects-context-item-branch')).toBeNull();
        fireEvent.keyDown(document, { key: 'Escape' });

        openRowMenu(repo.id, 'branch');
        fireEvent.change(screen.getByTestId('projects-context-edit-input'), { target: { value: ' dev ' } });
        fireEvent.click(screen.getByTestId('projects-context-edit-save'));
        await screen.findByTestId('projects-context-branch');
        expect(service.updateProjectContextItem).toHaveBeenCalledWith('group-a', repo.id, { branch: 'dev' }, undefined);

        openRowMenu(repo.id, 'note');
        fireEvent.change(screen.getByTestId('projects-context-edit-input'), { target: { value: '  ' } });
        fireEvent.click(screen.getByTestId('projects-context-edit-save'));
        await waitFor(() => expect(service.updateProjectContextItem).toHaveBeenLastCalledWith('group-a', repo.id, { note: null }, undefined));
    });

    it('pins a file from a repo and unpins it from the row', async () => {
        service.pinProjectContextFile
            .mockResolvedValueOnce([folder, { ...repo, pinnedFiles: ['docs/plan.md'] }])
            .mockResolvedValueOnce([folder, repo]);
        render(<ProjectContextPanel project={project} canEdit />);
        await screen.findAllByTestId('projects-context-item');
        openRowMenu(repo.id, 'pin');
        fireEvent.change(screen.getByTestId('projects-context-edit-input'), { target: { value: ' docs/plan.md ' } });
        fireEvent.click(screen.getByTestId('projects-context-edit-save'));
        expect((await screen.findByTestId('projects-context-pin')).textContent).toContain('docs/plan.md');
        expect(service.pinProjectContextFile).toHaveBeenCalledWith('group-a', repo.id, 'docs/plan.md', true, undefined);
        fireEvent.click(screen.getByTestId('projects-context-unpin'));
        await waitFor(() => expect(screen.queryByTestId('projects-context-pin')).toBeNull());
        expect(service.pinProjectContextFile).toHaveBeenLastCalledWith('group-a', repo.id, 'docs/plan.md', false, undefined);
    });

    it('reloads while a repo clones, then tells the tab the members changed', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const onChanged = vi.fn();
        service.listProjectContext
            .mockResolvedValueOnce([{ ...repo, checkout: 'cloning' }])
            .mockResolvedValueOnce([{ ...repo, checkout: 'managed', workspaceId: 'ws-2', rootPath: '/data/clones/o/r' }]);
        render(<ProjectContextPanel project={project} canEdit onChanged={onChanged} />);
        await screen.findByText('Cloning…');
        await act(async () => { await vi.advanceTimersByTimeAsync(CONTEXT_CLONE_POLL_MS + 10); });
        await waitFor(() => expect(screen.queryByText('Cloning…')).toBeNull());
        expect(service.listProjectContext).toHaveBeenCalledTimes(2);
        expect(onChanged).toHaveBeenCalledTimes(1);
    });

    it('adds picked GitHub repos, read-only', async () => {
        service.listGitHubRepos.mockResolvedValue([
            { name: 'o/a', url: 'https://github.com/o/a', private: true },
            { name: 'o/b', url: 'https://github.com/o/b' },
        ]);
        service.addProjectRepos.mockResolvedValue([folder, repo]);
        render(<ProjectContextPanel project={project} canEdit />);
        await screen.findAllByTestId('projects-context-item');
        openAdd('github');
        await screen.findAllByTestId('projects-context-repo-option');
        fireEvent.click(screen.getAllByTestId('projects-context-repo-option')[1]);
        fireEvent.click(screen.getByTestId('projects-context-readonly'));
        fireEvent.click(screen.getByTestId('projects-context-add-submit'));
        await waitFor(() => expect(service.addProjectRepos).toHaveBeenCalledWith('group-a', [{ url: 'https://github.com/o/b', readOnly: true }], undefined));
        await waitFor(() => expect(screen.queryByTestId('projects-context-add-submit')).toBeNull());
    });

    it('shows why GitHub repos cannot be listed', async () => {
        service.listGitHubRepos.mockRejectedValue(new Error('Connect a github.com account under Settings > Accounts first'));
        render(<ProjectContextPanel project={project} canEdit />);
        await screen.findAllByTestId('projects-context-item');
        openAdd('github');
        expect((await screen.findByTestId('projects-context-list-error')).textContent).toContain('Connect a github.com account');
        // A typed owner/repo is added even when the account can't list repos; the hint stays.
        fireEvent.click(screen.getByTestId('projects-context-add-submit'));
        expect(screen.getByTestId('projects-context-list-error')).toBeTruthy();
        expect(screen.getAllByRole('alert').map(a => a.textContent)).toContain('Pick a repo, or type owner/repo.');
        service.addProjectRepos.mockResolvedValue([folder]);
        fireEvent.change(screen.getByTestId('projects-context-search'), { target: { value: 'octocat/Spoon-Knife' } });
        fireEvent.keyDown(screen.getByTestId('projects-context-search'), { key: 'Enter' });
        await waitFor(() => expect(service.addProjectRepos).toHaveBeenCalledWith('group-a', [{ url: 'https://github.com/octocat/Spoon-Knife' }], undefined));
    });

    it('walks Azure DevOps organization, project and repos', async () => {
        service.listAdoOrganizations.mockResolvedValue(['contoso']);
        service.listAdoProjects.mockResolvedValue(['Web']);
        service.listAdoRepos.mockResolvedValue([{ name: 'site', url: 'https://dev.azure.com/contoso/Web/_git/site' }]);
        service.addProjectRepos.mockResolvedValue([folder]);
        render(<ProjectContextPanel project={project} canEdit />);
        await screen.findAllByTestId('projects-context-item');
        openAdd('ado');
        // The only organization is chosen for you.
        await waitFor(() => expect(service.listAdoProjects).toHaveBeenCalledWith('contoso', undefined));
        await screen.findByRole('option', { name: 'Web' });
        fireEvent.change(screen.getByTestId('projects-context-ado-project'), { target: { value: 'Web' } });
        fireEvent.click(await screen.findByTestId('projects-context-repo-option'));
        fireEvent.click(screen.getByTestId('projects-context-add-submit'));
        await waitFor(() => expect(service.addProjectRepos).toHaveBeenCalledWith('group-a', [{ url: 'https://dev.azure.com/contoso/Web/_git/site' }], undefined));
    });

    it('adds a repo by URL with a branch, and asks for a URL when empty', async () => {
        service.addProjectRepos.mockResolvedValue([folder]);
        render(<ProjectContextPanel project={project} canEdit />);
        await screen.findAllByTestId('projects-context-item');
        openAdd('url');
        fireEvent.click(screen.getByTestId('projects-context-add-submit'));
        expect(screen.getByRole('alert').textContent).toBe('Enter a repo URL.');
        fireEvent.change(screen.getByTestId('projects-context-url'), { target: { value: 'https://github.com/o/c ' } });
        fireEvent.change(screen.getByTestId('projects-context-url-branch'), { target: { value: 'release' } });
        fireEvent.keyDown(screen.getByTestId('projects-context-url-branch'), { key: 'Enter' });
        await waitFor(() => expect(service.addProjectRepos).toHaveBeenCalledWith('group-a', [{ url: 'https://github.com/o/c', branch: 'release' }], undefined));
    });

    it('opens the folder dialog for a folder', async () => {
        render(<ProjectContextPanel project={project} canEdit />);
        await screen.findAllByTestId('projects-context-item');
        openAdd('folder');
        expect(screen.getByTestId('attach-dialog')).toBeTruthy();
    });
});
