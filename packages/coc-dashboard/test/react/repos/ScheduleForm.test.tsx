/**
 * Tests for ScheduleForm — simplified prompt-first schedule creation.
 * Covers default form rendering, required fields, preset payload generation,
 * mode/model selection, edit prefill, duplicate prefill, and Script schedules.
 */

import { beforeEach, describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

// Schedules: the SchedulesApi fake on the client each call was made through.
vi.mock('../../../src/react/api/automations', () => ({ schedulesApi: (client: { schedules: unknown }) => client.schedules }));

const { mockSchedulesClient, mockRemoteSchedulesClient, mockModelsClient, mockAgentProvidersClient } = vi.hoisted(() => ({
    mockSchedulesClient: {
        create: vi.fn(),
        update: vi.fn(),
        disable: vi.fn(),
        move: vi.fn(),
        refine: vi.fn(),
        checkCron: vi.fn(),
    },
    mockRemoteSchedulesClient: {
        update: vi.fn(),
    },
    mockModelsClient: {
        list: vi.fn(),
    },
    mockAgentProvidersClient: {
        listModels: vi.fn(),
    },
}));

// Keep the AI refine panel light — stub the diff viewer/generator it renders.
vi.mock('../../../src/react/features/git/diff/UnifiedDiffViewer', () => ({
    UnifiedDiffViewer: ({ diff, 'data-testid': testId }: any) => <div data-testid={testId}>{diff}</div>,
    HunkNavButtons: () => null,
}));

vi.mock('../../../src/react/features/git/diff/unifiedDiffUtils', () => ({
    generateUnifiedDiff: (oldText: string, newText: string) => `@@\n-${oldText}\n+${newText}`,
}));

vi.mock('../../../src/react/utils/config', () => ({
    getApiBase: () => '',
    isRalphEnabled: () => false,
    getActiveProvider: () => 'copilot' as const,
}));

vi.mock('../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => ({ schedules: mockSchedulesClient, models: mockModelsClient, agentProviders: mockAgentProvidersClient }),
    getCocClientFor: (baseUrl?: string) => baseUrl
        ? { schedules: mockRemoteSchedulesClient, models: mockModelsClient, agentProviders: mockAgentProvidersClient }
        : ({ schedules: mockSchedulesClient, models: mockModelsClient, agentProviders: mockAgentProvidersClient }),
}));

async function renderPromptForm(overrides: Partial<Parameters<typeof import('../../../src/react/features/schedules/ScheduleForm').ScheduleForm>[0]> = {}) {
    const { ScheduleForm } = await import(
        '../../../src/react/features/schedules/ScheduleForm'
    );
    const onCreated = vi.fn();
    const onCancel = vi.fn();
    const result = render(
        <ScheduleForm
            workspaceId="ws-test"
            onCreated={onCreated}
            onCancel={onCancel}
            {...overrides}
        />,
    );
    return { ...result, onCreated, onCancel };
}

beforeEach(() => {
    vi.clearAllMocks();
    // `create` resolves to `{ schedule }` (matches the coc-client contract), so
    // the new id is at `result.schedule.id`.
    mockSchedulesClient.create.mockResolvedValue({ schedule: { id: 'new-sched-1' } });
    mockSchedulesClient.update.mockResolvedValue({});
    mockSchedulesClient.disable.mockResolvedValue({});
    mockSchedulesClient.move.mockResolvedValue({ schedule: { id: 'repo:new-sched-1', source: 'repo' } });
    mockSchedulesClient.checkCron.mockImplementation(async (expr: string) => expr === '0 25 * * *'
        ? { error: 'Hour must be 0 to 23', text: '', nextRun: null, timeZone: '' }
        : { error: '', text: 'Every day at 09:00', nextRun: '2030-01-02T09:00:00Z', timeZone: '' });
    mockSchedulesClient.refine.mockResolvedValue({ refined: 'Review all open PRs and report blockers.' });
    mockRemoteSchedulesClient.update.mockResolvedValue({});
    mockModelsClient.list.mockResolvedValue([]);
    mockAgentProvidersClient.listModels.mockResolvedValue({ models: [] });
});

