import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { useBreakpoint } from '../../hooks/ui/useBreakpoint';
import { cn } from '../../ui';
import { isMacPlatform } from '../../utils/composerKeyboardShortcuts';

/**
 * Light-weight open/mode plumbing, sizing constants and storage keys for the
 * workspace right panel, kept apart from `UnifiedRightPanel` so consumers that
 * only need the toggle — notably the global TopBar — don't transitively pull in
 * the heavy TerminalView / ExplorerPanel (xterm / Monaco) dependency graph.
 *
 * Open, expansion and selected mode are backed by cross-tree stores. The single
 * control in RepoDetail's chrome header or the remote-first TopBar stays in sync
 * with the panel body, while the mode controls live inside the panel itself.
 */

/** localStorage key for whether the dock is open, per workspace. */
export function workspaceDockOpenStorageKey(workspaceId: string): string {
    return `split-workspace:${workspaceId}:dock-open`;
}

/** localStorage key for the dock's width, per workspace. */
export function workspaceDockWidthStorageKey(workspaceId: string): string {
    return `split-workspace:${workspaceId}:dock-width`;
}

/**
 * localStorage key for the dock's *target* — which workspace the Terminal and
 * Explorer are pointed at — scoped by the dock's own workspace. Only meaningful
 * when the caller supplies a `targets` list (a repo group offering its member
 * repos); a plain repo dock always targets itself and never writes this key.
 */
export function workspaceDockTargetStorageKey(workspaceId: string): string {
    return `split-workspace:${workspaceId}:dock-target`;
}

export type WorkspaceDockMode = 'explorer' | 'search';

/** localStorage key for the selected dock mode, per panel scope. */
export function workspaceDockModeStorageKey(workspaceId: string): string {
    return `split-workspace:${workspaceId}:dock-mode`;
}

/**
 * One option in the dock's target picker: a workspace the Terminal and Explorer
 * can be pointed at, with the label to show for it. `disabled` marks an option
 * that exists but cannot be used (a stale repo-group member whose workspace was
 * removed, or whose root path is gone) — it is listed, greyed, and never
 * auto-selected.
 */
export interface DockTarget {
    workspaceId: string;
    label: string;
    /** Absolute root path on the target host, when known. */
    rootPath?: string;
    disabled?: boolean;
    /**
     * Listed and selectable, but never chosen automatically. Set on a repo
     * group's own root: it stays offered so a terminal can match the chat's cwd,
     * but `~/.coc/repos/group-<slug>/` holds only `group.json`, so defaulting
     * there would make the Explorer look broken on first open (D-07). The dock
     * falls back to it only when there is no other enabled option.
     */
    deprioritized?: boolean;
}

export const DOCK_MIN_WIDTH = 280;
export const DOCK_INITIAL_WIDTH = 420;
/** Total width of the two 8px dividers in the three-column workspace row. */
export const RESIZE_HANDLE_TOTAL = 16;
/**
 * px reserved for the flexible middle detail pane. The dock's width budget also
 * subtracts the live left-column width and the two resize handles.
 */
export const DOCK_MIN_CHAT_WIDTH = 360;

/**
 * Cross-tree open/closed store for the dock, keyed by its localStorage key.
 * The dock body (rendered by RepoDetail) and the toggle button (RepoDetail's
 * header in the classic shell, or the global TopBar in the remote-first shell)
 * live in separate component subtrees, so a plain `useState` in each would drift.
 * A tiny module-level pub/sub over localStorage — surfaced via
 * `useSyncExternalStore` — keeps every consumer of the same workspace in sync and
 * still persists across reloads. Explicit controls toggle it, while the unified
 * panel reconciles it idempotently when its selected chat changes.
 */
const dockOpenListeners = new Map<string, Set<() => void>>();
const dockModeListeners = new Map<string, Set<() => void>>();

function readDockOpen(storageKey: string): boolean {
    try {
        return localStorage.getItem(storageKey) === '1';
    } catch {
        return false;
    }
}

function writeDockOpen(storageKey: string, open: boolean): void {
    // Clear synchronously, including when the panel body is unmounted.
    if (!open) setWorkspaceDockExpanded(storageKey.slice('split-workspace:'.length, -':dock-open'.length), false);
    try {
        localStorage.setItem(storageKey, open ? '1' : '0');
    } catch {
        /* ignore */
    }
    dockOpenListeners.get(storageKey)?.forEach(listener => listener());
}

function subscribeDockOpen(storageKey: string, listener: () => void): () => void {
    let listeners = dockOpenListeners.get(storageKey);
    if (!listeners) {
        listeners = new Set();
        dockOpenListeners.set(storageKey, listeners);
    }
    listeners.add(listener);
    return () => {
        listeners!.delete(listener);
        if (listeners!.size === 0) dockOpenListeners.delete(storageKey);
    };
}

function readDockMode(storageKey: string): WorkspaceDockMode {
    try {
        return localStorage.getItem(storageKey) === 'search' ? 'search' : 'explorer';
    } catch {
        return 'explorer';
    }
}

