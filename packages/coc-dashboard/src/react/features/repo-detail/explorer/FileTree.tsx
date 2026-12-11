/**
 * FileTree — the File Explorer's tree, laid out like VS Code's Explorer.
 *
 * The visible tree is flattened into rows ({@link flattenTreeRows}) and drawn
 * flat; past {@link TREE_VIRTUALIZE_THRESHOLD} rows only the rows on screen are
 * mounted, so huge folders stay fast. Chains of single-child folders collapse
 * into one compact row (`src / react / features`), as VS Code does.
 *
 * Keyboard: ↑/↓ move, Home/End jump, → expands or steps into a folder, ← collapses
 * or steps out to the parent, Enter/Space preview, Ctrl/Cmd+Enter pin, and typing
 * letters jumps to the next row whose name starts with them.
 */

import { useState, useCallback, useEffect, useMemo, useRef, type Ref } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { TreeNode } from './TreeNode';
import type { TreeEntry } from './types';
import { EMPTY_GIT_DECORATIONS, type GitDecorations } from './explorerGitDecorations';

export interface FileTreeProps {
    workspaceId: string;
    routingRef?: string | null;
    entries: TreeEntry[];
    selectedPath: string | null;
    expandedPaths: Set<string>;
    childrenMap: Map<string, TreeEntry[]>;
    onSelect: (path: string, isDirectory: boolean) => void;
    onToggle: (path: string) => void;
    onFileOpen?: (entry: TreeEntry) => void;
    /** Double click or Ctrl/Cmd+Enter on a file row; see TreeNodeProps.onFilePin. */
    onFilePin?: (entry: TreeEntry) => void;
    onChildrenLoaded: (parentPath: string, children: TreeEntry[]) => void;
    onContextMenu?: (e: React.MouseEvent, entry: TreeEntry) => void;
    filterQuery?: string;
    hideUnfetchedDirs?: boolean;
    /**
     * Handed down so the panel can drive the tree's own scroll position — the
     * Reveal Open File button centres a row inside this container. The tree
     * never scrolls itself through it.
     */
    scrollRef?: Ref<HTMLDivElement>;
    /** Git status colours and letters. */
    gitDecorations?: GitDecorations;
    /** A path the panel wants on screen (reveal); scrolled to when virtualized. */
    revealPath?: string | null;
}

/** One visible row of the tree. */
export interface TreeRow {
    /** The entry the row acts on: the last folder of a compact chain. */
    entry: TreeEntry;
    /** Compact-folder chain, outermost first; `[entry]` for an ordinary row. */
    chain: TreeEntry[];
    depth: number;
    /** Path of the row's parent row, or null at the root. */
    parentPath: string | null;
}

/** Rows beyond which the tree renders only what is on screen. */
export const TREE_VIRTUALIZE_THRESHOLD = 300;
const ROW_HEIGHT_PX = 22;
const TYPE_AHEAD_RESET_MS = 700;

/** Flatten the visible tree into an ordered list (kept for callers that need entries only). */
export function flattenVisibleNodes(
    entries: TreeEntry[],
    expandedPaths: Set<string>,
    childrenMap: Map<string, TreeEntry[]>,
): TreeEntry[] {
    const result: TreeEntry[] = [];
    function walk(items: TreeEntry[]) {
        for (const item of items) {
            result.push(item);
            if (item.type === 'dir' && expandedPaths.has(item.path)) {
                const children = childrenMap.get(item.path);
                if (children) walk(children);
            }
        }
    }
    walk(entries);
    return result;
}

/**
 * The visible rows, in order. A folder whose only (loaded) child is a folder
 * absorbs it into a compact row, unless a filter is active — matches are
 * easier to read one folder per row. A compact row is expanded when its first
 * folder is, and lists its last folder's children.
 */
export function flattenTreeRows(
    entries: TreeEntry[],
    expandedPaths: Set<string>,
    childrenMap: Map<string, TreeEntry[]>,
    filterQuery = '',
    hideUnfetchedDirs = false,
    compactFolders = true,
): TreeRow[] {
    const rows: TreeRow[] = [];
    const compact = compactFolders && !filterQuery;
    function walk(items: TreeEntry[], depth: number, parentPath: string | null) {
        for (const item of filterEntries(items, filterQuery, childrenMap, hideUnfetchedDirs)) {
            if (item.type !== 'dir') {
                rows.push({ entry: item, chain: [item], depth, parentPath });
                continue;
            }
            const chain = [item];
            let last = item;
            while (compact) {
                const kids = childrenMap.get(last.path);
                if (!kids || kids.length !== 1 || kids[0].type !== 'dir') break;
                last = kids[0];
                chain.push(last);
            }
            rows.push({ entry: last, chain, depth, parentPath });
            if (expandedPaths.has(item.path)) {
                const children = childrenMap.get(last.path);
                if (children) walk(children, depth + 1, last.path);
            }
        }
    }
    walk(entries, 0, null);
    return rows;
}

