/**
 * @vitest-environment jsdom
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectServerOfflineBanner } from '../../../../src/react/features/projects-shell/RemoteSectionStatus';
import { plainNetworkMessage } from '../../../../src/react/features/remote-shell/networkError';
import { resetRemoteConnectionStoreForTests, setRemoteServerStatuses } from '../../../../src/react/features/remote-shell/remoteConnectionStatus';

const project = { serverId: 'arm', serverLabel: 'ubuntu-arm', baseUrl: 'http://arm', connection: 'online' as const };
const status = (s: 'online' | 'offline', lastError?: string) => setRemoteServerStatuses([{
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
        expect(onRetry).toHaveBeenCalledWith('arm', 'online');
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
        status('offline', 'SSH connection refused');
        const onRetry = vi.fn().mockRejectedValue(new Error('SSH handshake failed'));
        render(<ProjectServerOfflineBanner project={project} onRetry={onRetry} />);
        expect(screen.getByRole('alert').textContent).toContain('SSH connection refused');
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); await Promise.resolve(); });
        expect(screen.getByRole('alert').textContent).toContain('SSH handshake failed');
        expect(screen.getByRole('link', { name: 'Servers page' }).getAttribute('href')).toBe('#servers');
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
