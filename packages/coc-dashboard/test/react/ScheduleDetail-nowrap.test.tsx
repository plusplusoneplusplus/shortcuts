/**
 * Tests for ScheduleDetail — path wrapping (no truncate, break-all).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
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

vi.mock('../../src/react/utils/format', () => ({
    formatRelativeTime: (d: string) => `rel:${d}`,
}));

vi.mock('../../src/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => ({ isMobile: false, isTablet: false, isDesktop: true }),
}));

vi.mock('../../src/react/hooks/ui/useResizablePanel', () => ({
    useResizablePanel: () => ({
        width: 288,
        isDragging: false,
        handleMouseDown: vi.fn(),
        handleTouchStart: vi.fn(),
        resetWidth: vi.fn(),
    }),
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

async function getScheduleDetail() {
    const { ScheduleDetail } = await import(
        '../../src/react/features/schedules/ScheduleDetail'
    );
    return ScheduleDetail;
}

const LONG_PATH_SCHEDULE = {
    id: 'sched-long',
    name: 'Long Path Schedule',
    target: 'very/deeply/nested/folder/structure/with/many/segments/pipeline.yaml',
    targetType: 'prompt' as const,
    cron: '0 * * * *',
    cronDescription: 'Every hour',
    params: {},
    onFailure: 'continue',
    status: 'active',
    isRunning: false,
    nextRun: new Date(Date.now() + 3600000).toISOString(),
    createdAt: new Date().toISOString(),
    outputFolder: '/home/user/.coc/repos/workspace-id-hash/tasks/very-long-output-folder-name',
};

function renderDetail(schedule = LONG_PATH_SCHEDULE) {
    return {
        schedule,
        workspaceId: 'ws-1',
        history: [],
        editingId: null,
        onRunNow: vi.fn(),
        onPauseResume: vi.fn(),
        onEdit: vi.fn(),
        onDuplicate: vi.fn(),
        onDelete: vi.fn(),
        onCancelEdit: vi.fn(),
        onSaved: vi.fn(),
    };
}

describe('ScheduleDetail — path wrapping', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
        mockFetchApi.mockResolvedValue({ history: [] });
    });

    it('target basename does not use truncate class', async () => {
        const ScheduleDetail = await getScheduleDetail();
        render(
            <Wrap>
                <ScheduleDetail {...renderDetail()} />
            </Wrap>,
        );
        const basename = screen.getByTestId('target-basename');
        expect(basename.className).not.toContain('truncate');
        expect(basename.className).toContain('block');
    });

    it('full target path uses break-all for wrapping', async () => {
        const ScheduleDetail = await getScheduleDetail();
        render(
            <Wrap>
                <ScheduleDetail {...renderDetail()} />
            </Wrap>,
        );
        const info = screen.getByTestId('schedule-info');
        // The full path span is the second span in the target dd
        const pathSpans = info.querySelectorAll('span.font-mono');
        const fullPathSpan = Array.from(pathSpans).find(s => s.textContent === LONG_PATH_SCHEDULE.target);
        expect(fullPathSpan).toBeTruthy();
        expect(fullPathSpan!.className).toContain('break-all');
        expect(fullPathSpan!.className).not.toContain('truncate');
    });

    it.each([
        ['Review the src/api folder and report issues.', 'prompt', {}],
        ['Review the src\\api folder and report issues.', 'prompt', {}],
        ['Review the files\nsrc/api', 'prompt', {}],
    ] as const)('shows the complete prompt %s', async (target, targetType, params) => {
        const ScheduleDetail = await getScheduleDetail();
        render(
            <Wrap>
                <ScheduleDetail {...renderDetail()} schedule={{ ...LONG_PATH_SCHEDULE, target, targetType, params }} />
            </Wrap>,
        );
        expect(screen.getByTestId('target-basename').textContent).toBe(target);
    });

    it.each([
        ['folder\\nested\\pipeline.yaml', 'prompt', {}, 'pipeline.yaml'],
        ['folder with spaces/script.sh', 'script', {}, 'script.sh'],
        ['folder with spaces/pipeline.yaml', 'prompt', { pipeline: 'pipeline' }, 'pipeline.yaml'],
    ] as const)('shows a basename and full path for %s', async (target, targetType, params, basename) => {
        const ScheduleDetail = await getScheduleDetail();
        render(
            <Wrap>
                <ScheduleDetail {...renderDetail()} schedule={{ ...LONG_PATH_SCHEDULE, target, targetType, params }} />
            </Wrap>,
        );
        expect(screen.getByTestId('target-basename').textContent).toBe(basename);
        const path = Array.from(screen.getByTestId('schedule-info').querySelectorAll('span.font-mono'))
            .find(span => span.textContent === target);
        expect(path?.className).toContain('break-all');
    });

    it('output folder does not use truncate and has break-all', async () => {
        const ScheduleDetail = await getScheduleDetail();
        render(
            <Wrap>
                <ScheduleDetail {...renderDetail()} />
            </Wrap>,
        );
        const outputFolder = screen.getByTestId('output-folder');
        expect(outputFolder.className).not.toContain('truncate');
        expect(outputFolder.className).toContain('break-all');
    });
});
