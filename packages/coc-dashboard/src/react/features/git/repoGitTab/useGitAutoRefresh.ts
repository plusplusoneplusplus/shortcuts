/**
 * useGitAutoRefresh — re-run the Git tab's full refresh on a fixed cadence.
 *
 * While the tab is active (displayed) and the browser page is visible, this
 * calls the caller's existing `refreshAll` every `GIT_AUTO_REFRESH_INTERVAL_MS`.
 * It adds no data-loading path of its own: every tick goes through the same
 * `refreshAll` a manual Refresh click uses, so it only re-reads local git state
 * (never fetch/pull/push/rebase) and relies on `refreshAll`'s in-progress guard
 * to avoid overlapping a manual, websocket, or earlier timed refresh.
 *
 * The interval is cleared on unmount, on `workspaceId` change and while the tab
 * is not displayed. A tick missed while the page was hidden runs on return.
 */

import { useEffect, useRef } from 'react';
import { startLiveRead } from '../../../api/liveRead';

/** Timed Git tab refresh cadence: exactly five minutes. */
export const GIT_AUTO_REFRESH_INTERVAL_MS = 5 * 60_000;

export interface UseGitAutoRefreshOptions {
    workspaceId: string;
    /** The tab's existing full refresh (see `useRepoGitData`). */
    refreshAll: () => void;
    /** Whether the tab is currently displayed. Defaults to true. */
    active?: boolean;
}

export function useGitAutoRefresh({ workspaceId, refreshAll, active = true }: UseGitAutoRefreshOptions): void {
    // Read through a ref so a new `refreshAll` identity doesn't restart the clock.
    const refreshAllRef = useRef(refreshAll);
    refreshAllRef.current = refreshAll;

    useEffect(() => {
        if (!active) return;
        return startLiveRead({ read: () => refreshAllRef.current(), everyMs: GIT_AUTO_REFRESH_INTERVAL_MS, readNow: false }).stop;
    }, [workspaceId, active]);
}
