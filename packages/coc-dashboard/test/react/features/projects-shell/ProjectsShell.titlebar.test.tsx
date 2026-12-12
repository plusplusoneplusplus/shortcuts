/**
 * ProjectsShell on the macOS desktop app: the window has no native title bar
 * (hiddenInset), so the shell must draw a drag strip across the top. Without
 * it the window can't be moved or zoomed by double-clicking the top.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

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
    useProjectMemberIds: () => [],
}));
vi.mock('../../../../src/react/features/projects-shell/InboxView', () => ({
    InboxView: () => null,
    useInbox: () => [],
}));
vi.mock('../../../../src/react/features/projects-shell/ProjectView', () => ({
    ProjectView: () => <div data-testid="stub-project-view" />,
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
    afterEach(() => setBridge(undefined));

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
        expect(screen.getByTestId('projects-sidebar-titlebar').className).toContain('pl-[88px]');
        expect(screen.getByTestId('stub-project-view')).toBeTruthy();
    });

    it('adds no title bar strip in a browser', () => {
        setBridge(undefined);
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        expect(screen.queryByTestId('projects-mac-titlebar')).toBeNull();
        expect(screen.queryByTestId('projects-sidebar-titlebar')).toBeNull();
        expect(screen.getByTestId('projects-shell').className).not.toContain('mac-titlebar-shell');
    });
});
