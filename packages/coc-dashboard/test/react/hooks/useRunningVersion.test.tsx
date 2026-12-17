import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CocClient } from '../../../src/react/api/coc-client';
import { useRunningVersion } from '../../../src/react/hooks/useRunningVersion';

const { getServer, targetOf } = vi.hoisted(() => ({ getServer: vi.fn(), targetOf: vi.fn() }));
vi.mock('../../../src/react/api/rpc', () => ({
    rpcTargetOf: targetOf,
    createRpcClient: () => ({ getServer }),
}));

const local = new CocClient();
const remote = new CocClient({ baseUrl: 'http://remote.test' });
const info = (version: string) => ({ server: { version, commit: 'abc123def' } });

beforeEach(() => {
    getServer.mockReset().mockResolvedValue(info('8.7.6'));
    targetOf.mockReset();
});
afterEach(() => {
    delete (window as { cocDesktop?: unknown }).cocDesktop;
});

describe('running version provenance', () => {
    it('refreshes both consumers on reconnect and visibility, not from a bundle value', async () => {
        const { result, rerender } = renderHook(({ connection }) => ({
            admin: useRunningVersion(local, connection),
            sidebar: useRunningVersion(local, connection),
        }), { initialProps: { connection: 'open' as 'open' | 'reconnecting' } });
        await waitFor(() => expect(result.current.sidebar.versionInfo?.version).toBe('8.7.6'));
        expect(result.current.admin.versionInfo).toEqual(result.current.sidebar.versionInfo);
        expect(getServer).toHaveBeenCalledWith({ readMask: { paths: ['version', 'commit'] } });
        getServer.mockResolvedValue(info('8.7.7'));
        rerender({ connection: 'reconnecting' });
        rerender({ connection: 'open' });
        await waitFor(() => expect(result.current.admin.versionInfo?.version).toBe('8.7.7'));
        expect(result.current.sidebar.versionInfo?.version).toBe('8.7.7');
        getServer.mockResolvedValue(info('8.7.8'));
        act(() => document.dispatchEvent(new Event('visibilitychange')));
        await waitFor(() => expect(result.current.sidebar.versionInfo?.version).toBe('8.7.8'));
        expect(result.current.admin.versionInfo?.version).toBe('8.7.8');
    });

    it('discards late replies from a different selected server', async () => {
        let finish!: (value: ReturnType<typeof info>) => void;
        getServer.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const { result, rerender } = renderHook(({ client }) => useRunningVersion(client), { initialProps: { client: local } });
        getServer.mockResolvedValue(info('9.0.0-beta.1'));
        rerender({ client: remote });
        await waitFor(() => expect(result.current.versionInfo?.version).toBe('9.0.0-beta.1'));
        await act(async () => finish(info('8.7.6')));
        expect(result.current.versionInfo?.version).toBe('9.0.0-beta.1');
        expect(targetOf).toHaveBeenLastCalledWith(remote);
    });

    it('clears stale identity and exposes read failures', async () => {
        const { result, rerender } = renderHook(({ connection }) => useRunningVersion(local, connection), {
            initialProps: { connection: 'open' as 'open' | 'reconnecting' },
        });
        await waitFor(() => expect(result.current.versionInfo).not.toBeNull());
        getServer.mockRejectedValue(new Error('Server offline'));
        rerender({ connection: 'reconnecting' });
        await waitFor(() => expect(result.current.versionError).toContain('Server offline'));
        expect(result.current.versionInfo).toBeNull();
    });

    it('keeps the desktop app version separate from an attached or remote server', async () => {
        (window as { cocDesktop?: unknown }).cocDesktop = { getAppVersion: vi.fn().mockResolvedValue('10.0.0') };
        const { result } = renderHook(() => useRunningVersion(remote));
        await waitFor(() => expect(result.current.desktopVersion).toBe('10.0.0'));
        expect(result.current.versionInfo?.version).toBe('8.7.6');
    });
});
