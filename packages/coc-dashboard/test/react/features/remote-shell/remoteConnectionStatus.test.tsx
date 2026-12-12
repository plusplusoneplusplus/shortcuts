import { describe, it, expect, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import {
    connectionDotLabel,
    deriveConnectionDot,
    getRemoteConnection,
    resetRemoteConnectionStoreForTests,
    setRemoteServerStatuses,
    setRemoteSocketState,
} from '../../../../src/react/features/remote-shell/remoteConnectionStatus';
import { RemoteStatusDot } from '../../../../src/react/features/remote-shell/RemoteStatusDot';

describe('deriveConnectionDot', () => {
    it('maps registry status and live link to green / yellow / red states', () => {
        expect(deriveConnectionDot('online', undefined)).toBe('connected');
        expect(deriveConnectionDot('online', 'open')).toBe('connected');
        expect(deriveConnectionDot('online', 'dropped')).toBe('reconnecting');
        expect(deriveConnectionDot('connecting', undefined)).toBe('connecting');
        expect(deriveConnectionDot('idle', 'open')).toBe('connecting');
        expect(deriveConnectionDot(undefined, undefined)).toBe('connecting');
        expect(deriveConnectionDot('offline', 'open')).toBe('offline');
        expect(deriveConnectionDot('failed', undefined)).toBe('offline');
    });

    it('labels every state', () => {
        expect(['connected', 'connecting', 'reconnecting', 'offline'].map(d => connectionDotLabel(d as never)))
            .toEqual(['Connected', 'Connecting…', 'Reconnecting…', 'Offline']);
    });
});

describe('remote connection store', () => {
    beforeEach(() => resetRemoteConnectionStoreForTests());

    it('reports whether a poll changed any status', () => {
        expect(setRemoteServerStatuses([{ serverId: 'a', label: 'arm', status: 'connecting' }])).toBe(true);
        expect(setRemoteServerStatuses([{ serverId: 'a', label: 'arm', status: 'connecting' }])).toBe(false);
        // A label change re-renders but is not a status change.
        expect(setRemoteServerStatuses([{ serverId: 'a', label: 'ARM', status: 'connecting' }])).toBe(false);
        expect(setRemoteServerStatuses([{ serverId: 'a', label: 'ARM', status: 'online' }])).toBe(true);
        expect(setRemoteServerStatuses([])).toBe(true);
    });

    it('prefers the registry over the fallback and folds in the live link by base URL', () => {
        expect(getRemoteConnection('a', { status: 'offline' }).dot).toBe('offline');
        setRemoteServerStatuses([{ serverId: 'a', label: 'arm', status: 'online', baseUrl: 'http://127.0.0.1:4100/' }]);
        expect(getRemoteConnection('a', { status: 'offline' })).toEqual({ dot: 'connected', label: 'arm' });
        setRemoteSocketState('http://127.0.0.1:4100', 'dropped');
        expect(getRemoteConnection('a').dot).toBe('reconnecting');
        setRemoteSocketState('http://127.0.0.1:4100', 'open');
        expect(getRemoteConnection('a').dot).toBe('connected');
        setRemoteSocketState('http://127.0.0.1:4100', undefined);
        expect(getRemoteConnection('a').dot).toBe('connected');
    });
});

describe('RemoteStatusDot', () => {
    beforeEach(() => resetRemoteConnectionStoreForTests());

    it('renders the state with hover text and updates live', () => {
        render(<RemoteStatusDot serverId="a" fallbackStatus="connecting" showText />);
        const dot = screen.getByTestId('remote-status-dot');
        expect(dot.getAttribute('data-state')).toBe('connecting');
        expect(dot.getAttribute('title')).toBe('Connecting…');
        act(() => { setRemoteServerStatuses([{ serverId: 'a', label: 'ubuntu-arm', status: 'online', baseUrl: 'http://x' }]); });
        expect(dot.getAttribute('data-state')).toBe('connected');
        expect(dot.getAttribute('title')).toBe('ubuntu-arm: Connected');
        expect(dot.textContent).toBe('Connected');
        act(() => { setRemoteSocketState('http://x', 'dropped'); });
        expect(dot.getAttribute('data-state')).toBe('reconnecting');
        act(() => { setRemoteServerStatuses([{ serverId: 'a', label: 'ubuntu-arm', status: 'failed' }]); });
        expect(dot.getAttribute('data-state')).toBe('offline');
        expect(screen.getByRole('img').getAttribute('aria-label')).toBe('ubuntu-arm: Offline');
    });
});
