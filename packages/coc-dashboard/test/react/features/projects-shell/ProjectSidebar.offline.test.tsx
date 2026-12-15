/**
 * A remote server that stops answering: its sidebar section says so in plain
 * words (never the raw browser error), keeps its last known projects dimmed,
 * and a short blip does not change anything.
 *
 * @vitest-environment jsdom
 */

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectSidebar } from '../../../../src/react/features/projects-shell/ProjectSidebar';
import { buildProjectSections, splitProjects } from '../../../../src/react/features/projects-shell/projectsModel';
import {
    resetRemoteConnectionStoreForTests, setRemoteReachability, setRemoteServerStatuses,
} from '../../../../src/react/features/remote-shell/remoteConnectionStatus';

const arm = (connection: 'online' | 'offline') => ({
    id: 'group-r', name: 'Remote project', virtual: true, baseUrl: 'http://arm',
    remote: { serverId: 'arm', serverLabel: 'ubuntu-arm', connection, offline: connection === 'offline' },
});
const unreachable = { serverId: 'arm', serverLabel: 'ubuntu-arm', baseUrl: 'http://arm', message: "Can't reach ubuntu-arm", outdated: false, unreachable: true };

function sections(failure?: typeof unreachable, connection: 'online' | 'offline' = 'offline') {
    return splitProjects(buildProjectSections([{ id: 'group-p', name: 'Local project', virtual: true }], [arm(connection)], failure ? [failure] : [])).projectSections;
}

function renderSidebar(projectSections: ReturnType<typeof sections>, onRetryProjects: () => void | Promise<void> = vi.fn()) {
    return render(<ProjectSidebar projectSections={projectSections} repos={[]} recents={[]} onRetryProjects={onRetryProjects}
        route={{ kind: 'chat', selectionId: 'global-workspace-00', taskId: 'x' }} activeSelectionId={null} inboxCount={0}
        pinned={[]} onTogglePin={vi.fn()} onNewProject={vi.fn()} />);
}

const serverSection = () => screen.getAllByTestId('projects-section')[1];

beforeEach(() => {
    window.localStorage.clear();
    resetRemoteConnectionStoreForTests();
    vi.useFakeTimers();
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('ProjectSidebar — offline server', () => {
    it('says "Can\'t reach ubuntu-arm" with Try again, keeps the projects dimmed, and shows no raw error', () => {
        setRemoteServerStatuses([{ serverId: 'arm', label: 'ubuntu-arm', status: 'online', baseUrl: 'http://arm' }]);
        setRemoteReachability('arm', false);
        const onRetry = vi.fn();
        renderSidebar(sections(unreachable), onRetry);
        const section = serverSection();
        expect(within(section).getByRole('alert').textContent).toContain("Can't reach ubuntu-arm");
        expect(section.textContent).not.toMatch(/failed to fetch/i);
        expect(within(section).getByTestId('remote-status-dot').getAttribute('data-state')).toBe('offline');
        expect(within(section).getByRole('img').getAttribute('aria-label')).toBe('ubuntu-arm: Offline');
        const row = within(section).getByTestId('projects-project-row');
        expect(row.textContent).toContain('Remote project');
        expect(row.closest('[class*="opacity-60"]') ?? row.querySelector('[class*="opacity-60"]')).toBeTruthy();
        fireEvent.click(within(section).getByRole('button', { name: 'Try again' }));
        expect(onRetry).toHaveBeenCalledOnce();
    });

    it('shows Reconnecting… while a try runs, then goes back to the message', async () => {
        setRemoteReachability('arm', false);
        let finish!: () => void;
        renderSidebar(sections(unreachable), () => new Promise<void>(resolve => { finish = resolve; }));
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
        expect(within(serverSection()).getByText('Reconnecting…')).toBeTruthy();
        expect(within(serverSection()).getByTestId('remote-status-dot').getAttribute('data-state')).toBe('reconnecting');
        await act(async () => { finish(); });
        expect(within(serverSection()).getByText(/Can't reach ubuntu-arm/)).toBeTruthy();
    });

    it('explains an offline server with no read error the same way (registry says offline)', () => {
        setRemoteServerStatuses([{ serverId: 'arm', label: 'ubuntu-arm', status: 'offline', baseUrl: 'http://arm' }]);
        renderSidebar(sections());
        expect(within(serverSection()).getByRole('alert').textContent).toContain("Can't reach ubuntu-arm");
    });

    it('recovers without a reload when the server answers again', () => {
        setRemoteServerStatuses([{ serverId: 'arm', label: 'ubuntu-arm', status: 'offline', baseUrl: 'http://arm' }]);
        const view = renderSidebar(sections());
        setRemoteServerStatuses([{ serverId: 'arm', label: 'ubuntu-arm', status: 'online', baseUrl: 'http://arm' }]);
        view.rerender(<ProjectSidebar projectSections={sections(undefined, 'online')} repos={[]} recents={[]}
            route={{ kind: 'chat', selectionId: 'global-workspace-00', taskId: 'x' }} activeSelectionId={null} inboxCount={0}
            pinned={[]} onTogglePin={vi.fn()} onNewProject={vi.fn()} />);
        const section = serverSection();
        expect(within(section).queryByRole('alert')).toBeNull();
        expect(within(section).getByTestId('remote-status-dot').getAttribute('data-state')).toBe('connected');
    });

    it('ignores a blip shorter than 5 seconds', () => {
        setRemoteServerStatuses([{ serverId: 'arm', label: 'ubuntu-arm', status: 'online', baseUrl: 'http://arm' }]);
        renderSidebar(sections(undefined, 'online'));
        const state = () => within(serverSection()).getByTestId('remote-status-dot').getAttribute('data-state');
        expect(state()).toBe('connected');
        act(() => { setRemoteReachability('arm', false); });
        act(() => { vi.advanceTimersByTime(4000); });
        expect(state()).toBe('connected');
        expect(within(serverSection()).queryByRole('alert')).toBeNull();
        act(() => { setRemoteReachability('arm', true); });
        act(() => { vi.advanceTimersByTime(10_000); });
        expect(state()).toBe('connected');
        expect(within(serverSection()).queryByRole('alert')).toBeNull();
    });

    it('shows the offline state once the outage lasts 5 seconds', () => {
        setRemoteServerStatuses([{ serverId: 'arm', label: 'ubuntu-arm', status: 'online', baseUrl: 'http://arm' }]);
        renderSidebar(sections(undefined, 'online'));
        act(() => { setRemoteReachability('arm', false); });
        act(() => { vi.advanceTimersByTime(5100); });
        expect(within(serverSection()).getByTestId('remote-status-dot').getAttribute('data-state')).toBe('offline');
        expect(within(serverSection()).getByRole('alert').textContent).toContain("Can't reach ubuntu-arm");
    });
});
