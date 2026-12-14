/**
 * PopOutFilePanel — resizable left sidebar for the pop-out git review windows.
 *
 * Shows a flat or tree view of changed files with status badges,
 * comment counts, reviewed/visited indicators,
 * and a collapse/expand toggle.
 */

import { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { ReviewContentSearchPanel, type ReviewContentSearchPanelProps } from './ReviewContentSearchPanel';
import { useDiffContentSearchEnabled } from '../../../hooks/feature-flags/useDiffContentSearchEnabled';
import { REVIEW_SEARCH_OPEN_EVENT } from './useReviewContentSearchShortcut';
import {
    FileTreeView,
    FlatFileList,
    FilesViewToggle,
    buildFileTree,
    compactFolders,
    type FileChange,
} from './FileTree';
import { useResizablePanel } from '../../../hooks/ui/useResizablePanel';
import { useFilesViewMode } from '../hooks/useFilesViewMode';
export interface PopOutFilePanelProps {
    contentSearch?: Omit<ReviewContentSearchPanelProps, 'inputRef'>;
    identity?: string;
    workspaceId: string;
    onDisplayOrderChange?: (paths: string[]) => void;
    files: FileChange[];
    selectedFilePath: string | null;
    onFileSelect: (filePath: string) => void;
    fileCommentMap?: Map<string, number>;
    /** Reviewed files (explicit "mark reviewed" state). */
    reviewedFiles?: ReadonlySet<string>;
    /** Visited files (opened but not reviewed). */
    visitedFiles?: ReadonlySet<string>;
}

const PANEL_STORAGE_KEY = 'coc.popoutFilePanel.width';
const COLLAPSED_STORAGE_KEY = 'coc.popoutFilePanel.collapsed';

function loadCollapsed(): boolean {
    try {
        return localStorage.getItem(COLLAPSED_STORAGE_KEY) === 'true';
    } catch { return false; }
}

export function PopOutFilePanel({
    contentSearch, identity,
    workspaceId,
    onDisplayOrderChange,
    files,
    selectedFilePath,
    onFileSelect,
    fileCommentMap = new Map(),
    reviewedFiles,
    visitedFiles,
}: PopOutFilePanelProps) {
    const [collapsed, setCollapsed] = useState(loadCollapsed);
    const enabled = useDiffContentSearchEnabled();
    const canSearch = enabled && !!contentSearch;
    const [navigatorMode, setNavigatorMode] = useState<'files' | 'search'>('files');
    const searching = canSearch && navigatorMode === 'search';
    const inputRef = useRef<HTMLInputElement>(null);
    const panelRef = useRef<HTMLDivElement>(null);
    useEffect(() => { if (!canSearch) setNavigatorMode('files'); }, [canSearch]);
    useEffect(() => { if (searching && !collapsed) inputRef.current?.focus(); }, [searching, collapsed]);
    const openSearch = () => { setNavigatorMode('search'); setCollapsed(false); inputRef.current?.focus(); inputRef.current?.select(); };
    useEffect(() => {
        const root = panelRef.current?.closest('[data-review-content-search="true"]');
        if (!root || !canSearch) return;
        root.addEventListener(REVIEW_SEARCH_OPEN_EVENT, openSearch);
        return () => root.removeEventListener(REVIEW_SEARCH_OPEN_EVENT, openSearch);
    }, [canSearch, collapsed, identity]);
    const { mode, setMode } = useFilesViewMode(workspaceId);
    const { width, isDragging, handleMouseDown, handleTouchStart } = useResizablePanel({
        initialWidth: 280,
        minWidth: 160,
        maxWidth: 500,
        storageKey: PANEL_STORAGE_KEY,
    });

    const treeNodes = useMemo(() => buildFileTree(files), [files]);
    const compactedNodes = useMemo(() => compactFolders(treeNodes), [treeNodes]);
    const displayedPaths = useMemo(() => {
        const flatten = (nodes: ReturnType<typeof buildFileTree>): string[] =>
            nodes.flatMap(node => node.type === 'dir' ? flatten(node.children) : [node.path]);
        return mode === 'tree' ? flatten(treeNodes) : files.map(file => file.path);
    }, [files, treeNodes, mode]);
    useEffect(() => { onDisplayOrderChange?.(displayedPaths); }, [onDisplayOrderChange, displayedPaths]);

    const toggleCollapse = useCallback(() => {
        setCollapsed(prev => {
            const next = !prev;
            try { localStorage.setItem(COLLAPSED_STORAGE_KEY, String(next)); } catch { /* ignore */ }
            return next;
        });
    }, []);

    if (collapsed) {
        return (
            <div ref={panelRef} className="flex flex-col items-center py-2 border-r border-[#e0e0e0] dark:border-[#3c3c3c] bg-[#f8f8f8] dark:bg-[#252526]" style={{ width: 36 }} data-testid="popout-file-panel-collapsed">
                <button
                    onClick={toggleCollapse}
                    className="text-xs text-[#616161] dark:text-[#999] hover:bg-black/[0.06] dark:hover:bg-white/[0.08] rounded px-1 py-0.5"
                    title="Show file panel"
                    data-testid="popout-file-panel-expand-btn"
                >
                    ▶
                </button>
                <span className="text-[10px] text-[#848484] mt-1 [writing-mode:vertical-lr]" data-testid="popout-file-panel-file-count-collapsed">{files.length} files</span>
                {canSearch && <button type="button" aria-label="Search review contents" onClick={openSearch}>Search</button>}
            </div>
        );
    }

    return (
        <>
            <div
                ref={panelRef}
                className="flex flex-col flex-shrink-0 border-r border-[#e0e0e0] dark:border-[#3c3c3c] bg-[#f8f8f8] dark:bg-[#252526] overflow-hidden"
                style={{ width }}
                data-testid="popout-file-panel"
            >
                {/* Header */}
                <div className="flex items-center justify-between px-2 py-1.5 border-b border-[#e0e0e0] dark:border-[#3c3c3c]">
                    <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-xs font-semibold text-[#1e1e1e] dark:text-[#ccc]">📁 Files</span>
                        <span className="text-[10px] text-[#848484]" data-testid="popout-file-panel-file-count">({files.length})</span>
                    </div>
                    <div className="flex items-center gap-1">
                        {canSearch && <button type="button" aria-label="Search review contents" aria-pressed={searching} onClick={openSearch}>Search</button>}
                        <FilesViewToggle mode={mode} onChange={setMode} testIdPrefix="popout-files-view-toggle" />
                        <button
                            onClick={toggleCollapse}
                            className="text-xs text-[#616161] dark:text-[#999] hover:bg-black/[0.06] dark:hover:bg-white/[0.08] rounded px-1 py-0.5"
                            title="Hide file panel"
                            data-testid="popout-file-panel-collapse-btn"
                        >
                            ◀
                        </button>
                    </div>
                </div>
                {canSearch && <div className="flex gap-2 px-2 py-1 text-xs" role="group" aria-label="Review navigator">
                    <button type="button" aria-pressed={!searching} onClick={() => setNavigatorMode('files')}>Files</button>
                    <button type="button" aria-pressed={searching} onClick={openSearch}>Search</button>
                </div>}
                {canSearch && <div hidden={!searching} style={{ display: searching ? 'flex' : 'none', flex: 1, minHeight: 0 }}>
                    <ReviewContentSearchPanel key={identity} {...contentSearch!} inputRef={inputRef} />
                </div>}
                <div hidden={searching} style={{ display: searching ? 'none' : 'contents' }}>
                {/* File list */}
                <div className="flex-1 overflow-y-auto px-1 py-1" data-testid="popout-file-panel-list">
                    {mode === 'tree' ? (
                        <FileTreeView
                            nodes={compactedNodes}
                            onFileSelectSimple={onFileSelect}
                            selectedFilePath={selectedFilePath}
                            fileCommentMap={fileCommentMap}
                            commentBadgeTestIdPrefix="popout-file-comment-badge"
                            fileTestIdPrefix="popout-file"
                            reviewedFiles={reviewedFiles}
                            visitedFiles={visitedFiles}
                        />
                    ) : (
                        <FlatFileList
                            files={files}
                            onFileSelect={onFileSelect}
                            selectedFilePath={selectedFilePath}
                            fileCommentMap={fileCommentMap}
                            commentBadgeTestIdPrefix="popout-flat-file-comment-badge"
                            fileTestIdPrefix="popout-flat-file-row"
                            reviewedFiles={reviewedFiles}
                            visitedFiles={visitedFiles}
                        />
                    )}
                </div>
                </div>
            </div>
            {/* Resize handle */}
            <div
                className={`hidden lg:flex items-center justify-center w-1 cursor-col-resize hover:bg-[#007acc]/30 active:bg-[#007acc]/50 shrink-0 ${isDragging ? 'bg-[#007acc]/50' : 'bg-[#e0e0e0] dark:bg-[#3c3c3c]'}`}
                onMouseDown={handleMouseDown}
                onTouchStart={handleTouchStart}
                role="separator"
                aria-label="Resize file panel"
                data-testid="popout-file-panel-resize-handle"
            />
        </>
    );
}
