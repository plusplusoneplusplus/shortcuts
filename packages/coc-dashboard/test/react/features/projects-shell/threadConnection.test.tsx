/**
 * Tests for Threads tab rows on a machine that is offline or connecting: the
 * row's dot turns red or yellow (like the remote status dot), and a working
 * thread on an offline machine leaves Working for an Offline group.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import { ThreadList, groupThreads, type ThreadItem } from '../../../../src/react/features/projects-shell/ThreadList';
import { isStalledByOfflineHost, threadHostState } from '../../../../src/react/features/projects-shell/threadConnection';
import { sandboxHost } from '../../../../src/react/features/projects-shell/ProjectView';
import { resetRemoteConnectionStoreForTests, setRemoteServerStatuses, setRemoteSocketState } from '../../../../src/react/features/remote-shell/remoteConnectionStatus';
import { LOCAL_SANDBOX_SERVER_ID } from '@plusplusoneplusplus/coc-shared/coc';

const arm = { serverId: 'arm', baseUrl: 'http://arm:4000' };
const item = (id: string, state: ThreadItem['state'], host?: ThreadItem['host']): ThreadItem =>
    ({ id, title: `Thread ${id}`, subtitle: '', state, activityAt: '2026-12-14T15:00:00Z', ...(host ? { host } : {}) });

beforeEach(() => resetRemoteConnectionStoreForTests());

describe('threadHostState', () => {
    it('is undefined for threads on this computer', () => {
        expect(threadHostState(undefined)).toBeUndefined();
    });

    it('trusts the listing until the registry knows the server', () => {
        expect(threadHostState({ serverId: 'arm' })).toBeUndefined();
        expect(threadHostState({ serverId: 'arm', online: false })).toBe('offline');
    });

    it('follows the live registry and socket state', () => {
        setRemoteServerStatuses([{ serverId: 'arm', label: 'ubuntu-arm', status: 'offline', baseUrl: arm.baseUrl }]);
        expect(threadHostState({ ...arm, online: true })).toBe('offline');
        setRemoteServerStatuses([{ serverId: 'arm', label: 'ubuntu-arm', status: 'connecting', baseUrl: arm.baseUrl }]);
        expect(threadHostState(arm)).toBe('connecting');
        setRemoteServerStatuses([{ serverId: 'arm', label: 'ubuntu-arm', status: 'online', baseUrl: arm.baseUrl }]);
        expect(threadHostState(arm)).toBeUndefined();
        setRemoteSocketState(arm.baseUrl, 'dropped');
        expect(threadHostState(arm)).toBe('reconnecting');
    });

    it('is offline when the listing could not read the host, even while the registry says online', () => {
        setRemoteServerStatuses([{ serverId: 'arm', label: 'ubuntu-arm', status: 'online', baseUrl: arm.baseUrl }]);
        expect(threadHostState({ serverId: 'arm', online: false })).toBe('offline');
    });
});

describe('sandboxHost', () => {
    it('names the sandbox server, or the project server for a local sandbox', () => {
        expect(sandboxHost(null, { serverId: 'arm', baseUrl: arm.baseUrl, online: false })).toEqual({ serverId: 'arm', baseUrl: arm.baseUrl, online: false });
        expect(sandboxHost(null, { serverId: LOCAL_SANDBOX_SERVER_ID })).toBeUndefined();
        expect(sandboxHost({ id: 'p', name: 'P', serverId: 'arm', baseUrl: arm.baseUrl } as never, { serverId: LOCAL_SANDBOX_SERVER_ID })).toEqual(arm);
    });
});

describe('Offline group', () => {
    it('moves working threads on an offline machine out of Working', () => {
        const rows = [
            { ...item('a', 'working'), hostState: 'offline' as const },
            { ...item('b', 'working'), hostState: 'connecting' as const },
            item('c', 'working'),
            { ...item('d', 'done'), hostState: 'offline' as const },
        ];
        expect(rows.map(r => isStalledByOfflineHost(r))).toEqual([true, false, false, false]);
        expect(groupThreads(rows, '').map(g => [g.label, g.items.map(i => i.id)])).toEqual([
            ['Working', ['b', 'c']],
            ['Offline', ['a']],
            ['Idle', ['d']],
        ]);
    });
});

describe('ThreadList host dots', () => {
    const dot = (title: string) => within(screen.getAllByTestId('projects-panel-thread-item').find(el => el.textContent?.includes(title))!).getByRole('img');

    it('shows red for an offline machine and yellow while connecting, then blue once connected', () => {
        const rows = [item('a', 'working', { ...arm, online: false }), item('b', 'working'), item('c', 'done', { ...arm, online: false })];
        const { rerender } = render(<ThreadList items={rows} taskId={null} actions={{ onOpen: vi.fn() }} />);
        expect(dot('Thread a').getAttribute('data-host-state')).toBe('offline');
        expect(dot('Thread a').getAttribute('aria-label')).toBe('Machine offline');
        expect(dot('Thread b').getAttribute('data-host-state')).toBeNull();
        // A finished thread keeps its own dot.
        expect(dot('Thread c').getAttribute('data-host-state')).toBeNull();
        expect(screen.getByText('Offline · 1')).toBeTruthy();

        // A listing that reached the host again; from then on the registry's live state counts.
        rerender(<ThreadList items={[item('a', 'working', arm), rows[1], rows[2]]} taskId={null} actions={{ onOpen: vi.fn() }} />);
        act(() => { setRemoteServerStatuses([{ serverId: 'arm', label: 'ubuntu-arm', status: 'connecting', baseUrl: arm.baseUrl }]); });
        expect(dot('Thread a').getAttribute('data-host-state')).toBe('connecting');
        expect(screen.getByText('Working · 2')).toBeTruthy();

        act(() => { setRemoteServerStatuses([{ serverId: 'arm', label: 'ubuntu-arm', status: 'online', baseUrl: arm.baseUrl }]); });
        expect(dot('Thread a').getAttribute('data-host-state')).toBeNull();
        expect(dot('Thread a').getAttribute('data-thread-stage')).toBe('working');
    });
});
