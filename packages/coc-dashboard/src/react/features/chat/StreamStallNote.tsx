import React, { useEffect, useState } from 'react';
import { listStalledMinutes } from './streamStall';
import { tr } from '../../../i18n';

export function stallLabel(minutes: number): string {
    return tr('chat.noNewOutputForMinutesMin', { minutes });
}

/** A quiet note under a streaming reply that has gone silent; Stop is the user's call. */
export function StreamStallNote({ minutes, onStop }: { minutes: number; onStop?: () => void }) {
    return (
        <div
            data-testid="stream-stall-note"
            role="status"
            className="my-2 flex items-center gap-2 text-xs text-ink-faint dark:text-ink-dark-faint"
        >
            <span>{stallLabel(minutes)}</span>
            {onStop && (
                <button
                    type="button"
                    data-testid="stream-stall-stop"
                    onClick={onStop}
                    className="rounded border border-line-strong px-1.5 py-0.5 text-[11px] hover:bg-[#ececec] dark:border-line-dark dark:hover:bg-[#2f2f30]"
                >
                    {tr('chat.stop')}
                </button>
            )}
        </div>
    );
}

/** The same hint on a list row; the server stamps the last output of a running chat. */
export function ListStallHint({ status, lastOutputAt }: { status?: string; lastOutputAt?: string }) {
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        if (status !== 'running' || !lastOutputAt) return;
        const timer = setInterval(() => setNow(Date.now()), 30_000);
        return () => clearInterval(timer);
    }, [status, lastOutputAt]);
    const minutes = listStalledMinutes(status, lastOutputAt, now);
    if (minutes === null) return null;
    return (
        <span data-testid="thread-stall-hint" className="flex-none text-[11px] text-ink-faint dark:text-ink-dark-faint">
            {tr('chat.noOutputForMinutesMin', { minutes })}
        </span>
    );
}
