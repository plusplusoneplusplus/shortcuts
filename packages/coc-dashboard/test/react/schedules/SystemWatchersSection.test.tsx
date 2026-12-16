import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { Trigger } from '@plusplusoneplusplus/coc-shared/coc';

const triggersApi = {
    list: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    delete: vi.fn(),
    pauseSentinelTodo: vi.fn(),
    resumeSentinelTodo: vi.fn(),
    removeSentinelTodo: vi.fn(),
};
const connect = vi.fn(() => ({ close: vi.fn() }));
const client = { triggers: triggersApi, events: { connect } };

vi.mock('../../../src/react/repos/cloneRouting', () => ({
    useCocClient: () => client,
}));

vi.mock('../../../src/react/utils/format', () => ({
    formatRelativeTime: (d: string) => `rel:${d}`,
}));

import { SystemWatchersSection, isWatcherEvent, watcherChatHref } from '../../../src/react/features/schedules/SystemWatchersSection';

const trigger = (id: string, overrides: Partial<Trigger> = {}) => ({
    id, workspaceId: 'ws', processId: 'p1', status: 'active',
    event: { type: 'condition-monitor', monitor: 'ci-failure', originId: 'o', prId: '7', pollIntervalMs: 60_000, lastSeenChecks: {} },
    action: { type: 'send-message', processId: 'p1', prompt: '', mode: 'autopilot' },
    inFlight: false, createdAt: '2026-12-10T00:00:00Z', expiresAt: null, lastTickAt: null, nextTickAt: null, revision: 3, ...overrides,
}) as Trigger;
const binding = { kind: 'sentinel-todo' as const, itemId: 'i', armedBy: 'user' as const, armedAt: '2026-12-10T00:00:00Z' };
const wake = { type: 'date-time' as const, firesAt: '2099-01-01T00:00:00Z', timeZone: 'UTC' };

describe('SystemWatchersSection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        triggersApi.list.mockResolvedValue([trigger('ci'), trigger('ci2', { processId: 'p2' }), trigger('rule', { processId: 'p2', binding, event: wake })]);
        triggersApi.pause.mockResolvedValue({});
        triggersApi.removeSentinelTodo.mockResolvedValue({});
    });

    it('lists CI auto-fix from every chat, with chat links, and no bound rules', async () => {
        render(<SystemWatchersSection workspaceId="ws" />);
        expect(await screen.findByTestId('automation-item-trigger:ci')).toBeTruthy();
        expect(triggersApi.list).toHaveBeenCalledWith('ws');
        expect(screen.getByTestId('system-watchers-group-pr-watches').textContent).toContain('Auto-fix CI on PR #7');
        expect(screen.queryByTestId('automation-item-trigger:rule')).toBeNull();
        expect(screen.getByTestId('system-watchers-count').textContent).toBe('2');
        expect(screen.getByTestId('automation-chat-trigger:ci2').getAttribute('href')).toBe('#repos/ws/chats/p2');
    });

    it('pauses a CI monitor through the workspace route', async () => {
        render(<SystemWatchersSection workspaceId="ws" />);
        fireEvent.click(await screen.findByTestId('automation-pause-trigger:ci'));
        await waitFor(() => expect(triggersApi.pause).toHaveBeenCalledWith('ws', 'ci'));
    });

    it('says when nothing is running and shows read errors', async () => {
        triggersApi.list.mockResolvedValueOnce([]);
        const { unmount } = render(<SystemWatchersSection workspaceId="ws" />);
        expect(await screen.findByTestId('system-watchers-empty')).toBeTruthy();
        unmount();
        triggersApi.list.mockRejectedValueOnce(new Error('boom'));
        render(<SystemWatchersSection workspaceId="ws" />);
        expect((await screen.findByRole('alert')).textContent).toBe('boom');
    });

    it('collapses', async () => {
        render(<SystemWatchersSection workspaceId="ws" />);
        await screen.findByTestId('automation-item-trigger:ci');
        fireEvent.click(screen.getByTestId('system-watchers-header'));
        expect(screen.queryByTestId('automation-item-trigger:ci')).toBeNull();
    });

    it('keeps its subscription through renders and closes it on workspace change and unmount', async () => {
        const { rerender, unmount } = render(<SystemWatchersSection workspaceId="ws" />);
        await screen.findByTestId('automation-item-trigger:ci');
        fireEvent.click(screen.getByTestId('system-watchers-header'));
        rerender(<SystemWatchersSection workspaceId="ws" />);
        expect(triggersApi.list).toHaveBeenCalledTimes(1);
        expect(connect).toHaveBeenCalledTimes(1);
        const firstConnection = connect.mock.results[0].value;
        expect(firstConnection.close).not.toHaveBeenCalled();

        rerender(<SystemWatchersSection workspaceId="other" />);
        await waitFor(() => expect(triggersApi.list).toHaveBeenLastCalledWith('other'));
        expect(connect).toHaveBeenCalledTimes(2);
        expect(firstConnection.close).toHaveBeenCalledTimes(1);
        const secondConnection = connect.mock.results[1].value;
        unmount();
        expect(secondConnection.close).toHaveBeenCalledTimes(1);
    });
});

describe('isWatcherEvent', () => {
    it('accepts trigger events for this workspace only', () => {
        expect(isWatcherEvent({ type: 'trigger-updated', workspaceId: 'ws' }, 'ws')).toBe(true);
        expect(isWatcherEvent({ type: 'sentinel-todos-changed' }, 'ws')).toBe(false);
        expect(isWatcherEvent({ type: 'trigger-updated', workspaceId: 'other' }, 'ws')).toBe(false);
        expect(isWatcherEvent({ type: 'cron-updated', workspaceId: 'ws' }, 'ws')).toBe(false);
        expect(watcherChatHref('a b', 'p/1')).toBe('#repos/a%20b/chats/p%2F1');
    });
});
