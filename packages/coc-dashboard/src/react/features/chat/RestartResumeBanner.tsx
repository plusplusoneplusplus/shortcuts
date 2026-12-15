/**
 * Banner for a chat whose turn a server restart cut off. The server records
 * the plan as `metadata.restartResume` and sends a "continue" turn a few
 * seconds after startup; this shows it with Resume now and Cancel. Sending a
 * message yourself also cancels it (server side).
 */
import { useState } from 'react';
import type { RestartResumeState } from '@plusplusoneplusplus/coc-shared/coc';
import { Button } from '../../ui/Button';

export interface RestartResumeBannerProps {
    state: RestartResumeState;
    onResumeNow: () => Promise<unknown>;
    onCancel: () => Promise<unknown>;
}

export function RestartResumeBanner({ state, onResumeNow, onCancel }: RestartResumeBannerProps) {
    const [busy, setBusy] = useState<'resume' | 'cancel' | null>(null);
    const [error, setError] = useState<string | null>(null);

    const run = (kind: 'resume' | 'cancel', action: () => Promise<unknown>) => {
        setBusy(kind);
        setError(null);
        action()
            .catch(err => setError(err instanceof Error ? err.message : String(err)))
            .finally(() => setBusy(null));
    };

    return (
        <div
            className="rounded border border-[#d4a72c]/50 bg-[#fff8c5] dark:bg-[#3b2e00]/60 px-3 py-2 text-sm text-[#1f2328] dark:text-[#e6e6e6]"
            data-testid="restart-resume-banner"
            role="status"
        >
            <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1">
                    <strong>The server restarted during this turn.</strong>{' '}
                    Resuming automatically.
                    {state.attempt > 1 && <span className="text-[#57606a] dark:text-[#9da5b4]"> Attempt {state.attempt}.</span>}
                </span>
                <Button size="sm" variant="secondary" loading={busy === 'resume'} disabled={busy !== null}
                    onClick={() => run('resume', onResumeNow)} data-testid="restart-resume-now">
                    Resume now
                </Button>
                <Button size="sm" variant="ghost" loading={busy === 'cancel'} disabled={busy !== null}
                    onClick={() => run('cancel', onCancel)} data-testid="restart-resume-cancel">
                    Cancel
                </Button>
            </div>
            {error && <div className="mt-1 text-xs text-[#d32f2f] dark:text-[#f48771]">{error}</div>}
        </div>
    );
}
