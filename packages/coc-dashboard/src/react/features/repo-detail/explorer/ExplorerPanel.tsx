import { useFileIdentityOpen } from '../../language-servers/useFileIdentityOpen';
/**
 * ExplorerPanel — top-level panel for the Explorer sub-tab.
 * Left/right split: FileTree sidebar + preview pane.
 * On mobile, shows either the file tree OR the preview pane (not both).
 */

import { useState, useEffect, useCallback, useRef, useMemo, useId, type Dispatch, type SetStateAction } from 'react';
import { Spinner } from '../../../ui';
import { useBreakpoint } from '../../../hooks/ui/useBreakpoint';
import { isEditableTarget } from '../../../hooks/useScopedFindShortcut';
import { useResizablePanel } from '../../../hooks/ui/useResizablePanel';
import { FileTree } from './FileTree';
import { PreviewPane, type PreviewStatus } from './PreviewPane';
import { ExplorerCloseTabsDialog } from './ExplorerCloseTabsDialog';
import { ExplorerDeleteDialog } from './ExplorerDeleteDialog';
import { SearchBar } from './SearchBar';
import { Breadcrumbs } from './Breadcrumbs';
import { QuickOpen } from './QuickOpen';
import { ContentSearchPanel } from './ContentSearchPanel';
import { SearchEditorPane } from './SearchEditorPane';
import { ExternalSourcePane } from './ExternalSourcePane';
import { ExactOpen, TRUSTED_PATH_PREFIX, fileName as exactFileName } from './ExactOpen';
import { ExplorerTabStrip } from './ExplorerTabStrip';
import { useExplorerTabs } from './useExplorerTabs';
import { cycleTabsWithin, findTab, searchTabId, tabIdsToRight } from './explorerTabsModel';
import { useExplorerEditorTabsEnabled } from '../../../hooks/feature-flags/useExplorerEditorTabsEnabled';
import { useExplorerDeleteEnabled } from '../../../hooks/feature-flags/useExplorerDeleteEnabled';
import { useContainerWidth } from '../../chat/hooks/useContainerWidth';
import { ContextMenu, type ContextMenuItem } from '../../../tasks/comments/ContextMenu';
import type { TreeEntry } from './types';
import { explorerApi } from './explorerApi';
import { useExplorerLiveUpdates } from './useExplorerLiveUpdates';
import { useExplorerGitDecorations } from './explorerGitDecorations';
import {
    useExplorerContentFilters,
    useExplorerExpandedPaths,
    useExplorerPreviewFile,
    useExplorerSearchBuffers,
    useExplorerSelectedPath,
    useExplorerView,
    removeDeletedExplorerEntry,
} from './explorerStateStore';
import {
    useExplorerRootEntries, useExplorerChildrenMap, useExplorerRootLoaded,
    getExplorerTreeGeneration, invalidateExplorerTreeCache,
} from './explorerTreeCache';
import {
    acquireExplorerDeletion, ExplorerDeleteBlockedError, getExplorerDeleteBlockers,
    publishExplorerDeletion, setExplorerInstanceDirty, subscribeExplorerDeletion,
} from './explorerDirtyStore';
import { closeDeletedExplorerTabs } from '../unified-right-panel/unifiedPanelStore';
import { quickOpenShortcut, registerExplorerQuickOpen } from '../unified-right-panel/quickOpenRouting';
import type { PaletteMode } from './paletteQuery';
import type { WorkspaceSymbolResult } from '../../language-servers/workspaceSymbols';

/**
 * How much of the Explorer this mount renders.
 *
 * - `editor` — the whole thing: tree, resize handle, editor area and (behind
 *   `features.explorerEditorTabs`) its own tab strip. The Explorer sub-tab.
 * - `navigator` — tree only; every file open is handed to `onOpenFile` so the
 *   host's tab strip is the only place a file appears.
 * - `sidebar` — `navigator` minus the internal Files / Search switch and
 *   breadcrumb row, because the unified right panel owns both mode selection
 *   and breadcrumbs.
 */
export type ExplorerPanelMode = 'editor' | 'navigator' | 'sidebar';

export interface ExplorerPanelProps {
    workspaceId: string;
    /**
     * Concrete clone identity for live file/language operations and Explorer
     * state. Local owners pass null so their existing workspace-scoped keys stay
     * unchanged.
     */
    routingRef?: string | null;
    /**
     * Whether this mount owns the global `#repos/:id/explorer/:path` route.
     * Selecting a file writes that hash, which the router reads as "switch to
     * workspace :id and show its Explorer sub-tab" — correct for the Explorer
     * sub-tab itself, but wrong for a mount whose workspace is not the one the
     * app is showing. A repo group's dock points at a MEMBER repo, so the write
     * would navigate the user out of the group entirely; such a mount passes
     * `false` and keeps its selection purely local (it still persists through
     * explorerStateStore). Defaults to `true`.
     */
    deepLink?: boolean;
    /**
     * Receives each Explorer hash this mount writes, so a host that also
     * listens for Explorer routes can tell its own writes from deep links.
     */
    onRouteWrite?: (hash: string) => void;
    /**
     * Where a file open goes in `navigator` and `sidebar` mode: this Explorer
     * owns no editor there, so every open is handed to this callback and the
     * host's tab strip is the only place a file appears. An `editor` mount
     * shows the file itself and leaves this unset.
     */
    onOpenFile?: (
        file: { path: string; name: string; line?: number; column?: number; symbolCandidate?: true },
        options: { preview: boolean },
    ) => void;
    /**
     * Which parts of the Explorer to render. Every mount states it: `sidebar`
     * and `navigator` both hand their opens to the host and differ only in
     * whether the breadcrumb row is this panel's or the host's, so nothing
     * about `onOpenFile` can tell them apart.
     */
    mode: ExplorerPanelMode;
    /**
     * The file the *host* is currently showing, for a tree that follows the
     * host's active tab (the unified right panel's column). Three values:
     *
     *  - a repo-relative path — highlight it, expand its ancestors (lazy-loading
     *    each level) and centre its row;
     *  - `null` — the host has a file open that has no row in this tree (another
     *    clone, or a `__trusted__:` absolute path): drop the highlight and leave
     *    the scroll position alone;
     *  - omitted — this host does not track; the tree keeps whatever it shows.
     */
    activeFilePath?: string | null;
    /**
     * An explicit "Reveal in Explorer" from the host. Unlike `activeFilePath`,
     * which only reveals when the tracked path changes, every new `nonce`
     * reveals and selects `path` again — even if it is already tracked.
     */
    revealRequest?: { path: string; nonce: number; directory?: boolean };
}

/** Recursively walk a depth-2 tree response and pre-populate a childrenMap. */
export function seedFromEntries(entries: TreeEntry[], map: Map<string, TreeEntry[]>): void {
    for (const e of entries) {
        if (e.type === 'dir' && e.children) {
            map.set(e.path, e.children);
            seedFromEntries(e.children, map);
        }
    }
}

/**
 * Returns every ancestor directory prefix of a repo-relative file path.
 * E.g. "src/components/Button/index.ts" → ["src", "src/components", "src/components/Button"]
 */
export function getAncestorPaths(filePath: string): string[] {
    const parts = filePath.split('/').filter(Boolean);
    const ancestors: string[] = [];
    for (let i = 1; i < parts.length; i++) {
        ancestors.push(parts.slice(0, i).join('/'));
    }
    return ancestors;
}

/**
 * For each path in `paths`, resolves ancestor directories not already in `childrenMap`,
 * fetches their tree data in parallel, then merges into `childrenMap` in a single update.
 * Returns the full set of ancestor directory paths across all input paths.
 */
export async function mergeServerResultsIntoChildrenMap(
    paths: string[],
    childrenMap: Map<string, TreeEntry[]>,
    setChildrenMap: Dispatch<SetStateAction<Map<string, TreeEntry[]>>>,
    workspaceId: string,
    routingRef?: string | null,
    onLoadError?: (error: unknown) => void,
): Promise<string[]> {
    const owner = routingRef ?? workspaceId;
    const generation = getExplorerTreeGeneration(owner);
    const allAncestors = new Set<string>();
    for (const p of paths) {
        for (const a of getAncestorPaths(p)) {
            allAncestors.add(a);
        }
    }
    const missing = [...allAncestors].filter(dir => !childrenMap.has(dir));
    if (missing.length > 0) {
        const results = await Promise.all(
            missing.map(dir =>
                explorerApi.tree(workspaceId, { path: dir }, routingRef)
                    .then((data: { entries: TreeEntry[] }) => ({ dir, entries: data.entries }))
                    .catch((error: unknown) => {
                        onLoadError?.(error);
                        return null;
                    }),
            ),
        );
        const updates: [string, TreeEntry[]][] = [];
        for (const r of results) {
            if (r) updates.push([r.dir, r.entries]);
        }
        if (updates.length > 0 && generation === getExplorerTreeGeneration(owner)) {
            setChildrenMap(prev => new Map([...prev, ...updates]));
        }
    }
    return [...allAncestors];
}

/**
 * True when a tree request failed because the directory no longer exists.
 * The tree route answers a missing path with HTTP 404 ("Path not found: … does
 * not exist"), which the CoC client surfaces as a `CocApiError` carrying
 * `status`. Anything not recognisable as not-found is treated as a transient
 * failure by the caller, so this check stays deliberately narrow.
 */
export function isMissingDirError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    if ((err as { status?: unknown }).status === 404) return true;
    if ((err as { code?: unknown }).code === 'ENOENT') return true;
    const message = (err as { message?: unknown }).message;
    return typeof message === 'string'
        && /not found|does not exist|no such file or directory|ENOENT/i.test(message);
}

/** Best-effort human message for a rejected tree request. */
function errorMessage(reason: unknown): string {
    const message = reason instanceof Error ? reason.message : '';
    return message || 'Failed to load directory';
}

/**
 * Scroll offset that puts a row at the vertical middle of the tree's scroll
 * container, clamped to the scrollable range. Split out from the DOM so the
 * centring maths can be checked without laying out a real tree.
 *
 * `rowOffset` is the row's top measured against the container's *content* box
 * (i.e. already including the container's current scrollTop).
 */
export function computeCenterScrollTop(
    rowOffset: number,
    rowHeight: number,
    viewportHeight: number,
    maxScrollTop: number,
): number {
    const ideal = rowOffset + rowHeight / 2 - viewportHeight / 2;
    return Math.max(0, Math.min(ideal, Math.max(0, maxScrollTop)));
}

/** Quote a repo-relative path for use inside a `[data-testid="…"]` selector. */
function testIdSelector(path: string): string {
    return `[data-testid="tree-node-${path.replace(/["\\]/g, '\\$&')}"]`;
}

/** True when `path` is `root` itself or nested below it. */
function isAtOrUnder(path: string, root: string): boolean {
    return path === root || path.startsWith(`${root}/`);
}

