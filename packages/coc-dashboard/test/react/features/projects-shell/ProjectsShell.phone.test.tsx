/**
 * ProjectsShell at phone width: one header row, a "New chat" link, and an
 * Escape that closes the side menu and returns focus to its menu button.
 * Wide screens keep their layout: no top bar, no hosted menu button.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const view = vi.hoisted(() => ({ mobile: true, hostsNav: false }));

vi.mock('../../../../src/react/contexts/AppContext', () => ({
    useApp: () => ({ state: { workspaces: [] }, dispatch: vi.fn() }),
}));
vi.mock('../../../../src/react/contexts/ReposContext', () => ({
    useRepos: () => ({ repos: [], remoteGroupWorkspaces: [] }),
}));
vi.mock('../../../../src/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => (view.mobile
        ? { isMobile: true, isTablet: false, isDesktop: false, breakpoint: 'mobile' }
        : { isMobile: false, isTablet: false, isDesktop: true, breakpoint: 'desktop' }),
}));
vi.mock('../../../../src/react/features/projects-shell/useProjectChats', () => ({
    useProjectChats: () => ({ chats: [], truncated: false, loaded: true, loading: false, error: null, refresh: vi.fn() }),
}));
vi.mock('../../../../src/react/features/projects-shell/InboxView', async importOriginal => ({
    ...(await importOriginal<object>()),
    InboxView: () => null,
    useInbox: () => [],
}));
// The project chat header hosts the menu button the way this stub does.
vi.mock('../../../../src/react/features/projects-shell/ProjectView', async () => {
    const { NavMenuButton, useHostedNavMenu } = await import('../../../../src/react/features/projects-shell/ProjectsNavMenu');
    function HostingHeader() {
        const menu = useHostedNavMenu();
        return <div data-testid="stub-project-header">{menu && <NavMenuButton menu={menu} />}</div>;
    }
    return { ProjectView: () => <div data-testid="stub-project-view">{view.hostsNav && <HostingHeader />}</div> };
});
vi.mock('../../../../src/react/features/projects-shell/ProjectDialogs', () => ({
    NewProjectDialog: () => null,
}));
vi.mock('../../../../src/react/features/projects-shell/AccountMenu', () => ({
    AccountMenu: () => <div data-testid="stub-account-menu" />,
}));

import { ProjectsShell } from '../../../../src/react/features/projects-shell/ProjectsShell';

describe('ProjectsShell at phone width', () => {
    afterEach(() => { view.mobile = true; view.hostsNav = false; window.localStorage.clear(); });

    it('names the new-chat link "New chat" in the top bar', () => {
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        const bar = screen.getByTestId('projects-mobile-bar');
        const link = screen.getByTestId('projects-mobile-new-thread');
        expect(bar.contains(link)).toBe(true);
        expect(link.textContent).toBe('New chat');
        expect(screen.getByRole('link', { name: 'New chat' })).toBe(link);
    });

    it('closes the side menu on Escape and returns focus to the menu button', () => {
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        const button = screen.getByTestId('projects-menu-btn');
        fireEvent.click(button);
        expect(screen.getByTestId('projects-sidebar-drawer')).toBeTruthy();
        expect(button.getAttribute('aria-expanded')).toBe('true');
        // Focus moved into the drawer, as it does after a tap inside it.
        screen.getByTestId('projects-sidebar-backdrop').focus();
        fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
        expect(screen.queryByTestId('projects-sidebar-drawer')).toBeNull();
        expect(document.activeElement).toBe(button);
        expect(button.getAttribute('aria-expanded')).toBe('false');
    });

    it('leaves the menu open when a control inside it already used Escape', () => {
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        fireEvent.click(screen.getByTestId('projects-menu-btn'));
        const drawer = screen.getByTestId('projects-sidebar-drawer');
        drawer.addEventListener('keydown', event => event.preventDefault(), { once: true });
        fireEvent.keyDown(drawer, { key: 'Escape' });
        expect(screen.getByTestId('projects-sidebar-drawer')).toBeTruthy();
    });

    it('drops the top bar when the page header holds the menu button, and Escape returns focus there', () => {
        view.hostsNav = true;
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        expect(screen.queryByTestId('projects-mobile-bar')).toBeNull();
        const buttons = screen.getAllByTestId('projects-menu-btn');
        expect(buttons).toHaveLength(1);
        const [button] = buttons;
        expect(screen.getByTestId('stub-project-header').contains(button)).toBe(true);
        fireEvent.click(button);
        expect(screen.getByTestId('projects-sidebar-drawer')).toBeTruthy();
        fireEvent.keyDown(document.body, { key: 'Escape' });
        expect(screen.queryByTestId('projects-sidebar-drawer')).toBeNull();
        expect(document.activeElement).toBe(button);
    });

    it('brings the top bar back when the hosting header goes away', () => {
        view.hostsNav = true;
        const { rerender } = render(<ProjectsShell onAdminOpen={vi.fn()} />);
        expect(screen.queryByTestId('projects-mobile-bar')).toBeNull();
        view.hostsNav = false;
        rerender(<ProjectsShell onAdminOpen={vi.fn()} />);
        expect(screen.getByTestId('projects-mobile-bar')).toBeTruthy();
    });
});

describe('ProjectsShell on wide screens', () => {
    afterEach(() => { view.mobile = true; view.hostsNav = false; window.localStorage.clear(); });

    it('shows no phone top bar and gives page headers no menu button', () => {
        view.mobile = false;
        view.hostsNav = true;
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        expect(screen.queryByTestId('projects-mobile-bar')).toBeNull();
        expect(screen.queryByTestId('projects-menu-btn')).toBeNull();
        expect(screen.getByTestId('stub-project-header').childElementCount).toBe(0);
        expect(screen.getByTestId('projects-sidebar')).toBeTruthy();
    });
});
