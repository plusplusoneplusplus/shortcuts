/**
 * An online remote server whose project list failed to load keeps its section
 * in the shell's sidebar and on the Projects page, with the error and a Retry
 * that reloads the lists through ReposContext's fetchRepos.
 *
 * @vitest-environment jsdom
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { resetRemoteConnectionStoreForTests, setRemoteServerStatuses } from '../../../../src/react/features/remote-shell/remoteConnectionStatus';

const repos = vi.hoisted(() => ({
    remoteFailures: [] as unknown[],
    remoteGroupWorkspaces: [] as unknown[],
    fetchRepos: vi.fn(async () => {}),
}));
const registry = vi.hoisted(() => ({ reconnectServer: vi.fn() }));
vi.mock('../../../../src/react/contexts/AppContext', () => ({
    useApp: () => ({ state: { workspaces: [] }, dispatch: vi.fn() }),
}));
vi.mock('../../../../src/react/contexts/ReposContext', () => ({
    useRepos: () => ({ repos: [], remoteGroupWorkspaces: repos.remoteGroupWorkspaces, loading: false, remoteFailures: repos.remoteFailures, fetchRepos: repos.fetchRepos }),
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
vi.mock('../../../../src/react/features/projects-shell/ProjectDialogs', () => ({
    NewProjectDialog: () => null,
}));
vi.mock('../../../../src/react/features/projects-shell/AccountMenu', () => ({
    AccountMenu: () => <div data-testid="stub-account-menu" />,
}));
vi.mock('../../../../src/react/features/remote-shell/RemoteStatusDot', () => ({
    RemoteStatusDot: () => null,
}));
vi.mock('../../../../src/react/features/remote-shell/RemoteConnectionPoller', () => ({
    RemoteConnectionPoller: () => null,
}));
vi.mock('../../../../src/react/utils/serverRegistry', async importOriginal => {
    const actual = await importOriginal<typeof import('../../../../src/react/utils/serverRegistry')>();
    return { ...actual, reconnectServer: registry.reconnectServer };
});

import { ProjectsShell } from '../../../../src/react/features/projects-shell/ProjectsShell';
import { OUTDATED_SERVER_MESSAGE } from '../../../../src/react/repos/remoteWorkspaceAggregation';

const failure = (message: string, outdated: boolean) => ({ serverId: 'arm', serverLabel: 'ubuntu-arm', baseUrl: 'http://arm', message, outdated });
const offlineFailure = (serverId: string, serverLabel: string) => ({
    serverId, serverLabel, baseUrl: `http://${serverId}`, message: 'server is offline', outdated: false, unreachable: true,
});

describe('ProjectsShell — remote server whose project list failed', () => {
    afterEach(() => {
        window.location.hash = '';
        repos.remoteFailures = [];
        repos.remoteGroupWorkspaces = [];
        repos.fetchRepos.mockClear();
        registry.reconnectServer.mockReset().mockResolvedValue({ serverId: 'arm', kind: 'ssh', status: 'online' });
        resetRemoteConnectionStoreForTests();
        vi.useRealTimers();
    });

    it('keeps the server in the sidebar and on the Projects page with the error and a Retry', () => {
        repos.remoteFailures = [failure(OUTDATED_SERVER_MESSAGE, true)];
        window.location.hash = '#projects';
        render(<ProjectsShell onAdminOpen={vi.fn()} />);

        const sidebarSection = screen.getAllByTestId('projects-section').find(s => s.getAttribute('data-remote') === 'true')!;
        expect(within(sidebarSection).getByText('ubuntu-arm (remote)')).toBeTruthy();
        expect(within(sidebarSection).getByTestId('projects-section-error').textContent).toContain(OUTDATED_SERVER_MESSAGE);

        const page = screen.getByTestId('projects-list-view');
        expect(within(page).getByText('ubuntu-arm (remote)')).toBeTruthy();
        expect(within(page).getByTestId('projects-section-error').textContent).toContain(OUTDATED_SERVER_MESSAGE);
        expect(within(page).queryByTestId('projects-list-empty')).toBeNull();

        fireEvent.click(within(sidebarSection).getByTestId('projects-section-retry'));
        fireEvent.click(within(page).getByTestId('projects-section-retry'));
        expect(repos.fetchRepos).toHaveBeenCalledTimes(2);
    });

    it('shows the real error when the failure is not a missing RPC', () => {
        repos.remoteFailures = [failure('database is locked', false)];
        window.location.hash = '#projects';
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        const errors = screen.getAllByTestId('projects-section-error');
        expect(errors).toHaveLength(2);
        for (const error of errors) {
            expect(error.textContent).toContain('database is locked');
            expect(error.textContent).not.toContain('older');
        }
    });

    it('shows no remote section when nothing failed', () => {
        window.location.hash = '#projects';
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        expect(screen.queryByTestId('projects-section-error')).toBeNull();
        expect(screen.getByTestId('projects-list-empty')).toBeTruthy();
    });

    it('reconnects the selected SSH server by id', async () => {
        repos.remoteFailures = [offlineFailure('arm', 'ubuntu-arm'), offlineFailure('yt', 'yt-dt')];
        setRemoteServerStatuses([
            { serverId: 'arm', label: 'ubuntu-arm', status: 'offline', kind: 'ssh', lastError: 'SSH connection failed' },
            { serverId: 'yt', label: 'yt-dt', status: 'offline', kind: 'devtunnel' },
        ]);
        window.location.hash = '#projects';
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        fireEvent.click(screen.getAllByTestId('projects-section-retry')[0]);
        await waitFor(() => expect(registry.reconnectServer).toHaveBeenCalledOnce());
        expect(registry.reconnectServer).toHaveBeenCalledWith('arm');
        expect(repos.fetchRepos).toHaveBeenCalledOnce();
    });

    it('does not reconnect URL servers', async () => {
        repos.remoteFailures = [offlineFailure('url-server', 'URL server')];
        setRemoteServerStatuses([{ serverId: 'url-server', label: 'URL server', status: 'offline', kind: 'url' }]);
        window.location.hash = '#projects';
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        fireEvent.click(screen.getAllByTestId('projects-section-retry')[0]);
        await waitFor(() => expect(repos.fetchRepos).toHaveBeenCalledOnce());
        expect(registry.reconnectServer).not.toHaveBeenCalled();
    });

    it('does not restart a server that is already connecting', async () => {
        repos.remoteFailures = [offlineFailure('arm', 'ubuntu-arm')];
        setRemoteServerStatuses([{ serverId: 'arm', label: 'ubuntu-arm', status: 'connecting', kind: 'ssh' }]);
        window.location.hash = '#projects';
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        fireEvent.click(screen.getAllByTestId('projects-section-retry')[0]);
        await waitFor(() => expect(repos.fetchRepos).toHaveBeenCalledOnce());
        expect(registry.reconnectServer).not.toHaveBeenCalled();
    });

    it('reconnects when the live status is failed even if the project still says connecting', async () => {
        repos.remoteGroupWorkspaces = [{
            id: 'group-r', name: 'Remote project', virtual: true, baseUrl: 'http://arm',
            remote: { serverId: 'arm', serverLabel: 'ubuntu-arm', connection: 'connecting' },
        }];
        setRemoteServerStatuses([{ serverId: 'arm', label: 'ubuntu-arm', status: 'failed', kind: 'ssh' }]);
        window.location.hash = '#projects';
        render(<ProjectsShell onAdminOpen={vi.fn()} />);
        fireEvent.click(screen.getAllByTestId('projects-section-retry')[0]);
        await waitFor(() => expect(registry.reconnectServer).toHaveBeenCalledWith('arm'));
    });

    it('shares one in-flight reconnect between duplicate notes and keeps both pending', async () => {
        let resolveReconnect!: (result: { serverId: string; kind: 'ssh'; status: 'online' }) => void;
        const reconnecting = new Promise<{ serverId: string; kind: 'ssh'; status: 'online' }>(resolve => { resolveReconnect = resolve; });
        registry.reconnectServer.mockReturnValue(reconnecting);
        repos.remoteFailures = [offlineFailure('arm', 'ubuntu-arm')];
        setRemoteServerStatuses([{ serverId: 'arm', label: 'ubuntu-arm', status: 'offline', kind: 'ssh' }]);
        window.location.hash = '#projects';
        render(<ProjectsShell onAdminOpen={vi.fn()} />);

        const retry = screen.getAllByTestId('projects-section-retry')[0];
        act(() => {
            fireEvent.click(retry);
            fireEvent.click(retry);
        });
        await waitFor(() => expect(registry.reconnectServer).toHaveBeenCalledOnce());
        expect(screen.getAllByText('Reconnecting…')).toHaveLength(2);
        expect(repos.fetchRepos).not.toHaveBeenCalled();

        await act(async () => {
            resolveReconnect({ serverId: 'arm', kind: 'ssh', status: 'online' });
            await reconnecting;
        });
        expect(repos.fetchRepos).toHaveBeenCalledOnce();
    });
});