/** True when two directory listings show the same rows (name, kind, path, size). */
export function sameEntries(a: readonly TreeEntry[], b: readonly TreeEntry[]): boolean {
    if (a === b) return true;
    if (a.length !== b.length) return false;
    return a.every((entry, i) => {
        const other = b[i];
        return entry.path === other.path && entry.name === other.name
            && entry.type === other.type && entry.size === other.size;
    });
}

/**
 * `next` merged over `prev`, reusing `prev` (and its listings) wherever nothing
 * changed, so a background refresh that finds nothing new re-renders nothing.
 */
export function mergeChildrenMap(
    prev: Map<string, TreeEntry[]>,
    updates: Map<string, TreeEntry[]>,
    removedRoots: string[] = [],
): Map<string, TreeEntry[]> {
    let next: Map<string, TreeEntry[]> | null = null;
    for (const [dir, entries] of updates) {
        const current = prev.get(dir);
        if (current && sameEntries(current, entries)) continue;
        next ??= new Map(prev);
        next.set(dir, entries);
    }
    for (const dir of prev.keys()) {
        if (!removedRoots.some(root => isAtOrUnder(dir, root))) continue;
        next ??= new Map(prev);
        next.delete(dir);
    }
    return next ?? prev;
}

/** Returns `paths` without any entry at or under one of `removedRoots`. */
export function prunePaths(paths: Iterable<string>, removedRoots: string[]): Set<string> {
    const next = new Set<string>();
    for (const p of paths) {
        if (!removedRoots.some(root => isAtOrUnder(p, root))) next.add(p);
    }
    return next;
}

/** Stable empty tab-id set — a fresh `Set` per render would loop consumers. */
const NO_TAB_IDS: ReadonlySet<string> = new Set<string>();

/** A 22px VS Code-style icon button for the Explorer's title bar; children are 16x16 SVG strokes. */
function ToolbarButton({ onClick, title, disabled, busy, testId, children }: {
    onClick: () => void;
    title: string;
    disabled?: boolean;
    busy?: boolean;
    testId: string;
    children: React.ReactNode;
}) {
    return (
        <button
            type="button"
            className="flex h-[22px] w-[22px] items-center justify-center rounded-[5px] text-[#424242] dark:text-[#c5c5c5] hover:bg-[#b8b8b8]/30 dark:hover:bg-[#5a5d5e]/50 disabled:opacity-40 disabled:hover:bg-transparent"
            onClick={onClick}
            title={title}
            aria-label={title}
            disabled={disabled}
            aria-busy={busy}
            data-testid={testId}
        >
            <svg aria-hidden="true" viewBox="0 0 16 16" className={`h-4 w-4${busy ? ' animate-spin' : ''}`} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
                {children}
            </svg>
        </button>
    );
}

export function explorerDeleteProtection(path: string): string | undefined {
    if (!path || /^[./\\]*$/.test(path)) return 'The workspace root cannot be deleted.';
    if (path.split(/[/\\]/).some(component => component.toLowerCase() === '.git')) {
        return 'Git metadata cannot be deleted.';
    }
    return undefined;
}

/**
 * Below this measured panel width the Search view switches to its narrow layout.
 * The header toolbar shares the row with the Files / Search tabs, so its usable
 * width is substantially less than the full sidebar width.
 */
export const NARROW_SIDEBAR_WIDTH = 420;

/** True when the Search view has to fold at the supplied measured width. */
export function isNarrowSidebar(width: number, threshold = NARROW_SIDEBAR_WIDTH): boolean {
    return width < threshold;
}

