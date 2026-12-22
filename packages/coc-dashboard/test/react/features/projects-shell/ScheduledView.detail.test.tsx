import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Schedule, ScheduleRunRecord } from '@plusplusoneplusplus/coc-shared/coc';
import type { ArtifactSource } from '../../../../src/react/features/projects-shell/ArtifactsView';
import { parseShellRoute, scheduleHash } from '../../../../src/react/features/projects-shell/projectsModel';

interface DetailMockProps {
    schedule: Schedule;
    history: ScheduleRunRecord[];
    editingId: string | null;
    onEdit: (scheduleId: string) => void;
    onEditDirtyChange: (dirty: boolean) => void;
    onCancelEdit: () => void;
    onRunNow: (scheduleId: string) => void;
    onDelete: (scheduleId: string) => void;
}

const { localClient, remoteClients, liveReads } = vi.hoisted(() => ({
    localClient: {
        schedules: { list: vi.fn(), history: vi.fn(), delete: vi.fn(), run: vi.fn(), disable: vi.fn(), enable: vi.fn() },
        wakeups: { list: vi.fn() },
        crons: { list: vi.fn() },
    },
    remoteClients: new Map<string, unknown>(),
    liveReads: [] as Array<() => Promise<unknown>>,
}));

vi.mock('../../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => localClient,
    getCocClientFor: (baseUrl?: string) => baseUrl ? remoteClients.get(baseUrl) : localClient,
    getSpaCocClientErrorMessage: (_error: unknown, fallback: string) => fallback,
}));

vi.mock('../../../../src/react/api/automations', () => ({
    schedulesApi: (client: { schedules: unknown }) => client.schedules,
}));

vi.mock('../../../../src/react/api/liveRead', () => ({
    startLiveRead: ({ read, readNow }: { read: () => Promise<unknown>; readNow?: boolean }) => {
        liveReads.push(read);
        if (readNow !== false) void read();
        return { stop: () => undefined };
    },
}));

vi.mock('../../../../src/react/features/schedules/ScheduleDetail', () => ({
    ScheduleDetail: ({ schedule, history, editingId, onEdit, onEditDirtyChange, onCancelEdit, onRunNow, onDelete }: DetailMockProps) => (
        <div data-testid="mock-schedule-detail">
            <h2>{schedule.name}</h2>
            <p>{schedule.target}</p>
            {history.map(run => <span key={run.id} data-testid={`detail-run-${run.id}`}>{run.status}</span>)}
            {editingId === schedule.id
                ? <><input aria-label="Schedule prompt draft" defaultValue={schedule.target} onChange={event => onEditDirtyChange(event.target.value !== schedule.target)} />
                    <button type="button" onClick={onCancelEdit}>Cancel edit</button></>
                : <button type="button" onClick={() => onEdit(schedule.id)}>Edit</button>}
            <button type="button" onClick={() => onRunNow(schedule.id)}>Run now</button>
            <button type="button" onClick={() => onDelete(schedule.id)}>Delete</button>
        </div>
    ),
}));

import { ScheduledView } from '../../../../src/react/features/projects-shell/ScheduledView';

function schedule(id: string, name: string, target: string): Schedule {
    return {
        id, name, target, cron: '0 1 * * *', cronDescription: 'Every day at 1:00 AM', api: null, events: [], params: {},
        onFailure: 'notify', status: 'active', isRunning: false, nextRun: null, createdAt: '2026-12-01T00:00:00Z',
    };
}

const localSource: ArtifactSource = { workspaceId: 'ws-local', selectionId: 'ws-local', name: 'Local repo' };
const remoteSource: ArtifactSource = {
    workspaceId: 'group-remote', selectionId: 'remote:ubuntu-arm:group-remote', name: 'Remote project',
    baseUrl: 'http://ubuntu-arm:4000', serverLabel: 'ubuntu-arm',
};

