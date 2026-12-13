/**
 * useHistoryStep — gives a transient surface (a file shown over a panel
 * thread) its own browser history entry, so Back dismisses the deepest
 * surface first instead of leaving the route under it.
 *
 * While `active`, one same-URL entry marked {@link HISTORY_STEP_KEY} sits on
 * top of the history. Back pops it and calls `onBack`; closing the surface
 * any other way pops the entry itself. Code that leaves the route under the
 * surface with `history.back()` should use {@link historyStepsToLeave}.
 */
import { useEffect, useRef } from 'react';

export const HISTORY_STEP_KEY = 'cocHistoryStep';

function isStepEntry(state: unknown): boolean {
    return !!state && typeof state === 'object' && (state as Record<string, unknown>)[HISTORY_STEP_KEY] === true;
}

/** How far back to go to leave the current route: past a surface's step entry when one is on top. */
export function historyStepsToLeave(): number {
    return isStepEntry(window.history.state) ? -2 : -1;
}

export function useHistoryStep(active: boolean, onBack: () => void): void {
    const pushed = useRef(false);
    // A UI close drops our entry on the next tick, so a surface that closes
    // and reopens in one render pass keeps its entry instead of racing a Back.
    const pendingDrop = useRef<ReturnType<typeof setTimeout> | null>(null);
    const onBackRef = useRef(onBack);
    onBackRef.current = onBack;

    useEffect(() => {
        if (!active) return;
        if (pendingDrop.current !== null) {
            clearTimeout(pendingDrop.current);
            pendingDrop.current = null;
        } else {
            const state = window.history.state && typeof window.history.state === 'object' ? window.history.state : {};
            window.history.pushState({ ...state, [HISTORY_STEP_KEY]: true }, '', window.location.href);
        }
        pushed.current = true;
        const onPop = () => {
            if (!pushed.current || isStepEntry(window.history.state)) return;
            pushed.current = false;
            onBackRef.current();
        };
        window.addEventListener('popstate', onPop);
        return () => {
            window.removeEventListener('popstate', onPop);
            if (!pushed.current) return;
            pushed.current = false;
            pendingDrop.current = setTimeout(() => {
                pendingDrop.current = null;
                if (isStepEntry(window.history.state)) window.history.back();
            }, 0);
        };
    }, [active]);
}
