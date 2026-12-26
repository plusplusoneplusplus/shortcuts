import { tr } from '../../../i18n';

export function StatusDot({ status, isRunning }: { status: string; isRunning: boolean }) {
    if (isRunning) return <span title={tr('schedules.running')}>🔵</span>;
    switch (status) {
        case 'active': return <span title={tr('schedules.active')}>🟢</span>;
        case 'paused': return <span title={tr('schedules.paused')}>⏸</span>;
        case 'stopped': return <span title={tr('schedules.stopped')}>🔴</span>;
        default: return <span>⚪</span>;
    }
}

/** Status badge pill for Active / Paused / Running states. */
export function StatusBadge({ status, isRunning }: { status: string; isRunning: boolean }) {
    if (isRunning) {
        return (
            <span
                className="inline-flex items-center gap-1.5 text-[11px] px-2 py-0.5 rounded-full font-medium leading-4 bg-accent-tint dark:bg-blue-900/40 text-accent dark:text-blue-300 border border-[#cdc7f8] dark:border-blue-700/60"
                aria-label={tr('schedules.statusRunning')}
                data-testid="status-badge"
            >
                <span className="w-1.5 h-1.5 rounded-full bg-accent dark:bg-blue-400 animate-pulse inline-block" />
                {tr('schedules.running')}
            </span>
        );
    }
    if (status === 'active') {
        return (
            <span
                className="inline-flex items-center gap-1.5 text-[11px] px-2 py-0.5 rounded-full font-medium leading-4 bg-[#dafbe1] dark:bg-green-900/40 text-[#1a7f37] dark:text-green-300 border border-[#aceebb] dark:border-green-700/60"
                aria-label={tr('schedules.statusActive')}
                data-testid="status-badge"
            >
                <span className="w-1.5 h-1.5 rounded-full bg-[#1a7f37] dark:bg-green-400 inline-block" />
                {tr('schedules.active')}
            </span>
        );
    }
    if (status === 'paused') {
        return (
            <span
                className="inline-flex items-center gap-1.5 text-[11px] px-2 py-0.5 rounded-full font-medium leading-4 bg-gh-panel dark:bg-hover-dark-soft text-gh-ink-soft dark:text-ink-faint border border-gh-line dark:border-line-dark"
                aria-label={tr('schedules.statusPaused')}
                data-testid="status-badge"
            >
                <span className="w-1.5 h-1.5 rounded-full bg-[#6e7781] dark:bg-[#848484] inline-block" />
                {tr('schedules.paused')}
            </span>
        );
    }
    if (status === 'failed' || status === 'stopped') {
        return (
            <span
                className="inline-flex items-center gap-1.5 text-[11px] px-2 py-0.5 rounded-full font-medium leading-4 bg-[#ffebe9] dark:bg-red-900/40 text-gh-danger dark:text-red-300 border border-[#ffcecb] dark:border-red-700/60"
                aria-label={status === 'failed' ? tr('schedules.statusFailed') : tr('schedules.statusStopped')}
                data-testid="status-badge"
            >
                <span className="w-1.5 h-1.5 rounded-full bg-gh-danger dark:bg-red-400 inline-block" />
                {status === 'failed' ? tr('schedules.failed') : tr('schedules.stopped')}
            </span>
        );
    }
    return (
        <span
            className="inline-flex items-center gap-1.5 text-[11px] px-2 py-0.5 rounded-full font-medium leading-4 bg-gh-panel dark:bg-hover-dark-soft text-gh-ink-soft dark:text-ink-faint border border-gh-line dark:border-line-dark"
            aria-label={tr('schedules.statusStatus', { status })}
            data-testid="status-badge"
        >
            {status}
        </span>
    );
}

/** Friendly label for onFailure raw values. */
export function failureLabel(raw: string): string {
    switch (raw) {
        case 'continue': return tr('schedules.continueOnFailure');
        case 'stop': return tr('schedules.stopOnFailure');
        case 'notify': return tr('schedules.notifyOnFailure');
        default: return raw;
    }
}
