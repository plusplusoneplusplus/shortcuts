/**
 * Tests for "New schedule" on the Projects look's Scheduled page: picking a
 * project or repo, then saving through the same forms a repo's Schedules tab
 * uses. The schedule API is faked; nothing is created.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { Schedule } from '@plusplusoneplusplus/coc-shared/coc';

const { list, create, wakeupList, cronList } = vi.hoisted(() => ({
    list: vi.fn(),
    create: vi.fn(),
    wakeupList: vi.fn(),
    cronList: vi.fn(),
}));

vi.mock('../../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => ({
        schedules: { list, create },
        wakeups: { list: wakeupList },
        crons: { list: cronList },
    }),
    getCocClientFor: () => ({
        schedules: { list, create },
        wakeups: { list: wakeupList },
        crons: { list: cronList },
    }),
    getSpaCocClientErrorMessage: (_err: unknown, fallback: string) => fallback,
}));

vi.mock('../../../../src/react/api/providerModels', () => ({
    listProviderModels: vi.fn().mockResolvedValue({ models: [] }),
}));

import { ScheduledView, type ScheduleTarget } from '../../../../src/react/features/projects-shell/ScheduledView';
import { ProjectListStatusContext } from '../../../../src/react/features/projects-shell/ProjectListStatus';

// Schedules: the SchedulesApi fake on the client each call was made through.
vi.mock('../../../../src/react/api/automations', () => ({ schedulesApi: (client: { schedules: unknown }) => client.schedules }));

const global = { workspaceId: 'global-workspace-00', selectionId: 'global-workspace-00', name: 'No project' };
const projectSource = { workspaceId: 'group-p', selectionId: 'group-p', name: 'CoC' };
const repoSource = { workspaceId: 'ws-a', selectionId: 'ws-a', name: 'web-app' };
const targets: ScheduleTarget[] = [
    { workspaceId: 'group-p', name: 'CoC', kind: 'group' },
    { workspaceId: 'ws-a', name: 'web-app', kind: 'repo' },
];

function schedule(id: string): Schedule {
    return { id, name: `S ${id}`, target: 'x', cron: '0 9 * * *', cronDescription: 'Every day at 9:00 AM', api: null, params: {}, onFailure: 'notify', status: 'active', isRunning: false, nextRun: null, createdAt: '2026-01-01T00:00:00Z' } as Schedule;
}

function renderView(opts: { targets?: ScheduleTarget[] } = {}) {
    return render(<ScheduledView sources={[global, projectSource, repoSource]} targets={opts.targets ?? targets} />);
}

async function openPanel() {
    await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
    fireEvent.click(screen.getByTestId('projects-scheduled-new-button'));
    return screen.getByTestId('projects-scheduled-new');
}

function pick(workspaceId: string) {
    fireEvent.change(screen.getByTestId('projects-scheduled-new-target'), { target: { value: workspaceId } });
}

function fillPrompt(name: string, prompt: string) {
    fireEvent.change(screen.getByTestId('prompt-name-input'), { target: { value: name } });
    fireEvent.change(screen.getByTestId('prompt-instructions-input'), { target: { value: prompt } });
}

describe('ScheduledView: New schedule', () => {
    beforeEach(() => {
        for (const fn of [list, create, wakeupList, cronList]) fn.mockReset();
        list.mockResolvedValue([]);
        wakeupList.mockResolvedValue([]);
        cronList.mockResolvedValue([]);
    });

    it('empty state points at New schedule, not the classic look', async () => {
        renderView();
        await waitFor(() => expect(screen.getByText(/Nothing scheduled yet/)).toBeTruthy());
        const empty = screen.getByText(/Nothing scheduled yet/).textContent ?? '';
        expect(empty).toContain('New schedule');
        expect(empty).not.toMatch(/classic look/i);
        expect((screen.getByTestId('projects-scheduled-new-button') as HTMLButtonElement).disabled).toBe(false);
    });

    it('keeps New schedule available when schedules exist', async () => {
        list.mockImplementation(async (ws: string) => ws === 'ws-a' ? [schedule('s1')] : []);
        renderView();
        await waitFor(() => expect(screen.getAllByTestId('projects-scheduled-row')).toHaveLength(1));
        expect(screen.queryByText(/Nothing scheduled yet/)).toBeNull();
        expect((screen.getByTestId('projects-scheduled-new-button') as HTMLButtonElement).disabled).toBe(false);
    });

    it('disables New schedule when there is no local project or repo', async () => {
        renderView({ targets: [] });
        await waitFor(() => expect(screen.getByText(/Nothing scheduled yet/)).toBeTruthy());
        const button = screen.getByTestId('projects-scheduled-new-button') as HTMLButtonElement;
        expect(button.disabled).toBe(true);
        expect(button.title).toBe('Add a project or repo first');
    });

    it('lists projects and repos as targets and shows the form only after one is picked', async () => {
        renderView();
        const panel = await openPanel();
        expect(screen.queryByTestId('projects-scheduled-new-button')).toBeNull();
        const select = screen.getByTestId('projects-scheduled-new-target') as HTMLSelectElement;
        const groups = [...select.querySelectorAll('optgroup')].map(g => [g.label, [...g.querySelectorAll('option')].map(o => o.value)]);
        expect(groups).toEqual([['Projects', ['group-p']], ['Repos', ['ws-a']]]);
        // "No project" (global) is not a target.
        expect(within(panel).queryByText('No project')).toBeNull();
        expect(select.value).toBe('');
        expect(screen.queryByTestId('prompt-schedule-form')).toBeNull();
        pick('ws-a');
        expect(screen.getByTestId('prompt-schedule-form')).toBeTruthy();
    });

    it('preselects the only target', async () => {
        renderView({ targets: [targets[1]] });
        await openPanel();
        expect((screen.getByTestId('projects-scheduled-new-target') as HTMLSelectElement).value).toBe('ws-a');
        expect(screen.getByTestId('prompt-schedule-form')).toBeTruthy();
    });

    it('creates a prompt schedule in the picked repo, closes and reloads', async () => {
        create.mockResolvedValue({ schedule: schedule('new') });
        renderView();
        await openPanel();
        pick('ws-a');
        fillPrompt('Daily digest', 'Summarize yesterday');
        const listCalls = list.mock.calls.length;
        fireEvent.click(screen.getByTestId('prompt-submit-btn'));
        await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Added a schedule to web-app.'));
        expect(create).toHaveBeenCalledTimes(1);
        const [ws, body] = create.mock.calls[0];
        expect(ws).toBe('ws-a');
        expect(body).toMatchObject({ name: 'Daily digest', target: 'Summarize yesterday', targetType: 'prompt', cron: '0 9 * * *' });
        expect(screen.queryByTestId('projects-scheduled-new')).toBeNull();
        expect(screen.getByTestId('projects-scheduled-new-button')).toBeTruthy();
        expect(list.mock.calls.length).toBeGreaterThan(listCalls);
    });

    it('creates a script schedule in the picked project', async () => {
        create.mockResolvedValue({ schedule: schedule('new') });
        renderView();
        await openPanel();
        pick('group-p');
        fireEvent.click(screen.getByTestId('schedule-kind-script'));
        fillPrompt('Hello', 'echo hello');
        fireEvent.click(screen.getByTestId('prompt-submit-btn'));
        await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
        const [ws, body] = create.mock.calls[0];
        expect(ws).toBe('group-p');
        expect(body).toMatchObject({ target: 'echo hello', targetType: 'script' });
        await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Added a schedule to CoC.'));
    });

    it('switching target goes back to a fresh prompt form', async () => {
        renderView();
        await openPanel();
        pick('ws-a');
        fillPrompt('Draft', 'Text');
        pick('group-p');
        expect((screen.getByTestId('prompt-name-input') as HTMLInputElement).value).toBe('');
    });

    it('cancel closes the panel without saving', async () => {
        renderView();
        await openPanel();
        fireEvent.click(screen.getByTestId('projects-scheduled-new-cancel'));
        expect(screen.queryByTestId('projects-scheduled-new')).toBeNull();

        await openPanel();
        pick('ws-a');
        fillPrompt('Daily digest', 'Summarize yesterday');
        fireEvent.click(within(screen.getByTestId('prompt-schedule-form')).getByRole('button', { name: 'Cancel' }));
        expect(screen.queryByTestId('projects-scheduled-new')).toBeNull();
        expect(create).not.toHaveBeenCalled();
    });

    it('keeps the form open and shows the server error when saving fails', async () => {
        create.mockRejectedValue(new Error('Invalid cron expression'));
        renderView();
        await openPanel();
        pick('ws-a');
        fillPrompt('Daily digest', 'Summarize yesterday');
        fireEvent.click(screen.getByTestId('prompt-submit-btn'));
        await waitFor(() => expect(screen.getByTestId('prompt-form-error').textContent).toBe('Invalid cron expression'));
        expect(screen.getByTestId('projects-scheduled-new')).toBeTruthy();
        expect(screen.queryByRole('status')).toBeNull();
    });

    it('does not say "Add a project or repo first" while the project list loads or failed', async () => {
        const view = (state: 'loading' | 'error') => (
            <ProjectListStatusContext.Provider value={{ state }}>
                <ScheduledView sources={[global]} targets={[]} />
            </ProjectListStatusContext.Provider>
        );
        const { rerender } = render(view('loading'));
        await waitFor(() => expect(screen.getByText(/Nothing scheduled yet/)).toBeTruthy());
        expect((screen.getByTestId('projects-scheduled-new-button') as HTMLButtonElement).title).toBe('Projects are still loading');
        rerender(view('error'));
        expect((screen.getByTestId('projects-scheduled-new-button') as HTMLButtonElement).title).toMatch(/did not load/);
    });
});
