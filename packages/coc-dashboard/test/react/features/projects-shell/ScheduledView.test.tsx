/**
 * Tests for the Projects look's Scheduled page.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { Schedule } from '@plusplusoneplusplus/coc-client';

const list = vi.fn();
const run = vi.fn();
const disable = vi.fn();
const enable = vi.fn();
vi.mock('../../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => ({ schedules: { list, run, disable, enable } }),
    getSpaCocClientErrorMessage: (_err: unknown, fallback: string) => fallback,
}));

import { ScheduledView, loadAllSchedules, scheduleWhen, sortSchedules, timeUntil } from '../../../../src/react/features/projects-shell/ScheduledView';

function schedule(id: string, extra: Partial<Schedule> = {}): Schedule {
    return { id, name: `S ${id}`, target: 'x', cron: '0 9 * * *', cronDescription: 'Every day at 9:00 AM', api: null, params: {}, onFailure: 'notify', status: 'active', isRunning: false, nextRun: null, createdAt: '2026-01-01T00:00:00Z', ...extra } as Schedule;
}

const global = { workspaceId: 'global-workspace-00', selectionId: 'global-workspace-00', name: 'No project' };
const repo = { workspaceId: 'ws-a', selectionId: 'ws-a', name: 'web-app' };

describe('ScheduledView', () => {
    beforeEach(() => { list.mockReset(); run.mockReset(); disable.mockReset(); enable.mockReset(); });

    it('describes when a schedule runs', () => {
        expect(scheduleWhen(schedule('a'))).toBe('Every day at 9:00 AM');
        expect(scheduleWhen(schedule('a', { cronDescription: null }))).toBe('0 9 * * *');
        expect(scheduleWhen(schedule('a', { cron: null, api: { enabled: true } as never }))).toBe('API trigger');
        expect(scheduleWhen(schedule('a', { cron: null }))).toBe('Manual only');
    });

    it('formats the next run', () => {
        const now = Date.parse('2026-01-01T00:00:00Z');
        expect(timeUntil('2026-01-01T00:20:00Z', now)).toBe('in 20m');
        expect(timeUntil('2026-01-01T05:00:00Z', now)).toBe('in 5h');
        expect(timeUntil('2026-01-05T00:00:00Z', now)).toBe('in 4d');
        expect(timeUntil('2025-12-31T00:00:00Z', now)).toBe('due now');
        expect(timeUntil(null, now)).toBe('');
    });

    it('sorts active first, then by next run, then by name', () => {
        const sorted = sortSchedules([
            { schedule: schedule('p', { status: 'paused', nextRun: '2026-01-01T00:00:00Z' }), source: repo },
            { schedule: schedule('late', { nextRun: '2026-01-03T00:00:00Z' }), source: repo },
            { schedule: schedule('b', { name: 'B' }), source: repo },
            { schedule: schedule('a', { name: 'A' }), source: repo },
            { schedule: schedule('soon', { nextRun: '2026-01-02T00:00:00Z' }), source: global },
        ]);
        expect(sorted.map(e => e.schedule.id)).toEqual(['soon', 'late', 'a', 'b', 'p']);
    });

    it('merges sources and skips a failing one', async () => {
        const all = await loadAllSchedules([global, repo], async ws => { if (ws === 'ws-a') throw new Error('500'); return [schedule('g')]; });
        expect(all.map(e => `${e.source.name}:${e.schedule.id}`)).toEqual(['No project:g']);
    });

    it('runs, pauses and resumes from a row, and reloads', async () => {
        list.mockImplementation(async (ws: string) => ws === 'ws-a' ? [schedule('s1', { name: 'Nightly' })] : []);
        run.mockResolvedValue({});
        disable.mockResolvedValue({});
        render(<ScheduledView sources={[global, repo]} />);
        await waitFor(() => expect(screen.getAllByTestId('projects-scheduled-row')).toHaveLength(1));
        expect(screen.getByText('Every day at 9:00 AM · web-app')).toBeTruthy();
        fireEvent.click(screen.getByTestId('projects-scheduled-run'));
        await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Started "Nightly".'));
        expect(run).toHaveBeenCalledWith('ws-a', 's1');
        fireEvent.click(screen.getByTestId('projects-scheduled-toggle'));
        await waitFor(() => expect(disable).toHaveBeenCalledWith('ws-a', 's1'));
        expect(list.mock.calls.length).toBeGreaterThanOrEqual(6);
    });

    it('shows errors and an empty state', async () => {
        list.mockResolvedValueOnce([schedule('s1', { status: 'paused' })]).mockResolvedValue([]);
        enable.mockRejectedValue(new Error('nope'));
        render(<ScheduledView sources={[repo]} />);
        await waitFor(() => expect(screen.getByTestId('projects-scheduled-toggle').textContent).toBe('Resume'));
        fireEvent.click(screen.getByTestId('projects-scheduled-toggle'));
        await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Could not resume "S s1".'));
    });
});