describe('ScheduleForm — default rendering', () => {
    it('renders the prompt form with name, instructions, schedule chips, and summary', async () => {
        await renderPromptForm();

        expect(screen.getByTestId('prompt-schedule-form')).toBeTruthy();
        expect(screen.getByTestId('local-notice')).toBeTruthy();
        expect(screen.getByTestId('prompt-name-input')).toBeTruthy();
        expect(screen.getByTestId('prompt-instructions-input')).toBeTruthy();
        expect(screen.getByTestId('prompt-schedule-chips')).toBeTruthy();
        expect(screen.getByTestId('prompt-schedule-summary')).toBeTruthy();
    });

    it('defaults to Daily preset with time picker', async () => {
        await renderPromptForm();

        expect(screen.getByTestId('prompt-preset-daily').className).toContain('border-[#5b4bdb]');
        expect(screen.getByTestId('prompt-time-picker')).toBeTruthy();
    });

    it('defaults to Ask mode', async () => {
        await renderPromptForm();

        expect(screen.getByTestId('prompt-mode-ask').className).toContain('bg-[#5b4bdb]');
        expect(screen.queryByTestId('prompt-mode-plan')).toBeNull();
    });

    it('switches to Script: a command field, no prompt-only controls', async () => {
        await renderPromptForm();

        fireEvent.click(screen.getByTestId('schedule-kind-script'));

        expect(screen.getByText('Command')).toBeTruthy();
        expect(screen.queryByTestId('prompt-mode-ask')).toBeNull();
        expect(screen.queryByTestId('prompt-refine-btn')).toBeNull();
        expect(screen.queryByTestId('automation-templates')).toBeNull();
    });

    it('creates a script schedule with its working directory', async () => {
        await renderPromptForm();

        fireEvent.click(screen.getByTestId('schedule-kind-script'));
        fireEvent.change(screen.getByTestId('prompt-name-input'), { target: { value: 'nightly' } });
        fireEvent.change(screen.getByTestId('prompt-instructions-input'), { target: { value: 'npm run nightly' } });
        fireEvent.click(screen.getByTestId('prompt-options-toggle'));
        fireEvent.change(screen.getByTestId('schedule-working-directory'), { target: { value: 'packages/app' } });
        fireEvent.click(screen.getByTestId('prompt-submit-btn'));

        await waitFor(() => expect(mockSchedulesClient.create).toHaveBeenCalled());
        const payload = mockSchedulesClient.create.mock.calls[0][1];
        expect(payload).toMatchObject({
            name: 'nightly',
            target: 'npm run nightly',
            targetType: 'script',
            params: { workingDirectory: 'packages/app' },
        });
        expect(payload.mode).toBeUndefined();
        expect(payload.provider).toBeUndefined();
        expect(payload.outputFolder).toBeUndefined();
    });
});

describe('ScheduleForm — schedule presets', () => {
    it('shows time picker for Weekdays', async () => {
        const user = userEvent.setup();
        await renderPromptForm();

        await user.click(screen.getByTestId('prompt-preset-weekdays'));
        expect(screen.getByTestId('prompt-time-picker')).toBeTruthy();
        expect(screen.queryByTestId('prompt-day-picker')).toBeNull();
    });

    it('shows time and day picker for Weekly', async () => {
        const user = userEvent.setup();
        await renderPromptForm();

        await user.click(screen.getByTestId('prompt-preset-weekly'));
        expect(screen.getByTestId('prompt-time-picker')).toBeTruthy();
        expect(screen.getByTestId('prompt-day-picker')).toBeTruthy();
    });

    it('shows minute picker for Hourly', async () => {
        const user = userEvent.setup();
        await renderPromptForm();

        await user.click(screen.getByTestId('prompt-preset-hourly'));
        expect(screen.getByTestId('prompt-minute-picker')).toBeTruthy();
        expect(screen.queryByTestId('prompt-time-picker')).toBeNull();
    });

    it('hides time/day pickers for Manual', async () => {
        const user = userEvent.setup();
        await renderPromptForm();

        await user.click(screen.getByTestId('prompt-preset-manual'));
        expect(screen.queryByTestId('prompt-time-picker')).toBeNull();
        expect(screen.queryByTestId('prompt-day-picker')).toBeNull();
        expect(screen.queryByTestId('prompt-minute-picker')).toBeNull();
    });

    it('shows custom schedule panel for Custom', async () => {
        const user = userEvent.setup();
        await renderPromptForm();

        await user.click(screen.getByTestId('prompt-preset-custom'));
        expect(screen.getByTestId('prompt-custom-schedule')).toBeTruthy();
    });

    it('keeps Create off for a wrong custom cron and says why', async () => {
        const user = userEvent.setup();
        await renderPromptForm();
        await user.type(screen.getByTestId('prompt-name-input'), 'Bad');
        await user.type(screen.getByTestId('prompt-instructions-input'), 'Do it');
        await user.click(screen.getByTestId('prompt-preset-custom'));
        const input = screen.getByPlaceholderText('0 9 * * *');
        await user.clear(input);
        await user.type(input, '0 25 * * *');
        expect((await screen.findByTestId('cron-error')).textContent).toBe('Hour must be 0 to 23');
        expect((screen.getByTestId('prompt-submit-btn') as HTMLButtonElement).disabled).toBe(true);
        await user.clear(input);
        await user.type(input, '0 9 * * MON');
        await waitFor(() => expect((screen.getByTestId('prompt-submit-btn') as HTMLButtonElement).disabled).toBe(false));
        expect(screen.getByTestId('cron-next-run')).toBeTruthy();
    });

    it('updates summary text on preset change', async () => {
        const user = userEvent.setup();
        await renderPromptForm();

        expect(screen.getByTestId('prompt-schedule-summary').textContent).toContain('Runs daily');

        await user.click(screen.getByTestId('prompt-preset-weekdays'));
        expect(screen.getByTestId('prompt-schedule-summary').textContent).toContain('Runs weekdays');

        await user.click(screen.getByTestId('prompt-preset-manual'));
        expect(screen.getByTestId('prompt-schedule-summary').textContent).toContain('No timer');
    });
});

