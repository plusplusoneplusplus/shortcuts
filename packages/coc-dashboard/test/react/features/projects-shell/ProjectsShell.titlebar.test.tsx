/**
 * ProjectsShell on the macOS desktop app: the window has no native title bar
 * (hiddenInset), so the shell must draw a drag strip across the top. Without
 * it the window can't be moved or zoomed by double-clicking the top.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';

vi.mock('../../../../src/react/contexts/AppContext', () => ({
    useApp: () => ({ state: { workspaces: [] }, dispatch: vi.fn() }),
}));
vi.mock('../../../../src/react/contexts/ReposContext', () => ({
    useRepos: () => ({ repos: [], remoteGroupWorkspaces: [] }),
}));
vi.mock('../../../../src/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => ({ isMobile: false, isTablet: false, isDesktop: true, breakpoint: 'desktop' }),
}));
vi.mock('../../../../src/react/features/projects-shell/useProjectChats', () => ({
    useProjectChats: () => ({ chats: [], loading: false, error: null, reload: vi.fn() }),
}));
vi.mock('../../../../src/react/features/projects-shell/InboxView', () => ({
    InboxView: () => null,
    useInbox: () => [],
}));
vi.mock('../../../../src/react/features/projects-shell/ProjectView', () => ({
    ProjectView: () => <div data-testid="stub-project-view" />,
    useProjectThreads: () => ({ rows: [], actions: { onOpen: () => {} }, artifacts: [], artifactWorkspace: null }),
    scopeHasThreads: () => false,
}));
vi.mock('../../../../src/react/features/projects-shell/ProjectDialogs', () => ({
    NewProjectDialog: () => null,
}));
vi.mock('../../../../src/react/features/projects-shell/AccountMenu', () => ({
    AccountMenu: () => <div data-testid="stub-account-menu" />,
}));

import { ProjectsShell } from '../../../../src/react/features/projects-shell/ProjectsShell';

function setBridge(bridge: { isDesktop?: boolean; platform?: string } | undefined) {
    (window as { cocDesktop?: unknown }).cocDesktop = bridge;
}

describe('ProjectsShell macOS title bar', () => {
    afterEach(() => { setBridge(undefined); window.localStorage.clear(); });

    it('puts the drag area behind the top row and clears the traffic lights in the sidebar on macOS desktop', () => {
        setBridge({ isDesktop: true, platform: 'darwin' });
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        const strip = screen.getByTestId('projects-mac-titlebar');
        expect(strip.className).toContain('drag-region');
        // Behind the top row, not a blank band that pushes the headers down.
        expect(strip.className).toContain('absolute');
        expect(strip.className).toContain('-z-10');
        const shell = screen.getByTestId('projects-shell');
        expect(shell.className).toContain('mac-titlebar-shell');
        expect(shell.firstElementChild).toBe(strip);
        expect(screen.getByTestId('projects-sidebar-titlebar').className).toContain('pl-[84px]');
        expect(screen.getByTestId('stub-project-view')).toBeTruthy();
    });

    it('adds no title bar strip in a browser', () => {
        setBridge(undefined);
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        expect(screen.queryByTestId('projects-mac-titlebar')).toBeNull();
        expect(screen.queryByTestId('projects-sidebar-titlebar')).toBeNull();
        expect(screen.getByTestId('projects-shell').className).not.toContain('mac-titlebar-shell');
    });

    it('hides the sidebar from the title bar button and brings it back from the collapsed bar, remembering the choice', () => {
        setBridge({ isDesktop: true, platform: 'darwin' });
        const { unmount } = render(<ProjectsShell onAdminOpen={vi.fn()} />);
        const titlebar = screen.getByTestId('projects-sidebar-titlebar');
        expect(within(titlebar).getByTestId('projects-nav-back')).toBeTruthy();
        expect(within(titlebar).getByTestId('projects-nav-forward')).toBeTruthy();
        expect(screen.queryByTestId('projects-collapsed-bar')).toBeNull();

        fireEvent.click(within(titlebar).getByRole('button', { name: 'Hide sidebar' }));
        expect(screen.queryByTestId('projects-sidebar')).toBeNull();
        const bar = screen.getByTestId('projects-collapsed-bar');
        expect(bar.className).toContain('drag-region');
        expect(bar.className).toContain('pl-[84px]');
        expect(window.localStorage.getItem('coc-projects-shell-sidebar-collapsed')).toBe('1');

        unmount();
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        expect(screen.queryByTestId('projects-sidebar')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Show sidebar' }));
        expect(screen.getByTestId('projects-sidebar')).toBeTruthy();
        expect(screen.queryByTestId('projects-collapsed-bar')).toBeNull();
        expect(window.localStorage.getItem('coc-projects-shell-sidebar-collapsed')).toBe('0');
    });

    it('keeps the controls in a browser, beside the CoC title, without the traffic light gap', () => {
        setBridge(undefined);
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: 'Hide sidebar' }));
        expect(screen.getByTestId('projects-collapsed-bar').className).toContain('pl-2');
    });
});
