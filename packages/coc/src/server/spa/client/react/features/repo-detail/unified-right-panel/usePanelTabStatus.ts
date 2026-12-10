/**
 * Per-tab state that views report up to the unified right panel.
 *
 * - Dirty / error ids live here rather than in each view because the strip has
 *   to show them for tabs that are not the visible one: an unsaved buffer or a
 *   failed read behind another tab is exactly the state a user cannot otherwise
 *   find. Typing into a preview promotes it (AC-04).
 * - Each file tab's "Reload from disk" control; the toolbar shows the active
 *   tab's, and a tab unregisters itself when it unmounts.
 * - Git blame (`features.fileBlame`) is a per-tab view choice kept in memory
 *   only: every file view starts without it. A view reports whether its file
 *   can carry blame (repo-relative text shown in the code editor).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { FileReloadControl } from '../explorer/PreviewPane';

function withFlag(prev: ReadonlySet<string>, id: string, on: boolean): ReadonlySet<string> {
    if (prev.has(id) === on) return prev;
    const next = new Set(prev);
    if (on) next.add(id); else next.delete(id);
    return next;
}

export function useTabDirtyAndErrorState(promote: (id: string) => void) {
    const [dirtyIds, setDirtyIds] = useState<ReadonlySet<string>>(() => new Set());
    const [errorIds, setErrorIds] = useState<ReadonlySet<string>>(() => new Set());
    const dirtyIdsRef = useRef(dirtyIds);
    dirtyIdsRef.current = dirtyIds;
    const handleDirtyChange = useCallback(
        (id: string, isDirty: boolean) => {
            setDirtyIds(prev => withFlag(prev, id, isDirty));
            // The edit is the strongest possible statement that this file is not
            // a glance. `promote` is a no-op for a tab that is already permanent.
            if (isDirty) promote(id);
        },
        [promote],
    );
    const handleErrorChange = useCallback(
        (id: string, hasError: boolean) => setErrorIds(prev => withFlag(prev, id, hasError)),
        [],
    );
    return { dirtyIds, errorIds, dirtyIdsRef, handleDirtyChange, handleErrorChange };
}

export function useTabReloadControls() {
    const [reloadControls, setReloadControls] = useState<Readonly<Record<string, FileReloadControl>>>({});
    const handleReloadControl = useCallback((id: string, control: FileReloadControl | null) => {
        setReloadControls(prev => {
            if (control === null) {
                if (!(id in prev)) return prev;
                const next = { ...prev };
                delete next[id];
                return next;
            }
            return { ...prev, [id]: control };
        });
    }, []);
    return { reloadControls, handleReloadControl };
}

export function useTabBlameState(tabs: readonly { id: string }[]) {
    const [blameSupportedIds, setBlameSupportedIds] = useState<ReadonlySet<string>>(() => new Set());
    const [blameShownIds, setBlameShownIds] = useState<ReadonlySet<string>>(() => new Set());
    const handleBlameSupport = useCallback((id: string, supported: boolean) => {
        setBlameSupportedIds(prev => withFlag(prev, id, supported));
    }, []);
    useEffect(() => {
        setBlameShownIds(prev => {
            const live = new Set(tabs.map(tab => tab.id));
            return [...prev].every(id => live.has(id)) ? prev : new Set([...prev].filter(id => live.has(id)));
        });
    }, [tabs]);
    const toggleBlame = useCallback((id: string) => {
        setBlameShownIds(prev => withFlag(prev, id, !prev.has(id)));
    }, []);
    return { blameSupportedIds, blameShownIds, handleBlameSupport, toggleBlame };
}
