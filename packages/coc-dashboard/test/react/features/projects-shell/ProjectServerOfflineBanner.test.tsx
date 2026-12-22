/**
 * @vitest-environment jsdom
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectServerOfflineBanner, RemoteSectionBoundary, ServerOfflineNote } from '../../../../src/react/features/projects-shell/RemoteSectionStatus';
import { plainNetworkMessage } from '../../../../src/react/features/remote-shell/networkError';
import { resetRemoteConnectionStoreForTests, setRemoteServerStatuses } from '../../../../src/react/features/remote-shell/remoteConnectionStatus';

const project = { serverId: 'arm', serverLabel: 'ubuntu-arm', baseUrl: 'http://arm', connection: 'online' as const };
const status = (s: 'online' | 'offline' | 'failed', lastError?: string) => setRemoteServerStatuses([{
    serverId: 'arm', label: 'ubuntu-arm', status: s, baseUrl: 'http://arm', kind: 'ssh', ...(lastError ? { lastError } : {}),
}]);

beforeEach(() => { resetRemoteConnectionStoreForTests(); vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('ProjectServerOfflineBanner', () => {
    it('says the server is offline and the page shows what was loaded before, with Try again', async () => {
        status('offline');
        let finishRetry!: () => void;
        const pendingRetry = new Promise<void>(resolve => { finishRetry = resolve; });
        const onRetry = vi.fn(() => pendingRetry);
        render(<ProjectServerOfflineBanner project={project} onRetry={onRetry} />);
        expect(screen.getByRole('alert').textContent).toContain("Can't reach ubuntu-arm");
        expect(screen.getByRole('alert').textContent).toContain('what was loaded before');
        act(() => fireEvent.click(screen.getByRole('button', { name: 'Try again' })));
        expect(onRetry).toHaveBeenCalledOnce();
        expect(onRetry).toHaveBeenCalledWith('arm');
        expect(screen.getByRole('alert').textContent).toContain('Reconnecting…');
        await act(async () => { finishRetry(); await pendingRetry; });
    });

    it('shows nothing for a local project, a reachable server, or an outage under 5 seconds', () => {
        status('online');
        const view = render(<ProjectServerOfflineBanner project={project} />);
        expect(screen.queryByRole('alert')).toBeNull();
        act(() => status('offline'));
        act(() => { vi.advanceTimersByTime(4000); });
        expect(screen.queryByRole('alert')).toBeNull();
        act(() => { vi.advanceTimersByTime(1500); });
        expect(screen.getByRole('alert')).toBeTruthy();
        act(() => status('online'));
        expect(screen.queryByRole('alert')).toBeNull();
        view.rerender(<ProjectServerOfflineBanner project={{ serverLabel: 'x' }} />);
        expect(screen.queryByRole('alert')).toBeNull();
    });

    it('shows the failed reconnect reason and a link to the Servers page', async () => {
        status('failed', 'SSH connection refused');
        const onRetry = vi.fn().mockRejectedValue(new Error('SSH handshake failed'));
        render(<ProjectServerOfflineBanner project={project} onRetry={onRetry} />);
        expect(screen.getByRole('alert').textContent).toContain('SSH connection refused');
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); await Promise.resolve(); });
        expect(screen.getByRole('alert').textContent).toContain('SSH handshake failed');
        expect(screen.getByRole('link', { name: 'Servers page' }).getAttribute('href')).toBe('#servers');
    });

    it('clears a retry error after recovery even if the banner is unmounted', async () => {
        status('failed');
        const onRetry = vi.fn().mockRejectedValue(new Error('Failure A'));
        const view = render(<ProjectServerOfflineBanner project={project} onRetry={onRetry} />);
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); await Promise.resolve(); });
        expect(screen.getByRole('alert').textContent).toContain('Failure A');
        view.unmount();
        act(() => status('online'));
        act(() => status('failed', 'Failure B'));
        render(<ProjectServerOfflineBanner project={project} onRetry={onRetry} />);
        expect(screen.getByRole('alert').textContent).toContain('Failure B');
        expect(screen.getByRole('alert').textContent).not.toContain('Failure A');
        act(() => status('failed'));
        expect(screen.getByRole('alert').textContent).not.toContain('Failure A');
    });

    it('prefers a newer registry error over the error from the last attempt', async () => {
        status('failed', 'Old registry error');
        const onRetry = vi.fn().mockRejectedValue(new Error('Failure A'));
        render(<ProjectServerOfflineBanner project={project} onRetry={onRetry} />);
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); await Promise.resolve(); });
        expect(screen.getByRole('alert').textContent).toContain('Failure A');
        act(() => status('failed', 'New registry error'));
        expect(screen.getByRole('alert').textContent).toContain('New registry error');
        expect(screen.getByRole('alert').textContent).not.toContain('Failure A');
    });

    it('does not show an online server’s informational lastError as an offline reason', () => {
        status('online', 'Using an existing SSH tunnel.');
        const section = {
            label: 'ubuntu-arm', remote: true, serverId: 'arm', baseUrl: 'http://arm', projects: [],
            error: { message: 'unreachable', outdated: false, unreachable: true },
        };
        render(<RemoteSectionBoundary section={section} onRetry={vi.fn()}>{state =>
            <ServerOfflineNote label={section.label} state={state} />
        }</RemoteSectionBoundary>);
        expect(screen.getByRole('alert').textContent).toContain("Can't reach ubuntu-arm");
        expect(screen.getByRole('alert').textContent).not.toContain('Using an existing SSH tunnel.');
    });
});

describe('plainNetworkMessage', () => {
    it('replaces raw fetch errors and keeps real messages', () => {
        expect(plainNetworkMessage('Failed to fetch', 'ubuntu-arm')).toBe("Can't reach ubuntu-arm");
        expect(plainNetworkMessage('Load failed')).toBe("Can't reach the server");
        expect(plainNetworkMessage('database is locked')).toBe('database is locked');
        expect(plainNetworkMessage(null)).toBeNull();
    });
});
