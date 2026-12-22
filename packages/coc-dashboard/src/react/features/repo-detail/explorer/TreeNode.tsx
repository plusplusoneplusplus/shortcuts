/**
 * TreeNode — one row of the File Explorer tree, drawn the way VS Code's
 * Explorer draws it: fixed-height row, twistie chevron, indent guides, file
 * names aligned with folder names, and Git decoration colours.
 *
 * FileTree renders rows flat (`renderChildren={false}`) from its own
 * flattened, optionally virtualized row model. Rendered on its own, a node
 * still recurses into its expanded children, so it remains usable by itself.
 *
 * A compact-folder row (`chain` of two or more single-child folders, shown as
 * `src / react / features`) stands for its last folder: it loads and lists that
 * folder's children, while its expansion follows the first folder's.
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { cn } from '../../../ui/cn';
import { Spinner } from '../../../ui';
import { filterEntries } from './FileTree';
import { FileTypeIcon } from './FileTypeIcon';
import type { TreeEntry } from './types';
import { explorerApi } from './explorerApi';
import { getExplorerTreeGeneration } from './explorerTreeCache';
import { getTreeGuideLeft, getTreeNodePaddingLeft } from './treeIndent';
import { GIT_TONE_CLASSES, type GitDecorationTone, type GitFileDecoration } from './explorerGitDecorations';
import { createFilePathDragPayload, writeFilePathDragData } from '../../chat/sessionContextDrag';

function highlightMatch(text: string, query: string): ReactNode {
    const idx = text.toLowerCase().indexOf(query.toLowerCase());
    if (idx === -1) {return text;}
    return (
        <>
            {text.slice(0, idx)}
            <strong className="text-[#5b4bdb] dark:text-[#8577f5]">
                {text.slice(idx, idx + query.length)}
            </strong>
            {text.slice(idx + query.length)}
        </>
    );
}

export interface TreeNodeProps {
    entry: TreeEntry;
    depth: number;
    workspaceId: string;
    routingRef?: string | null;
    selectedPath: string | null;
    expandedPaths: Set<string>;
    childrenMap: Map<string, TreeEntry[]>;
    onToggle: (path: string) => void;
    onSelect: (path: string, isDirectory: boolean) => void;
    onFileOpen?: (entry: TreeEntry) => void;
    /**
     * Double click on a file row. With the editor-tab strip on, a double click
     * *pins* the file rather than repeating the single click's preview open, so
     * the panel needs to tell the two gestures apart. Absent, a double click
     * falls back to `onFileOpen` — which is what the single-preview Explorer has
     * always done.
     */
    onFilePin?: (entry: TreeEntry) => void;
    onChildrenLoaded: (parentPath: string, children: TreeEntry[]) => void;
    onContextMenu?: (e: React.MouseEvent, entry: TreeEntry) => void;
    isFocused?: boolean;
    treeIndex?: number;
    filterQuery?: string;
    hideUnfetchedDirs?: boolean;
    /**
     * Compact-folder chain ending at `entry`, outermost first. Expansion and
     * toggling follow `chain[0]`; loading and children follow `entry`.
     */
    chain?: TreeEntry[];
    /** False when the caller renders the children itself (FileTree's flat rows). */
    renderChildren?: boolean;
    /** Indent-guide levels to highlight: the guides of the folder holding the selection. */
    activeGuideLevel?: number;
    /** Git decoration for a file row. */
    gitDecoration?: GitFileDecoration;
    /** Strongest Git change below a folder row. */
    gitFolderTone?: GitDecorationTone;
    /** Clicked rows move the keyboard focus here. */
    onRowFocus?: (index: number) => void;
}

function Chevron({ expanded }: { expanded: boolean }) {
    return (
        <svg aria-hidden="true" viewBox="0 0 16 16" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
            {expanded ? <path d="M4.5 6l3.5 3.5L11.5 6" /> : <path d="M6 4.5l3.5 3.5L6 11.5" />}
        </svg>
    );
}

