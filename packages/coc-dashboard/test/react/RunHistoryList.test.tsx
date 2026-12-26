/**
 * Tests for RunHistoryList ISO date sub-row.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { AppProvider } from '../../src/react/contexts/AppContext';
import { QueueProvider } from '../../src/react/contexts/QueueContext';
import { ToastProvider } from '../../src/react/contexts/ToastContext';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

const mockFetchApi = vi.fn();
vi.mock('../../src/react/hooks/useApi', () => ({
    fetchApi: (...args: any[]) => mockFetchApi(...args),
}));

vi.mock('../../src/react/utils/config', () => ({
    getApiBase: () => 'http://localhost:4000/api',
    isRalphEnabled: () => false,
}));

vi.mock('../../src/react/utils/format', async (importOriginal) => ({
    ...await importOriginal<object>(),
    formatRelativeTime: (d: string) => `rel:${d}`,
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

async function getRunHistoryList() {
    const mod = await import('../../src/react/features/chat/RunHistoryList');
    return mod.RunHistoryList;
}

const MOCK_RUN = {
    id: 'run-1',
    scheduleId: 'sched-1',
    startedAt: '2026-03-24T02:14:22.000Z',
    completedAt: '2026-03-24T02:19:34.000Z',
    status: 'completed',
    durationMs: 312000,
    exitCode: 0,
    processId: 'proc-1',
};

describe('RunHistoryList — flex layout', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
        mockFetchApi.mockResolvedValue({ history: [] });
    });

    it('renders ISO date inline beside relative time', async () => {
        const RunHistoryList = await getRunHistoryList();
        render(
            <Wrap>
                <RunHistoryList
                    runs={[MOCK_RUN]}
                    scheduleId="sched-1"
                    wsId="ws-1"
                    onRunNow={vi.fn()}
                    isRunning={false}
                />
            </Wrap>,
        );
        const isoDate = screen.getByTestId('iso-date-run-1');
        expect(isoDate).toBeTruthy();
        expect(isoDate.textContent).toBe('2026-03-24 02:14:22');
        // ISO date is now muted (not monospace) per the redesign.
        expect(isoDate.className).toMatch(/text-gh-ink-soft|text-ink-faint/);
    });

    it('shows the reason a run failed', async () => {
        const RunHistoryList = await getRunHistoryList();
        render(
            <Wrap>
                <RunHistoryList
                    runs={[{ ...MOCK_RUN, status: 'failed', error: 'Exit code 3' }]}
                    scheduleId="sched-1"
                    wsId="ws-1"
                    onRunNow={vi.fn()}
                    isRunning={false}
                />
            </Wrap>,
        );
        expect(screen.getByTestId('run-error-run-1').textContent).toBe('Exit code 3');
    });

    it('says when a time was missed and why, and when a late run was due', async () => {
        const RunHistoryList = await getRunHistoryList();
        const missed = { ...MOCK_RUN, id: 'run-m', status: 'missed', trigger: 'cron', error: 'CoC was not running', processId: undefined };
        const late = { ...MOCK_RUN, id: 'run-l', trigger: 'cron', summary: 'Late: due at 2026-03-24T02:00:00.000Z. CoC was not running' };
        render(
            <Wrap>
                <RunHistoryList runs={[late, missed]} scheduleId="sched-1" wsId="ws-1" onRunNow={vi.fn()} isRunning={false} />
            </Wrap>,
        );
        expect(screen.getByTestId('run-missed-run-m').textContent).toMatch(/^Missed at .+: CoC was not running$/);
        expect(screen.queryByTestId('run-error-run-m')).toBeNull();
        expect(screen.getByTestId('run-summary-run-l').textContent).toMatch(/^Late: due at .+\. CoC was not running$/);
    });
});
