/**
 * ProjectsListView search: matches what the page shows (project name, the
 * server/host label on remote cards and section headings, "this machine" on
 * local cards), and shows "No projects match." instead of a blank page.
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../../../src/react/features/remote-shell/RemoteStatusDot', () => ({
    RemoteStatusDot: () => null,
}));

import { ProjectsListView, filterProjectSections } from '../../../../src/react/features/projects-shell/ProjectsListView';
import type { ProjectSection, ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';

function project(name: string, extra: Partial<ShellProject> = {}): ShellProject {
    return { selectionId: extra.serverId ? `remote:${extra.serverId}:${name}` : name, workspaceId: name, name, kind: 'group', ...extra };
}

const remote = (name: string, offline = false) =>
    project(name, { serverLabel: 'ubuntu-arm', serverId: 'srv-1', baseUrl: 'http://ubuntu-arm:4000', ...(offline ? { offline: true } : {}) });

const SECTIONS: ProjectSection[] = [
    { label: 'Local', remote: false, projects: [project('Alpha'), project('Beta Tools')] },
    { label: 'ubuntu-arm', remote: true, serverId: 'srv-1', projects: [remote('coc'), remote('Gamma', true)] },
];

function renderView(sections: ProjectSection[] = SECTIONS, loading = false) {
    render(<ProjectsListView projectSections={sections} onNewProject={vi.fn()} loading={loading} />);
}

const cardNames = () => screen.queryAllByTestId('projects-list-card').map(card => card.querySelector('.font-semibold')?.textContent);
const search = (value: string) => fireEvent.change(screen.getByLabelText('Search projects'), { target: { value } });

describe('ProjectsListView search', () => {
    it('matches the remote host label shown on cards and the section heading', () => {
        renderView();
        search('ubuntu');
        expect(cardNames()).toEqual(['coc', 'Gamma']);
        expect(screen.getByText('ubuntu-arm (remote)')).toBeTruthy();
        expect(screen.queryByTestId('projects-list-empty')).toBeNull();
    });

    it('keeps an offline remote project findable by its server name', () => {
        renderView();
        search('ARM');
        expect(cardNames()).toContain('Gamma');
        expect(screen.getByText('Server offline')).toBeTruthy();
    });

    it('matches local projects by their shown labels', () => {
        renderView();
        search('this machine');
        expect(cardNames()).toEqual(['Alpha', 'Beta Tools']);
        search('local');
        expect(cardNames()).toEqual(['Alpha', 'Beta Tools']);
    });

    it('still matches project names, trimmed and case-insensitive', () => {
        renderView();
        search('  beta  ');
        expect(cardNames()).toEqual(['Beta Tools']);
        search('COC');
        expect(cardNames()).toEqual(['coc']);
    });

    it('shows "No projects match." when nothing matches, and all projects again once cleared', () => {
        renderView();
        search('zzz-nothing');
        expect(cardNames()).toEqual([]);
        expect(screen.getByTestId('projects-list-empty').textContent).toBe('No projects match.');
        expect(screen.queryByText(/No projects yet/)).toBeNull();
        search('');
        expect(cardNames()).toEqual(['Alpha', 'Beta Tools', 'coc', 'Gamma']);
        expect(screen.queryByTestId('projects-list-empty')).toBeNull();
    });

    it('a whitespace-only query shows everything', () => {
        renderView();
        search('   ');
        expect(cardNames()).toHaveLength(4);
    });
});

describe('ProjectsListView empty states', () => {
    const none: ProjectSection[] = [{ label: 'Local', remote: false, projects: [] }];

    it('shows loading, not "No projects yet", before the first list arrives', () => {
        renderView(none, true);
        expect(screen.getByTestId('projects-list-loading')).toBeTruthy();
        expect(screen.queryByTestId('projects-list-empty')).toBeNull();
        expect(screen.queryByLabelText('Search projects')).toBeNull();
    });

    it('shows "No projects yet" once loaded with no projects', () => {
        renderView(none, false);
        expect(screen.getByTestId('projects-list-empty').textContent).toMatch(/^No projects yet/);
        expect(screen.queryByTestId('projects-list-loading')).toBeNull();
    });
});

describe('filterProjectSections', () => {
    it('returns the sections unchanged for an empty query and drops empty sections', () => {
        expect(filterProjectSections(SECTIONS, '')).toEqual(SECTIONS);
        const withEmpty = [...SECTIONS, { label: 'other', remote: true, projects: [] }];
        expect(filterProjectSections(withEmpty, '').map(s => s.label)).toEqual(['Local', 'ubuntu-arm']);
    });

    it('keeps each project in its own server section', () => {
        const result = filterProjectSections(SECTIONS, 'ubuntu');
        expect(result.map(s => s.label)).toEqual(['ubuntu-arm']);
        expect(result[0].serverId).toBe('srv-1');
        expect(result[0].projects.every(p => p.serverId === 'srv-1')).toBe(true);
    });
});

describe('ProjectsListView remote read failures', () => {
    const OUTDATED = 'This server runs an older CoC version. Update it to see its projects.';
    const failed = (message: string, outdated: boolean): ProjectSection[] => [
        { label: 'Local', remote: false, projects: [] },
        { label: 'ubuntu-arm', remote: true, serverId: 'srv-1', connection: 'online', projects: [], error: { message, outdated } },
    ];

    it('keeps the online server section with the older-version hint and a Retry', async () => {
        const onRetry = vi.fn().mockResolvedValue(undefined);
        render(<ProjectsListView projectSections={failed(OUTDATED, true)} onNewProject={vi.fn()} onRetry={onRetry} />);
        expect(screen.getByText('ubuntu-arm (remote)')).toBeTruthy();
        expect(screen.getByTestId('projects-section-error').textContent).toContain(OUTDATED);
        expect(screen.getByTestId('projects-section-error').getAttribute('data-outdated')).toBe('true');
        expect(screen.queryByTestId('projects-list-empty')).toBeNull();
        fireEvent.click(screen.getByTestId('projects-section-retry'));
        expect(onRetry).toHaveBeenCalledOnce();
        await waitFor(() => expect(screen.getByTestId('projects-section-retry').textContent).toBe('Retry'));
    });

    it('shows the real error for other failures', () => {
        render(<ProjectsListView projectSections={failed('database is locked', false)} onNewProject={vi.fn()} onRetry={vi.fn()} />);
        const error = screen.getByTestId('projects-section-error');
        expect(error.textContent).toContain('database is locked');
        expect(error.textContent).not.toContain('older');
        expect(error.getAttribute('data-outdated')).toBeNull();
    });

    it('drops the error and shows the projects after a successful retry', () => {
        const { rerender } = render(<ProjectsListView projectSections={failed(OUTDATED, true)} onNewProject={vi.fn()} onRetry={vi.fn()} />);
        rerender(<ProjectsListView projectSections={SECTIONS} onNewProject={vi.fn()} onRetry={vi.fn()} />);
        expect(screen.queryByTestId('projects-section-error')).toBeNull();
        expect(cardNames()).toEqual(['Alpha', 'Beta Tools', 'coc', 'Gamma']);
    });

    it('still says No projects yet when nothing failed', () => {
        renderView([{ label: 'Local', remote: false, projects: [] }]);
        expect(screen.getByTestId('projects-list-empty')).toBeTruthy();
        expect(screen.queryByTestId('projects-section-error')).toBeNull();
    });
});