export function TreeNode({
    entry, depth, workspaceId, routingRef, selectedPath, expandedPaths, childrenMap,
    onToggle, onSelect, onFileOpen, onFilePin, onChildrenLoaded, onContextMenu, isFocused, treeIndex, filterQuery, hideUnfetchedDirs,
    chain, renderChildren = true, activeGuideLevel, gitDecoration, gitFolderTone, onRowFocus,
}: TreeNodeProps) {
    const isDir = entry.type === 'dir';
    const head = chain?.[0] ?? entry;
    const isExpanded = expandedPaths.has(head.path);
    const children = childrenMap.get(entry.path);
    const [loadError, setLoadError] = useState<string | null>(null);
    const rowRef = useRef<HTMLDivElement>(null);

    // "Loading" is exactly "expanded, and children not yet known" — derive it from
    // the shared cache rather than tracking a separate flag. A tracked flag has to
    // be cleared by the same effect whose success invalidates it, which loses a race
    // against React's sync lane (`childrenMap` lives in `useSyncExternalStore`, so
    // the cleanup runs before `.finally` and the spinner never clears). Deriving it
    // also keeps two mounted Explorer panels in agreement.
    const loading = isDir && isExpanded && children === undefined && !loadError;

    // Scroll focused node into view
    useEffect(() => {
        if (isFocused && rowRef.current) {
            rowRef.current.scrollIntoView?.({ block: 'nearest' });
        }
    }, [isFocused]);

    // Drop a stale failure when the node is collapsed, so re-expanding retries.
    useEffect(() => {
        if (!isExpanded) setLoadError(null);
    }, [isExpanded]);

    // Lazy-load children when expanded and not yet cached. `cancelled` guards stale
    // writes only. While a request is in flight none of the deps change
    // (`onChildrenLoaded` is a stable `useCallback`), so the effect does not re-fire
    // and needs no in-flight guard. A failure leaves `children` undefined and sets
    // `loadError`, which the guard below honours until it is cleared by a retry.
    useEffect(() => {
        if (!isDir || !isExpanded || children !== undefined || loadError) return;
        let cancelled = false;
        const owner = routingRef ?? workspaceId;
        const generation = getExplorerTreeGeneration(owner);
        explorerApi.tree(workspaceId, { path: entry.path }, routingRef)
            .then((data: { entries: TreeEntry[] }) => {
                if (!cancelled && generation === getExplorerTreeGeneration(owner)) onChildrenLoaded(entry.path, data.entries);
            })
            .catch((err: unknown) => {
                if (!cancelled) setLoadError(err instanceof Error ? err.message : String(err));
            });
        return () => { cancelled = true; };
    }, [isDir, isExpanded, children, loadError, workspaceId, routingRef, entry.path, onChildrenLoaded]);

    const handleClick = () => {
        if (treeIndex !== undefined) onRowFocus?.(treeIndex);
        if (isDir) {
            onToggle(head.path);
        } else {
            onFileOpen?.(entry);
        }
        onSelect(entry.path, isDir);
    };

    // Rows are drag sources for the chat composers: dragging one out writes the
    // repo-relative path (files and directories alike) as a copy-only payload.
    // The tree itself gains no drop target, so nothing here can move or reorder.
    const handleDragStart = (e: React.DragEvent<HTMLDivElement>) => {
        const payload = createFilePathDragPayload(workspaceId, [entry.path]);
        if (!payload) {
            e.preventDefault();
            return;
        }
        writeFilePathDragData(e.dataTransfer, payload);
    };

    const handleContextMenu = (e: React.MouseEvent) => {
        if (e.shiftKey) return;
        e.preventDefault();
        e.stopPropagation();
        onSelect(entry.path, isDir);
        onContextMenu?.(e, entry);
    };

    const selected = selectedPath === entry.path;
    const tone = isDir ? gitFolderTone : gitDecoration?.tone;
    const toneClass = tone ? GIT_TONE_CLASSES[tone] : undefined;
    const label = (name: string) => (filterQuery ? highlightMatch(name, filterQuery) : name);
    const segments = chain && chain.length > 1 ? chain : null;

    return (
        <>
            <div
                ref={rowRef}
                role="treeitem"
                aria-level={depth + 1}
                aria-expanded={isDir ? isExpanded : undefined}
                aria-selected={selected}
                className={cn(
                    'relative flex items-center h-8 lg:h-[22px] pr-2 cursor-pointer select-none text-[13px] leading-[22px] whitespace-nowrap',
                    selected
                        ? 'bg-[#e4e6f1] dark:bg-[#37373d]'
                        : 'hover:bg-[#f0f0f0] dark:hover:bg-[#2a2d2e]',
                    // Keyboard focus is VS Code's inset outline; with a selection
                    // under it the row also takes the focused-selection colour.
                    isFocused && 'outline outline-1 -outline-offset-1 outline-[#0090f1] dark:outline-[#5b4bdb]',
                    isFocused && selected && 'bg-[#cce3fd] dark:bg-[#2b2752]',
                    toneClass ?? 'text-[#1e1e1e] dark:text-[#cccccc]',
                )}
                style={{ paddingLeft: getTreeNodePaddingLeft(depth) }}
                data-testid={`tree-node-${entry.path}`}
                data-tree-index={treeIndex}
                data-git-status={gitDecoration?.letter}
                draggable
                onDragStart={handleDragStart}
                onClick={handleClick}
                onContextMenu={handleContextMenu}
                onDoubleClick={() => { if (!isDir) (onFilePin ?? onFileOpen)?.(entry); }} /* pins the tab; kept for accessibility */
            >
                {Array.from({ length: depth }, (_, level) => (
                    <span
                        key={level}
                        aria-hidden="true"
                        data-testid="tree-indent-guide"
                        className={cn(
                            'absolute top-0 bottom-0 w-px',
                            level === activeGuideLevel
                                ? 'bg-[#a9a9a9] dark:bg-[#707070]'
                                : 'bg-[#d4d4d4] dark:bg-[#404040] opacity-0 group-hover/tree:opacity-100',
                        )}
                        style={{ left: getTreeGuideLeft(level) }}
                    />
                ))}
                <span className="flex h-4 w-4 flex-shrink-0 items-center justify-center text-[#424242] dark:text-[#c5c5c5]">
                    {isDir && <Chevron expanded={isExpanded} />}
                </span>
                <span className="ml-0.5 flex-shrink-0"><FileTypeIcon entry={entry} expanded={isExpanded} /></span>
                <span className="ml-1 min-w-0 flex-1 truncate" title={entry.path}>
                    {segments
                        ? segments.map((segment, i) => (
                            <span key={segment.path}>
                                {i > 0 && <span className="opacity-60"> / </span>}
                                {label(segment.name)}
                            </span>
                        ))
                        : label(entry.name)}
                </span>
                {loading && <Spinner size="sm" className="ml-1 flex-shrink-0" />}
                {loadError && (
                    <span
                        role="button"
                        tabIndex={0}
                        title={`${loadError} — click to retry`}
                        aria-label={`Failed to load ${entry.name} — click to retry`}
                        data-testid={`tree-node-error-${entry.path}`}
                        className="ml-1 flex-shrink-0 text-[11px] text-red-600 dark:text-red-400"
                        onClick={e => { e.stopPropagation(); setLoadError(null); }}
                    >
                        ⚠
                    </span>
                )}
                {!loading && !loadError && gitDecoration && (
                    <span
                        className="ml-2 w-3 flex-shrink-0 text-center text-[11px] font-semibold"
                        title={gitDecoration.label}
                        data-testid={`tree-node-git-${entry.path}`}
                    >
                        {gitDecoration.letter}
                    </span>
                )}
                {!loading && !loadError && isDir && gitFolderTone && (
                    <span aria-hidden="true" className="ml-2 h-1.5 w-1.5 flex-shrink-0 rounded-full bg-current opacity-80" data-testid={`tree-node-git-dot-${entry.path}`} />
                )}
            </div>
            {renderChildren && isDir && isExpanded && children && filterEntries(children, filterQuery || '', childrenMap, hideUnfetchedDirs).map(child => (
                <TreeNode
                    key={child.path}
                    entry={child}
                    depth={depth + 1}
                    workspaceId={workspaceId}
                    routingRef={routingRef}
                    selectedPath={selectedPath}
                    expandedPaths={expandedPaths}
                    childrenMap={childrenMap}
                    onToggle={onToggle}
                    onSelect={onSelect}
                    onFileOpen={onFileOpen}
                    onFilePin={onFilePin}
                    onChildrenLoaded={onChildrenLoaded}
                    onContextMenu={onContextMenu}
                    filterQuery={filterQuery}
                    hideUnfetchedDirs={hideUnfetchedDirs}
                />
            ))}
        </>
    );
}
