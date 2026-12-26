/** Banner for a chat waiting out its provider's usage limit. */
import { useEffect, useState, type ReactNode } from 'react';
import { formatUsageLimitRetryTime, type UsageLimitRetryState } from '@plusplusoneplusplus/coc-shared/coc';
import { Button } from '../../ui/Button';
import { getProviderLabel, type ChatProvider } from './ProviderBadge';
import { tr } from '../../../i18n';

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
    if (minutes <= 1) return ms <= 0 ? tr('chat.anyMomentNow') : tr('chat.lessThanAMinute');
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor((minutes % 1440) / 60);
    const mins = minutes % 60;
    const parts = [days ? tr('chat.waitDays', { n: days }) : '', hours ? tr('chat.waitHours', { n: hours }) : '', mins && !days ? tr('chat.waitMinutes', { n: mins }) : ''].filter(Boolean);
    return parts.join(' ');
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
        ? tr('chat.atTimeInWait', { time: formatUsageLimitRetryTime(firesAt, current), wait: formatWait(firesAt - current) })
        : tr('chat.whenTheLimitResets');
    const detail = state.resetSource === 'backoff'
        ? tr('chat.providerDidntSayWhenTheLimit', { provider })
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
            className="rounded border border-[#d4a72c]/50 bg-[#fff8c5] dark:bg-[#3b2e00]/60 px-3 py-2 text-sm text-gh-ink dark:text-[#e6e6e6]"
            data-testid="usage-limit-retry-banner"
            role="status"
        >
            <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1">
                    <strong>{tr('chat.providerUsageLimitReached', { provider })}</strong>{' '}{tr('chat.retryingAutomaticallyWhen', { when })}
                    {state.attempt > 1 && <span className="text-gh-ink-strong dark:text-[#9da5b4]">{' '}{tr('chat.attemptAttempt', { attempt: state.attempt })}</span>}
                </span>
                <Button size="sm" variant="secondary" loading={busy === 'retry'} disabled={busy !== null}
                    onClick={() => run('retry', onRetryNow)} data-testid="usage-limit-retry-now">
                    {tr('chat.retryNow')}
                </Button>
                <Button size="sm" variant="ghost" loading={busy === 'cancel'} disabled={busy !== null}
                    onClick={() => run('cancel', onCancel)} data-testid="usage-limit-retry-cancel">
                    {tr('common.cancel')}
                </Button>
                {actions && <span data-testid="usage-limit-retry-restart">{actions}</span>}
            </div>
            {detail && <div className="mt-1 text-xs text-gh-ink-strong dark:text-[#9da5b4]">{detail}</div>}
            {error && <div className="mt-1 text-xs text-danger dark:text-danger-dark">{error}</div>}
        </div>
    );
}