describe('ScheduleForm — validation', () => {
    it('disables Create button when name is empty', async () => {
        await renderPromptForm();

        const submitBtn = screen.getByTestId('prompt-submit-btn');
        expect(submitBtn.hasAttribute('disabled')).toBe(true);
    });

    it('disables Create button when instructions are empty', async () => {
        const user = userEvent.setup();
        await renderPromptForm();

        await user.type(screen.getByTestId('prompt-name-input'), 'My Routine');
        const submitBtn = screen.getByTestId('prompt-submit-btn');
        expect(submitBtn.hasAttribute('disabled')).toBe(true);
    });

    it('enables Create button when name and instructions are filled', async () => {
        const user = userEvent.setup();
        await renderPromptForm();

        await user.type(screen.getByTestId('prompt-name-input'), 'My Routine');
        await user.type(screen.getByTestId('prompt-instructions-input'), 'Do the thing');
        const submitBtn = screen.getByTestId('prompt-submit-btn');
        expect(submitBtn.hasAttribute('disabled')).toBe(false);
    });
});

describe('ScheduleForm — payload generation', () => {
    it('submits a daily prompt schedule with correct cron', async () => {
        const user = userEvent.setup();
        const { onCreated } = await renderPromptForm();

        await user.type(screen.getByTestId('prompt-name-input'), 'Daily Review');
        await user.type(screen.getByTestId('prompt-instructions-input'), 'Review all open PRs');
        await user.click(screen.getByRole('button', { name: /create/i }));

        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        const [, body] = mockSchedulesClient.create.mock.calls[0];
        expect(body).toMatchObject({
            name: 'Daily Review',
            target: 'Review all open PRs',
            targetType: 'prompt',
            cron: '0 9 * * *',
            mode: 'ask',
        });
    });

    it('submits a weekdays prompt with correct cron', async () => {
        const user = userEvent.setup();
        const { onCreated } = await renderPromptForm();

        await user.type(screen.getByTestId('prompt-name-input'), 'Weekday Check');
        await user.type(screen.getByTestId('prompt-instructions-input'), 'Run health check');
        await user.click(screen.getByTestId('prompt-preset-weekdays'));
        await user.click(screen.getByRole('button', { name: /create/i }));

        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        const [, body] = mockSchedulesClient.create.mock.calls[0];
        expect(body.cron).toBe('0 9 * * 1-5');
    });

    it('submits a weekly prompt with selected day', async () => {
        const user = userEvent.setup();
        const { onCreated } = await renderPromptForm();

        await user.type(screen.getByTestId('prompt-name-input'), 'Weekly Summary');
        await user.type(screen.getByTestId('prompt-instructions-input'), 'Summarize the week');
        await user.click(screen.getByTestId('prompt-preset-weekly'));
        await user.click(screen.getByTestId('prompt-day-fri'));
        await user.click(screen.getByRole('button', { name: /create/i }));

        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        const [, body] = mockSchedulesClient.create.mock.calls[0];
        expect(body.cron).toBe('0 9 * * 5');
    });

    it('creates a manual prompt with no cron and leaves it active', async () => {
        const user = userEvent.setup();
        const { onCreated } = await renderPromptForm();

        await user.type(screen.getByTestId('prompt-name-input'), 'Manual Task');
        await user.type(screen.getByTestId('prompt-instructions-input'), 'On-demand review');
        await user.click(screen.getByTestId('prompt-preset-manual'));
        await user.click(screen.getByRole('button', { name: /create/i }));

        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        const [, body] = mockSchedulesClient.create.mock.calls[0];
        expect('cron' in body).toBe(false);
        expect(mockSchedulesClient.disable).not.toHaveBeenCalled();
    });

    it('submits with Autopilot mode when selected', async () => {
        const user = userEvent.setup();
        const { onCreated } = await renderPromptForm();

        await user.type(screen.getByTestId('prompt-name-input'), 'Autopilot Routine');
        await user.type(screen.getByTestId('prompt-instructions-input'), 'Run the work');
        await user.click(screen.getByTestId('prompt-mode-autopilot'));
        await user.click(screen.getByRole('button', { name: /create/i }));

        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        const [, body] = mockSchedulesClient.create.mock.calls[0];
        expect(body.mode).toBe('autopilot');
    });
});

