/**
 * Tests for the Projects shell sidebar: top navigation, projects per server,
 * Recents (global chats), the collapsed Repos section and the footer actions.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { cleanup, render, screen, fireEvent, within } from '@testing-library/react';
import { OPEN_QUICK_SWITCHER_EVENT } from '../../../../src/react/layout/quick-switcher/quickSwitcherEvents';
import { ProjectSidebar, REPOS_OPEN_KEY, SIDEBAR_DEFAULT_WIDTH, SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH, SIDEBAR_WIDTH_KEY } from '../../../../src/react/features/projects-shell/ProjectSidebar';
import { buildChats, buildProjectSections, splitProjects } from '../../../../src/react/features/projects-shell/projectsModel';
import { panelFraction } from '../../../helpers/panelSize';
import type { PinnedThread } from '../../../../src/react/features/projects-shell/usePinnedThreads';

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
        footer: <div data-testid="sidebar-footer-slot" />,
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
        expect(screen.getByTestId('projects-inbox').nextElementSibling).toBe(screen.getByTestId('projects-plugins'));
        expect(screen.getByTestId('projects-plugins').getAttribute('href')).toBe('#plugins');
        const sectionEls = screen.getAllByTestId('projects-section');
        expect(sectionEls).toHaveLength(2);
        expect(within(sectionEls[1]).getByText('devbox (remote)')).toBeTruthy();
        expect(screen.getAllByTestId('projects-project-row').map(r => r.textContent)).toEqual(['Empty project', 'Remote project']);
    });

    it('hides sidebar pins on touch and makes hidden desktop pins non-interactive', () => {
        renderSidebar();
        const pin = screen.getAllByTestId('projects-pin-toggle')[0];
        expect(pin).toHaveClass('[@media(pointer:coarse)]:hidden', 'pointer-events-none', 'opacity-0', 'group-hover:pointer-events-auto', 'focus-visible:pointer-events-auto');
        expect(screen.getAllByTestId('projects-project-row')[0]).not.toHaveClass('[@media(pointer:coarse)]:pr-12');
        expect(screen.getAllByTestId('projects-recent-row')[0]).not.toHaveClass('[@media(pointer:coarse)]:pr-12');
    });

    it('reserves touch space for project row menus', () => {
        renderSidebar({ onProjectAction: vi.fn() });
        expect(screen.getAllByTestId('projects-project-row')[0]).toHaveClass('[@media(hover:none)]:pr-12', '[@media(pointer:coarse)]:pr-12');
    });

    it('shows a connection dot on remote server headings only', () => {
        renderSidebar();
        const sectionEls = screen.getAllByTestId('projects-section');
        expect(within(sectionEls[0]).queryByTestId('remote-status-dot')).toBeNull();
        const dot = within(sectionEls[1]).getByTestId('remote-status-dot');
        // No registry poll and no connection tag yet: still connecting.
        expect(dot.getAttribute('data-state')).toBe('connecting');
        expect(dot.getAttribute('title')).toBe('devbox: Connecting…');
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

    it('wires new project and search, and renders the footer slot', () => {
        const props = renderSidebar();
        expect(screen.getByTestId('projects-search').getAttribute('href')).toBe('#search');
        const opened = vi.fn();
        window.addEventListener(OPEN_QUICK_SWITCHER_EVENT, opened);
        fireEvent.click(screen.getByTestId('projects-search'));
        expect(opened).toHaveBeenCalledOnce();
        window.removeEventListener(OPEN_QUICK_SWITCHER_EVENT, opened);
        fireEvent.click(screen.getByTestId('projects-new-project'));
        expect(props.onNewProject).toHaveBeenCalledOnce();
        expect(screen.getByTestId('sidebar-footer-slot')).toBeTruthy();
    });

    it('offers a first project when there are none', () => {
        renderSidebar({ recents: [], projectSections: [{ label: 'Local', remote: false, projects: [] }], repos: [] });
        expect(screen.getByText('Create your first project')).toBeTruthy();
        expect(screen.getByText('No chats yet.')).toBeTruthy();
        expect(screen.queryByTestId('projects-repos-toggle')).toBeNull();
    });

    it('does not say there are no projects while the list loads', () => {
        const empty = [{ label: 'Local', remote: false, projects: [] }];
        renderSidebar({ projectSections: empty, projectsState: 'loading' });
        expect(screen.queryByText('Create your first project')).toBeNull();
        expect(screen.getByTestId('projects-list-status-loading')).toBeTruthy();
    });

    it('says the list failed and retries, instead of offering a first project', () => {
        const onRetryProjects = vi.fn();
        renderSidebar({ projectSections: [{ label: 'Local', remote: false, projects: [] }], projectsState: 'error', onRetryProjects });
        expect(screen.queryByText('Create your first project')).toBeNull();
        expect(screen.getByTestId('projects-list-status-error').textContent).toContain('Could not load projects');
        fireEvent.click(screen.getByTestId('projects-list-status-retry'));
        expect(onRetryProjects).toHaveBeenCalledOnce();
    });

    const groupP = projectSections[0].projects.find(p => p.selectionId === 'group-p')!;
    const pinnedChat: PinnedThread = { key: 'p1', threadId: 'p1', title: 'Plan the week', state: 'done', pinnedAt: '2026-12-11T10:00:00Z', project: null, href: '#repos/global-workspace-00/chats/p1' };
    const pinnedSandbox: PinnedThread = {
        key: 'group-p|sandbox:l1', threadId: 'sandbox:l1', title: 'Fix the build', state: 'working', pinnedAt: '2026-12-10T10:00:00Z', project: groupP,
        href: '#repos/group-p/project?thread=sandbox%3Al1',
    };

    it('links Artifacts and shows pinned projects, then pinned threads, out of Recents', () => {
        renderSidebar({ pinned: ['chat:p1', 'project:group-p', 'chat:gone'], pinnedThreads: [pinnedChat, pinnedSandbox] });
        expect(screen.getByTestId('projects-artifacts').getAttribute('href')).toBe('#artifacts');
        expect(screen.getByTestId('projects-scheduled').getAttribute('href')).toBe('#scheduled');
        const pinnedRows = screen.getAllByTestId('projects-pinned-row');
        expect(pinnedRows.map(r => r.textContent)).toEqual(['Empty project']);
        expect(pinnedRows[0].getAttribute('href')).toBe('#repos/group-p/project');
        const threads = screen.getAllByTestId('projects-pinned-thread');
        expect(threads.map(r => r.getAttribute('href'))).toEqual(['#repos/global-workspace-00/chats/p1', '#repos/group-p/project?thread=sandbox%3Al1']);
        expect(threads[0].textContent).toBe('Plan the week');
        expect(within(threads[1]).getByTestId('projects-pinned-thread-project').textContent).toBe('Empty project');
        expect(screen.getAllByTestId('projects-recent-row').map(r => r.textContent)).toEqual(['Why is CI slow']);
    });

    it('keeps a chat the server says is pinned out of Recents', () => {
        const pinnedRecents = buildChats([
            { id: 'p1', title: 'Plan the week', status: 'completed', startTime: '2026-12-10T10:00:00Z', pinnedAt: '2026-12-11T10:00:00Z' },
            { id: 'p2', title: 'Why is CI slow', status: 'running', startTime: '2026-12-10T11:00:00Z' },
        ]);
        renderSidebar({ recents: pinnedRecents });
        expect(screen.getAllByTestId('projects-recent-row').map(r => r.textContent)).toEqual(['Why is CI slow']);
    });

    it('pins and unpins from the row buttons', () => {
        const onPinChat = vi.fn();
        const onUnpinThread = vi.fn();
        const props = renderSidebar({ pinned: ['project:group-p'], pinnedThreads: [pinnedSandbox], onPinChat, onUnpinThread });
        fireEvent.click(screen.getByRole('button', { name: 'Pin Why is CI slow' }));
        expect(onPinChat).toHaveBeenCalledWith('p2');
        fireEvent.click(within(screen.getByTestId('projects-pinned')).getByRole('button', { name: 'Unpin Fix the build' }));
        expect(onUnpinThread).toHaveBeenCalledWith(pinnedSandbox);
        fireEvent.click(within(screen.getByTestId('projects-pinned')).getByRole('button', { name: 'Unpin Empty project' }));
        expect(props.onTogglePin).toHaveBeenLastCalledWith('project:group-p');
        expect(screen.getAllByRole('button', { name: 'Unpin Empty project' })).toHaveLength(1);
    });

    it('marks the pinned thread open in its project', () => {
        window.location.hash = '#repos/group-p/project?thread=sandbox%3Al1';
        try {
            renderSidebar({ pinnedThreads: [pinnedSandbox], activeSelectionId: 'group-p', route: { kind: 'project', selectionId: 'group-p' } });
            expect(screen.getByTestId('projects-pinned-thread').className).toContain('font-semibold');
        } finally {
            window.location.hash = '';
        }
    });

    it('shows a pinned project only under Pinned, as a single row with no children', () => {
        renderSidebar({ pinned: ['project:group-p'], activeSelectionId: 'group-p', route: { kind: 'project', selectionId: 'group-p' } });
        const pinnedList = screen.getByTestId('projects-pinned');
        expect(within(pinnedList).getAllByTestId('projects-pinned-row')).toHaveLength(1);
        expect(within(pinnedList).getAllByRole('link')).toHaveLength(1);
        const projectIds = screen.queryAllByTestId('projects-project-row').map(row => row.getAttribute('data-project-id'));
        expect(projectIds).not.toContain('group-p');
        expect(screen.queryByText('Create your first project')).toBeNull();
    });
});

describe('ProjectSidebar running projects', () => {
    it('says Running on a project with chats in progress', () => {
        renderSidebar({ runningProjects: new Set(['group-p']) });
        const row = screen.getAllByTestId('projects-project-row').find(el => el.getAttribute('data-project-id') === 'group-p')!;
        expect(within(row).getByTestId('projects-project-running').textContent).toContain('Running');
        expect(screen.getAllByTestId('projects-project-running')).toHaveLength(1);
    });
});

describe('ProjectSidebar macOS title bar', () => {
    beforeEach(() => window.localStorage.clear());

    it('makes the header row a drag strip that clears the traffic lights on macOS desktop', () => {
        renderSidebar({ macTitleBar: true });
        const bar = screen.getByTestId('projects-sidebar-titlebar');
        expect(bar.textContent).toBe('CoC');
        expect(bar.className).toContain('drag-region');
        expect(bar.className).toContain('pl-[84px]');
        expect(bar.className).toContain('h-10');
    });

    it('puts the title bar controls right after the traffic lights instead of the title', () => {
        renderSidebar({ macTitleBar: true, titleBarNav: <button type="button">Hide sidebar</button> });
        const bar = screen.getByTestId('projects-sidebar-titlebar');
        expect(bar.textContent).toBe('Hide sidebar');
        expect(within(bar).getByRole('button', { name: 'Hide sidebar' })).toBeTruthy();
    });

    it('shows the title bar controls next to the CoC title elsewhere', () => {
        renderSidebar({ titleBarNav: <button type="button">Hide sidebar</button> });
        expect(screen.getByText('CoC')).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Hide sidebar' })).toBeTruthy();
    });

    it('keeps the plain header elsewhere', () => {
        renderSidebar();
        expect(screen.queryByTestId('projects-sidebar-titlebar')).toBeNull();
        expect(screen.getByText('CoC')).toBeTruthy();
    });
});

describe('ProjectSidebar resizing', () => {
    beforeEach(() => window.localStorage.clear());

    const nav = () => screen.getByTestId('projects-sidebar') as HTMLElement;
    const handle = () => screen.getByTestId('projects-sidebar-resize-handle');

    it('starts at the default width and drags wider, remembering the width', () => {
        renderSidebar();
        expect(nav().style.width).toBe(`${SIDEBAR_DEFAULT_WIDTH}px`);
        fireEvent.mouseDown(handle(), { clientX: 264 });
        fireEvent.mouseMove(document, { clientX: 364 });
        fireEvent.mouseUp(document);
        expect(nav().style.width).toBe('364px');
        expect(window.localStorage.getItem(SIDEBAR_WIDTH_KEY)).toBe(panelFraction(364, window.innerWidth));
    });

    it('stops at the minimum and maximum widths', () => {
        renderSidebar();
        fireEvent.mouseDown(handle(), { clientX: 264 });
        fireEvent.mouseMove(document, { clientX: 0 });
        expect(nav().style.width).toBe(`${SIDEBAR_MIN_WIDTH}px`);
        fireEvent.mouseMove(document, { clientX: 2000 });
        expect(nav().style.width).toBe(`${SIDEBAR_MAX_WIDTH}px`);
        fireEvent.mouseUp(document);
    });

    it('restores a remembered width, clamped to the limits', () => {
        window.localStorage.setItem(SIDEBAR_WIDTH_KEY, '320');
        renderSidebar();
        expect(nav().style.width).toBe('320px');
    });

    it('clamps an out-of-range remembered width', () => {
        window.localStorage.setItem(SIDEBAR_WIDTH_KEY, '50');
        renderSidebar();
        expect(nav().style.width).toBe(`${SIDEBAR_MIN_WIDTH}px`);
    });

    it('resizes with arrow keys and resets on double-click', () => {
        renderSidebar();
        fireEvent.keyDown(handle(), { key: 'ArrowRight' });
        expect(nav().style.width).toBe(`${SIDEBAR_DEFAULT_WIDTH + 16}px`);
        fireEvent.keyDown(handle(), { key: 'ArrowLeft' });
        fireEvent.keyDown(handle(), { key: 'ArrowLeft' });
        expect(nav().style.width).toBe(`${SIDEBAR_DEFAULT_WIDTH - 16}px`);
        fireEvent.doubleClick(handle());
        expect(nav().style.width).toBe(`${SIDEBAR_DEFAULT_WIDTH}px`);
    });

    it('is not resizable when the caller sets its width (phone drawer)', () => {
        renderSidebar({ className: 'w-[min(320px,85vw)]' });
        expect(screen.queryByTestId('projects-sidebar-resize-handle')).toBeNull();
        expect(nav().style.width).toBe('');
    });

    describe('project ⋯ menu', () => {
        const openMenu = (index = 0) => fireEvent.click(screen.getAllByTestId('projects-project-menu-btn')[index]);

        it('keeps the plain pin button when no menu handler is given', () => {
            renderSidebar();
            expect(screen.queryByTestId('projects-project-menu-btn')).toBeNull();
        });

        it('lists the actions and runs Pin through onTogglePin', () => {
            const props = renderSidebar({ onProjectAction: vi.fn(), onRenameProject: vi.fn() });
            openMenu();
            const items = within(screen.getByTestId('projects-project-menu')).getAllByRole('menuitem').map(i => i.textContent);
            expect(items).toEqual(['Open in new windowO', 'PinP', 'RenameR', 'Icon and colorI', 'SettingsS', 'ArchiveA', 'Delete⌫']);
            fireEvent.click(screen.getByTestId('projects-menu-pin'));
            expect(props.onTogglePin).toHaveBeenCalledWith('project:group-p');
            expect(screen.queryByTestId('projects-project-menu')).toBeNull();
        });

        it('says Unpin for a pinned project and runs items by their letter', () => {
            const onProjectAction = vi.fn();
            renderSidebar({ pinned: ['project:group-p'], onProjectAction, onRenameProject: vi.fn() });
            openMenu();
            expect(screen.getByTestId('projects-menu-pin').textContent).toContain('Unpin');
            fireEvent.keyDown(document, { key: 's' });
            expect(onProjectAction).toHaveBeenCalledWith('settings', expect.objectContaining({ selectionId: 'group-p' }));
            openMenu();
            fireEvent.keyDown(document, { key: 'Backspace' });
            expect(onProjectAction).toHaveBeenLastCalledWith('delete', expect.objectContaining({ selectionId: 'group-p' }));
            openMenu();
            fireEvent.keyDown(document, { key: 'o' });
            expect(onProjectAction).toHaveBeenLastCalledWith('open-window', expect.objectContaining({ selectionId: 'group-p' }));
        });

        it('closes on Escape without running anything', () => {
            const onProjectAction = vi.fn();
            renderSidebar({ onProjectAction });
            openMenu();
            fireEvent.keyDown(document, { key: 'Escape' });
            expect(screen.queryByTestId('projects-project-menu')).toBeNull();
            expect(onProjectAction).not.toHaveBeenCalled();
        });

        it('renames inline: Enter saves the new name, Escape cancels', async () => {
            const onRenameProject = vi.fn().mockResolvedValue(undefined);
            renderSidebar({ onProjectAction: vi.fn(), onRenameProject });
            openMenu();
            fireEvent.click(screen.getByTestId('projects-menu-rename'));
            const input = screen.getByTestId('projects-rename-input') as HTMLInputElement;
            expect(input.value).toBe('Empty project');
            fireEvent.change(input, { target: { value: 'Renamed' } });
            fireEvent.keyDown(input, { key: 'Enter' });
            await vi.waitFor(() => expect(screen.queryByTestId('projects-rename-input')).toBeNull());
            expect(onRenameProject).toHaveBeenCalledWith(expect.objectContaining({ selectionId: 'group-p' }), 'Renamed');

            openMenu();
            fireEvent.click(screen.getByTestId('projects-menu-rename'));
            fireEvent.keyDown(screen.getByTestId('projects-rename-input'), { key: 'Escape' });
            expect(screen.queryByTestId('projects-rename-input')).toBeNull();
            expect(onRenameProject).toHaveBeenCalledTimes(1);
        });

        it('keeps the field open with the error when a rename fails', async () => {
            const onRenameProject = vi.fn().mockRejectedValue(new Error('Name taken'));
            renderSidebar({ onProjectAction: vi.fn(), onRenameProject });
            openMenu();
            fireEvent.click(screen.getByTestId('projects-menu-rename'));
            const input = screen.getByTestId('projects-rename-input');
            fireEvent.change(input, { target: { value: 'Other' } });
            fireEvent.keyDown(input, { key: 'Enter' });
            expect(await screen.findByRole('alert')).toBeTruthy();
            expect(screen.getByTestId('projects-rename-input')).toBeTruthy();
        });

        it('shows the picked icon and color on the row', () => {
            const styled = splitProjects(buildProjectSections([{ id: 'group-s', name: 'Styled', virtual: true, projectIcon: 'rocket', projectColor: 'green' }]));
            renderSidebar({ projectSections: styled.projectSections, repos: [] });
            const icon = within(screen.getByTestId('projects-project-row')).getByTestId('projects-project-icon');
            expect(icon.getAttribute('data-icon')).toBe('rocket');
            expect(icon.getAttribute('data-color')).toBe('green');
        });

        it('lists archived projects in a collapsed Archived section with Unarchive and Delete', () => {
            const onProjectAction = vi.fn();
            const { archived } = splitProjects(buildProjectSections([{ id: 'group-o', name: 'Old', virtual: true, archivedAt: '2026-12-12T05:00:00Z' }]));
            renderSidebar({ archived, onProjectAction });
            expect(screen.queryByTestId('projects-archived')).toBeNull();
            fireEvent.click(screen.getByTestId('projects-archived-toggle'));
            expect(screen.getByTestId('projects-archived-row').textContent).toContain('Old');
            const btns = screen.getAllByTestId('projects-project-menu-btn');
            fireEvent.click(btns[btns.length - 1]);
            const items = within(screen.getByTestId('projects-project-menu')).getAllByRole('menuitem').map(i => i.textContent);
            expect(items).toEqual(['UnarchiveA', 'Delete⌫']);
            fireEvent.click(screen.getByTestId('projects-menu-unarchive'));
            expect(onProjectAction).toHaveBeenCalledWith('unarchive', expect.objectContaining({ selectionId: 'group-o' }));
        });
    });
});

describe('ProjectSidebar remote read failures', () => {
    beforeEach(() => window.localStorage.clear());
    const OUTDATED = 'This server runs an older CoC version. Update it to see its projects.';
    const failedSections = (message: string, outdated: boolean) => splitProjects(buildProjectSections(
        [{ id: 'group-p', name: 'Local project', virtual: true }],
        [],
        [{ serverId: 'arm', serverLabel: 'ubuntu-arm', baseUrl: 'http://arm', message, outdated }],
    )).projectSections;

    it('keeps the online server section with the older-version hint and a Retry', () => {
        const onRetryProjects = vi.fn();
        renderSidebar({ projectSections: failedSections(OUTDATED, true), onRetryProjects });
        const sectionEls = screen.getAllByTestId('projects-section');
        expect(sectionEls).toHaveLength(2);
        expect(within(sectionEls[1]).getByText('ubuntu-arm (remote)')).toBeTruthy();
        expect(within(sectionEls[1]).getByTestId('projects-section-error').textContent).toContain(OUTDATED);
        fireEvent.click(within(sectionEls[1]).getByTestId('projects-section-retry'));
        expect(onRetryProjects).toHaveBeenCalledOnce();
    });

    it('shows the real error for other failures', () => {
        renderSidebar({ projectSections: failedSections('ECONNRESET', false), onRetryProjects: vi.fn() });
        const error = screen.getByTestId('projects-section-error');
        expect(error.textContent).toContain('ECONNRESET');
        expect(error.textContent).not.toContain('older');
    });

    it('drops the error and lists the projects after a successful retry', () => {
        renderSidebar({ projectSections: failedSections(OUTDATED, true), onRetryProjects: vi.fn() });
        expect(screen.getByTestId('projects-section-error')).toBeTruthy();
        cleanup();
        renderSidebar({ onRetryProjects: vi.fn() });
        expect(screen.queryByTestId('projects-section-error')).toBeNull();
        expect(screen.getAllByTestId('projects-project-row').map(r => r.textContent)).toEqual(['Empty project', 'Remote project']);
    });

    it('still hides a remote section with no projects and no error', () => {
        renderSidebar({ projectSections: failedSections(OUTDATED, true).map(s => ({ ...s, error: undefined })) });
        expect(screen.getAllByTestId('projects-section')).toHaveLength(1);
    });
});
