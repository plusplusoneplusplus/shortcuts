import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';

const fetchRemoteServers = vi.fn(async () => [{ id: 'r1', label: 'R1', kind: 'url', url: 'http://r1', status: 'connected' }]);
vi.mock('../../../../src/react/utils/serverRegistry', () => ({ fetchRemoteServers: () => fetchRemoteServers() }));
vi.mock('../../../../src/react/api/cocClient', () => ({ getSpaCocClient: () => ({}) }));

import {
    REMOTE_CONNECTION_POLL_MS,
    REMOTE_CONNECTION_SIGNALLED_POLL_MS,
    RemoteConnectionPoller,
} from '../../../../src/react/features/remote-shell/RemoteConnectionPoller';
import { remoteServerStateForApiBase, resetRemoteConnectionStoreForTests } from '../../../../src/react/features/remote-shell/remoteConnectionStatus';
import { emitServerChange, serverChangesFake } from '../../../helpers/server-changes';

async function advance(ms: number): Promise<void> {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

describe('RemoteConnectionPoller server signals', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        fetchRemoteServers.mockClear();
        serverChangesFake.reset();
        resetRemoteConnectionStoreForTests();
    });
    afterEach(() => {
        vi.useRealTimers();
        serverChangesFake.reset();
    });

    it('knows the tunnel address of a failed SSH server that has no effectiveUrl', async () => {
        fetchRemoteServers.mockResolvedValueOnce([{ id: 'yt', label: 'yt-dt', kind: 'ssh', host: 'yt', localPort: 14000, status: 'failed' }] as never);
        render(<RemoteConnectionPoller />);
        await advance(0);
        expect(remoteServerStateForApiBase('http://127.0.0.1:14000/api')).toBe('down');
        expect(remoteServerStateForApiBase('http://127.0.0.1:14001/api')).toBe('unknown');
    });

    it('polls every interval when the server does not signal', async () => {
        render(<RemoteConnectionPoller />);
        await advance(0);
        expect(fetchRemoteServers).toHaveBeenCalledTimes(1);
        await advance(REMOTE_CONNECTION_POLL_MS);
        expect(fetchRemoteServers).toHaveBeenCalledTimes(2);
    });

    it('re-reads on a servers signal and skips interval polls while live', async () => {
        serverChangesFake.live = true;
        render(<RemoteConnectionPoller />);
        await advance(0);
        expect(fetchRemoteServers).toHaveBeenCalledTimes(1);
        await advance(REMOTE_CONNECTION_POLL_MS * 2);
        expect(fetchRemoteServers).toHaveBeenCalledTimes(1);

        await act(async () => { emitServerChange('servers'); });
        await advance(0);
        expect(fetchRemoteServers).toHaveBeenCalledTimes(2);
    });

    it('still runs the safety re-read while live', async () => {
        serverChangesFake.live = true;
        render(<RemoteConnectionPoller />);
        await advance(0);
        await advance(REMOTE_CONNECTION_SIGNALLED_POLL_MS + REMOTE_CONNECTION_POLL_MS);
        expect(fetchRemoteServers).toHaveBeenCalledTimes(2);
    });

    it('stops listening on unmount', async () => {
        const { unmount } = render(<RemoteConnectionPoller />);
        await advance(0);
        unmount();
        expect(serverChangesFake.listeners.get('servers')?.size ?? 0).toBe(0);
    });
});
