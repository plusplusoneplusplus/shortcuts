/**
 * useExplorerLiveUpdates — keeps a mounted File Explorer in step with disk.
 *
 * Live path: the owning server's native watcher pushes the directories that
 * changed (see explorerLiveSync); `refreshDirs` re-reads just those. A change
 * the server cannot localize, or a reconnect, triggers `refreshAll`.
 *
 * Fallback: while the server is not live (no native watcher, socket down,
 * unresolved owner) the tree polls `refreshAll` every {@link EXPLORER_POLL_MS}
 * while the page is visible. Either way, returning to the window refreshes.
 *
 * Refreshes never overlap: changes that arrive while one runs are merged and
 * applied once it finishes, so an older response can never land last. The next
 * one waits {@link EXPLORER_RELOAD_GAP_MS} after the last, so a reload that
 * itself stirs the watcher cannot chain into an endless loop.
 */

import { useEffect, useRef, useState } from 'react';
import { subscribeExplorerLive } from './explorerLiveSync';

export const EXPLORER_POLL_MS = 5_000;
/** Least time between two live reloads; changes that arrive meanwhile are merged into one. */
export const EXPLORER_RELOAD_GAP_MS = 750;

export interface ExplorerLiveRefreshers {
    /** Re-read the root and every loaded directory. */
    refreshAll: () => Promise<void>;
    /** Re-read these repo-relative directories (`''` = root) if they are loaded. */
    refreshDirs: (dirs: string[]) => Promise<void>;
    /** Called whenever the working tree may have moved: a change, a Git operation, a refocus, a poll. */
    onActivity?: () => void;
}

interface PendingChange {
    rescan: boolean;
    dirs: Set<string>;
}

export function useExplorerLiveUpdates(
    workspaceId: string,
    routingRef: string | null | undefined,
    refreshers: ExplorerLiveRefreshers,
    enabled = true,
): { live: boolean } {
    const [live, setLive] = useState(false);
    const refreshersRef = useRef(refreshers);
    refreshersRef.current = refreshers;

    useEffect(() => {
        if (!enabled) return;
        let disposed = false;
        let running = false;
        let pending: PendingChange | null = null;
        let gapTimer: ReturnType<typeof setTimeout> | undefined;
        let isLive = false;

        const drain = async () => {
            running = true;
            try {
                while (pending && !disposed) {
                    const change: PendingChange = pending;
                    pending = null;
                    try {
                        if (change.rescan) await refreshersRef.current.refreshAll();
                        else await refreshersRef.current.refreshDirs([...change.dirs]);
                    } catch { /* a failed background refresh waits for the next change */ }
                    if (pending && !disposed) {
                        await new Promise<void>(resolve => { gapTimer = setTimeout(resolve, EXPLORER_RELOAD_GAP_MS); });
                    }
                }
            } finally {
                running = false;
            }
        };
        const schedule = (rescan: boolean, dirs: string[] = []) => {
            refreshersRef.current.onActivity?.();
            pending ??= { rescan: false, dirs: new Set() };
            pending.rescan ||= rescan;
            for (const dir of dirs) pending.dirs.add(dir);
            if (!running) void drain();
        };

        const unsubscribe = subscribeExplorerLive(workspaceId, routingRef, event => {
            if (disposed) return;
            if (event.kind === 'status') {
                isLive = event.live;
                setLive(event.live);
            } else if (event.kind === 'git') {
                refreshersRef.current.onActivity?.();
            } else {
                schedule(event.rescan, event.dirs);
            }
        });

        const visible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';
        const poll = setInterval(() => {
            if (!isLive && visible()) schedule(true);
        }, EXPLORER_POLL_MS);
        const onFocus = () => schedule(true);
        const onVisibility = () => { if (visible()) schedule(true); };
        window.addEventListener('focus', onFocus);
        document.addEventListener('visibilitychange', onVisibility);

        return () => {
            disposed = true;
            clearTimeout(gapTimer);
            unsubscribe();
            clearInterval(poll);
            window.removeEventListener('focus', onFocus);
            document.removeEventListener('visibilitychange', onVisibility);
            setLive(false);
        };
    }, [workspaceId, routingRef, enabled]);

    return { live };
}