function writeDockMode(storageKey: string, mode: WorkspaceDockMode): void {
    try {
        localStorage.setItem(storageKey, mode);
    } catch {
        /* ignore */
    }
    dockModeListeners.get(storageKey)?.forEach(listener => listener());
}

function subscribeDockMode(storageKey: string, listener: () => void): () => void {
    let listeners = dockModeListeners.get(storageKey);
    if (!listeners) {
        listeners = new Set();
        dockModeListeners.set(storageKey, listeners);
    }
    listeners.add(listener);
    return () => {
        listeners!.delete(listener);
        if (listeners!.size === 0) dockModeListeners.delete(storageKey);
    };
}

/**
 * Reveal a workspace's dock from outside React — a chat source link, a canvas
 * event, or a diff action that opens a resource while the panel is collapsed
 * (AC-04/AC-06: "reopen the panel if it was closed").
 *
 * Deliberately one-way. Nothing outside an explicit user toggle may *close* the
 * dock, and an already-open dock is left alone rather than rewritten, so a
 * stream of canvas updates does not notify every subscriber per event.
 */
export function openWorkspaceDock(workspaceId: string): void {
    setWorkspaceDockOpen(workspaceId, true);
}

/**
 * Set a workspace dock's visibility without toggling it. Repeated reconciliation
 * effects are no-ops, so React effect replay cannot invert the requested state.
 */
export function setWorkspaceDockOpen(workspaceId: string, open: boolean): void {
    const storageKey = workspaceDockOpenStorageKey(workspaceId);
    if (open) dockRevealListeners.get(workspaceId)?.forEach(listener => listener());
    if (!open) setWorkspaceDockExpanded(workspaceId, false);
    if (readDockOpen(storageKey) === open) return;
    writeDockOpen(storageKey, open);
}

const dockRevealListeners = new Map<string, Set<() => void>>();

/**
 * Called whenever something asks `workspaceId`'s dock to show (a chat link, a
 * reveal), even when it is already open. A host that owns the panel's
 * visibility and leading tabs (the Projects view) uses it to switch to the
 * revealed resource.
 */
export function subscribeWorkspaceDockReveal(workspaceId: string, listener: () => void): () => void {
    let listeners = dockRevealListeners.get(workspaceId);
    if (!listeners) dockRevealListeners.set(workspaceId, listeners = new Set());
    listeners.add(listener);
    return () => {
        listeners!.delete(listener);
        if (listeners!.size === 0) dockRevealListeners.delete(workspaceId);
    };
}

/** Flip a workspace dock's visibility from outside React (the Ctrl/Cmd+\ shortcut). */
export function toggleWorkspaceDockOpen(workspaceId: string): void {
    const storageKey = workspaceDockOpenStorageKey(workspaceId);
    writeDockOpen(storageKey, !readDockOpen(storageKey));
}

/** Persisted, cross-tree open/closed flag for a dock, scoped by `storageKey`. */
export function useDockOpen(storageKey: string): [boolean, () => void] {
    const isOpen = useSyncExternalStore(
        useCallback(listener => subscribeDockOpen(storageKey, listener), [storageKey]),
        () => readDockOpen(storageKey),
        () => false,
    );
    const toggle = useCallback(() => writeDockOpen(storageKey, !readDockOpen(storageKey)), [storageKey]);
    return [isOpen, toggle];
}

/**
 * Cross-tree "expanded" flag per workspace: the open panel fills the whole
 * workspace row, covering the chat and left column. The header control sets
 * it, and RepoDetail / RepoGroupView hide their main content while it is on.
 * Session-only on purpose (in memory, never localStorage), so a reload always
 * brings the chat back.
 */
const expandedDocks = new Set<string>();
const dockExpandedListeners = new Map<string, Set<() => void>>();

function subscribeDockExpanded(workspaceId: string, listener: () => void): () => void {
    let listeners = dockExpandedListeners.get(workspaceId);
    if (!listeners) {
        listeners = new Set();
        dockExpandedListeners.set(workspaceId, listeners);
    }
    listeners.add(listener);
    return () => {
        listeners!.delete(listener);
        if (listeners!.size === 0) dockExpandedListeners.delete(workspaceId);
    };
}

/** Set a workspace dock's expanded flag. A no-op when it already has that value. */
export function setWorkspaceDockExpanded(workspaceId: string, expanded: boolean): void {
    if (expandedDocks.has(workspaceId) === expanded) return;
    if (expanded) expandedDocks.add(workspaceId);
    else expandedDocks.delete(workspaceId);
    dockExpandedListeners.get(workspaceId)?.forEach(listener => listener());
}

/** Whether a workspace dock is expanded over the workspace row. */
export function useWorkspaceDockExpanded(workspaceId: string): boolean {
    return useSyncExternalStore(
        useCallback(listener => subscribeDockExpanded(workspaceId, listener), [workspaceId]),
        () => expandedDocks.has(workspaceId),
        () => false,
    );
}