export function ExplorerPanel({
    workspaceId,
    routingRef,
    deepLink = true,
    onRouteWrite,
    onOpenFile,
    mode: panelMode,
    activeFilePath,
    revealRequest,
}: ExplorerPanelProps) {
    const ownerKey = routingRef ?? workspaceId;
    const writeRoute = useCallback((hash: string) => {
        location.hash = hash;
        onRouteWrite?.(location.hash);
    }, [onRouteWrite]);
    const deleteFeature = useExplorerDeleteEnabled(workspaceId, routingRef);
    // Navigator mode: the host owns the editor, so this panel is only a tree.
    // `sidebar` is navigator plus "the host owns the breadcrumbs too".
    const navigatorMode = panelMode !== 'editor';
    const sidebarMode = panelMode === 'sidebar';
    const { isMobile } = useBreakpoint();
    const { width: sidebarWidth, isDragging, handleMouseDown, handleTouchStart } = useResizablePanel({
        initialWidth: 320,
        minWidth: 160,
        maxWidth: 600,
        storageKey: 'explorer-sidebar-width',
    });
    const sidebarRef = useRef<HTMLElement>(null);
    const { width: measuredSidebarWidth } = useContainerWidth(sidebarRef);
    const narrowSidebar = isNarrowSidebar(measuredSidebarWidth || sidebarWidth);
    // The Search view's action strip is rendered by ContentSearchPanel (which
    // owns the handlers) but lives in this header, so the panel is handed the
    // element to portal into. State, not a ref, because the panel has to re-run
    // once the node exists.
    const [searchToolbarSlot, setSearchToolbarSlot] = useState<HTMLDivElement | null>(null);

    // Fetched tree data — cached in-memory per workspace so a switch-back reuses
    // already-loaded directory listings instead of re-fetching (AC-02). These
    // survive the clone-owner remount because they live in explorerTreeCache,
    // not in this component's React state. Cache is in-memory only; a page reload
    // starts empty and re-fetches.
    const [rootEntries, setRootEntries] = useExplorerRootEntries(ownerKey);
    const [childrenMap, setChildrenMap] = useExplorerChildrenMap(ownerKey);
    const [rootLoaded, setRootLoaded] = useExplorerRootLoaded(ownerKey);
    // Invalidation makes the cache stale without removing this owner's loaded view.
    const loadedOwnerRef = useRef<string | null>(null);
    if (rootLoaded) loadedOwnerRef.current = ownerKey;
    const hasRootSnapshot = loadedOwnerRef.current === ownerKey;
    // Skip the mount spinner when the root listing is already cached from an
    // earlier visit to this workspace, so a switch-back renders instantly.
    const [loading, setLoading] = useState(!rootLoaded);
    const [error, setError] = useState<string | null>(null);
    // Refresh runs alongside the rendered tree: it only spins its own button, and
    // a run-id guard keeps a superseded refresh from overwriting fresher data.
    const [refreshing, setRefreshing] = useState(false);
    const refreshRunIdRef = useRef(0);

    // Per-workspace persisted UI state (localStorage). Because ExplorerPanel is
    // remounted on every clone-owner switch, these must survive
    // outside React state so expanded folders + the open file are restored when
    // the user switches back (and across a page reload). See explorerStateStore.
    const [selectedPath, setSelectedPath] = useExplorerSelectedPath(ownerKey);
    const [expandedPaths, setExpandedPaths] = useExplorerExpandedPaths(ownerKey);
    const [previewFile, setPreviewFile] = useExplorerPreviewFile(ownerKey);
    const previewFileRef = useRef(previewFile);
    previewFileRef.current = previewFile;
    // Not persisted: an external capability dies with its language-server
    // connection, so restoring one could only ever show "unavailable".
    const [externalPreview, setExternalPreview] = useState<{
        resourceId: string; name: string; line: number; column: number;
    } | null>(null);
    // The "Open in Editor" buffer (§2.7). In memory only — it is a snapshot of a
    // result set, and a stale one restored after a reload would be a lie.
    const [searchEditor, setSearchEditor] = useState<{ text: string; query: string } | null>(null);

    // VS Code-style editor tabs (`features.explorerEditorTabs`, on by default).
    // With the flag off nothing below runs: every open still writes the single
    // `previewFile`/`searchEditor` pair above. With it on the same opens go
    // through the persisted per-workspace tab session and the editor area
    // renders one buffer per tab, each owning its own loading/error/dirty state.
    const tabsEnabled = useExplorerEditorTabsEnabled();
    const tabs = useExplorerTabs(ownerKey);
    const fileIdentity = useFileIdentityOpen(JSON.stringify([ownerKey, routingRef]));
    const tabsState = tabs.state;
    const { openFile: openFileTab, openSearch: openSearchTab, openExternal: openExternalTab, close: closeTabById, closeMany: closeTabsByIds, pin: pinTabById, activate: activateTabById, idsOther, idsAll } = tabs;
    // The freshest session, readable from the keyboard listener without making
    // that listener depend on (and re-register on) every tab change.
    const tabsRef = useRef(tabsState);
    tabsRef.current = tabsState;
    // The in-progress Ctrl+Tab walk: the MRU order as it was when the user
    // first pressed Tab, plus the step currently highlighted. Null when no
    // walk is running.
    const tabWalkRef = useRef<{ mru: readonly string[]; at: string | null } | null>(null);
    // The Explorer's root element, used to tell whether this panel owns the
    // keyboard before it claims Ctrl/Cmd+W.
    const rootRef = useRef<HTMLDivElement>(null);
    // Search-tab texts: in memory, shared by both mounts of this workspace, and
    // deliberately never persisted (see explorerStateStore).
    const [searchBuffers, setSearchBuffers] = useExplorerSearchBuffers(ownerKey);
    const [dirtyTabIds, setDirtyTabIds] = useState<ReadonlySet<string>>(NO_TAB_IDS);
    // Mobile only: the Files back action hides the editor without closing the
    // active tab, so a trip back to the tree keeps the whole tab set (AC-06).
    const [mobileTreeVisible, setMobileTreeVisible] = useState(false);

    // Report the preview editor's unsaved-edits state into the per-workspace dirty
    // store so the workspace-switch guard (nav hooks) can prompt before discarding
    // it (AC-03). A stable per-mount id keeps sibling mounts (RepoDetail tab +
    // dock) independent; the flag is cleared when this panel unmounts.
    const dirtyInstanceId = useId();
    const reportPreviewDirty = useCallback((isDirty: boolean) => {
        setExplorerInstanceDirty(ownerKey, dirtyInstanceId, isDirty);
    }, [ownerKey, dirtyInstanceId]);
    useEffect(
        () => () => setExplorerInstanceDirty(ownerKey, dirtyInstanceId, false),
        [ownerKey, dirtyInstanceId],
    );

    // With tabs on, dirtiness is per buffer, so the guard sees the aggregate:
    // this mount is dirty while ANY of its tabs has unsaved edits (AC-02).
    const dirtyHandlers = useRef(new Map<string, (isDirty: boolean) => void>());
    const dirtyHandlerFor = useCallback((tabId: string) => {
        const cached = dirtyHandlers.current.get(tabId);
        if (cached) return cached;
        const handler = (isDirty: boolean) => {
            // "An edit promotes a preview tab before it becomes dirty": the pin
            // is applied with the same event that reports the first edit, so a
            // tab is never both replaceable and unsaved.
            if (isDirty) pinTabById(tabId);
            setDirtyTabIds(prev => {
                if (prev.has(tabId) === isDirty) return prev;
                const next = new Set(prev);
                if (isDirty) next.add(tabId);
                else next.delete(tabId);
                return next;
            });
        };
        dirtyHandlers.current.set(tabId, handler);
        return handler;
    }, [pinTabById]);
    useEffect(() => {
        if (!tabsEnabled) return;
        setExplorerInstanceDirty(ownerKey, dirtyInstanceId, dirtyTabIds.size > 0);
    }, [tabsEnabled, dirtyTabIds, ownerKey, dirtyInstanceId]);

    // Per-tab load/error, so the strip can show a spinner or a warning for a
    // buffer the user is not looking at (AC-05/AC-06). Like the dirty handlers,
    // the callbacks are memoized per tab id so a buffer never re-registers.
    const [loadingTabIds, setLoadingTabIds] = useState<ReadonlySet<string>>(NO_TAB_IDS);
    const [errorTabIds, setErrorTabIds] = useState<ReadonlySet<string>>(NO_TAB_IDS);
    const statusHandlers = useRef(new Map<string, (status: PreviewStatus) => void>());
    const statusHandlerFor = useCallback((tabId: string) => {
        const cached = statusHandlers.current.get(tabId);
        if (cached) return cached;
        const handler = (status: PreviewStatus) => {
            const apply = (member: boolean) => (prev: ReadonlySet<string>) => {
                if (prev.has(tabId) === member) return prev;
                const next = new Set(prev);
                if (member) next.add(tabId);
                else next.delete(tabId);
                return next;
            };
            setLoadingTabIds(apply(status === 'loading'));
            setErrorTabIds(apply(status === 'error'));
        };
        statusHandlers.current.set(tabId, handler);
        return handler;
    }, []);

    // The freshest dirty set, read by the close path (which must stay
    // referentially stable so the strip rows and the keyboard listener do not
    // re-create on every edit).
    const dirtyTabIdsRef = useRef(dirtyTabIds);
    dirtyTabIdsRef.current = dirtyTabIds;

    // Each editable buffer registers a save function here, so a close prompt can
    // write the file without the user visiting the tab first (AC-04). Read-only
    // and trusted buffers register nothing, which is what makes it impossible for
    // a close to attempt a write on them.
    const saveHandlers = useRef(new Map<string, () => Promise<boolean>>());
    const saveRegistrars = useRef(new Map<string, (save: (() => Promise<boolean>) | null) => void>());
    const saveRegistrarFor = useCallback((tabId: string) => {
        const cached = saveRegistrars.current.get(tabId);
        if (cached) return cached;
        const registrar = (save: (() => Promise<boolean>) | null) => {
            if (save) saveHandlers.current.set(tabId, save);
            else saveHandlers.current.delete(tabId);
        };
        saveRegistrars.current.set(tabId, registrar);
        return registrar;
    }, []);

    // The close that is waiting on the Save / Don't Save / Cancel prompt: the
    // whole batch the user asked to close, plus the subset that is dirty and
    // writable. Null while no prompt is up.
    const [pendingClose, setPendingClose] = useState<{ ids: readonly string[]; dirtyIds: readonly string[] } | null>(null);
    const pendingCloseRef = useRef(pendingClose);
    pendingCloseRef.current = pendingClose;
    const [closeSaving, setCloseSaving] = useState(false);
    const [closeError, setCloseError] = useState<string | null>(null);

    // A reload/navigation cannot prompt per tab, and dirty buffers are
    // deliberately never persisted, so warn while any tab holds unsaved edits
    // (AC-02).
    useEffect(() => {
        if (!tabsEnabled || dirtyTabIds.size === 0) return;
        const handler = (event: BeforeUnloadEvent) => {
            event.preventDefault();
            event.returnValue = '';
        };
        window.addEventListener('beforeunload', handler);
        return () => window.removeEventListener('beforeunload', handler);
    }, [tabsEnabled, dirtyTabIds]);

    /**
     * The file the editor area is showing, for "Reveal open file". With tabs on
     * that is the active tab (search tabs have no row to reveal); with tabs off
     * it is the single preview file.
     */
    const openFilePath = tabsEnabled
        ? (tabs.active?.kind === 'file' ? tabs.active.path : null)
        : previewFile?.path ?? null;

    // Which sidebar view is showing. Persisted per workspace, so the choice
    // survives a remount; the tree's own state is untouched while Search is up.
    const [storedView, setView] = useExplorerView(ownerKey);
    const view = sidebarMode ? 'tree' : storedView;
    // Owned here only so "Find in Folder" can write the include glob; the Search
    // panel reads the same persisted store, so the write lands in its box.
    const [, setContentFilters] = useExplorerContentFilters(ownerKey);
    // Bumped by "Find in Folder" to move focus into the Search panel's query box.
    const [searchFocusToken, setSearchFocusToken] = useState(0);

    // Search state
    const [searchInput, setSearchInput] = useState('');
    const [searchQuery, setSearchQuery] = useState('');
    const debounceRef = useRef<ReturnType<typeof setTimeout>>();
    const searchInputRef = useRef<HTMLInputElement>(null);
    const preFilterExpandedRef = useRef<Set<string> | null>(null);

    // Server search state
    const [serverSearchLoading, setServerSearchLoading] = useState(false);
    const [trustedSearch, setTrustedSearch] = useState<{ query: string; owner: string } | null>(null);
    const serverSearchTimerRef = useRef<ReturnType<typeof setTimeout>>();
    const hideUnfetchedDirs = !!searchQuery && !serverSearchLoading && searchInput === searchQuery
        && trustedSearch?.query === searchQuery && trustedSearch.owner === ownerKey;

    // Context menu state
    const [contextMenu, setContextMenu] = useState<{
        position: { x: number; y: number };
        entry: TreeEntry;
    } | null>(null);
    const [deleteRequest, setDeleteRequest] = useState<{
        entry: TreeEntry; workspaceId: string; routingRef?: string | null; owner: string;
        blockedPaths: readonly string[]; error: string | null;
    } | null>(null);
    const [deleting, setDeleting] = useState(false);
    const deletionBusyRef = useRef(false);
    const deletionGenerationRef = useRef(0);
    useEffect(() => {
        setDeleteRequest(null);
        setContextMenu(null);
        setDeleting(false);
        return () => { deletionGenerationRef.current++; refreshRunIdRef.current++; };
    }, [ownerKey]);

    const requestDelete = useCallback((entry: TreeEntry) => {
        if (explorerDeleteProtection(entry.path) || deletionBusyRef.current) return;
        setDeleteRequest({
            entry: { ...entry }, workspaceId, routingRef, owner: ownerKey,
            blockedPaths: getExplorerDeleteBlockers(ownerKey, entry.path), error: null,
        });
    }, [workspaceId, routingRef, ownerKey]);

    const confirmDelete = async () => {
        if (!deleteRequest || deletionBusyRef.current || !deleteFeature.enabled) return;
        let release: () => void;
        try {
            release = acquireExplorerDeletion(deleteRequest.owner, deleteRequest.entry.path);
        } catch (error) {
            setDeleteRequest({
                ...deleteRequest,
                blockedPaths: error instanceof ExplorerDeleteBlockedError ? error.paths : [],
                error: error instanceof Error ? error.message : String(error),
            });
            return;
        }
        deletionBusyRef.current = true;
        setDeleting(true);
        const generation = deletionGenerationRef.current;
        const request = deleteRequest;
        let removed = false;
        try {
            await explorerApi.deleteEntry(request.workspaceId, request.entry.path, request.routingRef);
            removed = true;
            removeDeletedExplorerEntry(request.owner, request.entry.path);
            closeDeletedExplorerTabs(request.owner, request.entry.path);
            invalidateExplorerTreeCache(request.owner);
            publishExplorerDeletion({ owner: request.owner, path: request.entry.path, success: true });
            if (generation === deletionGenerationRef.current) {
                setDeleteRequest(null);
                const parent = request.entry.path.includes('/') ? request.entry.path.slice(0, request.entry.path.lastIndexOf('/')) : '';
                const explorerRoute = `#repos/${encodeURIComponent(request.owner)}/explorer`;
                const ownsHash = location.hash === explorerRoute || location.hash.startsWith(`${explorerRoute}/`);
                if (deepLink) {
                    if (ownsHash) writeRoute(`${explorerRoute}${parent ? `/${encodeURIComponent(parent)}` : ''}`);
                }
            }
        } catch (error) {
            invalidateExplorerTreeCache(request.owner);
            publishExplorerDeletion({ owner: request.owner, path: request.entry.path, success: false });
            if (generation === deletionGenerationRef.current) {
                const message = error instanceof Error ? error.message : String(error);
                setDeleteRequest({ ...request, error: removed ? `Entry was deleted, but editor cleanup failed: ${message}` : message });
            }
            return;
        } finally {
            release();
            deletionBusyRef.current = false;
            if (generation === deletionGenerationRef.current) setDeleting(false);
        }
    };

    // Quick Open state (Ctrl+P)
    const [quickOpenVisible, setQuickOpenVisible] = useState(false);
    /** Which question the palette opens on: Ctrl+P files, Ctrl+, symbols. */
    const [paletteMode, setPaletteMode] = useState<PaletteMode>('files');

    // Exact Open state (Ctrl+O)
    const [exactOpenVisible, setExactOpenVisible] = useState(false);

    // Reveal Open File: the handler expands ancestors, then hands the path that
    // should end up centred to the effect below. Centring has to wait for the
    // newly expanded rows to commit, so it cannot happen inside the handler.
    const [revealTarget, setRevealTarget] = useState<string | null>(null);
    const treeScrollRef = useRef<HTMLDivElement>(null);

    // Fetch root entries on mount — but skip it when the root listing is already
    // cached in-memory for this workspace (AC-02): a switch-back reuses the cache
    // instead of issuing a new tree-listing request.
    useEffect(() => {
        if (rootLoaded) {
            setLoading(false);
            return;
        }
        let cancelled = false;
        const generation = getExplorerTreeGeneration(ownerKey);
        setLoading(true);
        setError(null);
        explorerApi.tree(workspaceId, { path: '/', depth: 2 }, routingRef)
            .then((data: { entries: TreeEntry[] }) => {
                if (!cancelled && generation === getExplorerTreeGeneration(ownerKey)) {
                    setRootEntries(data.entries);
                    const seedMap = new Map<string, TreeEntry[]>();
                    seedFromEntries(data.entries, seedMap);
                    if (seedMap.size > 0) {
                        setChildrenMap(prev => new Map([...prev, ...seedMap]));
                    }
                    setRootLoaded(true);
                }
            })
            .catch((err: Error) => {
                if (!cancelled) setError(err.message || 'Failed to load directory');
            })
            .finally(() => { if (!cancelled) setLoading(false); });
        return () => { cancelled = true; };
    }, [workspaceId, routingRef]); // eslint-disable-line react-hooks/exhaustive-deps

    // Deep-link: read hash on mount to restore selected path and open file preview.
    // An explicit hash deep-link for THIS workspace wins over the persisted state
    // (per the feature decision). The owner-key guard ensures a same-id clone
    // stale hash left over from another workspace does not clobber this
    // workspace's restored state — each workspace's explorer stays independent.
    useEffect(() => {
        const hash = location.hash.replace(/^#/, '');
        const parts = hash.split('/');
        // #repos/:id/explorer/:path
        if (parts[0] === 'repos'
            && decodeURIComponent(parts[1] ?? '') === ownerKey
            && parts[2] === 'explorer'
            && parts[3]) {
            const decoded = decodeURIComponent(parts.slice(3).join('/'));
            setSelectedPath(decoded);
            const segments = decoded.split('/').filter(Boolean);
            const lastName = segments[segments.length - 1] ?? '';
            if (lastName.includes('.')) {
                // A deep link is an explicit request for one file, so with tabs
                // on it opens pinned and the workspace's other tabs stay put.
                openFileInEditor({ path: decoded, name: lastName }, { preview: false });
            }
        }
    }, [ownerKey]); // eslint-disable-line react-hooks/exhaustive-deps

    /**
     * Show a file in the editor area. With tabs on this opens — or re-activates,
     * never duplicates — a tab, where `preview` decides whether it takes the
     * single replaceable slot; with tabs off it replaces the one preview file,
     * exactly as the Explorer has always done.
     */
    const openFileInEditor = useCallback((
        file: { path: string; name: string; line?: number; column?: number; symbolCandidate?: true },
        options: { preview: boolean },
    ) => {
        // Navigator mode hands the open to the host and keeps no buffer of its
        // own — neither a tab nor the preview file — so the host's tab strip is
        // the only place this file appears.
        if (onOpenFile) {
            onOpenFile(file, options);
            return;
        }
        const commit = (path: string) => {
            const resolved = { ...file, path, name: path === file.path ? file.name : path.split('/').pop()! };
            if (tabsEnabled) {
                setMobileTreeVisible(false);
                openFileTab({ ...resolved, preview: options.preview });
            } else setPreviewFile(resolved);
        };
        if (file.path.startsWith(TRUSTED_PATH_PREFIX)) { commit(file.path); return; }
        fileIdentity.open({ workspaceId, routingRef }, file.path,
            () => tabsEnabled
                ? tabsRef.current.tabs.filter(tab => tab.kind === 'file').map(tab => tab.path)
                : previewFileRef.current ? [previewFileRef.current.path] : [], commit);
    }, [onOpenFile, tabsEnabled, openFileTab, setPreviewFile, workspaceId, routingRef, fileIdentity.open]);

    /**
     * A language-server jump into another file. It goes through the same opener
     * a double click uses, so the target lands in THIS surface's strip — pinned,
     * because a navigation is a deliberate move and must not be evicted from the
     * preview slot by the next tree click.
     */
    const navigateToFile = useCallback((target: {
        path: string; name: string; line: number; column: number; symbolCandidate?: true;
    }) => {
        openFileInEditor(target, { preview: false });
    }, [openFileInEditor]);

    /**
     * A language-server jump into a file outside every workspace — a
     * standard-library header, a dependency source. It opens read-only, keyed
     * by the capability the owning host issued rather than by a path, so there
     * is nothing here the file tree or the file API could act on. With tabs off
     * it takes over the single preview slot, the same way a file open does.
     */
    const navigateToExternal = useCallback((source: {
        resourceId: string; name: string; line: number; column: number;
    }) => {
        if (tabsEnabled) {
            setMobileTreeVisible(false);
            openExternalTab(source);
            return;
        }
        setExternalPreview(source);
    }, [tabsEnabled, openExternalTab]);

    /** Close tabs for real, dropping any search texts they owned. */
    const closeTabsNow = useCallback((ids: readonly string[]) => {
        if (ids.length === 0) return;
        if (ids.length === 1) closeTabById(ids[0]);
        else closeTabsByIds(ids);
        // The registrars stay keyed by tab id (a reopened tab gets the same one,
        // so a late unmount cannot unregister a fresh buffer); only the live save
        // functions are dropped.
        for (const id of ids) saveHandlers.current.delete(id);
        // A closed buffer is gone, so it can no longer be dirty, loading or
        // errored. Drop the flags here rather than waiting for each PreviewPane's
        // unmount cleanup, so the aggregate the switch/unload guards read is
        // correct in the same commit as the close.
        const drop = (prev: ReadonlySet<string>) => {
            if (!ids.some(id => prev.has(id))) return prev;
            const next = new Set(prev);
            for (const id of ids) next.delete(id);
            return next;
        };
        setDirtyTabIds(drop);
        setLoadingTabIds(drop);
        setErrorTabIds(drop);
        setSearchBuffers(prev => {
            if (!ids.some(id => prev.has(id))) return prev;
            const next = new Map(prev);
            for (const id of ids) next.delete(id);
            return next;
        });
    }, [closeTabById, closeTabsByIds, setSearchBuffers]);

    /**
     * Which of these tabs would lose unsaved work if they closed now. Only file
     * buffers qualify; trusted files and search-result tabs cannot become dirty,
     * so they never enter this set (AC-04).
     */
    const dirtyClosableIds = useCallback((ids: readonly string[]) => ids.filter(id => {
        if (!dirtyTabIdsRef.current.has(id)) return false;
        const tab = findTab(tabsRef.current, id);
        return !!tab && tab.kind === 'file';
    }), []);

    /**
     * Ask to close one or more tabs. Clean tabs go immediately; a batch holding
     * unsaved edits raises the Save / Don't Save / Cancel prompt first (AC-04),
     * so every close path — the close button, middle click, Ctrl/Cmd+W and each
     * context-menu action — inherits the same guard.
     */
    const requestCloseTabs = useCallback((ids: readonly string[]) => {
        if (ids.length === 0) return;
        const dirtyIds = dirtyClosableIds(ids);
        if (dirtyIds.length === 0) {
            closeTabsNow(ids);
            return;
        }
        setCloseError(null);
        setPendingClose({ ids: [...ids], dirtyIds });
    }, [closeTabsNow, dirtyClosableIds]);

    const handleCloseTab = useCallback((id: string) => requestCloseTabs([id]), [requestCloseTabs]);
    const handleCloseTabs = useCallback((ids: readonly string[]) => requestCloseTabs(ids), [requestCloseTabs]);

    /** Cancel: the tab set is left exactly as it was. */
    const handleCancelClose = useCallback(() => {
        setPendingClose(null);
        setCloseError(null);
    }, []);

    /** Don't Save: close the whole batch, discarding the buffers. */
    const handleDiscardAndClose = useCallback(() => {
        const pending = pendingCloseRef.current;
        setPendingClose(null);
        setCloseError(null);
        if (pending) closeTabsNow(pending.ids);
    }, [closeTabsNow]);

    /**
     * Save: write every dirty file in the batch, then close. A file whose write
     * fails stays open and dirty and the prompt stays up carrying the error, so
     * a partly-failed batch is never reported as a successful close (AC-04).
     */
    const handleSaveAndClose = useCallback(async () => {
        const pending = pendingCloseRef.current;
        if (!pending) return;
        setCloseSaving(true);
        setCloseError(null);
        const failed: string[] = [];
        for (const id of pending.dirtyIds) {
            const save = saveHandlers.current.get(id);
            const saved = save ? await save() : false;
            if (!saved) failed.push(id);
        }
        setCloseSaving(false);
        if (failed.length === 0) {
            setPendingClose(null);
            closeTabsNow(pending.ids);
            return;
        }
        const closable = pending.ids.filter(id => !failed.includes(id));
        if (closable.length > 0) closeTabsNow(closable);
        setPendingClose({ ids: failed, dirtyIds: failed });
        setCloseError(
            failed.length === 1
                ? 'Failed to save the file. It is still open with unsaved changes.'
                : `Failed to save ${failed.length} files. They are still open with unsaved changes.`,
        );
    }, [closeTabsNow]);

    /** Full paths of the files the prompt is asking about, in tab order. */
    const pendingClosePaths = useMemo(
        () => (pendingClose?.dirtyIds ?? []).map(id => findTab(tabsState, id)?.path ?? id),
        [pendingClose, tabsState],
    );

    const handleCloseOtherTabs = useCallback((id: string) => handleCloseTabs(idsOther(id)), [handleCloseTabs, idsOther]);
    const handleCloseTabsToRight = useCallback(
        (id: string) => handleCloseTabs(tabIdsToRight(tabsState, id)),
        [handleCloseTabs, tabsState],
    );
    const handleCloseAllTabs = useCallback(() => handleCloseTabs(idsAll()), [handleCloseTabs, idsAll]);

    const handleSelect = useCallback((path: string, isDirectory: boolean) => {
        setSelectedPath(path);
        // Update hash for deep-linking — only when this mount owns the route.
        if (deepLink) {
            writeRoute(`#repos/${encodeURIComponent(ownerKey)}/explorer/${encodeURIComponent(path)}`);
        }
    }, [ownerKey, deepLink, writeRoute]);

    const handleToggle = useCallback((path: string) => {
        setExpandedPaths(prev => {
            const next = new Set(prev);
            if (next.has(path)) {
                next.delete(path);
            } else {
                next.add(path);
            }
            return next;
        });
    }, []);

    const handleChildrenLoaded = useCallback((parentPath: string, children: TreeEntry[]) => {
        setChildrenMap(prev => new Map(prev).set(parentPath, children));
    }, []);

    /** Single click on a file row: the replaceable preview open. */
    const handleFileOpen = useCallback((entry: TreeEntry) => {
        openFileInEditor({ path: entry.path, name: entry.name }, { preview: true });
    }, [openFileInEditor]);

    /** Double click on a file row: open it pinned, or promote its preview tab. */
    const handleFilePin = useCallback((entry: TreeEntry) => {
        openFileInEditor({ path: entry.path, name: entry.name }, { preview: false });
    }, [openFileInEditor]);

    /**
     * Open a content-search hit: show the file in the preview pane scrolled to
     * the matching line, and move the tree selection to it so switching back to
     * the tree lands on the same file.
     */
    const handleOpenMatch = useCallback((filePath: string, line: number) => {
        const name = filePath.includes('/') ? filePath.slice(filePath.lastIndexOf('/') + 1) : filePath;
        setSelectedPath(filePath);
        // Opening a hit is a request to see the file, so the search buffer that
        // was covering the preview pane steps aside. With tabs on there is
        // nothing to step aside: the hit gets its own preview tab beside the
        // search buffer's.
        if (!tabsEnabled) setSearchEditor(null);
        openFileInEditor({ path: filePath, name, line }, { preview: true });
    }, [tabsEnabled, openFileInEditor]); // eslint-disable-line react-hooks/exhaustive-deps

    /**
     * "Open in Editor": park the rendered result set in the preview pane as a
     * read-only buffer. It sits *over* the preview rather than replacing it, so
     * closing the buffer returns to the file that was open.
     */
    const handleOpenSearchInEditor = useCallback((text: string, query: string) => {
        if (!tabsEnabled) {
            setSearchEditor({ text, query });
            return;
        }
        // With tabs on the buffer is a read-only tab of its own, so it coexists
        // with the open files instead of covering them. The text is written
        // before the tab so the panel never renders an empty buffer.
        const id = searchTabId(query);
        setSearchBuffers(prev => new Map(prev).set(id, text));
        setMobileTreeVisible(false);
        openSearchTab({ query, name: `Search: ${query}` });
    }, [tabsEnabled, setSearchBuffers, openSearchTab]);

    /**
     * A symbol picked in the palette. It goes through the same opener a
     * language-server jump uses, so the target lands pinned at `line:col`
     * rather than in the preview slot a tree click would take.
     */
    const handleSymbolSelect = useCallback((result: WorkspaceSymbolResult) => {
        setSelectedPath(result.path);
        navigateToFile({
            path: result.path,
            name: result.path.slice(result.path.lastIndexOf('/') + 1),
            line: result.line,
            column: result.col,
        });
    }, [navigateToFile, setSelectedPath]);

    const handleQuickOpenSelect = useCallback((filePath: string) => {
        // Trusted absolute-path from ExactOpen — skip tree expansion and hash update
        if (filePath.startsWith(TRUSTED_PATH_PREFIX)) {
            const absPath = filePath.slice(TRUSTED_PATH_PREFIX.length);
            const name = exactFileName(absPath);
            setSelectedPath(null);
            // Trusted files are always deliberate, so they open pinned rather
            // than taking the preview slot. PreviewPane enforces read-only mode.
            openFileInEditor({ path: filePath, name }, { preview: false });
            return;
        }

        const name = filePath.includes('/') ? filePath.slice(filePath.lastIndexOf('/') + 1) : filePath;
        setSelectedPath(filePath);
        openFileInEditor({ path: filePath, name }, { preview: true });
        // Expand ancestor directories
        const segments = filePath.split('/');
        if (segments.length > 1) {
            setExpandedPaths(prev => {
                const next = new Set(prev);
                for (let i = 1; i < segments.length; i++) {
                    next.add(segments.slice(0, i).join('/'));
                }
                return next;
            });
        }
        if (deepLink) {
            writeRoute(`#repos/${encodeURIComponent(ownerKey)}/explorer/${encodeURIComponent(filePath)}`);
        }
    }, [ownerKey, deepLink, openFileInEditor, writeRoute]);

    const handleTreeContextMenu = useCallback((e: React.MouseEvent, entry: TreeEntry) => {
        setContextMenu({ position: { x: e.clientX, y: e.clientY }, entry });
    }, []);

    /**
     * VS Code's "Find in Folder": switch to the Search view and express the
     * scope as an *include* glob rather than a hidden request field, so it is
     * visible and the user can edit or clear it. Replaces the include box
     * outright — two folder scopes at once is never what the click meant.
     */
    const handleFindInFolder = useCallback((dirPath: string) => {
        setContentFilters(prev => ({ ...prev, include: `${dirPath}/**` }));
        setView('search');
        setSearchFocusToken(token => token + 1);
    }, [setContentFilters, setView]);

    const buildContextMenuItems = useCallback((entry: TreeEntry): ContextMenuItem[] => {
        const isDir = entry.type === 'dir';
        const isExpanded = expandedPaths.has(entry.path);
        const items: ContextMenuItem[] = [];

        if (isDir) {
            items.push({
                label: isExpanded ? 'Collapse' : 'Expand',
                icon: isExpanded ? '📂' : '📁',
                onClick: () => handleToggle(entry.path),
            });
            items.push({
                label: 'Find in Folder',
                icon: '🔍',
                onClick: () => handleFindInFolder(entry.path),
            });
        } else {
            // "Open" is the permanent-open affordance a keyboard user reaches
            // for: Enter on a tree row previews, and the context menu (Menu key
            // or Shift+F10) is how that preview is made to stay (AC-04).
            items.push({
                label: 'Open',
                icon: '📄',
                onClick: () => {
                    openFileInEditor({ path: entry.path, name: entry.name }, { preview: false });
                },
            });
            items.push({
                label: 'Open Preview',
                icon: '👁️',
                onClick: () => {
                    openFileInEditor({ path: entry.path, name: entry.name }, { preview: true });
                },
            });
        }

        items.push({
            label: '',
            separator: true,
            onClick: () => {},
        });

        items.push({
            label: 'Copy Path',
            icon: '📋',
            onClick: () => { navigator.clipboard.writeText(entry.path); },
        });

        items.push({
            label: 'Copy Name',
            icon: '📝',
            onClick: () => { navigator.clipboard.writeText(entry.name); },
        });

        items.push({
            label: '',
            separator: true,
            onClick: () => {},
        });

        items.push({
            label: 'Reveal in File Explorer',
            icon: '🗂️',
            onClick: async () => {
                await explorerApi.reveal(workspaceId, entry.path, routingRef);
            },
        });

        if (deleteFeature.enabled) {
            const reason = explorerDeleteProtection(entry.path);
            items.push({ label: '', separator: true, onClick: () => {} });
            items.push({
                label: 'Delete', icon: '🗑️', destructive: true,
                disabled: !!reason || deleting,
                title: reason,
                onClick: () => requestDelete(entry),
            });
        }

        return items;
    }, [expandedPaths, handleToggle, handleFindInFolder, openFileInEditor, workspaceId, routingRef, deleteFeature.enabled, deleting, requestDelete]);

    /** Collapse All — clears expansion only; selection, preview and filter stay put. */
    const handleCollapseAll = useCallback(() => {
        setExpandedPaths(new Set());
    }, []);

    /**
     * Reveal Open File — expand every ancestor of the file in the preview pane and
     * centre its row. The tree is lazy-loaded, so each ancestor whose children are
     * not cached yet is fetched here and merged through `handleChildrenLoaded`,
     * which both keeps the shared cache authoritative and stops TreeNode from
     * re-fetching the same directory as it renders.
     *
     * Distinct from `explorerApi.reveal`, which reveals a path in the OS file
     * manager; this is purely client-side tree navigation.
     */
    const revealPath = useCallback(async (target: string | null, options?: { silent?: boolean; directory?: boolean }) => {
        // A trusted absolute path is outside the repo tree — it has no row to reveal.
        if (!target || target.startsWith(TRUSTED_PATH_PREFIX)) return;
        const silent = options?.silent === true;
        const generation = getExplorerTreeGeneration(ownerKey);

        if (!silent) setError(null);
        const ancestors = getAncestorPaths(target);
        if (options?.directory && target !== '.') ancestors.push(target);
        const known = new Set(childrenMap.keys());
        const toExpand: string[] = [];
        // A level that fails to load stops the walk: its own row still exists (its
        // parent is expanded and loaded), so that is the deepest thing to centre.
        let failedAt: string | null = null;

        for (const dir of ancestors) {
            if (!known.has(dir)) {
                try {
                    const data = await explorerApi.tree(workspaceId, { path: dir }, routingRef);
                    if (generation !== getExplorerTreeGeneration(ownerKey)) return;
                    handleChildrenLoaded(dir, data.entries);
                    known.add(dir);
                } catch (err) {
                    // A background reveal must not turn a lazy-load failure into a
                    // panel-wide error: the tree stays usable, just un-highlighted.
                    if (!silent) setError(errorMessage(err));
                    failedAt = dir;
                    break;
                }
            }
            toExpand.push(dir);
        }

        if (toExpand.length > 0) {
            setExpandedPaths(prev => new Set([...prev, ...toExpand]));
        }
        if (failedAt !== null && silent) {
            // The row cannot be reached, so leave the selection and the scroll
            // position exactly where the user left them.
            return;
        }
        setSelectedPath(target);
        setRevealTarget(failedAt ?? target);
    }, [childrenMap, workspaceId, routingRef, handleChildrenLoaded]);

    /** The toolbar's "Reveal open file" button — the editor's own file. */
    const handleRevealOpenFile = useCallback(async () => {
        await revealPath(openFilePath);
    }, [revealPath, openFilePath]);

    /**
     * Track the host's active file (AC-06). `activeFilePath` is a tri-state: a
     * path to reveal, `null` for "the host has a file open that this tree cannot
     * show" (a different clone, a trusted absolute path) which clears the
     * highlight without moving the scroll, and `undefined` for "not tracking" —
     * a terminal/canvas/note/diff tab leaves the last file highlighted where it
     * is. Guarded on the *value* changing rather than on the render, so the tree
     * only re-centres when the host's active file actually moves and an ordinary
     * scroll or expansion is never yanked back.
     */
    const trackedFileRef = useRef<string | undefined>(undefined);
    useEffect(() => {
        if (activeFilePath === undefined) return;
        // Keyed by workspace as well as path: retargeting the column to another
        // clone is a new tree, so the same path there is a different row.
        const key = `${ownerKey}\u0000${activeFilePath ?? ''}`;
        if (key === trackedFileRef.current) return;
        trackedFileRef.current = key;
        if (activeFilePath === null) {
            setSelectedPath(null);
            return;
        }
        void revealPath(activeFilePath, { silent: true });
    }, [activeFilePath, ownerKey, revealPath, setSelectedPath]);

    // Keyed on the nonce alone: `revealPath` changes identity as the tree
    // loads, and re-running on that would undo a manual collapse.
    const revealPathRef = useRef(revealPath);
    revealPathRef.current = revealPath;
    const revealNonce = revealRequest?.nonce;
    const revealRequestPath = revealRequest?.path;
    const revealRequestDirectory = revealRequest?.directory;
    useEffect(() => {
        if (revealNonce === undefined || revealRequestPath === undefined) return;
        void revealPathRef.current(revealRequestPath, { directory: revealRequestDirectory });
    }, [revealNonce, revealRequestPath, revealRequestDirectory]);

    // Centre the revealed row once the expansion above has rendered. Runs against
    // the tree's own scroll container so nothing outside the sidebar moves.
    useEffect(() => {
        if (!revealTarget) return;
        const container = treeScrollRef.current;
        const row = container?.querySelector<HTMLElement>(testIdSelector(revealTarget));
        if (container && row) {
            const containerRect = container.getBoundingClientRect();
            const rowRect = row.getBoundingClientRect();
            const rowOffset = rowRect.top - containerRect.top + container.scrollTop;
            container.scrollTop = computeCenterScrollTop(
                rowOffset,
                rowRect.height,
                container.clientHeight,
                container.scrollHeight - container.clientHeight,
            );
        }
        setRevealTarget(null);
    }, [revealTarget]);

    /**
     * Refresh re-fetches the root listing plus every currently expanded directory
     * in parallel and swaps the results in atomically, so the open hierarchy,
     * selection and preview survive (AC-01). Nothing is blanked up-front: the tree
     * keeps rendering the previous data until fresh data for all of it has arrived,
     * which also means no open folder falls back to a loading spinner.
     */
    const refreshTree = useCallback((quiet: boolean): Promise<void> => {
        const runId = ++refreshRunIdRef.current;
        const generation = getExplorerTreeGeneration(ownerKey);
        if (!quiet) {
            setRefreshing(true);
            setError(null);
        }
        const targets = [...expandedPaths];
        return Promise.allSettled([
            explorerApi.tree(workspaceId, { path: '/', depth: 2 }, routingRef),
            ...targets.map(dir => explorerApi.tree(workspaceId, { path: dir }, routingRef)),
        ]).then(results => {
            // A newer refresh started while this one was in flight — its results win.
            if (runId !== refreshRunIdRef.current || generation !== getExplorerTreeGeneration(ownerKey)) return;

            const [rootResult, ...childResults] = results;
            if (rootResult.status === 'rejected') {
                if (!quiet) setError(errorMessage(rootResult.reason));
                return;
            }

            // A directory that vanished from disk is pruned silently (AC-02); any
            // other failure aborts the whole swap so a transient error can never
            // collapse the tree (AC-03).
            const vanished: string[] = [];
            for (const [i, result] of childResults.entries()) {
                if (result.status !== 'rejected') continue;
                if (isMissingDirError(result.reason)) {
                    vanished.push(targets[i]);
                    continue;
                }
                if (!quiet) setError(errorMessage(result.reason));
                return;
            }

            const nextMap = new Map<string, TreeEntry[]>();
            seedFromEntries(rootResult.value.entries, nextMap);
            for (const [i, result] of childResults.entries()) {
                if (result.status === 'fulfilled') nextMap.set(targets[i], result.value.entries);
            }
            for (const dir of nextMap.keys()) {
                if (vanished.some(root => isAtOrUnder(dir, root))) nextMap.delete(dir);
            }

            const nextRoot = rootResult.value.entries;
            setRootEntries(prev => (sameEntries(prev, nextRoot) ? prev : nextRoot));
            // The swap is atomic, but reuses the current map when every listing
            // it would replace is unchanged (polling must not re-render the tree).
            setChildrenMap(prev => {
                const unchanged = prev.size === nextMap.size
                    && [...nextMap].every(([dir, entries]) => {
                        const current = prev.get(dir);
                        return current !== undefined && sameEntries(current, entries);
                    });
                return unchanged ? prev : nextMap;
            });
            setRootLoaded(true);
            if (quiet) setError(null);
            if (vanished.length > 0) {
                setExpandedPaths(prev => prunePaths(prev, vanished));
                // Keep the pre-filter snapshot in sync so clearing an active filter
                // cannot restore expansion for a directory that no longer exists.
                if (preFilterExpandedRef.current) {
                    preFilterExpandedRef.current = prunePaths(preFilterExpandedRef.current, vanished);
                }
            }
        }).finally(() => {
            if (!quiet && runId === refreshRunIdRef.current) setRefreshing(false);
        });
    }, [workspaceId, routingRef, expandedPaths]);

    const handleRefresh = useCallback(() => {
        void refreshTree(false);
        setGitTick(tick => tick + 1);
    }, [refreshTree]);

    /**
     * Live update for named directories: re-read only those already loaded and
     * merge them in. A full refresh started meanwhile supersedes this one.
     */
    const childrenMapRef = useRef(childrenMap);
    childrenMapRef.current = childrenMap;
    const refreshDirs = useCallback(async (dirs: string[]): Promise<void> => {
        const loaded = childrenMapRef.current;
        const targets = [...new Set(dirs)].filter(dir => dir === '' || loaded.has(dir));
        if (targets.length === 0) return;
        const runId = refreshRunIdRef.current;
        const generation = getExplorerTreeGeneration(ownerKey);
        const results = await Promise.allSettled(targets.map(dir =>
            explorerApi.tree(workspaceId, { path: dir === '' ? '/' : dir }, routingRef)));
        if (runId !== refreshRunIdRef.current || generation !== getExplorerTreeGeneration(ownerKey)) return;

        const updates = new Map<string, TreeEntry[]>();
        const vanished: string[] = [];
        for (const [i, result] of results.entries()) {
            const dir = targets[i];
            if (result.status === 'fulfilled') {
                if (dir === '') {
                    const nextRoot = result.value.entries;
                    setRootEntries(prev => (sameEntries(prev, nextRoot) ? prev : nextRoot));
                } else {
                    updates.set(dir, result.value.entries);
                }
            } else if (dir !== '' && isMissingDirError(result.reason)) {
                vanished.push(dir);
            }
        }
        setChildrenMap(prev => mergeChildrenMap(prev, updates, vanished));
        if (vanished.length > 0) {
            setExpandedPaths(prev => prunePaths(prev, vanished));
            if (preFilterExpandedRef.current) {
                preFilterExpandedRef.current = prunePaths(preFilterExpandedRef.current, vanished);
            }
        }
    }, [workspaceId, routingRef, ownerKey]);

    const refreshAllQuietly = useCallback(() => refreshTree(true), [refreshTree]);
    // Any sign that the working tree moved (a file change, a Git operation, a
    // return to the window, a manual refresh) re-reads the Git decorations.
    const [gitTick, setGitTick] = useState(0);
    const bumpGit = useCallback(() => setGitTick(tick => tick + 1), []);
    const { live } = useExplorerLiveUpdates(workspaceId, routingRef, {
        refreshAll: refreshAllQuietly,
        refreshDirs,
        onActivity: bumpGit,
    }, hasRootSnapshot);
    const gitDecorations = useExplorerGitDecorations(workspaceId, routingRef, gitTick, hasRootSnapshot);

    useEffect(() => subscribeExplorerDeletion(event => {
        if (event.owner !== ownerKey) return;
        handleRefresh();
        if (event.success) {
            setTrustedSearch(null);
            setSearchInput('');
            setSearchQuery('');
            setMobileTreeVisible(true);
            const generation = deletionGenerationRef.current;
            requestAnimationFrame(() => {
                if (generation !== deletionGenerationRef.current) return;
                const parent = event.path.includes('/') ? event.path.slice(0, event.path.lastIndexOf('/')) : null;
                setSelectedPath(parent);
                treeScrollRef.current?.focus();
            });
        }
    }), [ownerKey, handleRefresh]);

    // Search handlers
    const onSearchChange = useCallback((value: string) => {
        setSearchInput(value);
        setTrustedSearch(null);
        if (debounceRef.current) clearTimeout(debounceRef.current);
        debounceRef.current = setTimeout(() => setSearchQuery(value), 150);
    }, []);

    const onSearchClear = useCallback(() => {
        setSearchInput('');
        setSearchQuery('');
        setTrustedSearch(null);
        if (debounceRef.current) clearTimeout(debounceRef.current);
    }, []);

    // Save/restore expanded state when filtering
    useEffect(() => {
        if (searchQuery && !preFilterExpandedRef.current) {
            preFilterExpandedRef.current = new Set(expandedPaths);
        } else if (!searchQuery && preFilterExpandedRef.current) {
            setExpandedPaths(preFilterExpandedRef.current);
            preFilterExpandedRef.current = null;
        }
    }, [searchQuery]); // eslint-disable-line react-hooks/exhaustive-deps

    // Auto-expand directories with matching descendants when filter is active
    useEffect(() => {
        if (!searchQuery) return;
        const q = searchQuery.toLowerCase();
        const toExpand = new Set(expandedPaths);
        function walkAndExpand(entries: TreeEntry[]) {
            for (const entry of entries) {
                if (entry.type !== 'dir') continue;
                const children = childrenMap.get(entry.path);
                if (!children) continue;
                const hasMatch = children.some(c =>
                    c.name.toLowerCase().includes(q)
                    || (c.type === 'dir' && childrenMap.has(c.path)),
                );
                if (hasMatch) {
                    toExpand.add(entry.path);
                    walkAndExpand(children);
                }
            }
        }
        walkAndExpand(rootEntries);
        if (toExpand.size !== expandedPaths.size) {
            setExpandedPaths(toExpand);
        }
    }, [searchQuery, childrenMap, rootEntries]); // eslint-disable-line react-hooks/exhaustive-deps

    // Server search: debounce 300 ms, seed childrenMap with results from unexplored directories
    useEffect(() => {
        if (serverSearchTimerRef.current) clearTimeout(serverSearchTimerRef.current);
        let cancelled = false;
        const generation = getExplorerTreeGeneration(ownerKey);
        setTrustedSearch(null);
        if (!searchQuery) {
            setServerSearchLoading(false);
            return;
        }
        serverSearchTimerRef.current = setTimeout(() => {
            setServerSearchLoading(true);
            explorerApi.searchFiles(workspaceId, searchQuery, { limit: 100 }, routingRef)
                .then(async (data: { results: { path: string; score: number }[] }) => {
                    if (cancelled || generation !== getExplorerTreeGeneration(ownerKey)) return;
                    const paths = data.results.map(r => r.path);
                    let ancestorsComplete = true;
                    const ancestors = await mergeServerResultsIntoChildrenMap(
                        paths, childrenMap, setChildrenMap, workspaceId, routingRef, error => {
                            ancestorsComplete = false;
                            console.error('Explorer file search ancestor load failed', error);
                        },
                    );
                    if (cancelled || generation !== getExplorerTreeGeneration(ownerKey)) return;
                    if (ancestors.length > 0) {
                        setExpandedPaths(prev => {
                            const next = new Set(prev);
                            for (const a of ancestors) next.add(a);
                            return next;
                        });
                    }
                    if (ancestorsComplete && data.results.length < 100) {
                        setTrustedSearch({ query: searchQuery, owner: ownerKey });
                    }
                })
                .catch((error: unknown) => {
                    if (!cancelled) console.error('Explorer file search failed', error);
                })
                .finally(() => {
                    if (!cancelled) setServerSearchLoading(false);
                });
        }, 300);
        return () => {
            cancelled = true;
            if (serverSearchTimerRef.current) clearTimeout(serverSearchTimerRef.current);
        };
    }, [searchQuery, workspaceId, routingRef, ownerKey]); // eslint-disable-line react-hooks/exhaustive-deps

    /**
     * Announce this mount to the Ctrl+P router. Only the Explorer *sub-tab*
     * registers: a navigator/sidebar mount is somebody else's column, and its
     * host owns the shortcut on its behalf — registering it here is what used
     * to stack two Quick Open dialogs on one keypress.
     */
    useEffect(() => {
        if (navigatorMode) return;
        return registerExplorerQuickOpen(() => {
            const root = rootRef.current;
            const focused = document.activeElement;
            if (!root || !focused || focused === document.body) return false;
            return root.contains(focused);
        });
    }, [navigatorMode]);

    // Keyboard shortcut: '/' to focus search, Escape to clear, Ctrl+P for Quick Open, Ctrl+O for Exact Open
    useEffect(() => {
        const handler = (e: KeyboardEvent) => {
            if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
            // Quick Open / Exact Open. The unified right panel listens in the
            // capture phase and stops the event when it wins the routing
            // decision, so reaching this listener already means the Explorer
            // sub-tab is the owner — no second check needed here. Navigator and
            // sidebar mounts never take it at all.
            const shortcut = navigatorMode ? null : quickOpenShortcut(e);
            if (shortcut !== null) {
                e.preventDefault();
                if (shortcut === 'exact') {
                    setExactOpenVisible(true);
                } else {
                    setPaletteMode(shortcut === 'goto' ? 'symbols' : 'files');
                    setQuickOpenVisible(true);
                }
                return;
            }
            if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey
                && !isEditableTarget(e.target) && !isEditableTarget(document.activeElement)) {
                e.preventDefault();
                searchInputRef.current?.focus();
            } else if (e.key === 'Escape' && (searchInput || document.activeElement === searchInputRef.current)) {
                onSearchClear();
                searchInputRef.current?.blur();
            }
        };
        document.addEventListener('keydown', handler);
        return () => document.removeEventListener('keydown', handler);
    }, [searchInput, onSearchClear, navigatorMode]);

    // A search tab's text lives in memory only, so a page reload restores the
    // tab with nothing behind it. Close those once, on mount, rather than
    // showing an empty buffer. A second mount for the same workspace finds the
    // text still in the shared store and closes nothing.
    const prunedSearchTabsRef = useRef(false);
    useEffect(() => {
        if (!tabsEnabled || prunedSearchTabsRef.current) return;
        prunedSearchTabsRef.current = true;
        const orphaned = tabsState.tabs.filter(tab => tab.kind === 'search' && !searchBuffers.has(tab.id)).map(tab => tab.id);
        if (orphaned.length > 0) closeTabsByIds(orphaned);
    }, [tabsEnabled]); // eslint-disable-line react-hooks/exhaustive-deps

    // Tab keyboard shortcuts (AC-03). Unlike '/' , Ctrl+P and Ctrl+O above,
    // these are scoped: Ctrl/Cmd+W is a browser shortcut, so the Explorer may
    // only take it while it actually owns the keyboard — focus inside this
    // panel (the tree, the strip, a Monaco buffer). With focus anywhere else on
    // the dashboard, or nowhere at all, the browser keeps its shortcut.
    useEffect(() => {
        if (!tabsEnabled) return;

        const ownsKeyboard = () => {
            const root = rootRef.current;
            const focused = document.activeElement;
            if (!root || !focused || focused === document.body) return false;
            return root.contains(focused);
        };

        const onKeyDown = (e: KeyboardEvent) => {
            if (!ownsKeyboard()) return;
            const { tabs: openTabs, activeId, mru } = tabsRef.current;

            if (e.key === 'Tab' && (e.ctrlKey || e.metaKey)) {
                // A held Ctrl walks further down the list on every Tab. Each
                // step is activated so the user sees where they are, which
                // rewrites the MRU — so the walk steps through the list as it
                // was when the walk began, and only a modifier release ends it.
                const walk = tabWalkRef.current ?? { mru, at: activeId };
                const next = cycleTabsWithin(walk.mru, walk.at, e.shiftKey ? 'backward' : 'forward');
                if (next === null) return;
                e.preventDefault();
                tabWalkRef.current = { mru: walk.mru, at: next };
                activateTabById(next);
                return;
            }

            if ((e.ctrlKey || e.metaKey) && (e.key === 'w' || e.key === 'W')) {
                if (activeId === null || openTabs.length === 0) return;
                e.preventDefault();
                handleCloseTab(activeId);
            }
        };

        // Releasing Ctrl/Cmd (or leaving the window with it held) ends the walk,
        // so the next Ctrl+Tab starts again from the freshly ordered MRU.
        const endWalk = (e?: KeyboardEvent) => {
            if (e && e.key !== 'Control' && e.key !== 'Meta') return;
            tabWalkRef.current = null;
        };
        const onBlur = () => { tabWalkRef.current = null; };

        document.addEventListener('keydown', onKeyDown);
        document.addEventListener('keyup', endWalk);
        window.addEventListener('blur', onBlur);
        return () => {
            document.removeEventListener('keydown', onKeyDown);
            document.removeEventListener('keyup', endWalk);
            window.removeEventListener('blur', onBlur);
        };
    }, [tabsEnabled, activateTabById, handleCloseTab]);

    const breadcrumbSegments = useMemo(() => {
        if (!selectedPath) return [];
        return selectedPath.split('/').filter(Boolean);
    }, [selectedPath]);

    const handleBreadcrumbNavigate = useCallback((segmentIndex: number) => {
        if (segmentIndex < 0) {
            // Navigate to root
            setSelectedPath(null);
            return;
        }
        const segments = selectedPath?.split('/').filter(Boolean) || [];
        const targetPath = segments.slice(0, segmentIndex + 1).join('/');
        setSelectedPath(targetPath);
        setExpandedPaths(prev => {
            const next = new Set(prev);
            next.add(targetPath);
            return next;
        });
    }, [selectedPath]);

    if (loading && !hasRootSnapshot) {
        return (
            <div className="flex items-center justify-center py-8" data-testid="explorer-loading">
                <Spinner size="lg" />
            </div>
        );
    }

    // A failed mount fetch has nothing to show but the error. Once the root has
    // loaded, an error (from Refresh) is shown as a banner above the tree instead,
    // so a failed refresh never blanks the hierarchy (AC-03).
    if (error && !hasRootSnapshot) {
        return (
            <div className="p-4 text-sm text-[#d32f2f]" data-testid="explorer-error">
                {error}
            </div>
        );
    }

    // On mobile: show file tree OR the editor area, not both. With tabs on the
    // Files back action only hides the editor, so the tab set survives it.
    const editorHasContent = navigatorMode
        ? false
        : (tabsEnabled ? tabsState.tabs.length > 0 : (!!previewFile || !!searchEditor || !!externalPreview));
    const showMobilePreview = isMobile && editorHasContent && !(tabsEnabled && mobileTreeVisible);

    return (
        <div ref={rootRef} className={`flex flex-col lg:flex-row h-full overflow-hidden${isDragging ? ' select-none' : ''}`} data-testid="explorer-panel">
            {fileIdentity.error}
            {/* Left aside — file tree (hidden on mobile when previewing a file) */}
            <aside
                ref={sidebarRef}
                className={`w-full flex-1 min-h-0 border-b lg:border-b-0 border-[#e0e0e0] dark:border-[#3c3c3c] bg-[#f3f3f3] dark:bg-[#252526] overflow-hidden flex flex-col${navigatorMode ? '' : ' lg:flex-none lg:border-r'}`}
                style={showMobilePreview ? { display: 'none' } : { width: undefined }}
                data-testid="explorer-sidebar"
                data-navigator={navigatorMode ? 'true' : undefined}
                data-explorer-mode={panelMode}
                // A bare <aside> is an unlabelled complementary region. As a
                // column beside the host's tabs it needs a name of its own.
                aria-label={sidebarMode ? 'File tree' : undefined}
            >
                {/* The persisted sidebar width only means something beside an
                    editor; in navigator mode the tree IS the panel and takes
                    the host's full width. */}
                {!navigatorMode && (
                    <style>{`@media (min-width: 1024px) { [data-testid="explorer-sidebar"] { width: ${sidebarWidth}px !important; } }`}</style>
                )}
                <div className="flex items-center justify-between h-[35px] flex-shrink-0 pl-3 pr-2">
                    {!sidebarMode && (
                        <div className="flex items-center gap-3 h-full" role="tablist" aria-label="Explorer view">
                            {(['tree', 'search'] as const).map(target => (
                                <button
                                    key={target}
                                    role="tab"
                                    aria-selected={view === target}
                                    onClick={() => setView(target)}
                                    className={`h-full text-[11px] uppercase tracking-[0.04em] bg-transparent border-0 border-b border-solid px-0 cursor-pointer transition-colors ${
                                        view === target
                                            ? 'font-semibold text-[#1e1e1e] dark:text-[#e7e7e7] border-[#1e1e1e] dark:border-[#e7e7e7]'
                                            : 'text-[#717171] dark:text-[#9d9d9d] border-transparent hover:text-[#1e1e1e] dark:hover:text-[#e7e7e7]'
                                    }`}
                                    data-testid={`explorer-view-${target}`}
                                >
                                    {target === 'tree' ? 'Files' : 'Search'}
                                </button>
                            ))}
                        </div>
                    )}
                    {/* One header row, two strips: collapsing, revealing and
                        refreshing the tree say nothing in Search, which fills the
                        same corner with ContentSearchToolbar instead — rendered
                        into this slot by ContentSearchPanel, which owns the
                        handlers. */}
                    <div className="flex items-center gap-0.5">
                        {view === 'search' && (
                            <div
                                ref={setSearchToolbarSlot}
                                className="flex items-center"
                                data-testid="explorer-search-toolbar-slot"
                            />
                        )}
                        {view === 'tree' && (
                            <>
                                <span
                                    className={`inline-block w-1.5 h-1.5 mr-1.5 rounded-full ${live ? 'bg-[#388a34] dark:bg-[#89d185]' : 'bg-[#848484]/60'}`}
                                    title={live ? 'Live: the tree updates when files change' : 'Checking for file changes every few seconds'}
                                    aria-label={live ? 'Live updates on' : 'Live updates unavailable, polling'}
                                    role="status"
                                    data-testid="explorer-live-indicator"
                                    data-live={live ? 'true' : 'false'}
                                />
                                <ToolbarButton
                                    onClick={handleRefresh}
                                    title="Refresh Explorer"
                                    disabled={refreshing}
                                    busy={refreshing}
                                    testId="explorer-refresh-btn"
                                >
                                    <path d="M13 8a5 5 0 1 1-1.46-3.54" /><path d="M12 1.8v3h-3" />
                                </ToolbarButton>
                                <ToolbarButton
                                    onClick={handleRevealOpenFile}
                                    title="Reveal open file"
                                    disabled={!openFilePath}
                                    testId="explorer-reveal-file-btn"
                                >
                                    <circle cx="8" cy="8" r="2.2" /><circle cx="8" cy="8" r="5.5" />
                                </ToolbarButton>
                                <ToolbarButton
                                    onClick={handleCollapseAll}
                                    title="Collapse folders"
                                    disabled={expandedPaths.size === 0}
                                    testId="explorer-collapse-all-btn"
                                >
                                    <rect x="4.5" y="4.5" width="9" height="9" rx="1" /><path d="M2.5 11.5v-8a1 1 0 0 1 1-1h8M7 9h4" />
                                </ToolbarButton>
                            </>
                        )}
                    </div>
                </div>
                {error && (
                    <div
                        className="px-3 py-1 text-xs text-[#d32f2f] border-b border-[#e0e0e0] dark:border-[#3c3c3c]"
                        data-testid="explorer-error"
                    >
                        {error}
                    </div>
                )}
                {deleteFeature.error && <p role="status" className="px-3 py-1 text-xs text-[#d32f2f] dark:text-[#f48771]">{deleteFeature.error}</p>}
                {view === 'search' ? (
                    <ContentSearchPanel
                        workspaceId={workspaceId}
                        routingRef={routingRef}
                        stateKey={ownerKey}
                        focusQueryToken={searchFocusToken}
                        onOpenMatch={handleOpenMatch}
                        // "Open in Editor" parks a result set in an editor this
                        // mount does not have; the action hides in navigator mode.
                        onOpenInEditor={navigatorMode ? undefined : handleOpenSearchInEditor}
                        narrow={narrowSidebar}
                        toolbarSlot={searchToolbarSlot}
                    />
                ) : (
                    <>
                        {/* Sidebar mode: the host renders one breadcrumb row
                            above the whole panel, so a second one inside the
                            tree column would say the same thing twice. */}
                        {!sidebarMode && (
                            <Breadcrumbs
                                segments={breadcrumbSegments}
                                onNavigate={handleBreadcrumbNavigate}
                            />
                        )}
                        <SearchBar
                            value={searchInput}
                            onChange={onSearchChange}
                            onClear={onSearchClear}
                            inputRef={searchInputRef}
                            placeholder="Filter files…"
                        />
                        {serverSearchLoading && (
                            <div className="px-3 py-0.5 text-xs text-[#848484]" data-testid="explorer-server-search-loading">
                                Searching…
                            </div>
                        )}
                        <FileTree
                            workspaceId={workspaceId}
                            routingRef={routingRef}
                            entries={rootEntries}
                            selectedPath={selectedPath}
                            expandedPaths={expandedPaths}
                            childrenMap={childrenMap}
                            onSelect={handleSelect}
                            onToggle={handleToggle}
                            onFileOpen={handleFileOpen}
                            // Pinning needs somewhere for a permanent tab to
                            // live: this panel's own strip, or a host that
                            // takes the opens (navigator/sidebar mode).
                            onFilePin={tabsEnabled || onOpenFile ? handleFilePin : undefined}
                            onChildrenLoaded={handleChildrenLoaded}
                            onContextMenu={handleTreeContextMenu}
                            filterQuery={searchQuery}
                            hideUnfetchedDirs={hideUnfetchedDirs}
                            scrollRef={treeScrollRef}
                            gitDecorations={gitDecorations}
                            revealPath={revealTarget}
                        />
                    </>
                )}
            </aside>

            {/* The resize handle and the editor area belong to the editor:
                in navigator mode the host renders the file, so neither is
                mounted here (no second tab strip, no duplicate buffer). */}
            {!navigatorMode && (<>
            {/* Resize handle — desktop only */}
            <div
                className="hidden lg:flex items-center justify-center w-1 cursor-col-resize hover:bg-[#007acc]/30 active:bg-[#007acc]/50 transition-colors flex-shrink-0"
                onMouseDown={handleMouseDown}
                onTouchStart={handleTouchStart}
                data-testid="explorer-resize-handle"
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize sidebar"
                tabIndex={0}
            />

            {/* Right main — preview pane (full-screen on mobile when file is open) */}
            <main
                className={`flex-1 min-h-0 min-w-0 bg-white dark:bg-[#1e1e1e] overflow-hidden${editorHasContent ? '' : ' flex items-center justify-center'}`}
                style={isMobile && !showMobilePreview ? { display: 'none' } : undefined}
                data-testid="explorer-preview-pane"
            >
                {tabsEnabled ? (
                    <div className="flex flex-col w-full h-full" data-testid="explorer-tabbed-editor">
                        {/* Mobile back bar — leaves every tab open (AC-06). */}
                        {isMobile && (
                            <div
                                className="flex items-center gap-2 h-10 px-3 border-b border-[#e0e0e0] dark:border-[#3c3c3c] bg-[#f3f3f3] dark:bg-[#252526] flex-shrink-0"
                                data-testid="explorer-mobile-back-bar"
                            >
                                <button
                                    className="text-xs text-[#0078d4] dark:text-[#3794ff] hover:underline flex items-center gap-1"
                                    onClick={() => setMobileTreeVisible(true)}
                                    data-testid="explorer-mobile-back-btn"
                                >
                                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                                        <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 19.5 8.25 12l7.5-7.5" />
                                    </svg>
                                    Files
                                </button>
                                <span className="text-xs text-[#848484] truncate flex-1 text-right">{tabs.active?.name ?? ''}</span>
                            </div>
                        )}
                        <ExplorerTabStrip
                            tabs={tabsState.tabs}
                            activeId={tabsState.activeId}
                            labels={tabs.labels}
                            dirtyIds={dirtyTabIds}
                            loadingIds={loadingTabIds}
                            errorIds={errorTabIds}
                            onActivate={tabs.activate}
                            onPin={tabs.pin}
                            onClose={handleCloseTab}
                            onCloseOthers={handleCloseOtherTabs}
                            onCloseToRight={handleCloseTabsToRight}
                            onCloseAll={handleCloseAllTabs}
                            onMove={tabs.move}
                        />
                        <div className="flex-1 min-h-0">
                            {tabsState.tabs.length === 0 ? (
                                <div className="flex items-center justify-center w-full h-full">
                                    <p className="text-[#848484] text-sm">Click a file to preview</p>
                                </div>
                            ) : tabsState.tabs.map(tab => {
                                // Every tab stays mounted: its buffer owns its own
                                // loading, error, content, dirty and editor state, so
                                // switching tabs cannot reset another one (AC-05).
                                const isActive = tab.id === tabsState.activeId;
                                const searchText = tab.kind === 'search' ? searchBuffers.get(tab.id) : undefined;
                                return (
                                    <div
                                        key={tab.id}
                                        role="tabpanel"
                                        aria-labelledby={`explorer-tab-${tab.id}`}
                                        className="w-full h-full"
                                        style={isActive ? undefined : { display: 'none' }}
                                        data-testid={`explorer-tab-panel-${tab.id}`}
                                        data-active={isActive || undefined}
                                    >
                                        {tab.kind === 'external' ? (
                                            <ExternalSourcePane
                                                resourceId={tab.resourceId ?? ''}
                                                name={tab.name}
                                                revealLine={tab.line}
                                                revealColumn={tab.column}
                                                onClose={isMobile ? undefined : () => handleCloseTab(tab.id)}
                                            />
                                        ) : tab.kind === 'search'
                                            ? (searchText === undefined ? null : (
                                                <SearchEditorPane
                                                    query={tab.query ?? ''}
                                                    text={searchText}
                                                    onClose={() => handleCloseTab(tab.id)}
                                                />
                                            ))
                                            : (
                                                <PreviewPane
                                                    repoId={workspaceId}
                                                    routingRef={routingRef}
                                                    filePath={tab.path}
                                                    fileName={tab.name}
                                                    revealLine={tab.line}
                                                    revealColumn={tab.column}
                                                    symbolCandidate={tab.symbolCandidate}
                                                    onNavigate={navigateToFile}
                                                    onNavigateExternal={navigateToExternal}
                                                    onClose={isMobile ? undefined : () => handleCloseTab(tab.id)}
                                                    onDirtyChange={dirtyHandlerFor(tab.id)}
                                                    onRegisterSave={saveRegistrarFor(tab.id)}
                                                    onStatusChange={statusHandlerFor(tab.id)}
                                                />
                                            )}
                                    </div>
                                );
                            })}
                        </div>
                        <ExplorerCloseTabsDialog
                            open={!!pendingClose}
                            paths={pendingClosePaths}
                            saving={closeSaving}
                            error={closeError}
                            onSave={handleSaveAndClose}
                            onDontSave={handleDiscardAndClose}
                            onCancel={handleCancelClose}
                        />
                    </div>
                ) : (<>
                {externalPreview
                    ? (
                        <ExternalSourcePane
                            resourceId={externalPreview.resourceId}
                            name={externalPreview.name}
                            revealLine={externalPreview.line}
                            revealColumn={externalPreview.column}
                            onClose={() => setExternalPreview(null)}
                        />
                    )
                    : searchEditor
                    ? (
                        <SearchEditorPane
                            query={searchEditor.query}
                            text={searchEditor.text}
                            onClose={() => setSearchEditor(null)}
                        />
                    )
                    : previewFile
                    ? (
                        <div className="flex flex-col w-full h-full">
                            {/* Mobile back bar */}
                            {isMobile && (
                                <div
                                    className="flex items-center gap-2 h-10 px-3 border-b border-[#e0e0e0] dark:border-[#3c3c3c] bg-[#f3f3f3] dark:bg-[#252526] flex-shrink-0"
                                    data-testid="explorer-mobile-back-bar"
                                >
                                    <button
                                        className="text-xs text-[#0078d4] dark:text-[#3794ff] hover:underline flex items-center gap-1"
                                        onClick={() => setPreviewFile(null)}
                                        data-testid="explorer-mobile-back-btn"
                                    >
                                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                                            <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 19.5 8.25 12l7.5-7.5" />
                                        </svg>
                                        Files
                                    </button>
                                    <span className="text-xs text-[#848484] truncate flex-1 text-right">{previewFile.name}</span>
                                </div>
                            )}
                            <div className="flex-1 min-h-0">
                                <PreviewPane
                                    repoId={workspaceId}
                                    routingRef={routingRef}
                                    filePath={previewFile.path}
                                    fileName={previewFile.name}
                                    revealLine={previewFile.line}
                                    revealColumn={previewFile.column}
                                    symbolCandidate={previewFile.symbolCandidate}
                                    onClose={isMobile ? undefined : () => setPreviewFile(null)}
                                    onDirtyChange={reportPreviewDirty}
                                    onNavigate={navigateToFile}
                                    onNavigateExternal={navigateToExternal}
                                />
                            </div>
                        </div>
                    )
                    : <p className="text-[#848484] text-sm">Click a file to preview</p>}
                </>)}
            </main>
            </>)}

            {/* Explorer context menu */}
            {deleteRequest && (
                <ExplorerDeleteDialog
                    entry={deleteRequest.entry}
                    workspaceId={deleteRequest.owner}
                    pending={deleting}
                    blockedPaths={deleteRequest.blockedPaths}
                    error={deleteRequest.error}
                    onConfirm={() => { void confirmDelete(); }}
                    onCancel={() => { if (!deletionBusyRef.current) setDeleteRequest(null); }}
                />
            )}
            {contextMenu && (
                <ContextMenu
                    position={contextMenu.position}
                    items={buildContextMenuItems(contextMenu.entry)}
                    onClose={() => setContextMenu(null)}
                />
            )}

            {/* Quick Open (Ctrl+P) and Go To All (Ctrl+,) — one dialog */}
            <QuickOpen
                scope={{ kind: 'repo', workspaceId, routingRef }}
                open={quickOpenVisible}
                mode={paletteMode}
                onClose={() => setQuickOpenVisible(false)}
                onFileSelect={(result, position) => position
                    ? navigateToFile({ path: result.path, name: exactFileName(result.path), ...position })
                    : handleQuickOpenSelect(result.path)}
                onSymbolSelect={handleSymbolSelect}
                onLineSelect={openFilePath ? line => navigateToFile({
                    path: openFilePath,
                    name: openFilePath.slice(openFilePath.lastIndexOf('/') + 1),
                    line,
                    column: 1,
                }) : undefined}
            />

            {/* Exact Open (Ctrl+O) */}
            <ExactOpen
                workspaceId={workspaceId}
                routingRef={routingRef}
                open={exactOpenVisible}
                onClose={() => setExactOpenVisible(false)}
                onFileSelect={handleQuickOpenSelect}
            />
        </div>
    );
}
