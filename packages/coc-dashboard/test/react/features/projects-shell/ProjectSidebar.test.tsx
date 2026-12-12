/**
 * Tests for the Projects shell sidebar: top navigation, projects per server,
 * Recents (global chats), the collapsed Repos section and the footer actions.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { ProjectSidebar, REPOS_OPEN_KEY } from '../../../../src/react/features/projects-shell/ProjectSidebar';
import { buildChats, buildProjectSections, splitProjects } from '../../../../src/react/features/projects-shell/projectsModel';

const { projectSections, repos } = splitProjects(buildProjectSections(
    [{ id: 'ws-a', name: 'alpha' }, { id: 'group-p', name: 'Empty project', virtual: true }],
    [
        { id: 'ws-x', name: 'infra', baseUrl: 'http://devbox', remote: { serverId: 'd', serverLabel: 'devbox' } },
        { id: 'group-r', name: 'Remote project', virtual: true, baseUrl: 'http://devbox', remote: { serverId: 'd', serverLabel: 'devbox' } },
    ],
));
const recents = buildChats([
    { id: 'p1', title: 'Plan the week', status: 'completed', startTime: '2026-12-10T10:00:00Z' },
    { id: 'p2', title: 'Why is CI slow', status: 'running', startTime: '2026-12-10T11:00:00Z' },
]);

function renderSidebar(overrides: Partial<Parameters<typeof ProjectSidebar>[0]> = {}) {
    const props = {
        projectSections,
        repos,
        recents,
        route: { kind: 'chat', selectionId: 'global-workspace-00', taskId: 'p2' } as const,
        activeSelectionId: null,
        inboxCount: 2,
        pinned: [] as string[],
        onTogglePin: vi.fn(),
        onNewProject: vi.fn(),
        onOpenSettings: vi.fn(),
        onClassicLook: vi.fn(),
        ...overrides,
    };
    render(<ProjectSidebar {...props} />);
    return props;
}

describe('ProjectSidebar', () => {
    beforeEach(() => window.localStorage.clear());

    it('links New chat to a global chat and lists projects per server', () => {
        renderSidebar();
        expect(screen.getByTestId('projects-new-chat').getAttribute('href')).toBe('#repos/global-workspace-00/chats');
        expect(screen.getByTestId('projects-all').getAttribute('href')).toBe('#projects');
        expect(screen.getByTestId('projects-inbox').textContent).toContain('2');
        const sectionEls = screen.getAllByTestId('projects-section');
        expect(sectionEls).toHaveLength(2);
        expect(within(sectionEls[1]).getByText('devbox (remote)')).toBeTruthy();
        expect(screen.getAllByTestId('projects-project-row').map(r => r.textContent)).toEqual(['Empty project', 'Remote project']);
    });

    it('lists global chats under Recents with a state dot for unfinished ones', () => {
        renderSidebar();
        const rows = screen.getAllByTestId('projects-recent-row');
        expect(rows.map(r => r.textContent)).toEqual(['Why is CI slow', 'Plan the week']);
        expect(rows[0].getAttribute('href')).toBe('#repos/global-workspace-00/chats/p2');
        expect(rows[0].className).toContain('font-semibold');
        expect(rows[0].querySelector('[data-thread-state]')?.getAttribute('data-thread-state')).toBe('working');
        expect(rows[1].querySelector('[data-thread-state]')).toBeNull();
    });

    it('keeps single repos in a collapsed Repos section and remembers when it is opened', () => {
        renderSidebar();
        expect(screen.queryByTestId('projects-repos')).toBeNull();
        fireEvent.click(screen.getByTestId('projects-repos-toggle'));
        const rows = within(screen.getByTestId('projects-repos')).getAllByTestId('projects-repo-row');
        expect(rows.map(r => r.textContent)).toEqual(['alpha', 'infradevbox']);
        expect(window.localStorage.getItem(REPOS_OPEN_KEY)).toBe('1');
    });

    it('wires new project, search, settings and classic look', () => {
        const props = renderSidebar();
        expect(screen.getByTestId('projects-search').getAttribute('href')).toBe('#search');
        fireEvent.click(screen.getByTestId('projects-new-project'));
        fireEvent.click(screen.getByTestId('projects-settings'));
        fireEvent.click(screen.getByTestId('projects-classic-look'));
        expect(props.onNewProject).toHaveBeenCalledOnce();
        expect(props.onOpenSettings).toHaveBeenCalledOnce();
        expect(props.onClassicLook).toHaveBeenCalledOnce();
    });

    it('offers a first project when there are none', () => {
        renderSidebar({ recents: [], projectSections: [{ label: 'Local', remote: false, projects: [] }], repos: [] });
        expect(screen.getByText('Create your first project')).toBeTruthy();
        expect(screen.getByText('No chats yet.')).toBeTruthy();
        expect(screen.queryByTestId('projects-repos-toggle')).toBeNull();
    });

    it('links Artifacts and shows pinned projects and chats first, out of Recents', () => {
        renderSidebar({ pinned: ['chat:p1', 'project:group-p', 'chat:gone'] });
        expect(screen.getByTestId('projects-artifacts').getAttribute('href')).toBe('#artifacts');
        expect(screen.getByTestId('projects-scheduled').getAttribute('href')).toBe('#scheduled');
        const pinnedRows = screen.getAllByTestId('projects-pinned-row');
        expect(pinnedRows.map(r => r.textContent)).toEqual(['Plan the week', 'Empty project']);
        expect(pinnedRows[0].getAttribute('href')).toBe('#repos/global-workspace-00/chats/p1');
        expect(pinnedRows[1].getAttribute('href')).toBe('#repos/group-p/project');
        expect(screen.getAllByTestId('projects-recent-row').map(r => r.textContent)).toEqual(['Why is CI slow']);
    });

    it('pins and unpins from the row buttons', () => {
        const props = renderSidebar({ pinned: ['project:group-p'] });
        fireEvent.click(screen.getByRole('button', { name: 'Pin Why is CI slow' }));
        expect(props.onTogglePin).toHaveBeenCalledWith('chat:p2');
        fireEvent.click(within(screen.getByTestId('projects-pinned')).getByRole('button', { name: 'Unpin Empty project' }));
        expect(props.onTogglePin).toHaveBeenLastCalledWith('project:group-p');
        expect(screen.getAllByRole('button', { name: 'Unpin Empty project' })).toHaveLength(2);
    });
});

describe('ProjectSidebar macOS title bar', () => {
    beforeEach(() => window.localStorage.clear());

    it('makes the header row a drag strip that clears the traffic lights on macOS desktop', () => {
        renderSidebar({ macTitleBar: true });
        const bar = screen.getByTestId('projects-sidebar-titlebar');
        expect(bar.textContent).toBe('CoC');
        expect(bar.className).toContain('drag-region');
        expect(bar.className).toContain('pl-[88px]');
        expect(bar.className).toContain('h-10');
    });

    it('keeps the plain header elsewhere', () => {
        renderSidebar();
        expect(screen.queryByTestId('projects-sidebar-titlebar')).toBeNull();
        expect(screen.getByText('CoC')).toBeTruthy();
    });
});
