import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';

/**
 * Which of the two list surfaces the mobile Workspace panel is showing. The shared detail pane is NOT a third value —
 * it is pushed *over* whichever pane is active (`detailOpen`), so going back always lands on the segment the user
 * came from.
 */
export type MobileWorkspacePane = 'chat' | 'git';

/** localStorage key for the active mobile segment, per workspace. */
export function splitWorkspaceMobilePaneStorageKey(workspaceId: string): string {
    return `coc.workspace.mobilePane.${workspaceId}`;
}

const PANE_REQUEST_EVENT = 'coc:mobile-workspace-pane';

/** Show the Git list on a phone, now or when the workspace mounts. Wider screens always show it. */
export function showMobileGitList(workspaceId: string): void {
    const storageKey = splitWorkspaceMobilePaneStorageKey(workspaceId);
    try {
        localStorage.setItem(storageKey, 'git');
    } catch {
        /* ignore */
    }
    window.dispatchEvent(new CustomEvent(PANE_REQUEST_EVENT, { detail: storageKey }));
}

function readPane(storageKey: string): MobileWorkspacePane {
    try {
        // Anything we did not write (missing, stale, hand-edited) falls back to
        // Chats rather than throwing or rendering an empty panel.
        return localStorage.getItem(storageKey) === 'git' ? 'git' : 'chat';
    } catch {
        return 'chat';
    }
}

export interface MobileWorkspacePaneContextValue {
    /** The list pane the segmented control currently shows. */
    pane: MobileWorkspacePane;
    /** Switch segments. Neither pane unmounts — the inactive one is display:none. */
    setPane: (pane: MobileWorkspacePane) => void;
    /** True while the shared detail is pushed full-screen over the list. */
    detailOpen: boolean;
    /** Push (true) or pop (false) the full-screen detail. */
    setDetailOpen: (open: boolean) => void;
}

const MobileWorkspacePaneContext = createContext<MobileWorkspacePaneContextValue | null>(null);

export const MobileWorkspacePaneProvider = MobileWorkspacePaneContext.Provider;

/**
 * The mobile Workspace pane controller, or `null` when the consumer is not inside the mobile one-pane-at-a-time
 * layout (i.e. every desktop/tablet path). `null` is the signal to keep the existing behavior untouched.
 */
export function useMobileWorkspacePane(): MobileWorkspacePaneContextValue | null {
    return useContext(MobileWorkspacePaneContext);
}

/**
 * Owns the mobile segment + detail-push state for one workspace. Only a real user switch writes — a mount or a
 * workspace change is a read, so a workspace with no history keeps a clean localStorage.
 */
export function useMobileWorkspacePaneState(workspaceId: string): MobileWorkspacePaneContextValue {
    const storageKey = splitWorkspaceMobilePaneStorageKey(workspaceId);
    const [pane, setPaneState] = useState<MobileWorkspacePane>(() => readPane(storageKey));
    const [detailOpen, setDetailOpen] = useState(false);
    const skipPersistRef = useRef(true);

    // Reset before child selection effects push a deep-linked detail; a passive
    // parent reset would otherwise hide the detail opened during the same mount.
    useLayoutEffect(() => {
        skipPersistRef.current = true;
        setPaneState(readPane(storageKey));
        // A workspace switch always lands on the list, never on a stale detail.
        setDetailOpen(false);
    }, [storageKey]);

    useEffect(() => {
        const onRequest = (event: Event) => {
            if ((event as CustomEvent<string>).detail !== storageKey) return;
            setPaneState('git');
            setDetailOpen(false);
        };
        window.addEventListener(PANE_REQUEST_EVENT, onRequest);
        return () => window.removeEventListener(PANE_REQUEST_EVENT, onRequest);
    }, [storageKey]);

    useEffect(() => {
        if (skipPersistRef.current) {
            skipPersistRef.current = false;
            return;
        }
        try {
            localStorage.setItem(storageKey, pane);
        } catch {
            /* ignore */
        }
    }, [pane, storageKey]);

    const setPane = useCallback((next: MobileWorkspacePane) => setPaneState(next), []);

    return { pane, setPane, detailOpen, setDetailOpen };
}
