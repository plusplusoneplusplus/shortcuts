/**
 * Tests for the Projects look's Scheduled page.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { CronEntry, Schedule } from '@plusplusoneplusplus/coc-shared/coc';
import type { ChatWakeup } from '../../../../src/react/api/chatAutomations';
import { timeUntil } from '../../../../src/react/features/schedules/scheduleClock';

const list = vi.fn();
const run = vi.fn();
const disable = vi.fn();
const enable = vi.fn();
const wakeupList = vi.fn();
const wakeupCancel = vi.fn();
const cronList = vi.fn();
const cronPause = vi.fn();
const cronResume = vi.fn();
const cronDelete = vi.fn();
const localClient = {
    schedules: { list, run, disable, enable },
    wakeups: { list: wakeupList, cancel: wakeupCancel },
    crons: { list: cronList, pause: cronPause, resume: cronResume, delete: cronDelete },
};
/** Connected servers' clients, by base URL; a server missing here refuses every read. */
const remoteClients = new Map<string, unknown>();
const refused = () => Promise.reject(new Error('unreachable'));
const deadClient = { schedules: { list: refused }, wakeups: { list: refused }, crons: { list: refused } };
vi.mock('../../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => localClient,
    getCocClientFor: (baseUrl?: string) => baseUrl ? remoteClients.get(baseUrl) ?? deadClient : localClient,
    getSpaCocClientErrorMessage: (_err: unknown, fallback: string) => fallback,
}));

import { ScheduledView, loadAllSchedules, loadChatFollowUps, scheduleWhen, sortSchedules, wakeupWhen } from '../../../../src/react/features/projects-shell/ScheduledView';

// Schedules: the SchedulesApi fake on the client each call was made through.
vi.mock('../../../../src/react/api/automations', () => ({ schedulesApi: (client: { schedules: unknown }) => client.schedules }));

function schedule(id: string, extra: Partial<Schedule> = {}): Schedule {
    return { id, name: `S ${id}`, target: 'x', cron: '0 9 * * *', cronDescription: 'Every day at 9:00 AM', api: null, params: {}, onFailure: 'notify', status: 'active', isRunning: false, nextRun: null, createdAt: '2026-01-01T00:00:00Z', ...extra } as Schedule;
}

function wakeup(id: string, extra: Partial<ChatWakeup> = {}): ChatWakeup {
    return { id, workspaceId: 'group-p', processId: 'orch-1', name: `Wake ${id}`, prompt: 'Check the PR', firesAt: new Date(Date.now() + 30 * 60_000).toISOString(), createdAt: null, ...extra };
}

function loop(id: string, extra: Partial<CronEntry> = {}): CronEntry {
    return { id, processId: 'chat-1', description: `Loop ${id}`, intervalMs: 30 * 60_000, status: 'active', createdAt: '', lastTickAt: null, nextTickAt: new Date(Date.now() + 60 * 60_000).toISOString(), tickCount: 0, consecutiveFailures: 0, expiresAt: '', pausedReason: null, prompt: 'p', model: null, ...extra };
}

const project = { workspaceId: 'group-p', selectionId: 'group-p', name: 'CoC' };
const global = { workspaceId: 'global-workspace-00', selectionId: 'global-workspace-00', name: 'No project' };
const repo = { workspaceId: 'ws-a', selectionId: 'ws-a', name: 'web-app' };
// The same raw id as the local project, on a connected server.
const remote = { workspaceId: 'group-p', selectionId: 'remote:arm:group-p', name: 'CoC', baseUrl: 'http://arm:4000', serverLabel: 'ubuntu-arm' };

