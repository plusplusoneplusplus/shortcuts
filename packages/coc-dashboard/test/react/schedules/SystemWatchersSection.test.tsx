import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { Trigger } from '@plusplusoneplusplus/coc-client';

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

vi.mock('../../../src/react/repos/cloneRouting', () => ({
    useCocClient: () => ({ triggers: triggersApi, events: { connect } }),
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
        triggersApi.list.mockResolvedValue([trigger('ci'), trigger('rule', { processId: 'p2', binding, event: wake })]);
        triggersApi.pause.mockResolvedValue({});
        triggersApi.removeSentinelTodo.mockResolvedValue({});
    });

    it('lists CI auto-fix and Sentinel rules from every chat, with chat links', async () => {
        render(<SystemWatchersSection workspaceId="ws" />);
        expect(await screen.findByTestId('automation-item-trigger:ci')).toBeTruthy();
        expect(triggersApi.list).toHaveBeenCalledWith('ws', { includeSentinel: true });
        expect(screen.getByTestId('system-watchers-group-pr-watches').textContent).toContain('Auto-fix CI on PR #7');
        expect(screen.getByTestId('system-watchers-group-sentinel-rules')).toBeTruthy();
        expect(screen.getByTestId('system-watchers-count').textContent).toBe('2');
        expect(screen.getByTestId('automation-chat-trigger:rule').getAttribute('href')).toBe('#repos/ws/chats/p2');
    });

    it('pauses a CI monitor through the workspace route', async () => {
        render(<SystemWatchersSection workspaceId="ws" />);
        fireEvent.click(await screen.findByTestId('automation-pause-trigger:ci'));
        await waitFor(() => expect(triggersApi.pause).toHaveBeenCalledWith('ws', 'ci'));
    });

    it('deletes a Sentinel rule through its chat with its revision', async () => {
        render(<SystemWatchersSection workspaceId="ws" />);
        fireEvent.click(await screen.findByTestId('automation-delete-trigger:rule'));
        fireEvent.click(screen.getByTestId('automation-confirm-delete-trigger:rule'));
        await waitFor(() => expect(triggersApi.removeSentinelTodo).toHaveBeenCalledWith('ws', 'p2', 'rule', 3));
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
});

describe('isWatcherEvent', () => {
    it('accepts trigger and Sentinel events for this workspace only', () => {
        expect(isWatcherEvent({ type: 'trigger-updated', workspaceId: 'ws' }, 'ws')).toBe(true);
        expect(isWatcherEvent({ type: 'sentinel-todos-changed' }, 'ws')).toBe(true);
        expect(isWatcherEvent({ type: 'trigger-updated', workspaceId: 'other' }, 'ws')).toBe(false);
        expect(isWatcherEvent({ type: 'cron-updated', workspaceId: 'ws' }, 'ws')).toBe(false);
        expect(watcherChatHref('a b', 'p/1')).toBe('#repos/a%20b/chats/p%2F1');
    });
});
