/**
 * Tests for RepoSchedulesTab schedule template quick-starters.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { AppProvider } from '../../src/react/contexts/AppContext';
import { QueueProvider } from '../../src/react/contexts/QueueContext';
import { ToastProvider } from '../../src/react/contexts/ToastContext';
import { describeCron, CRON_EXAMPLES } from '../../src/react/features/schedules/RepoSchedulesTab';

// Schedules: the SchedulesApi fake on the client each call was made through.
vi.mock('../../src/react/api/automations', () => ({ schedulesApi: (client: { schedules: unknown }) => client.schedules }));

const { mockSchedulesClient, mockModelsClient, mockAgentProvidersClient } = vi.hoisted(() => ({
    mockSchedulesClient: {
        list: vi.fn(),
        history: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
        disable: vi.fn(),
        enable: vi.fn(),
        delete: vi.fn(),
        move: vi.fn(),
        run: vi.fn(),
    },
    mockModelsClient: {
        list: vi.fn(),
    },
    mockAgentProvidersClient: {
        listModels: vi.fn().mockResolvedValue({ models: [] }),
    },
}));

// Mock fetch and fetchApi so the component can render without a real server
const mockFetch = vi.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ schedules: [] }),
});
vi.stubGlobal('fetch', mockFetch);

const mockFetchApi = vi.fn().mockResolvedValue({ schedules: [] });
vi.mock('../../src/react/hooks/useApi', () => ({
    fetchApi: (...args: any[]) => mockFetchApi(...args),
}));

vi.mock('../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => ({
        schedules: mockSchedulesClient,
        models: mockModelsClient,
        agentProviders: mockAgentProvidersClient,
        // AC-07: the tab now reads notes-git status via the clone-aware client.
        notes: { getGitStatus: vi.fn().mockResolvedValue({ initialized: false }) },
    }),
}));

vi.mock('../../src/react/utils/config', () => ({
    getApiBase: () => 'http://localhost:4000/api',
    isRalphEnabled: () => false,
    getActiveProvider: () => 'copilot' as const,
}));

vi.mock('../../src/react/utils/format', () => ({
    formatRelativeTime: (d: string) => d,
}));


function Wrap({ children }: { children: ReactNode }) {
    return (
        <AppProvider>
            <QueueProvider>
                <ToastProvider value={{ addToast: vi.fn(), removeToast: vi.fn(), toasts: [] }}>
                    {children}
                </ToastProvider>
            </QueueProvider>
        </AppProvider>
    );
}

// Lazy-import the component after mocks are set up
async function renderSchedulesTab() {
    const { RepoSchedulesTab } = await import(
        '../../src/react/features/schedules/RepoSchedulesTab'
    );
    const result = render(
        <Wrap>
            <RepoSchedulesTab workspaceId="ws-1" />
        </Wrap>,
    );
    // Wait for loading state to resolve
    await waitFor(() => {
        expect(screen.queryByText('Loading schedules...')).toBeNull();
    });
    return result;
}

// ============================================================================
// Split-panel layout tests
// ============================================================================

const MOCK_SCHEDULE = {
    id: 'sched-1',
    name: 'Test Schedule',
    target: 'pipelines/test/pipeline.yaml',
    targetType: 'prompt' as const,
    cron: '0 */2 * * *',
    cronDescription: 'Every 2 hours',
    params: {},
    onFailure: 'notify',
    status: 'active',
    isRunning: false,
    nextRun: new Date(Date.now() + 3600000).toISOString(),
    createdAt: new Date().toISOString(),
};

const MOCK_SCHEDULE_2 = {
    id: 'sched-2',
    name: 'Second Schedule',
    target: 'pipelines/other/pipeline.yaml',
    targetType: 'prompt' as const,
    cron: '*/5 * * * *',
    cronDescription: 'Every 5 minutes',
    params: {},
    onFailure: 'notify',
    status: 'active',
    isRunning: false,
    nextRun: new Date(Date.now() + 300000).toISOString(),
    createdAt: new Date().toISOString(),
};

