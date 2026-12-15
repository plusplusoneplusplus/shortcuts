import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { UsageLimitRetryState } from '@plusplusoneplusplus/coc-shared/coc';
import { UsageLimitRetryBanner, formatWait } from '../../src/react/features/chat/UsageLimitRetryBanner';

const NOW = Date.parse('2026-12-11T12:00:00Z');
const state: UsageLimitRetryState = {
    provider: 'claude', failedAt: '2026-12-11T11:59:00Z', firesAt: '2026-12-11T14:15:00Z',
    resetsAt: '2026-12-11T14:14:00Z', resetSource: 'quota', attempt: 1, wakeupId: 'usage-retry_1',
};

describe('formatWait', () => {
    it('formats waits in days, hours and minutes', () => {
        expect(formatWait(2 * 3_600_000 + 14 * 60_000)).toBe('2 h 14 m');
        expect(formatWait(5 * 60_000)).toBe('5 m');
        expect(formatWait(3 * 86_400_000 + 2 * 3_600_000)).toBe('3 d 2 h');
        expect(formatWait(30_000)).toBe('less than a minute');
        expect(formatWait(-1)).toBe('any moment now');
    });
});

describe('UsageLimitRetryBanner', () => {
    it('says which provider is waiting and when it retries', () => {
        render(<UsageLimitRetryBanner state={state} onRetryNow={vi.fn()} onCancel={vi.fn()} now={() => NOW} />);
        const banner = screen.getByTestId('usage-limit-retry-banner');
        expect(banner.textContent).toContain('Claude usage limit reached.');
        expect(banner.textContent).toContain('(in 2 h 15 m)');
        expect(banner.textContent).not.toContain('Attempt');
    });

    it('explains a back-off and shows the attempt number', () => {
        render(<UsageLimitRetryBanner state={{ ...state, resetSource: 'backoff', resetsAt: undefined, attempt: 3 }}
            onRetryNow={vi.fn()} onCancel={vi.fn()} now={() => NOW} />);
        const banner = screen.getByTestId('usage-limit-retry-banner');
        expect(banner.textContent).toContain('Attempt 3.');
        expect(banner.textContent).toContain("didn't say when the limit resets");
    });

    it('includes the same date as the status line for a weekly limit', async () => {
        const { usageLimitRetryLine } = await import('../../src/react/features/projects-shell/projectsModel');
        const retry = new Date(2026, 11, 18, 9, 7);
        const now = new Date(2026, 11, 11, 8).getTime();
        render(<UsageLimitRetryBanner state={{ ...state, firesAt: retry.toISOString() }}
            onRetryNow={vi.fn()} onCancel={vi.fn()} now={() => now} />);
        const formatted = retry.toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
        expect(screen.getByTestId('usage-limit-retry-banner').textContent).toContain(`at ${formatted}`);
        expect(usageLimitRetryLine(retry.toISOString(), now)).toBe(`Retries at ${formatted}`);
    });

    it('calls Retry now and Cancel, and shows a failure', async () => {
        const onRetryNow = vi.fn(async () => ({ ok: true }));
        const onCancel = vi.fn(async () => { throw new Error('No pending usage-limit retry'); });
        render(<UsageLimitRetryBanner state={state} onRetryNow={onRetryNow} onCancel={onCancel} now={() => NOW} />);

        fireEvent.click(screen.getByTestId('usage-limit-retry-now'));
        await waitFor(() => expect(onRetryNow).toHaveBeenCalledTimes(1));

        await waitFor(() => expect((screen.getByTestId('usage-limit-retry-cancel') as HTMLButtonElement).disabled).toBe(false));
        fireEvent.click(screen.getByTestId('usage-limit-retry-cancel'));
        await waitFor(() => expect(screen.getByText('No pending usage-limit retry')).toBeTruthy());
    });
});