describe('ScheduleForm — provider selection', () => {
    it('renders a provider select defaulting to Default (server default)', async () => {
        await renderPromptForm();

        const sel = screen.getByTestId('prompt-provider-select') as HTMLSelectElement;
        expect(sel.value).toBe('');
        expect(within(sel).getByText('Copilot')).toBeTruthy();
        expect(within(sel).getByText('Codex')).toBeTruthy();
        expect(within(sel).getByText('Claude')).toBeTruthy();
    });

    it('loads models for the default active provider on mount', async () => {
        await renderPromptForm();
        await waitFor(() => expect(mockAgentProvidersClient.listModels).toHaveBeenCalledWith('copilot'));
    });

    it('lists models for the selected provider and clears the model override', async () => {
        mockAgentProvidersClient.listModels.mockImplementation((provider: string) =>
            Promise.resolve({ models: [{ id: `${provider}-model` }] }));
        const user = userEvent.setup();
        await renderPromptForm();

        // Pick a model under the default provider first.
        await waitFor(() => expect(within(screen.getByTestId('prompt-model-select')).queryByText('copilot-model')).toBeTruthy());
        await user.selectOptions(screen.getByTestId('prompt-model-select'), 'copilot-model');
        expect((screen.getByTestId('prompt-model-select') as HTMLSelectElement).value).toBe('copilot-model');

        // Switching provider reloads models for it and resets the override to Default.
        await user.selectOptions(screen.getByTestId('prompt-provider-select'), 'claude');
        await waitFor(() => expect(mockAgentProvidersClient.listModels).toHaveBeenCalledWith('claude'));
        await waitFor(() => expect(within(screen.getByTestId('prompt-model-select')).queryByText('claude-model')).toBeTruthy());
        expect((screen.getByTestId('prompt-model-select') as HTMLSelectElement).value).toBe('');
    });

    it('submits the selected provider in the create payload', async () => {
        const user = userEvent.setup();
        const { onCreated } = await renderPromptForm();

        await user.type(screen.getByTestId('prompt-name-input'), 'Provider Routine');
        await user.type(screen.getByTestId('prompt-instructions-input'), 'Do the work');
        await user.selectOptions(screen.getByTestId('prompt-provider-select'), 'claude');
        await user.click(screen.getByRole('button', { name: /create/i }));

        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        const [, body] = mockSchedulesClient.create.mock.calls[0];
        expect(body.provider).toBe('claude');
    });

    it('omits provider (server default) when left as Default', async () => {
        const user = userEvent.setup();
        const { onCreated } = await renderPromptForm();

        await user.type(screen.getByTestId('prompt-name-input'), 'Default Routine');
        await user.type(screen.getByTestId('prompt-instructions-input'), 'Do the work');
        await user.click(screen.getByRole('button', { name: /create/i }));

        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        const [, body] = mockSchedulesClient.create.mock.calls[0];
        expect(body.provider).toBeUndefined();
    });

    it('pre-fills the provider in edit mode', async () => {
        await renderPromptForm({
            mode: 'edit',
            scheduleId: 'sched-1',
            initialValues: {
                name: 'Existing',
                target: 'Do work',
                cron: '0 9 * * *',
                provider: 'codex',
            },
        });

        expect((screen.getByTestId('prompt-provider-select') as HTMLSelectElement).value).toBe('codex');
    });
});