/**
 * Lightweight controller for dock visibility and selected mode. The header uses
 * its visibility action, and `useWorkspaceDock` passes its mode actions into the
 * panel without pulling the view/width machinery into this module.
 */
export function useWorkspaceDockToggle(workspaceId: string): {
    isOpen: boolean;
    mode: WorkspaceDockMode;
    toggleOpen: () => void;
    selectMode: (mode: WorkspaceDockMode) => void;
} {
    const openStorageKey = workspaceDockOpenStorageKey(workspaceId);
    const modeStorageKey = workspaceDockModeStorageKey(workspaceId);
    const [isOpen, toggleOpen] = useDockOpen(openStorageKey);
    const mode = useSyncExternalStore(
        useCallback(listener => subscribeDockMode(modeStorageKey, listener), [modeStorageKey]),
        () => readDockMode(modeStorageKey),
        (): WorkspaceDockMode => 'explorer',
    );
    const selectMode = useCallback((nextMode: WorkspaceDockMode) => {
        const currentMode = readDockMode(modeStorageKey);
        const currentlyOpen = readDockOpen(openStorageKey);
        if (currentlyOpen && currentMode === nextMode) {
            writeDockOpen(openStorageKey, false);
            return;
        }
        if (currentMode !== nextMode) writeDockMode(modeStorageKey, nextMode);
        if (!currentlyOpen) writeDockOpen(openStorageKey, true);
    }, [modeStorageKey, openStorageKey]);
    return { isOpen, mode, toggleOpen, selectMode };
}

/** VS Code-style split-panel glyph, shared by the header and TopBar toggles. */
export function DockToggleIcon() {
    return (
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden>
            <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" />
            <line x1="10" y1="2.5" x2="10" y2="13.5" />
            <rect x="10.2" y="2.7" width="4.1" height="10.6" rx="1" fill="currentColor" stroke="none" opacity="0.35" />
        </svg>
    );
}

export function SearchIcon() {
    return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <circle cx="11" cy="11" r="7" />
            <path d="M16 16l4 4" />
        </svg>
    );
}

/** Cycle the canonical flags; other entry points never advance to expansion. */
export function cycleWorkspaceDock(workspaceId: string): void {
    const isOpen = readDockOpen(workspaceDockOpenStorageKey(workspaceId));
    if (!isOpen) {
        setWorkspaceDockExpanded(workspaceId, false);
        openWorkspaceDock(workspaceId);
    } else if (!expandedDocks.has(workspaceId)) {
        setWorkspaceDockExpanded(workspaceId, true);
    } else {
        setWorkspaceDockOpen(workspaceId, false);
    }
}

/** Single right-panel control shared by classic and remote desktop headers. */
export function WorkspaceDockToggle({ workspaceId }: { workspaceId: string }) {
    const [isOpen] = useDockOpen(workspaceDockOpenStorageKey(workspaceId));
    const expanded = useWorkspaceDockExpanded(workspaceId) && isOpen;
    const { isMobile } = useBreakpoint();
    const label = !isOpen ? 'Show right panel' : expanded || isMobile ? 'Hide right panel' : 'Expand right panel';
    useEffect(() => {
        if (!expanded) return;
        const onKeyDown = (event: KeyboardEvent) => {
            const target = event.target;
            if (event.key !== 'Escape' || event.defaultPrevented ||
                (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], .xterm')) ||
                document.querySelector('[role="dialog"], [role="menu"]')) return;
            event.preventDefault();
            setWorkspaceDockExpanded(workspaceId, false);
        };
        document.addEventListener('keydown', onKeyDown);
        return () => document.removeEventListener('keydown', onKeyDown);
    }, [expanded, workspaceId]);
    const mac = isMacPlatform();
    return (
        <button
            type="button"
            data-testid="workspace-dock-toggle"
            onClick={() => isMobile ? toggleWorkspaceDockOpen(workspaceId) : cycleWorkspaceDock(workspaceId)}
            aria-label={label}
            aria-expanded={isOpen}
            aria-keyshortcuts={mac ? 'Meta+\\' : 'Control+\\'}
            title={`${label}; ${mac ? '⌘' : 'Ctrl+'}\\ shows/hides right panel`}
            className={cn(
                'inline-flex h-7 w-7 items-center justify-center rounded-md border transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#0969da]',
                isOpen
                    ? 'border-[#0969da]/40 bg-[#ddf4ff] text-[#0969da] dark:bg-[#3794ff]/20 dark:text-[#79c0ff]'
                    : 'border-[#d0d7de] bg-white text-[#656d76] hover:bg-[#f6f8fa] dark:border-[#3c3c3c] dark:bg-[#1e1e1e] dark:text-[#999] dark:hover:bg-[#2a2a2a]',
            )}
        >
            {!isOpen ? <DockToggleIcon /> : (
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    {expanded ? <path d="m4 4 8 8M12 4l-8 8" /> : <path d="M9.5 2.5h4v4M6.5 13.5h-4v-4" />}
                </svg>
            )}
        </button>
    );
}