async function renderWithSchedules(schedules = [MOCK_SCHEDULE]) {
    mockSchedulesClient.list.mockResolvedValue(schedules);
    mockSchedulesClient.history.mockResolvedValue([]);
    mockSchedulesClient.create.mockResolvedValue({});
    mockModelsClient.list.mockResolvedValue([]);
    mockFetchApi.mockImplementation((url: string) => {
        if (url.includes('/history')) return Promise.resolve({ history: [] });
        return Promise.resolve({ schedules });
    });
    mockFetch.mockImplementation((url: string) => {
        if (url.includes('/schedules') && url.includes('/history')) {
            return Promise.resolve({ ok: true, json: () => Promise.resolve({ history: [] }) });
        }
        if (url.includes('/schedules') && (!url.includes('/schedules/') || url.endsWith('/schedules'))) {
            return Promise.resolve({ ok: true, json: () => Promise.resolve({ schedules }) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    return renderSchedulesTab();
}

describe('Split-panel layout', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('auto-selects first schedule on load and shows its detail in right panel', async () => {
        await renderWithSchedules();

        // No click performed — detail should auto-appear
        await waitFor(() => {
            expect(screen.getAllByText('Test Schedule').length).toBeGreaterThanOrEqual(1);
            expect(screen.getByText('pipelines/test/pipeline.yaml')).toBeTruthy();
        });
    });

    it('clicking a schedule row shows that schedule\'s detail in the right panel', async () => {
        await renderWithSchedules([MOCK_SCHEDULE, MOCK_SCHEDULE_2]);

        // Click the second schedule row in the left panel
        fireEvent.click(screen.getByText(MOCK_SCHEDULE_2.name));

        await waitFor(() => {
            expect(screen.getByText(MOCK_SCHEDULE_2.target)).toBeTruthy();
        });
    });

    it('keeps a row selected when clicked as soon as the list appears', async () => {
        const ready = renderWithSchedules([MOCK_SCHEDULE, MOCK_SCHEDULE_2]);
        await waitFor(() => {
            // Click at the DOM mutation, before passive default-selection effects can run.
            fireEvent.click(screen.getByText(MOCK_SCHEDULE_2.name));
        });
        await ready;
        await waitFor(() => {
            expect(screen.getByText(MOCK_SCHEDULE_2.target)).toBeTruthy();
        });
        expect(screen.getByRole('option', { name: /Second Schedule/ })).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByRole('option', { name: /Test Schedule/ })).toHaveAttribute('aria-selected', 'false');
        expect(location.hash).toBe('#repos/ws-1/schedules/sched-2');
    });

    it('clicking "+ New" shows schedule form in the right panel while left list remains visible', async () => {
        await renderWithSchedules();

        fireEvent.click(screen.getByText('+ New'));

        await waitFor(() => {
            expect(screen.getByText('New Routine')).toBeTruthy();
            expect(screen.getByText(MOCK_SCHEDULE.name)).toBeTruthy();
        });
    });

    it('selected row gets the active highlight (bg + inset border)', async () => {
        await renderWithSchedules([MOCK_SCHEDULE, MOCK_SCHEDULE_2]);

        // First schedule is auto-selected
        await waitFor(() => {
            const rows = screen.getAllByRole('option');
            const firstRow = rows.find(r => r.textContent?.includes(MOCK_SCHEDULE.name));
            expect(firstRow?.getAttribute('aria-selected')).toBe('true');
            expect(firstRow?.className).toContain('bg-[#eeecfc]');
            expect(firstRow?.className).toContain('shadow-[inset_0_0_0_1px_#cdc7f8]');
        });

        // Click the second schedule; it should gain the class and first should lose it
        fireEvent.click(screen.getByText(MOCK_SCHEDULE_2.name));

        await waitFor(() => {
            const rows = screen.getAllByRole('option');
            const secondRow = rows.find(r => r.textContent?.includes(MOCK_SCHEDULE_2.name));
            expect(secondRow?.getAttribute('aria-selected')).toBe('true');
            expect(secondRow?.className).toContain('bg-[#eeecfc]');

            const firstRow = rows.find(r => r.textContent?.includes(MOCK_SCHEDULE.name));
            expect(firstRow?.getAttribute('aria-selected')).toBe('false');
            expect(firstRow?.className).not.toContain('bg-[#eeecfc]');
        });
    });

    it('clicking a different schedule replaces the right panel content', async () => {
        await renderWithSchedules([MOCK_SCHEDULE, MOCK_SCHEDULE_2]);

        // First schedule auto-selected — its detail is visible
        await waitFor(() => {
            expect(screen.getByText(MOCK_SCHEDULE.target)).toBeTruthy();
        });

        // Select the second schedule
        fireEvent.click(screen.getByText(MOCK_SCHEDULE_2.name));

        await waitFor(() => {
            expect(screen.getByText(MOCK_SCHEDULE_2.target)).toBeTruthy();
        });
    });

    it('detail panel shows Model field when schedule has a model set', async () => {
        const scheduleWithModel = { ...MOCK_SCHEDULE, model: 'claude-sonnet-4.6' };
        await renderWithSchedules([scheduleWithModel]);

        await waitFor(() => {
            expect(screen.getByTestId('schedule-model').textContent).toBe('claude-sonnet-4.6');
        });
    });

    it('detail panel does not show Model field when schedule has no model', async () => {
        await renderWithSchedules([MOCK_SCHEDULE]);

        await waitFor(() => {
            expect(screen.queryByTestId('schedule-model')).toBeNull();
        });
    });
});

// ============================================================================
// describeCron unit tests
// ============================================================================

describe('describeCron', () => {
    it('returns "Every minute" for * * * * *', () => {
        expect(describeCron('* * * * *')).toBe('Every minute');
    });

    it('returns "Every N minutes" for */N patterns', () => {
        expect(describeCron('*/5 * * * *')).toBe('Every 5 minutes');
        expect(describeCron('*/1 * * * *')).toBe('Every 1 minute');
        expect(describeCron('*/30 * * * *')).toBe('Every 30 minutes');
    });

    it('returns "Every N hours" for 0 */N patterns', () => {
        expect(describeCron('0 */6 * * *')).toBe('Every 6 hours');
        expect(describeCron('0 */1 * * *')).toBe('Every 1 hour');
    });

    it('returns "Every hour" for 0 * * * *, and the minute otherwise', () => {
        expect(describeCron('0 * * * *')).toBe('Every hour');
        expect(describeCron('59 * * * *')).toBe('Every hour at :59');
        expect(describeCron('5 * * * *')).toBe('Every hour at :05');
    });

    it('returns "Every day at HH:MM" for fixed time patterns', () => {
        expect(describeCron('0 9 * * *')).toBe('Every day at 09:00');
        expect(describeCron('30 14 * * *')).toBe('Every day at 14:30');
        expect(describeCron('0 0 * * *')).toBe('Every day at 00:00');
    });

    it('returns "Weekdays at HH:MM" for 1-5 dow', () => {
        expect(describeCron('0 9 * * 1-5')).toBe('Weekdays at 09:00');
        expect(describeCron('59 23 * * 1-5')).toBe('Weekdays at 23:59');
        expect(describeCron('0 10 * * 0,6')).toBe('Weekends at 10:00');
        expect(describeCron('0 10 * * 6,7')).toBe('Weekends at 10:00');
    });

    it('returns weekday name for single dow', () => {
        expect(describeCron('0 0 * * 0')).toBe('Every Sunday at 00:00');
        expect(describeCron('0 9 * * 7')).toBe('Every Sunday at 09:00');
        expect(describeCron('0 8 * * 1')).toBe('Every Monday at 08:00');
        expect(describeCron('0 17 * * 5')).toBe('Every Friday at 17:00');
    });

    it('returns monthly description for fixed dom', () => {
        expect(describeCron('0 12 1 * *')).toBe('1st of every month at 12:00');
        expect(describeCron('0 0 2 * *')).toBe('2nd of every month at 00:00');
        expect(describeCron('0 0 3 * *')).toBe('3rd of every month at 00:00');
        expect(describeCron('0 9 15 * *')).toBe('15th of every month at 09:00');
    });

    it('returns empty string for unrecognized patterns', () => {
        expect(describeCron('0 9 * 1 *')).toBe('');
        expect(describeCron('5 */2 * * 1-5')).toBe('');
        expect(describeCron('invalid')).toBe('');
        expect(describeCron('')).toBe('');
    });

    it('handles extra whitespace in input', () => {
        expect(describeCron('  * * * * *  ')).toBe('Every minute');
        expect(describeCron('0  9  *  *  *')).toBe('Every day at 09:00');
    });
});

// ============================================================================
// CRON_EXAMPLES data shape tests
// ============================================================================

describe('CRON_EXAMPLES', () => {
    it('exports at least 6 examples', () => {
        expect(CRON_EXAMPLES.length).toBeGreaterThanOrEqual(6);
    });

    it('every example has label and expr', () => {
        for (const ex of CRON_EXAMPLES) {
            expect(ex.label).toBeTruthy();
            expect(ex.expr).toBeTruthy();
        }
    });

    it('every example expression has 5 fields', () => {
        for (const ex of CRON_EXAMPLES) {
            expect(ex.expr.trim().split(/\s+/).length).toBe(5);
        }
    });

    it('every example is described by describeCron (non-empty)', () => {
        for (const ex of CRON_EXAMPLES) {
            expect(describeCron(ex.expr)).not.toBe('');
        }
    });
});

// ============================================================================
// Cron hint panel integration tests
// ============================================================================

describe('Cron hint panel UI', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockSchedulesClient.list.mockResolvedValue([]);
        mockSchedulesClient.history.mockResolvedValue([]);
        mockSchedulesClient.create.mockResolvedValue({});
        mockModelsClient.list.mockResolvedValue([]);
        mockFetchApi.mockResolvedValue({ schedules: [] });
        mockFetch.mockResolvedValue({
            ok: true,
            json: () => Promise.resolve({ schedules: [] }),
        });
    });

    it('shows cron hint panel when cron mode is active', async () => {
        await renderSchedulesTab();
        fireEvent.click(screen.getByText('+ New'));

        fireEvent.click(screen.getByTestId('prompt-preset-custom'));
        fireEvent.click(screen.getByTestId('schedule-trigger-mode-cron'));

        expect(screen.getByTestId('cron-hint-panel')).toBeTruthy();
        expect(screen.getByTestId('cron-field-legend')).toBeTruthy();
        expect(screen.getByTestId('cron-examples')).toBeTruthy();
    });

    it('does not show cron hint panel in interval mode', async () => {
        await renderSchedulesTab();
        fireEvent.click(screen.getByText('+ New'));

        fireEvent.click(screen.getByTestId('prompt-preset-custom'));
        fireEvent.click(screen.getByTestId('schedule-trigger-mode-interval'));

        expect(screen.queryByTestId('cron-hint-panel')).toBeNull();
    });

    it('field legend displays all 5 cron field badges', async () => {
        await renderSchedulesTab();
        fireEvent.click(screen.getByText('+ New'));
        fireEvent.click(screen.getByTestId('prompt-preset-custom'));
        fireEvent.click(screen.getByTestId('schedule-trigger-mode-cron'));

        const legend = screen.getByTestId('cron-field-legend');
        expect(legend.textContent).toContain('min');
        expect(legend.textContent).toContain('hr');
        expect(legend.textContent).toContain('dom');
        expect(legend.textContent).toContain('mon');
        expect(legend.textContent).toContain('dow');
    });

    it('shows human-readable description for default cron value', async () => {
        await renderSchedulesTab();
        fireEvent.click(screen.getByText('+ New'));
        fireEvent.click(screen.getByTestId('prompt-preset-custom'));
        fireEvent.click(screen.getByTestId('schedule-trigger-mode-cron'));

        // The custom schedule starts from "0 9 * * *"
        const desc = screen.getByTestId('cron-description');
        expect(desc.textContent).toBe('Every day at 09:00');
    });

    it('clicking an example populates the cron input', async () => {
        await renderSchedulesTab();
        fireEvent.click(screen.getByText('+ New'));
        fireEvent.click(screen.getByTestId('prompt-preset-custom'));
        fireEvent.click(screen.getByTestId('schedule-trigger-mode-cron'));

        // Click "Every 5 minutes" example
        const exBtn = screen.getByTestId('cron-example-*/5-*-*-*-*');
        fireEvent.click(exBtn);

        const input = screen.getByPlaceholderText('0 9 * * *') as HTMLInputElement;
        expect(input.value).toBe('*/5 * * * *');
    });

    it('renders example buttons for all CRON_EXAMPLES', async () => {
        await renderSchedulesTab();
        fireEvent.click(screen.getByText('+ New'));
        fireEvent.click(screen.getByTestId('prompt-preset-custom'));
        fireEvent.click(screen.getByTestId('schedule-trigger-mode-cron'));

        for (const ex of CRON_EXAMPLES) {
            expect(screen.getByRole('button', { name: ex.label })).toBeTruthy();
        }
    });
});