describe('ScheduleForm — edit mode', () => {
    it('pre-fills name, instructions, and infers preset from cron', async () => {
        await renderPromptForm({
            mode: 'edit',
            scheduleId: 'sched-1',
            initialValues: {
                name: 'Existing Routine',
                target: 'Check for stale PRs',
                cron: '0 9 * * 1-5',
                chatMode: 'plan',
            } as any,
        });

        expect((screen.getByTestId('prompt-name-input') as HTMLInputElement).value).toBe('Existing Routine');
        expect((screen.getByTestId('prompt-instructions-input') as HTMLTextAreaElement).value).toBe('Check for stale PRs');
        expect(screen.getByTestId('prompt-preset-weekdays').className).toContain('border-[#5b4bdb]');
        expect(screen.getByTestId('prompt-mode-ask').className).toContain('bg-[#5b4bdb]');
        expect(screen.queryByTestId('prompt-mode-plan')).toBeNull();
        expect(screen.getByText('Edit Routine')).toBeTruthy();
    });

    it('calls update API in edit mode', async () => {
        const user = userEvent.setup();
        const { onCreated } = await renderPromptForm({
            mode: 'edit',
            scheduleId: 'sched-1',
            initialValues: {
                name: 'Existing',
                target: 'Do work',
                cron: '0 9 * * *',
            },
        });

        await user.click(screen.getByRole('button', { name: /save/i }));

        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        expect(mockSchedulesClient.update).toHaveBeenCalledWith('ws-test', 'sched-1', expect.objectContaining({
            name: 'Existing',
            target: 'Do work',
        }));
        expect(mockSchedulesClient.create).not.toHaveBeenCalled();
    });

    it('lets a saved expression the check refuses be renamed while it is unchanged, and blocks it once changed', async () => {
        const user = userEvent.setup();
        mockSchedulesClient.checkCron.mockResolvedValue({ error: 'A step needs a range', text: '', nextRun: null, timeZone: '' });
        const { onCreated } = await renderPromptForm({
            mode: 'edit',
            scheduleId: 'sched-old',
            initialValues: { name: 'Old', target: 'Do work', cron: '0/15 * * * *' },
        });
        const name = screen.getByTestId('prompt-name-input');
        await user.clear(name);
        await user.type(name, 'Renamed');
        const save = screen.getByRole('button', { name: /save/i }) as HTMLButtonElement;
        expect(save.disabled).toBe(false);
        await user.click(save);
        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        expect(mockSchedulesClient.update).toHaveBeenCalledWith('ws-test', 'sched-old', expect.objectContaining({ name: 'Renamed', cron: '0/15 * * * *' }));
    });

    it('blocks saving a changed expression the check refuses', async () => {
        const user = userEvent.setup();
        mockSchedulesClient.checkCron.mockResolvedValue({ error: 'A step needs a range', text: '', nextRun: null, timeZone: '' });
        await renderPromptForm({
            mode: 'edit',
            scheduleId: 'sched-old',
            initialValues: { name: 'Old', target: 'Do work', cron: '0/15 * * * *' },
        });
        const input = screen.getByPlaceholderText('0 9 * * *');
        await user.type(input, ' ');
        await user.type(input, '0');
        await waitFor(() => expect((screen.getByRole('button', { name: /save/i }) as HTMLButtonElement).disabled).toBe(true));
    });

    it('keeps unsaved edits and reports an error when the server rejects an update', async () => {
        const user = userEvent.setup();
        const { onCreated } = await renderPromptForm({
            mode: 'edit',
            scheduleId: 'sched-offline',
            baseUrl: 'https://remote.test',
            initialValues: {
                name: 'Existing',
                target: 'Original prompt',
                cron: '0 9 * * *',
            },
        });
        const instructions = screen.getByTestId('prompt-instructions-input');
        await user.clear(instructions);
        await user.type(instructions, 'Keep this unsaved prompt');
        mockRemoteSchedulesClient.update.mockRejectedValueOnce(new Error('Server offline'));

        await user.click(screen.getByRole('button', { name: /save/i }));

        await waitFor(() => expect(mockRemoteSchedulesClient.update).toHaveBeenCalledWith(
            'ws-test',
            'sched-offline',
            expect.objectContaining({ target: 'Keep this unsaved prompt' }),
        ));
        await waitFor(() => expect(screen.getByTestId('prompt-form-error').textContent).toBe('Server offline'));
        expect(instructions).toHaveProperty('value', 'Keep this unsaved prompt');
        expect(onCreated).not.toHaveBeenCalled();
        expect(mockSchedulesClient.update).not.toHaveBeenCalled();
    });

    it('saves an edit through the schedule owner server', async () => {
        const user = userEvent.setup();
        const { onCreated } = await renderPromptForm({
            mode: 'edit',
            scheduleId: 'remote-sched',
            baseUrl: 'https://remote.test',
            initialValues: { name: 'Remote routine', target: 'Review remote work', cron: '0 9 * * *' },
        });

        await user.click(screen.getByRole('button', { name: /save/i }));

        await waitFor(() => expect(mockRemoteSchedulesClient.update).toHaveBeenCalledWith(
            'ws-test',
            'remote-sched',
            expect.objectContaining({ name: 'Remote routine', target: 'Review remote work' }),
        ));
        expect(mockSchedulesClient.update).not.toHaveBeenCalled();
        expect(onCreated).toHaveBeenCalled();
        expect(screen.queryByTestId('local-notice')).toBeNull();
    });

    it('opens a schedule without a cron as Manual and removes the cron when saved as Manual', async () => {
        const user = userEvent.setup();
        const { onCreated } = await renderPromptForm({
            mode: 'edit',
            scheduleId: 'sched-3',
            initialValues: { name: 'On demand', target: 'Do work' },
        });
        expect(screen.getByTestId('prompt-preset-manual').className).toContain('border-[#5b4bdb]');
        await user.click(screen.getByRole('button', { name: /save/i }));
        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        expect(mockSchedulesClient.update).toHaveBeenCalledWith('ws-test', 'sched-3', expect.objectContaining({ cron: null }));
    });

    it('infers weekly preset from single-day cron', async () => {
        await renderPromptForm({
            mode: 'edit',
            scheduleId: 'sched-2',
            initialValues: {
                name: 'Friday Summary',
                target: 'Summarize week',
                cron: '30 14 * * 5',
            },
        });

        expect(screen.getByTestId('prompt-preset-weekly').className).toContain('border-[#5b4bdb]');
        expect(screen.getByTestId('prompt-day-fri').className).toContain('border-[#5b4bdb]');
        expect((screen.getByTestId('prompt-hour-select') as HTMLSelectElement).value).toBe('14');
        expect((screen.getByTestId('prompt-minute-select') as HTMLSelectElement).value).toBe('30');
    });
});

