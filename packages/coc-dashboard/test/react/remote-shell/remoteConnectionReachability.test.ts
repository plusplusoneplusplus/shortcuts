import { beforeEach, describe, expect, it } from 'vitest';
import {
    getRemoteConnection, getRemoteReachability, resetRemoteConnectionStoreForTests, setRemoteReachability, setRemoteServerStatuses,
} from '../../../src/react/features/remote-shell/remoteConnectionStatus';

const online = [{ serverId: 'arm', label: 'ubuntu-arm', status: 'online' as const, baseUrl: 'http://arm' }];

beforeEach(() => resetRemoteConnectionStoreForTests());

describe('remote reachability', () => {
    it('turns the dot offline when the registry says online but the server stopped answering', () => {
        setRemoteServerStatuses(online);
        expect(getRemoteConnection('arm').dot).toBe('connected');
        setRemoteReachability('arm', false);
        expect(getRemoteConnection('arm').dot).toBe('offline');
        setRemoteReachability('arm', true);
        expect(getRemoteConnection('arm').dot).toBe('connected');
    });

    it('does not change a server the registry already marks offline or connecting', () => {
        setRemoteServerStatuses([{ ...online[0], status: 'connecting' }]);
        setRemoteReachability('arm', false);
        expect(getRemoteConnection('arm').dot).toBe('connecting');
    });

    it('forgets the flag when the server leaves the registry', () => {
        setRemoteReachability('arm', false);
        setRemoteServerStatuses([]);
        expect(getRemoteReachability('arm')).toBeUndefined();
    });
});