const localSchedule = schedule('local-1', 'Local check', 'Check local build');
const remoteSchedule = schedule('remote-1', 'Code refactoring suggestion', 'Review the code and suggest refactors.');
const remoteRun: ScheduleRunRecord = {
    id: 'run-1', scheduleId: 'remote-1', startedAt: '2026-12-22T01:00:00.000Z',
    status: 'failed', trigger: 'cron', processId: 'chat-1',
};

function remoteClient() {
    return {
        schedules: {
            list: vi.fn().mockResolvedValue([remoteSchedule]),
            history: vi.fn().mockResolvedValue([remoteRun]),
            delete: vi.fn().mockResolvedValue({ deleted: true }),
            run: vi.fn().mockResolvedValue({}),
            disable: vi.fn().mockResolvedValue({}),
            enable: vi.fn().mockResolvedValue({}),
        },
        wakeups: { list: vi.fn().mockResolvedValue([]) },
        crons: { list: vi.fn().mockResolvedValue([]) },
    };
}

describe('ScheduledView schedule details', () => {
    beforeEach(() => {
        location.hash = '';
        for (const operation of Object.values(localClient.schedules)) operation.mockReset();
        remoteClients.clear();
        liveReads.length = 0;
        localClient.schedules.list.mockResolvedValue([localSchedule]);
        localClient.schedules.history.mockResolvedValue([]);
        localClient.schedules.delete.mockResolvedValue({ deleted: true });
        localClient.schedules.run.mockResolvedValue({});
        localClient.schedules.disable.mockResolvedValue({});
        localClient.schedules.enable.mockResolvedValue({});
        localClient.wakeups.list.mockResolvedValue([]);
        localClient.crons.list.mockResolvedValue([]);
        remoteClients.set(remoteSource.baseUrl!, remoteClient());
    });

    it.each([
        ['local', localSource, localSchedule, localClient],
        ['remote', remoteSource, remoteSchedule, null],
    ] as const)('opens a %s schedule from its address after reload', async (_label, source, expected, local) => {
        const remote = remoteClients.get(remoteSource.baseUrl!) as ReturnType<typeof remoteClient>;
        const route = parseShellRoute(scheduleHash(source.selectionId, expected.id));
        if (route.kind !== 'scheduled') throw new Error('Expected scheduled route');
        render(<ScheduledView sources={[localSource, remoteSource]} open={route.open} />);

        await waitFor(() => expect(screen.getByTestId('mock-schedule-detail')).toBeTruthy());
        expect(screen.getByRole('heading', { name: expected.name })).toBeTruthy();
        expect(screen.getByText(expected.target)).toBeTruthy();
        if (local) {
            await waitFor(() => expect(local.schedules.history).toHaveBeenCalledWith(source.workspaceId, expected.id));
            expect(remote.schedules.history).not.toHaveBeenCalled();
        } else {
            await waitFor(() => expect(remote.schedules.history).toHaveBeenCalledWith(source.workspaceId, expected.id));
            expect(screen.getByTestId('detail-run-run-1').textContent).toBe('failed');
            expect(localClient.schedules.history).not.toHaveBeenCalled();
        }
    });

    it('deletes a remote schedule on its own server after confirmation', async () => {
        const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
        const remote = remoteClients.get(remoteSource.baseUrl!) as ReturnType<typeof remoteClient>;
        const route = parseShellRoute(scheduleHash(remoteSource.selectionId, remoteSchedule.id));
        if (route.kind !== 'scheduled') throw new Error('Expected scheduled route');
        render(<ScheduledView sources={[localSource, remoteSource]} open={route.open} />);
        await screen.findByTestId('mock-schedule-detail');

        fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
        await waitFor(() => expect(remote.schedules.delete).toHaveBeenCalledWith(remoteSource.workspaceId, remoteSchedule.id));
        expect(confirm).toHaveBeenCalledWith('Delete this schedule?');
        expect(localClient.schedules.delete).not.toHaveBeenCalled();
        confirm.mockRestore();
    });

    it('refreshes history after a scheduled run without dropping existing rows', async () => {
        const remote = remoteClients.get(remoteSource.baseUrl!) as ReturnType<typeof remoteClient>;
        const firstSchedule = { ...remoteSchedule, lastRun: remoteRun };
        const nextRun = { ...remoteRun, id: 'run-4', startedAt: '2026-12-22T02:00:00.000Z' };
        const refreshedSchedule = { ...remoteSchedule, lastRun: nextRun };
        const oldRuns = [
            remoteRun,
            { ...remoteRun, id: 'run-2' },
            { ...remoteRun, id: 'run-3' },
        ];
        let resolveHistory!: (runs: ScheduleRunRecord[]) => void;
        const nextHistory = new Promise<ScheduleRunRecord[]>(resolve => { resolveHistory = resolve; });
        remote.schedules.list.mockResolvedValueOnce([firstSchedule]).mockResolvedValue([refreshedSchedule]);
        remote.schedules.history.mockResolvedValueOnce(oldRuns).mockReturnValueOnce(nextHistory);
        const route = parseShellRoute(scheduleHash(remoteSource.selectionId, remoteSchedule.id));
        if (route.kind !== 'scheduled') throw new Error('Expected scheduled route');
        render(<ScheduledView sources={[remoteSource]} open={route.open} />);

        await screen.findByTestId('detail-run-run-3');
        await act(async () => { await liveReads[0](); });
        await waitFor(() => expect(remote.schedules.history).toHaveBeenCalledTimes(2));
        expect(screen.getByTestId('detail-run-run-1')).toBeTruthy();
        expect(screen.getByTestId('detail-run-run-2')).toBeTruthy();
        expect(screen.getByTestId('detail-run-run-3')).toBeTruthy();
        expect(screen.queryByTestId('detail-run-run-4')).toBeNull();

        resolveHistory([...oldRuns, nextRun]);
        await screen.findByTestId('detail-run-run-4');
    });

    it('refreshes history when a schedule starts running', async () => {
        const remote = remoteClients.get(remoteSource.baseUrl!) as ReturnType<typeof remoteClient>;
        const route = parseShellRoute(scheduleHash(remoteSource.selectionId, remoteSchedule.id));
        if (route.kind !== 'scheduled') throw new Error('Expected scheduled route');
        render(<ScheduledView sources={[remoteSource]} open={route.open} />);
        await screen.findByTestId('detail-run-run-1');

        const runningRun = { ...remoteRun, id: 'run-new', status: 'running' as const };
        remote.schedules.list.mockResolvedValue([{ ...remoteSchedule, isRunning: true }]);
        remote.schedules.history.mockResolvedValue([runningRun, remoteRun]);
        await act(async () => { await liveReads[0](); });

        expect(await screen.findByTestId('detail-run-run-new')).toBeTruthy();
        expect(remote.schedules.history).toHaveBeenCalledTimes(2);
    });

    it('keeps an edited schedule mounted when its remote list read fails', async () => {
        const remote = remoteClients.get(remoteSource.baseUrl!) as ReturnType<typeof remoteClient>;
        const route = parseShellRoute(scheduleHash(remoteSource.selectionId, remoteSchedule.id));
        if (route.kind !== 'scheduled') throw new Error('Expected scheduled route');
        render(<ScheduledView sources={[remoteSource]} open={route.open} />);
        await screen.findByTestId('mock-schedule-detail');

        fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
        fireEvent.change(screen.getByRole('textbox', { name: 'Schedule prompt draft' }), { target: { value: 'Keep this unsaved prompt' } });
        remote.schedules.list.mockRejectedValue(new Error('offline'));
        await act(async () => { await liveReads[0](); });

        expect(screen.getByTestId('projects-unreadable-servers').textContent).toBe('Could not read ubuntu-arm. Showing the rest.');
        expect(screen.getByRole('textbox', { name: 'Schedule prompt draft' })).toHaveProperty('value', 'Keep this unsaved prompt');
    });

    it('shows unavailable when the owner confirms the schedule is gone', async () => {
        const remote = remoteClients.get(remoteSource.baseUrl!) as ReturnType<typeof remoteClient>;
        const route = parseShellRoute(scheduleHash(remoteSource.selectionId, remoteSchedule.id));
        if (route.kind !== 'scheduled') throw new Error('Expected scheduled route');
        render(<ScheduledView sources={[remoteSource]} open={route.open} />);
        await screen.findByTestId('mock-schedule-detail');

        remote.schedules.list.mockResolvedValue([]);
        await act(async () => { await liveReads[0](); });

        expect(screen.getByTestId('projects-scheduled-detail-unavailable')).toBeTruthy();
        expect(screen.queryByTestId('mock-schedule-detail')).toBeNull();
        remote.schedules.list.mockRejectedValue(new Error('offline'));
        await act(async () => { await liveReads[0](); });
        expect(screen.getByTestId('projects-scheduled-detail-unavailable')).toBeTruthy();
    });

    it('uses the owner workspace read even when another workspace on the same server fails', async () => {
        const remote = remoteClients.get(remoteSource.baseUrl!) as ReturnType<typeof remoteClient>;
        const other = { ...remoteSource, workspaceId: 'other', selectionId: 'remote:ubuntu-arm:other' };
        remote.schedules.list.mockImplementation(async (workspaceId: string) => workspaceId === remoteSource.workspaceId ? [remoteSchedule] : []);
        const route = parseShellRoute(scheduleHash(remoteSource.selectionId, remoteSchedule.id));
        if (route.kind !== 'scheduled') throw new Error('Expected scheduled route');
        render(<ScheduledView sources={[remoteSource, other]} open={route.open} />);
        await screen.findByTestId('mock-schedule-detail');

        remote.schedules.list.mockImplementation(async (workspaceId: string) => {
            if (workspaceId === other.workspaceId) throw new Error('unreadable');
            return [];
        });
        await act(async () => { await liveReads[0](); });

        expect(screen.getByTestId('projects-unreadable-servers')).toBeTruthy();
        expect(screen.getByTestId('projects-scheduled-detail-unavailable')).toBeTruthy();
    });

    it('keeps an unsaved draft and says when its schedule is deleted', async () => {
        const remote = remoteClients.get(remoteSource.baseUrl!) as ReturnType<typeof remoteClient>;
        const route = parseShellRoute(scheduleHash(remoteSource.selectionId, remoteSchedule.id));
        if (route.kind !== 'scheduled') throw new Error('Expected scheduled route');
        render(<ScheduledView sources={[remoteSource]} open={route.open} />);
        await screen.findByTestId('mock-schedule-detail');
        fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
        fireEvent.change(screen.getByRole('textbox', { name: 'Schedule prompt draft' }), { target: { value: 'Keep my draft' } });

        remote.schedules.list.mockResolvedValue([]);
        await act(async () => { await liveReads[0](); });

        expect(screen.getByRole('alert').textContent).toContain('schedule was deleted');
        expect(screen.getByRole('textbox', { name: 'Schedule prompt draft' })).toHaveProperty('value', 'Keep my draft');
        fireEvent.click(screen.getByRole('button', { name: 'Cancel edit' }));
        expect(screen.getByTestId('projects-scheduled-detail-unavailable')).toBeTruthy();
    });

    it('keeps an unavailable remote address useful when its server cannot be read', async () => {
        remoteClients.set(remoteSource.baseUrl!, {
            schedules: { list: vi.fn().mockRejectedValue(new Error('offline')) },
            wakeups: { list: vi.fn().mockRejectedValue(new Error('offline')) },
            crons: { list: vi.fn().mockRejectedValue(new Error('offline')) },
        });
        const route = parseShellRoute(scheduleHash(remoteSource.selectionId, remoteSchedule.id));
        if (route.kind !== 'scheduled') throw new Error('Expected scheduled route');
        render(<ScheduledView sources={[localSource, remoteSource]} open={route.open} />);

        expect(await screen.findByTestId('projects-scheduled-detail-unavailable')).toBeTruthy();
        expect(screen.getByTestId('projects-unreadable-servers').textContent).toBe('Could not read ubuntu-arm. Showing the rest.');
        expect(screen.getByTestId('projects-scheduled-back').getAttribute('href')).toBe('#scheduled');
    });
});