/** Check whether any cached descendant of a directory matches the query. */
export function hasMatchingDescendant(
    entry: TreeEntry,
    query: string,
    childrenMap: Map<string, TreeEntry[]>,
): boolean {
    const children = childrenMap.get(entry.path);
    if (!children) return false;
    for (const child of children) {
        if (child.name.toLowerCase().includes(query)) return true;
        if (child.type === 'dir' && hasMatchingDescendant(child, query, childrenMap)) return true;
    }
    return false;
}

/** Filter entries by query, keeping directories that have matching descendants. */
export function filterEntries(
    entries: TreeEntry[],
    query: string,
    childrenMap: Map<string, TreeEntry[]>,
    hideUnfetchedDirs = false,
): TreeEntry[] {
    if (!query) return entries;
    const q = query.toLowerCase();
    return entries.filter(entry => {
        if (entry.type === 'dir') {
            return entry.name.toLowerCase().includes(q)
                || hasMatchingDescendant(entry, q, childrenMap)
                || (!hideUnfetchedDirs && !childrenMap.has(entry.path));
        }
        return entry.name.toLowerCase().includes(q);
    });
}

/** Display name of a row, as typed-ahead against: compact rows read `a/b/c`. */
function rowName(row: TreeRow): string {
    return row.chain.map(segment => segment.name).join('/').toLowerCase();
}

/**
 * Index of the next row (after `from`, wrapping) whose name starts with
 * `prefix`; a prefix of one repeated letter cycles through rows with that
 * letter, as in VS Code. -1 when nothing matches.
 */
export function findTypeAheadMatch(rows: TreeRow[], from: number, prefix: string): number {
    if (!prefix || rows.length === 0) return -1;
    const needle = prefix.toLowerCase();
    const repeated = needle.length > 1 && [...needle].every(ch => ch === needle[0]);
    const target = repeated ? needle[0] : needle;
    // A growing prefix may still match the current row; a fresh letter moves on.
    const start = needle.length > 1 && !repeated ? Math.max(from, 0) : from + 1;
    for (let i = 0; i < rows.length; i++) {
        const index = (start + i + rows.length) % rows.length;
        if (rowName(rows[index]).startsWith(target)) return index;
    }
    return -1;
}

