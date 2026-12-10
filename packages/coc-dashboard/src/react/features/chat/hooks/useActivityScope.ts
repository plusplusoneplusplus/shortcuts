/**
 * useActivityScope — the Activity tab's scope segment ('chat' | 'auto' |
 * 'loops' | 'all'), persisted in localStorage so the choice survives reloads.
 * Default is 'all'. When a schedules route is the active surface, `forceScope`
 * lands on that segment on mount and whenever it changes.
 */

import { useCallback, useEffect, useState } from 'react';
import type { ActivityScope } from '../chat-list-task-utils';

const ACTIVITY_SCOPE_KEY = 'coc-activity-scope';

export function useActivityScope(forceScope: ActivityScope | undefined) {
    const [activeScope, setActiveScopeState] = useState<ActivityScope>(() => {
        // A schedules route is the active surface on mount (deep-link / reload):
        // land on the Scheduled slide instead of the persisted scope.
        if (forceScope) return forceScope;
        if (typeof window === 'undefined') return 'all';
        try {
            const saved = localStorage.getItem(ACTIVITY_SCOPE_KEY);
            if (saved === 'chat' || saved === 'auto' || saved === 'loops' || saved === 'all') return saved;
        } catch { /* ignore localStorage errors (e.g. private mode) */ }
        return 'all';
    });
    const setActiveScope = useCallback((next: ActivityScope) => {
        setActiveScopeState(next);
        try { localStorage.setItem(ACTIVITY_SCOPE_KEY, next); } catch { /* ignore */ }
    }, []);

    // Force the "Scheduled" slide active when a schedules route becomes the
    // active surface (deep-link / redirect). Keyed on `forceScope`, so it fires
    // once when the value transitions (undefined → 'loops') and does NOT refire
    // while staying on the schedules family — the user can still switch segments
    // with a schedule open. No-op when `forceScope` is absent.
    useEffect(() => {
        if (forceScope) setActiveScope(forceScope);
    }, [forceScope, setActiveScope]);

    return { activeScope, setActiveScope };
}
