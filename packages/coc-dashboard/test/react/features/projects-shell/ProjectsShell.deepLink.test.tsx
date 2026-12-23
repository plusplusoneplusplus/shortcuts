/**
 * Opening a project link as the first page: the project list is still loading,
 * so the shell shows Loading, not "This project is not available". Once the
 * list has loaded, an unknown project still says it is not available.
 *
 * @vitest-environment jsdom
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';

const repos = vi.hoisted(() => ({ loading: true }));
vi.mock('../../../../src/react/contexts/AppContext', () => ({
    useApp: () => ({ state: { workspaces: [] }, dispatch: vi.fn() }),
}));
vi.mock('../../../../src/react/contexts/ReposContext', () => ({
    useRepos: () => ({ repos: [], remoteGroupWorkspaces: [], loading: repos.loading }),
}));
vi.mock('../../../../src/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => ({ isMobile: false, isTablet: false, isDesktop: true, breakpoint: 'desktop' }),
}));
vi.mock('../../../../src/react/features/projects-shell/useProjectChats', () => ({
    useProjectChats: () => ({ chats: [], truncated: false, loaded: true, loading: false, error: null, refresh: vi.fn() }),
}));
vi.mock('../../../../src/react/features/projects-shell/InboxView', async importOriginal => ({
    ...(await importOriginal<object>()),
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

describe('ProjectsShell — a project link opened first', () => {
    afterEach(() => { window.location.hash = ''; });

    it('shows Loading while the project list loads', () => {
        repos.loading = true;
        window.location.hash = '#repos/group-coc/project';
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        expect(screen.getByTestId('projects-loading')).toBeTruthy();
        expect(screen.queryByTestId('projects-empty')).toBeNull();
    });

    it('says the project is not available once the list has loaded without it', () => {
        repos.loading = false;
        window.location.hash = '#repos/group-coc/project';
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        expect(screen.getByTestId('projects-empty')).toBeTruthy();
    });

    it.each(['#repos/%ZZ', '#repos/ws/chats/%ZZ', '#repos/ws/activity/100%', '#repos/ws/schedules/%ZZ'])(
        'keeps the shell usable after a malformed link %s', hash => {
            window.history.replaceState(null, '', hash);
            render(<ProjectsShell onAdminOpen={vi.fn()} />);
            expect(screen.getByRole('alert')).toHaveTextContent("This link isn't valid");
            expect(screen.getByTestId('stub-account-menu')).toBeTruthy();
            act(() => {
                window.history.replaceState(null, '', '#inbox');
                window.dispatchEvent(new HashChangeEvent('hashchange'));
            });
            expect(screen.queryByRole('alert')).toBeNull();
        });
});
