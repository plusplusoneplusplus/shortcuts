/**
 * The one way a view keeps server data fresh: read now, read again on an
 * interval, and, where the server signals changes (`serverChanges`), read on
 * the signal and leave the interval as a slow safety net.
 *
 * - One read at a time. A tick during a read is skipped, never aborted: a
 *   server slower than the interval would otherwise never show anything.
 * - Nothing is read while nobody can see the view (hidden page, or the Admin
 *   dialog over it). A read missed that way happens as soon as it is seen again.
 *
 * Timers that only redraw a clock, and polls that must run while hidden (a
 * sign-in in another window), don't belong here.
 */

import type { CocClient } from './coc-client';
import { serverChangesLive, subscribeServerChanges, type ChangeTopic } from './serverChanges';
import { backgroundRefreshPaused, pageHidden } from '../shared/backgroundRefresh';

export interface LiveReadSignals {
    client: CocClient;
    topics: readonly ChangeTopic[];
    /** Least time between two signalled reads; a signal sooner waits for it. */
    gapMs?: number;
    /** Safety interval while the signals are live. */
    everyMs: number;
    /** Whether a signal is about this view; default: every one is. */
    concerns?: (workspaceIds: string[], ids: string[]) => boolean;
    /** Runs on every signal that leads to a read, before that read. */
    onSignal?: () => void;
}

export interface LiveReadOptions {
    /** Reads and stores the data. Handles its own errors and ignores answers after its owner is gone. */
    read: () => unknown;
    everyMs: number;
    signals?: LiveReadSignals;
    /** False when the caller has just read: the first read is one interval away. */
    readNow?: boolean;
    /** The view is part of Admin, so the open Admin dialog doesn't hide it. */
    inAdmin?: boolean;
}

export interface LiveRead {
    /** Read now, or right after the read in progress. */
    refresh: () => void;
    stop: () => void;
}

export function startLiveRead({ read, everyMs, signals, readNow = true, inAdmin = false }: LiveReadOptions): LiveRead {
    let stopped = false;
    let pending = false;
    let again = false;
    let missed = false;
    let readAt = 0;
    let trailing: ReturnType<typeof setTimeout> | undefined;
    const unseen = inAdmin ? pageHidden : backgroundRefreshPaused;

    const run = () => {
        missed = false;
        readAt = Date.now();
        const reading = read();
        if (!(reading instanceof Promise)) return;
        pending = true;
        // The reader reports its own errors.
        void reading.catch(() => {}).then(() => {
            pending = false;
            if (stopped || !again) return;
            again = false;
            run();
        });
    };
    const refresh = () => {
        if (stopped) return;
        if (pending) again = true;
        else run();
    };
    const onSignal = (workspaceIds: string[], ids: string[]) => {
        if (signals!.concerns && !signals!.concerns(workspaceIds, ids)) return;
        if (unseen()) { missed = true; return; }
        signals!.onSignal?.();
        trailing ??= setTimeout(() => {
            trailing = undefined;
            refresh();
        }, Math.max(0, readAt + (signals!.gapMs ?? 0) - Date.now()));
    };
    const onSeen = () => { if (missed && !unseen()) refresh(); };

    const unsubscribe = signals?.topics.map(topic => subscribeServerChanges(signals.client, topic, onSignal)) ?? [];
    const timer = setInterval(() => {
        if (pending) return;
        if (signals && serverChangesLive(signals.client) && Date.now() - readAt < signals.everyMs) return;
        if (unseen()) missed = true;
        else refresh();
    }, everyMs);
    document.addEventListener('visibilitychange', onSeen);
    window.addEventListener('hashchange', onSeen);
    if (readNow) refresh();

    return {
        refresh,
        stop: () => {
            stopped = true;
            clearTimeout(trailing);
            clearInterval(timer);
            for (const off of unsubscribe) off();
            document.removeEventListener('visibilitychange', onSeen);
            window.removeEventListener('hashchange', onSeen);
        },
    };
}