describe('ScheduleForm — AI refine instructions', () => {
    it('disables the refine button when instructions are empty', async () => {
        await renderPromptForm();

        const btn = screen.getByTestId('prompt-refine-btn');
        expect(btn.hasAttribute('disabled')).toBe(true);
    });

    it('enables the refine button once instructions are present', async () => {
        const user = userEvent.setup();
        await renderPromptForm();

        await user.type(screen.getByTestId('prompt-instructions-input'), 'check the prs');
        expect(screen.getByTestId('prompt-refine-btn').hasAttribute('disabled')).toBe(false);
    });

    it('opens the refine panel and applies the refined text to the textarea', async () => {
        const user = userEvent.setup();
        await renderPromptForm();

        await user.type(screen.getByTestId('prompt-instructions-input'), 'check the prs');
        await user.click(screen.getByTestId('prompt-refine-btn'));

        expect(screen.getByTestId('schedule-refine-panel')).toBeTruthy();

        // Run the refine → preview → apply flow.
        await user.click(screen.getByTestId('schedule-refine-submit'));
        await waitFor(() => expect(screen.getByTestId('schedule-refine-apply')).toBeTruthy());

        expect(mockSchedulesClient.refine).toHaveBeenCalledWith(
            'ws-test',
            expect.objectContaining({ instructions: 'check the prs' }),
            expect.objectContaining({ signal: expect.any(AbortSignal) }),
        );

        await user.click(screen.getByTestId('schedule-refine-apply'));

        await waitFor(() => {
            expect((screen.getByTestId('prompt-instructions-input') as HTMLTextAreaElement).value)
                .toBe('Review all open PRs and report blockers.');
        });
        // Panel closes after apply.
        expect(screen.queryByTestId('schedule-refine-panel')).toBeNull();
    });

    it('closes the refine panel on cancel without changing instructions', async () => {
        const user = userEvent.setup();
        await renderPromptForm();

        await user.type(screen.getByTestId('prompt-instructions-input'), 'check the prs');
        await user.click(screen.getByTestId('prompt-refine-btn'));
        const panel = screen.getByTestId('schedule-refine-panel');
        expect(panel).toBeTruthy();

        await user.click(within(panel).getByRole('button', { name: /cancel/i }));

        expect(screen.queryByTestId('schedule-refine-panel')).toBeNull();
        expect((screen.getByTestId('prompt-instructions-input') as HTMLTextAreaElement).value).toBe('check the prs');
    });
});