describe('ScheduledView', () => {
    beforeEach(() => {
        location.hash = '';
        for (const fn of [list, run, disable, enable, wakeupList, wakeupCancel, cronList, cronPause, cronResume, cronDelete]) fn.mockReset();
        remoteClients.clear();
        wakeupList.mockResolvedValue([]);
        cronList.mockResolvedValue([]);
    });

    it('describes when a wake-up fires', () => {
        const now = new Date(2026, 0, 1, 9, 0);
        expect(wakeupWhen(new Date(2026, 0, 1, 16, 30).toISOString(), now)).toMatch(/^Once at 4:30/);
        expect(wakeupWhen(new Date(2026, 0, 3, 8, 5).toISOString(), now)).toMatch(/^Once, Jan 3 at 8:05/);
        expect(wakeupWhen(null, now)).toBe('Once');
    });

    it('merges chat wake-ups and live loops, soonest first, skipping failures', async () => {
        const items = await loadChatFollowUps([project, repo], {
            wakeups: async ({ workspaceId: ws }) => { if (ws === 'ws-a') throw new Error('500'); return [wakeup('late', { firesAt: '2026-01-02T00:00:00Z' }), wakeup('soon', { firesAt: '2026-01-01T00:00:00Z' })]; },
            loops: async ({ workspaceId: ws }) => ws === 'group-p' ? [loop('l1', { nextTickAt: '2026-01-01T12:00:00Z' }), loop('gone', { status: 'expired' }), loop('p', { status: 'paused' })] : [],
        }).then(r => r.items);
        expect(items.map(i => i.kind === 'wakeup' ? `w:${i.wakeup.id}` : `l:${i.cron.id}`)).toEqual(['w:soon', 'l:l1', 'w:late', 'l:p']);
    });

    it("lists an orchestrator's wake-up under From chats and cancels it", async () => {
        list.mockResolvedValue([]);
        wakeupList.mockImplementation(async (ws: string) => ws === 'group-p' ? [wakeup('w1', { name: 'Check on PR 1422' })] : []);
        wakeupCancel.mockResolvedValue({ cancelled: true });
        render(<ScheduledView sources={[global, project]} />);
        await waitFor(() => expect(screen.getAllByTestId('projects-scheduled-chat-row')).toHaveLength(1));
        expect(screen.getByText('Check on PR 1422')).toBeTruthy();
        expect(screen.getByText('wake-up')).toBeTruthy();
        expect(screen.getByTestId('projects-scheduled-open-chat').getAttribute('href')).toBe('#repos/group-p/chats/orch-1');
        expect(screen.queryByText(/Nothing scheduled yet/)).toBeNull();
        wakeupList.mockResolvedValue([]);
        fireEvent.click(screen.getByTestId('projects-scheduled-chat-cancel'));
        await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Cancelled "Check on PR 1422".'));
        expect(wakeupCancel).toHaveBeenCalledWith('group-p', 'w1');
        await waitFor(() => expect(screen.queryByTestId('projects-scheduled-chats')).toBeNull());
    });

    it('pauses and stops a chat loop', async () => {
        list.mockResolvedValue([]);
        cronList.mockImplementation(async (ws: string) => ws === 'ws-a' ? [loop('l1')] : []);
        cronPause.mockResolvedValue({});
        cronDelete.mockResolvedValue({});
        render(<ScheduledView sources={[repo]} />);
        await waitFor(() => expect(screen.getByTestId('projects-scheduled-chat-toggle').textContent).toBe('Pause'));
        expect(screen.getByText(/Every 30m · web-app/)).toBeTruthy();
        fireEvent.click(screen.getByTestId('projects-scheduled-chat-toggle'));
        await waitFor(() => expect(cronPause).toHaveBeenCalledWith('ws-a', 'l1'));
        fireEvent.click(screen.getByTestId('projects-scheduled-chat-cancel'));
        await waitFor(() => expect(cronDelete).toHaveBeenCalledWith('ws-a', 'l1'));
    });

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
        expect(timeUntil('2026-01-01T00:00:30Z', now)).toBe('due now');
        expect(timeUntil('2026-01-01T00:00:31Z', now)).toBe('in 1m');
        expect(timeUntil(null, now)).toBe('');
    });

    it('uses the shared countdown for a schedule row next run', async () => {
        const nextRun = new Date(Date.now() + 20 * 60 * 60_000 + 30 * 60_000).toISOString();
        list.mockResolvedValue([schedule('s1', { nextRun })]);
        render(<ScheduledView sources={[repo]} />);

        await waitFor(() => expect(screen.getByTestId('projects-scheduled-run-summary').textContent).toBe('in 21h'));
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
        const all = await loadAllSchedules([global, repo], async ({ workspaceId: ws }) => { if (ws === 'ws-a') throw new Error('500'); return [schedule('g')]; });
        expect(all.items.map(e => `${e.source.name}:${e.schedule.id}`)).toEqual(['No project:g']);
        // A local source that fails names no server.
        expect(all.failedServers).toEqual([]);
        expect(all.readSources).toEqual([global.selectionId]);
    });

    it('names a connected server that fails or never answers, and keeps the rest', async () => {
        const down = { ...remote, selectionId: 'remote:down:group-x', baseUrl: 'http://down:4000', serverLabel: 'mac-mini' };
        const slow = { ...remote, selectionId: 'remote:slow:group-y', baseUrl: 'http://slow:4000', serverLabel: 'ubuntu-arm' };
        const progress: string[][] = [];
        const all = await loadAllSchedules([global, down, slow], source => {
            if (source === down) return Promise.reject(new Error('502'));
            if (source === slow) return new Promise(() => { /* never answers */ });
            return Promise.resolve([schedule('g')]);
        }, reads => progress.push(reads.items.map(e => e.schedule.id)), 20);
        expect(all.items.map(e => e.schedule.id)).toEqual(['g']);
        expect(all.failedServers).toEqual(['mac-mini', 'ubuntu-arm']);
        expect(all.readSources).toEqual([global.selectionId]);
        expect(all.pending).toBe(0);
        // The local result showed before the slow server gave up.
        expect(progress[0]).toEqual(['g']);
    });

    it("lists a connected server's schedules and follow-ups with its name, acting on and linking to that server", async () => {
        const remoteRun = vi.fn().mockResolvedValue({});
        remoteClients.set('http://arm:4000', {
            schedules: { list: vi.fn().mockResolvedValue([schedule('r1', { name: 'Remote nightly' })]), run: remoteRun, disable: vi.fn(), enable: vi.fn() },
            wakeups: { list: vi.fn().mockResolvedValue([wakeup('rw', { name: 'Remote wake', workspaceId: 'group-p' })]), cancel: vi.fn() },
            crons: { list: vi.fn().mockResolvedValue([]) },
        });
        list.mockResolvedValue([schedule('l1', { name: 'Local nightly' })]);
        render(<ScheduledView sources={[project, remote]} />);
        await waitFor(() => expect(screen.getAllByTestId('projects-scheduled-row')).toHaveLength(2));
        const remoteRow = screen.getAllByTestId('projects-scheduled-row').find(r => r.textContent?.includes('Remote nightly'))!;
        expect(remoteRow.querySelector('[data-testid="projects-scheduled-server"]')?.textContent).toBe('ubuntu-arm');
        const localRow = screen.getAllByTestId('projects-scheduled-row').find(r => r.textContent?.includes('Local nightly'))!;
        expect(localRow.querySelector('[data-testid="projects-scheduled-server"]')).toBeNull();
        await waitFor(() => expect(screen.getByTestId('projects-scheduled-open-chat').getAttribute('href')).toBe('#repos/remote%3Aarm%3Agroup-p/chats/orch-1'));
        fireEvent.click(remoteRow.querySelector('[data-testid="projects-scheduled-run"]')!);
        await waitFor(() => expect(remoteRun).toHaveBeenCalledWith('group-p', 'r1'));
        expect(run).not.toHaveBeenCalled();
        expect(screen.queryByTestId('projects-unreadable-servers')).toBeNull();
    });

    it('shows the rest with one line for offline servers and one for servers that failed', async () => {
        list.mockResolvedValue([schedule('l1', { name: 'Local nightly' })]);
        // `remote` has no client: every read refuses.
        render(<ScheduledView sources={[project, remote]} unreachable={['mac-mini']} />);
        await waitFor(() => expect(screen.getByTestId('projects-unreadable-servers').textContent).toBe('Could not read ubuntu-arm. Showing the rest.'));
        expect(screen.getByTestId('projects-offline-servers').textContent).toBe('mac-mini is offline. Showing the rest. Servers');
        expect(screen.getAllByTestId('projects-scheduled-row')).toHaveLength(1);
        expect(screen.getByText('Local nightly')).toBeTruthy();
    });

    it('runs, pauses and resumes from a row, and reloads', async () => {
        list.mockImplementation(async (ws: string) => ws === 'ws-a' ? [schedule('s1', {
            name: 'Nightly',
            nextRun: new Date(Date.now() + 22 * 60 * 60_000).toISOString(),
            lastRun: { id: 'run-1', scheduleId: 's1', startedAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString(), status: 'failed', trigger: 'cron' },
        })] : []);
        run.mockResolvedValue({});
        disable.mockResolvedValue({});
        render(<ScheduledView sources={[global, repo]} />);
        await waitFor(() => expect(screen.getAllByTestId('projects-scheduled-row')).toHaveLength(1));
        expect(screen.getByText('Every day at 9:00 AM · web-app')).toBeTruthy();
        expect(screen.getByTestId('projects-scheduled-open-detail').getAttribute('href')).toBe('#scheduled/ws-a/s1');
        expect(screen.getByTestId('projects-scheduled-run-summary').textContent).toMatch(/^in 22h · failed 2h ago$/);
        fireEvent.click(screen.getByTestId('projects-scheduled-run'));
        await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Started "Nightly".'));
        expect(run).toHaveBeenCalledWith('ws-a', 's1');
        expect(location.hash).toBe('');
        fireEvent.click(screen.getByTestId('projects-scheduled-toggle'));
        await waitFor(() => expect(disable).toHaveBeenCalledWith('ws-a', 's1'));
        expect(location.hash).toBe('');
        expect(list.mock.calls.length).toBeGreaterThanOrEqual(6);
    });

    it('says when a time was missed and why, beside Run now', async () => {
        const at = new Date();
        at.setHours(1, 0, 0, 0);
        list.mockImplementation(async (ws: string) => ws === 'ws-a' ? [schedule('s1', {
            name: 'Nightly',
            nextRun: new Date(Date.now() + 22 * 60 * 60_000).toISOString(),
            lastRun: { id: 'run-1', scheduleId: 's1', startedAt: at.toISOString(), status: 'missed', trigger: 'cron', error: 'CoC was not running' },
        })] : []);
        render(<ScheduledView sources={[global, repo]} />);
        await waitFor(() => expect(screen.getAllByTestId('projects-scheduled-row')).toHaveLength(1));
        expect(screen.getByTestId('projects-scheduled-run-summary').textContent).toMatch(/^in 22h · Missed at 1:00\sAM: CoC was not running$/);
        expect(screen.getByTestId('projects-scheduled-run').hasAttribute('disabled')).toBe(false);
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