export function FileTree({
    workspaceId, routingRef, entries, selectedPath, expandedPaths, childrenMap,
    onSelect, onToggle, onFileOpen, onFilePin, onChildrenLoaded, onContextMenu, filterQuery, hideUnfetchedDirs, scrollRef,
    gitDecorations = EMPTY_GIT_DECORATIONS, revealPath,
}: FileTreeProps) {
    const [focusedIndex, setFocusedIndex] = useState(-1);
    const scrollElementRef = useRef<HTMLDivElement | null>(null);
    const typeAhead = useRef<{ text: string; at: number }>({ text: '', at: 0 });

    const rows = useMemo(
        () => flattenTreeRows(entries, expandedPaths, childrenMap, filterQuery || '', hideUnfetchedDirs),
        [entries, expandedPaths, childrenMap, filterQuery, hideUnfetchedDirs],
    );

    // The guide of the folder that holds the selection is drawn solid (VS Code's
    // active indent guide). It sits at that folder's depth.
    const activeGuide = useMemo(() => {
        if (!selectedPath) return null;
        const row = rows.find(r => r.entry.path === selectedPath);
        if (!row) return null;
        const owner = row.entry.type === 'dir' && expandedPaths.has(row.chain[0].path) ? row.entry.path : row.parentPath;
        if (owner === null) return null;
        const ownerRow = rows.find(r => r.entry.path === owner);
        return ownerRow ? { path: owner, level: ownerRow.depth } : null;
    }, [rows, selectedPath, expandedPaths]);

    const virtualized = rows.length > TREE_VIRTUALIZE_THRESHOLD;
    const virtualizer = useVirtualizer({
        count: virtualized ? rows.length : 0,
        getScrollElement: () => scrollElementRef.current,
        estimateSize: () => ROW_HEIGHT_PX,
        overscan: 20,
    });

    const setScrollElement = useCallback((node: HTMLDivElement | null) => {
        scrollElementRef.current = node;
        if (typeof scrollRef === 'function') scrollRef(node);
        else if (scrollRef) (scrollRef as React.MutableRefObject<HTMLDivElement | null>).current = node;
    }, [scrollRef]);

    useEffect(() => {
        if (virtualized && focusedIndex >= 0 && focusedIndex < rows.length) virtualizer.scrollToIndex(focusedIndex, { align: 'auto' });
    }, [virtualized, focusedIndex, rows.length, virtualizer]);

    useEffect(() => {
        if (!virtualized || !revealPath) return;
        const index = rows.findIndex(r => r.entry.path === revealPath);
        if (index >= 0) virtualizer.scrollToIndex(index, { align: 'center' });
    }, [virtualized, revealPath, rows, virtualizer]);

    const moveFocus = useCallback((index: number) => {
        if (rows.length === 0) return;
        setFocusedIndex(Math.max(0, Math.min(index, rows.length - 1)));
    }, [rows.length]);

    const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
        const row = rows[focusedIndex];
        const expanded = row ? expandedPaths.has(row.chain[0].path) : false;
        switch (e.key) {
            case 'ArrowDown':
                e.preventDefault();
                moveFocus(focusedIndex + 1);
                return;
            case 'ArrowUp':
                e.preventDefault();
                moveFocus(focusedIndex < 0 ? 0 : focusedIndex - 1);
                return;
            case 'Home':
                e.preventDefault();
                moveFocus(0);
                return;
            case 'End':
                e.preventDefault();
                moveFocus(rows.length - 1);
                return;
            case 'ArrowRight':
                e.preventDefault();
                if (row?.entry.type === 'dir') {
                    if (!expanded) onToggle(row.chain[0].path);
                    else if (rows[focusedIndex + 1]?.depth > row.depth) moveFocus(focusedIndex + 1);
                } else if (row?.entry.type === 'file') {
                    onFileOpen?.(row.entry);
                }
                return;
            case 'ArrowLeft': {
                e.preventDefault();
                if (!row) return;
                if (row.entry.type === 'dir' && expanded) {
                    onToggle(row.chain[0].path);
                } else if (row.parentPath !== null) {
                    const parent = rows.findIndex(r => r.entry.path === row.parentPath);
                    if (parent >= 0) moveFocus(parent);
                }
                return;
            }
            case 'Enter':
            case ' ': {
                if (e.key === ' ' && typeAhead.current.text && Date.now() - typeAhead.current.at < TYPE_AHEAD_RESET_MS) break;
                e.preventDefault();
                if (row) {
                    onSelect(row.entry.path, row.entry.type === 'dir');
                    if (row.entry.type === 'dir') {
                        onToggle(row.chain[0].path);
                    } else if ((e.ctrlKey || e.metaKey) && onFilePin) {
                        // Plain Enter is the keyboard's single click — a preview.
                        // Ctrl/Cmd+Enter is its double click, the permanent open, so
                        // keeping a file never requires a mouse (AC-04).
                        onFilePin(row.entry);
                    } else {
                        onFileOpen?.(row.entry);
                    }
                }
                return;
            }
        }
        // Type-ahead: printable characters jump to the next matching row.
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
            const now = Date.now();
            const text = now - typeAhead.current.at < TYPE_AHEAD_RESET_MS ? typeAhead.current.text + e.key : e.key;
            typeAhead.current = { text, at: now };
            const match = findTypeAheadMatch(rows, focusedIndex, text);
            if (match >= 0) {
                e.preventDefault();
                setFocusedIndex(match);
            }
        }
    }, [rows, focusedIndex, expandedPaths, moveFocus, onToggle, onSelect, onFileOpen, onFilePin]);

    const focusedPath = focusedIndex >= 0 && focusedIndex < rows.length ? rows[focusedIndex].entry.path : null;

    const renderRow = (row: TreeRow, index: number) => {
        const guideLevel = activeGuide && row.depth > activeGuide.level && isUnder(row, activeGuide.path)
            ? activeGuide.level : undefined;
        return (
            <TreeNode
                key={row.entry.path}
                entry={row.entry}
                chain={row.chain}
                depth={row.depth}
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
                isFocused={row.entry.path === focusedPath}
                treeIndex={index}
                onRowFocus={setFocusedIndex}
                filterQuery={filterQuery}
                hideUnfetchedDirs={hideUnfetchedDirs}
                renderChildren={false}
                activeGuideLevel={guideLevel}
                gitDecoration={row.entry.type === 'file' ? gitDecorations.files.get(row.entry.path) : undefined}
                gitFolderTone={row.entry.type === 'dir' ? gitDecorations.folders.get(row.entry.path) : undefined}
            />
        );
    };

    return (
        <div className="flex flex-col h-full min-h-0 text-sm" data-testid="file-tree">
            <div
                ref={setScrollElement}
                role="tree"
                aria-label="Files"
                className="group/tree flex-1 min-h-0 overflow-y-auto overflow-x-hidden pb-2 focus:outline-none"
                tabIndex={0}
                onKeyDown={handleKeyDown}
                onFocus={() => { if (focusedIndex < 0 && rows.length > 0) setFocusedIndex(Math.max(0, rows.findIndex(r => r.entry.path === selectedPath))); }}
                data-testid="file-tree-scroll"
                data-virtualized={virtualized ? 'true' : undefined}
            >
                {virtualized ? (
                    <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
                        {virtualizer.getVirtualItems().map(item => (
                            <div
                                key={rows[item.index].entry.path}
                                data-index={item.index}
                                ref={virtualizer.measureElement}
                                style={{ position: 'absolute', top: 0, left: 0, right: 0, transform: `translateY(${item.start}px)` }}
                            >
                                {renderRow(rows[item.index], item.index)}
                            </div>
                        ))}
                    </div>
                ) : rows.map(renderRow)}
                {filterQuery && hideUnfetchedDirs && rows.length === 0 && (
                    <div className="px-3 py-2 text-xs text-[#848484]" data-testid="file-tree-no-matches">
                        No matching files
                    </div>
                )}
            </div>
        </div>
    );
}

/** True when the row sits below `folder` (by path). */
function isUnder(row: TreeRow, folder: string): boolean {
    return row.entry.path.startsWith(`${folder}/`);
}