describe('ScheduleForm — additional options', () => {
    it('keeps additional options collapsed by default', async () => {
        await renderPromptForm();

        expect(screen.getByTestId('prompt-options-toggle').getAttribute('aria-expanded')).toBe('false');
        expect(screen.queryByTestId('prompt-options-panel')).toBeNull();
    });

    it('expands to show output folder and failure behavior', async () => {
        const user = userEvent.setup();
        await renderPromptForm();

        await user.click(screen.getByTestId('prompt-options-toggle'));
        expect(screen.getByTestId('prompt-options-panel')).toBeTruthy();
        expect(screen.getByTestId('prompt-output-folder')).toBeTruthy();
        expect(screen.getByTestId('prompt-on-failure')).toBeTruthy();
    });

    it('opens options by default when non-default values are present', async () => {
        await renderPromptForm({
            initialValues: {
                name: 'Test',
                target: 'Do work',
                cron: '0 9 * * *',
                outputFolder: '~/custom',
            },
        });

        expect(screen.getByTestId('prompt-options-toggle').getAttribute('aria-expanded')).toBe('true');
        expect(screen.getByTestId('prompt-options-panel')).toBeTruthy();
    });
});

describe('ScheduleForm — store picker (My/Repo)', () => {
    it('hides the store picker by default (classic tab)', async () => {
        await renderPromptForm();
        expect(screen.queryByTestId('prompt-store-picker')).toBeNull();
    });

    it('hides the store picker in edit mode even when enabled', async () => {
        await renderPromptForm({
            storePicker: true,
            mode: 'edit',
            scheduleId: 'sched-1',
            initialValues: { name: 'Existing', target: 'Do work', cron: '0 9 * * *' },
        });
        expect(screen.queryByTestId('prompt-store-picker')).toBeNull();
    });

    it('shows the store picker in create mode when enabled, defaulting to My', async () => {
        await renderPromptForm({ storePicker: true });

        expect(screen.getByTestId('prompt-store-picker')).toBeTruthy();
        expect(screen.getByTestId('prompt-store-my').className).toContain('bg-[#5b4bdb]');
        // Repo hint only appears once Repo is chosen.
        expect(screen.queryByTestId('prompt-store-repo-hint')).toBeNull();
    });

    it('defaults to the user store — create only, no move', async () => {
        const user = userEvent.setup();
        const { onCreated } = await renderPromptForm({ storePicker: true });

        await user.type(screen.getByTestId('prompt-name-input'), 'My Routine');
        await user.type(screen.getByTestId('prompt-instructions-input'), 'Do the thing');
        await user.click(screen.getByRole('button', { name: /create/i }));

        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        expect(mockSchedulesClient.create).toHaveBeenCalled();
        expect(mockSchedulesClient.move).not.toHaveBeenCalled();
        expect(onCreated).toHaveBeenCalledWith({ id: 'new-sched-1', source: 'user' });
    });

    it('creates then moves to repo and reports the moved id + repo source', async () => {
        const user = userEvent.setup();
        const { onCreated } = await renderPromptForm({ storePicker: true });

        await user.type(screen.getByTestId('prompt-name-input'), 'Repo Routine');
        await user.type(screen.getByTestId('prompt-instructions-input'), 'Do team work');
        await user.click(screen.getByTestId('prompt-store-repo'));
        expect(screen.getByTestId('prompt-store-repo-hint')).toBeTruthy();
        await user.click(screen.getByRole('button', { name: /create/i }));

        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        expect(mockSchedulesClient.create).toHaveBeenCalled();
        expect(mockSchedulesClient.move).toHaveBeenCalledWith('ws-test', 'new-sched-1', 'repo');
        // The move re-keys the schedule (repo:<slug>); navigation uses the moved id.
        expect(onCreated).toHaveBeenCalledWith({ id: 'repo:new-sched-1', source: 'repo' });
    });
});

