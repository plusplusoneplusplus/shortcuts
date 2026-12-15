/**
 * Banner for a chat waiting out its provider's usage limit. The server records
 * the plan as `metadata.usageLimitRetry` and sends a "continue" turn on the
 * same provider once the limit resets; this shows when, with Retry now and
 * Cancel. Sending a message yourself also cancels the wait (server side).
 */
import { useEffect, useState, type ReactNode } from 'react';
import type { UsageLimitRetryState } from '@plusplusoneplusplus/coc-shared/coc';
import { Button } from '../../ui/Button';
import type { ChatProvider } from '../../utils/providerSelection';
import { getProviderLabel } from './ProviderBadge';

export interface UsageLimitRetryBannerProps {
    state: UsageLimitRetryState;
    onRetryNow: () => Promise<unknown>;
    onCancel: () => Promise<unknown>;
    /** Clock injection for tests. */
    now?: () => number;
    /** Extra action beside Retry now and Cancel (Restart on <provider>). */
    actions?: ReactNode;
}

/** "2 h 14 m", "5 m", "less than a minute". */
export function formatWait(ms: number): string {
    const minutes = Math.ceil(ms / 60_000);
    if (minutes <= 1) return ms <= 0 ? 'any moment now' : 'less than a minute';
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor((minutes % 1440) / 60);
    const mins = minutes % 60;
    const parts = [days ? `${days} d` : '', hours ? `${hours} h` : '', mins && !days ? `${mins} m` : ''].filter(Boolean);
    return parts.join(' ');
}

function formatFireTime(firesAt: number, now: number): string {
    const date = new Date(firesAt);
    const sameDay = new Date(now).toDateString() === date.toDateString();
    return sameDay
        ? date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
        : date.toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function UsageLimitRetryBanner({ state, onRetryNow, onCancel, now = Date.now, actions }: UsageLimitRetryBannerProps) {
    const [, setTick] = useState(0);
    const [busy, setBusy] = useState<'retry' | 'cancel' | null>(null);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        const timer = setInterval(() => setTick(t => t + 1), 30_000);
        return () => clearInterval(timer);
    }, []);

    const firesAt = Date.parse(state.firesAt);
    const current = now();
    const provider = getProviderLabel(state.provider as ChatProvider);
    const when = Number.isFinite(firesAt)
        ? `at ${formatFireTime(firesAt, current)} (in ${formatWait(firesAt - current)})`
        : 'when the limit resets';
    const detail = state.resetSource === 'backoff'
        ? `${provider} didn't say when the limit resets, so CoC will check again.`
        : null;

    const run = (kind: 'retry' | 'cancel', action: () => Promise<unknown>) => {
        setBusy(kind);
        setError(null);
        action()
            .catch(err => setError(err instanceof Error ? err.message : String(err)))
            .finally(() => setBusy(null));
    };

    return (
        <div
            className="rounded border border-[#d4a72c]/50 bg-[#fff8c5] dark:bg-[#3b2e00]/60 px-3 py-2 text-sm text-[#1f2328] dark:text-[#e6e6e6]"
            data-testid="usage-limit-retry-banner"
            role="status"
        >
            <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1">
                    <strong>{provider} usage limit reached.</strong>{' '}
                    Retrying automatically {when}.
                    {state.attempt > 1 && <span className="text-[#57606a] dark:text-[#9da5b4]"> Attempt {state.attempt}.</span>}
                </span>
                <Button size="sm" variant="secondary" loading={busy === 'retry'} disabled={busy !== null}
                    onClick={() => run('retry', onRetryNow)} data-testid="usage-limit-retry-now">
                    Retry now
                </Button>
                <Button size="sm" variant="ghost" loading={busy === 'cancel'} disabled={busy !== null}
                    onClick={() => run('cancel', onCancel)} data-testid="usage-limit-retry-cancel">
                    Cancel
                </Button>
                {actions && <span data-testid="usage-limit-retry-restart">{actions}</span>}
            </div>
            {detail && <div className="mt-1 text-xs text-[#57606a] dark:text-[#9da5b4]">{detail}</div>}
            {error && <div className="mt-1 text-xs text-[#d32f2f] dark:text-[#f48771]">{error}</div>}
        </div>
    );
}