describe('ScheduleForm — onDirtyChange', () => {
    it('reports dirty=true once a field diverges from its initial value and false when reverted', async () => {
        const user = userEvent.setup();
        const onDirtyChange = vi.fn();
        await renderPromptForm({ onDirtyChange });

        // Fires once on mount with the clean baseline.
        await waitFor(() => expect(onDirtyChange).toHaveBeenCalledWith(false));
        onDirtyChange.mockClear();

        await user.type(screen.getByTestId('prompt-name-input'), 'x');
        await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));

        await user.clear(screen.getByTestId('prompt-name-input'));
        await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
    });

    it('stays clean (dirty=false) in edit mode until a field changes', async () => {
        const user = userEvent.setup();
        const onDirtyChange = vi.fn();
        await renderPromptForm({
            mode: 'edit',
            scheduleId: 'sched-1',
            onDirtyChange,
            initialValues: {
                name: 'daily-review',
                target: 'review PRs',
                cron: '0 9 * * *',
                chatMode: 'ask',
                onFailure: 'notify',
            },
        });

        // Prefilled edit form is not dirty on mount.
        await waitFor(() => expect(onDirtyChange).toHaveBeenCalledWith(false));
        expect(onDirtyChange).not.toHaveBeenCalledWith(true);

        await user.type(screen.getByTestId('prompt-instructions-input'), '!');
        await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));
    });

    it('reports dirty=false on unmount', async () => {
        const user = userEvent.setup();
        const onDirtyChange = vi.fn();
        const { unmount } = await renderPromptForm({ onDirtyChange });

        await user.type(screen.getByTestId('prompt-name-input'), 'wip');
        await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));

        onDirtyChange.mockClear();
        unmount();
        expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    });
});

describe('ScheduleForm — starter templates', () => {
    it('fills the form from an event template and creates it with its repo events and no timer', async () => {
        const user = userEvent.setup();
        const { onCreated } = await renderPromptForm();

        await user.click(screen.getByTestId('automation-template-review-prs'));
        expect((screen.getByTestId('prompt-name-input') as HTMLInputElement).value).toBe('review-new-prs');
        expect(screen.getByTestId('template-events').textContent).toContain('PR opened, ready_for_review');
        await user.click(screen.getByRole('button', { name: /create/i }));

        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        const [, body] = mockSchedulesClient.create.mock.calls[0];
        expect(body.events).toEqual([{ event: 'pull_request', actions: ['opened', 'ready_for_review'] }]);
        expect(body.chatPolicy).toBe('one-per-item');
        expect(body).not.toHaveProperty('cron');
    });

    it('drops the template chat policy when its events are removed', async () => {
        const user = userEvent.setup();
        const { onCreated } = await renderPromptForm();

        await user.click(screen.getByTestId('automation-template-triage-issues'));
        expect(screen.getByTestId('template-chat-policy')).toBeTruthy();
        await user.click(screen.getByTestId('template-events-clear'));
        await user.click(screen.getByRole('button', { name: /create/i }));

        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        const [, body] = mockSchedulesClient.create.mock.calls[0];
        expect(body).not.toHaveProperty('events');
        expect(body).not.toHaveProperty('chatPolicy');
    });

    it('fills a timer template and lets the user drop template events', async () => {
        const user = userEvent.setup();
        const { onCreated } = await renderPromptForm();

        await user.click(screen.getByTestId('automation-template-failed-ci'));
        await user.click(screen.getByTestId('template-events-clear'));
        expect(screen.queryByTestId('template-events')).toBeNull();
        await user.click(screen.getByTestId('automation-template-weekly-summary'));
        expect(screen.getByTestId('automation-template-weekly-summary').getAttribute('aria-pressed')).toBe('true');
        await user.click(screen.getByRole('button', { name: /create/i }));

        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        const [, body] = mockSchedulesClient.create.mock.calls[0];
        expect(body.cron).toBe('0 9 * * 1');
        expect(body).not.toHaveProperty('events');
        expect(body).not.toHaveProperty('chatPolicy');
    });

    it('is not offered when editing', async () => {
        await renderPromptForm({ mode: 'edit', scheduleId: 's1', initialValues: { name: 'x', target: 'y', cron: '0 9 * * *' } as any });
        expect(screen.queryByTestId('automation-templates')).toBeNull();
    });
});
