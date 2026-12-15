/**
 * BranchPickerModal — server-driven branch picker with debounced search and pagination.
 *
 * Opens as a modal overlay. Fetches local branches from GET /workspaces/:id/git/branches
 * using search + pagination. By default it switches branches via
 * GitService.Run branch_switch; callers may provide onSelected to
 * reuse the picker as a branch-selection modal without switching here.
 * Supports keyboard navigation (ArrowUp/Down, Enter, Escape).
 *
 * With `anchorRect` it renders as a dropdown under that rect (no backdrop,
 * last-commit subject per row) instead of a centered modal.
 */

import { useState, useEffect, useRef, useCallback, useId } from 'react';
import type { CocClient } from '../../../api/coc-client';
import { getCocClientForWorkspace } from '../../../repos/cloneRegistry';
import { gitService } from '../gitService';
import { gitApi } from '../../../api/git';

const PAGE_SIZE = 50;
/** Width of the anchored dropdown variant. */
const DROPDOWN_WIDTH = 320;
/** Keeps the anchored dropdown off the viewport edge. */
const VIEWPORT_MARGIN = 8;

export type BranchPickerAnchor = Pick<DOMRect, 'left' | 'bottom'>;

interface GitBranch {
    name: string;
    isCurrent: boolean;
    isRemote: boolean;
    lastCommitSubject?: string;
    lastCommitDate?: string;
}

interface BranchPickerModalProps {
    workspaceId: string;
    /** Explicit owner for callers outside the clone registry. */
    client?: CocClient;
    /** Embed inside an existing popup. */
    inline?: boolean;
    currentBranch: string;
    isOpen: boolean;
    onClose: () => void;
    beforeSwitch?: () => void;
    onSwitched?: (newBranch: string) => void;
    onSelected?: (branchName: string) => void | Promise<void>;
    title?: string;
    busyLabel?: string;
    errorLabel?: string;
    /** Open as a dropdown below this rect instead of a centered modal. */
    anchorRect?: BranchPickerAnchor | null;
}

export function BranchPickerModal({
    workspaceId,
    client,
    inline = false,
    currentBranch,
    isOpen,
    onClose,
    beforeSwitch,
    onSwitched,
    onSelected,
    title,
    busyLabel,
    errorLabel,
    anchorRect,
}: BranchPickerModalProps) {
    const [query, setQuery] = useState('');
    const [branches, setBranches] = useState<GitBranch[]>([]);
    const [offset, setOffset] = useState(0);
    const [hasMore, setHasMore] = useState(false);
    const [isLoading, setIsLoading] = useState(true);
    const [isLoadingMore, setIsLoadingMore] = useState(false);
    const [isSwitching, setIsSwitching] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [focusedIndex, setFocusedIndex] = useState(0);

    const listId = useId();
    const requestGeneration = useRef(0);
    const switchingRef = useRef(false);
    const searchInputRef = useRef<HTMLInputElement>(null);
    const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const listRef = useRef<HTMLUListElement>(null);
    const isSelectionMode = typeof onSelected === 'function';
    const dialogTitle = title ?? (isSelectionMode ? 'Select branch' : 'Switch branch');
    const actionErrorLabel = errorLabel ?? (isSelectionMode ? 'Failed to select branch' : 'Failed to switch branch');
    const actionBusyLabel = busyLabel ?? (isSelectionMode ? 'Applying…' : 'Switching branch…');

    const fetchBranches = useCallback(
        async (search: string, newOffset: number, append = false) => {
            const generation = ++requestGeneration.current;
            if (!append) {
                setBranches([]);
                setHasMore(false);
                setIsLoading(true);
            } else {
                setIsLoadingMore(true);
            }
            setError(null);
            try {
                const data = await gitApi(client ?? getCocClientForWorkspace(workspaceId)).listBranches(workspaceId, {
                    type: 'local',
                    limit: PAGE_SIZE,
                    offset: newOffset,
                    search: search || undefined,
                });
                if (generation !== requestGeneration.current) return;
                const fetched: GitBranch[] = data.local?.branches ?? [];
                const more: boolean = data.local?.hasMore ?? false;
                if (append) {
                    setBranches(prev => [...prev, ...fetched]);
                } else {
                    setBranches(fetched);
                    setFocusedIndex(0);
                }
                setHasMore(more);
                setOffset(newOffset + fetched.length);
            } catch (err: any) {
                if (generation === requestGeneration.current) setError(err.message || 'Failed to load branches');
            } finally {
                if (generation === requestGeneration.current) {
                    setIsLoading(false);
                    setIsLoadingMore(false);
                }
            }
        },
        [workspaceId, client]
    );

    // Reset the owner-scoped view and focus input on open.
    useEffect(() => {
        if (!isOpen) return;
        setQuery('');
        setIsLoading(true);
        setIsSwitching(false);
        setBranches([]);
        setOffset(0);
        setHasMore(false);
        setError(null);
        setFocusedIndex(0);
        const focusTimer = setTimeout(() => searchInputRef.current?.focus(), 50);
        return () => {
            clearTimeout(focusTimer);
            requestGeneration.current++;
        };
    }, [isOpen, fetchBranches]);

    // Debounced search on query change
    useEffect(() => {
        if (!isOpen) return;
        if (debounceRef.current) {
            clearTimeout(debounceRef.current);
        }
        debounceRef.current = setTimeout(() => {
            setOffset(0);
            fetchBranches(query, 0, false);
        }, 300);
        return () => {
            if (debounceRef.current) {
                clearTimeout(debounceRef.current);
            }
        };
    }, [query, isOpen, fetchBranches]);

    const handleLoadMore = useCallback(() => {
        fetchBranches(query, offset, true);
    }, [fetchBranches, query, offset]);

    const handleSwitch = useCallback(
        async (branchName: string) => {
            if (switchingRef.current || isLoading || isLoadingMore) return;
            if (!isSelectionMode && (branchName === currentBranch || branches.find(branch => branch.name === branchName)?.isCurrent)) return;
            switchingRef.current = true;
            const generation = requestGeneration.current;
            setIsSwitching(true);
            setError(null);
            try {
                if (onSelected) {
                    await onSelected(branchName);
                } else {
                    beforeSwitch?.();
                    const result = await gitService(client ?? getCocClientForWorkspace(workspaceId))
                        .run({ repoId: workspaceId, op: { case: 'branchSwitch', value: branchName } });
                    if (!result.success) {
                        throw new Error(result.message || 'Switch failed');
                    }
                    if (generation !== requestGeneration.current) return;
                    onSwitched?.(branchName);
                }
                if (generation === requestGeneration.current) onClose();
            } catch (err: any) {
                if (generation === requestGeneration.current) setError(err.message || actionErrorLabel);
            } finally {
                switchingRef.current = false;
                if (generation === requestGeneration.current) setIsSwitching(false);
            }
        },
        [actionErrorLabel, beforeSwitch, branches, client, currentBranch, isSelectionMode, isLoading, isLoadingMore, onClose, onSelected, onSwitched, workspaceId]
    );

    const handleKeyDown = useCallback(
        (e: React.KeyboardEvent) => {
            if (e.key === 'Escape') {
                e.stopPropagation();
                onClose();
                return;
            }
            if (e.target !== searchInputRef.current) return;
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                setFocusedIndex(i => Math.max(0, Math.min(i + 1, branches.length - 1)));
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setFocusedIndex(i => Math.max(i - 1, 0));
            } else if (e.key === 'Enter') {
                e.preventDefault();
                if (branches[focusedIndex]) {
                    handleSwitch(branches[focusedIndex].name);
                }
            }
        },
        [onClose, branches, focusedIndex, handleSwitch]
    );

    // Scroll focused item into view
    useEffect(() => {
        if (!listRef.current) return;
        const item = listRef.current.children[focusedIndex] as HTMLElement | undefined;
        item?.scrollIntoView({ block: 'nearest' });
    }, [focusedIndex]);

    if (!isOpen) return null;

    const anchored = inline || !!anchorRect;
    const dropdownStyle = anchorRect
        ? {
            top: anchorRect.bottom + 4,
            left: Math.max(VIEWPORT_MARGIN, Math.min(anchorRect.left, window.innerWidth - DROPDOWN_WIDTH - VIEWPORT_MARGIN)),
            width: DROPDOWN_WIDTH,
        }
        : undefined;

    return (
        <div
            className={inline ? 'relative mt-2' : anchored ? 'fixed inset-0 z-[10020]' : 'fixed inset-0 z-[10020] flex items-start justify-center pt-[10vh]'}
            data-testid="branch-picker-overlay"
            data-anchored={anchored ? 'true' : undefined}
            onClick={e => { if (e.target === e.currentTarget) onClose(); }}
        >
            {/* Backdrop (modal only; the dropdown closes on any outside click) */}
            {!anchored && <div className="absolute inset-0 bg-black/40" aria-hidden="true" />}

            {/* Dialog */}
            <div
                className={anchored
                    ? `${inline ? 'relative' : 'absolute'} bg-white dark:bg-[#252526] rounded-md shadow-xl border border-[#d0d0d0] dark:border-[#454545] flex flex-col max-h-[min(60vh,420px)] text-xs`
                    : 'relative z-10 w-full max-w-lg bg-white dark:bg-[#252526] rounded-lg shadow-2xl border border-[#e0e0e0] dark:border-[#3c3c3c] flex flex-col max-h-[70vh]'}
                style={dropdownStyle}
                data-testid="branch-picker-modal"
                role="dialog"
                aria-label={dialogTitle}
                onKeyDown={handleKeyDown}
            >
                {/* Header */}
                <div className={`flex items-center gap-2 border-b border-[#e0e0e0] dark:border-[#3c3c3c] ${anchored ? 'px-2.5 py-1.5' : 'px-4 py-3'}`}>
                    <svg className="w-4 h-4 text-[#616161] dark:text-[#999] flex-shrink-0" viewBox="0 0 16 16" fill="currentColor">
                        <path fillRule="evenodd" d="M11.75 2.5a.75.75 0 100 1.5.75.75 0 000-1.5zm-2.25.75a2.25 2.25 0 113 2.122V6A2.5 2.5 0 0110 8.5H6A1.5 1.5 0 004.5 10v.128a2.251 2.251 0 11-1.5 0V5.372a2.25 2.25 0 111.5 0v1.836A2.993 2.993 0 016 6.5h4a1 1 0 001-1v-.628A2.25 2.25 0 019.5 3.25zM4.25 12a.75.75 0 100 1.5.75.75 0 000-1.5zM3.5 3.25a.75.75 0 111.5 0 .75.75 0 01-1.5 0z" />
                    </svg>
                    <input
                        ref={searchInputRef}
                        type="text"
                        role="combobox"
                        aria-autocomplete="list"
                        aria-expanded="true"
                        aria-controls={listId}
                        aria-activedescendant={!isLoading && branches[focusedIndex] ? `${listId}-${focusedIndex}` : undefined}
                        className={`flex-1 bg-transparent text-[#1e1e1e] dark:text-[#ccc] placeholder-[#999] outline-none ${anchored ? 'text-xs' : 'text-sm'}`}
                        placeholder="Search branches…"
                        value={query}
                        onChange={e => { requestGeneration.current++; setIsLoading(true); setQuery(e.target.value); }}
                        disabled={isSwitching}
                        data-testid="branch-picker-search"
                        aria-label="Search branches"
                    />
                    <button
                        className="text-[#616161] dark:text-[#999] hover:text-[#1e1e1e] dark:hover:text-[#ccc]"
                        onClick={onClose}
                        aria-label="Close"
                        data-testid="branch-picker-close"
                    >
                        <svg className="w-4 h-4" viewBox="0 0 16 16" fill="currentColor">
                            <path d="M3.72 3.72a.75.75 0 011.06 0L8 6.94l3.22-3.22a.75.75 0 111.06 1.06L9.06 8l3.22 3.22a.75.75 0 11-1.06 1.06L8 9.06l-3.22 3.22a.75.75 0 01-1.06-1.06L6.94 8 3.72 4.78a.75.75 0 010-1.06z" />
                        </svg>
                    </button>
                </div>

                {/* Error */}
                {error && (
                    <div
                        className="px-4 py-2 text-xs text-[#d32f2f] dark:text-[#f48771] bg-[#fdecea] dark:bg-[#3c2020] border-b border-[#e0e0e0] dark:border-[#3c3c3c]"
                        role="alert"
                        data-testid="branch-picker-error"
                    >
                        {error}
                        <button type="button" className="ml-2 underline" disabled={isSwitching} onClick={() => fetchBranches(query, 0)}>Retry</button>
                    </div>
                )}

                {/* Branch list */}
                <ul
                    ref={listRef}
                    id={listId}
                    className="overflow-y-auto flex-1"
                    data-testid="branch-picker-list"
                    role="listbox"
                    aria-label="Branches"
                    aria-busy={isLoading || isLoadingMore || isSwitching}
                >
                    {isLoading && (
                        <li className="px-4 py-3 text-sm text-[#999]" role="status" data-testid="branch-picker-loading">
                            Loading branches…
                        </li>
                    )}
                    {!isLoading && branches.length === 0 && !error && (
                        <li className="px-4 py-3 text-sm text-[#999]" role="status" data-testid="branch-picker-empty">
                            No branches found
                        </li>
                    )}
                    {branches.map((branch, idx) => {
                        const isCurrent = branch.isCurrent || branch.name === currentBranch;
                        const isFocused = idx === focusedIndex;
                        return (
                            <li
                                key={branch.name}
                                id={`${listId}-${idx}`}
                                role="option"
                                aria-selected={isCurrent}
                                aria-disabled={(!isSelectionMode && isCurrent) || isSwitching || isLoading || isLoadingMore}
                                className={`flex items-center gap-2 cursor-pointer select-none ${anchored ? 'px-2.5 py-1 text-xs' : 'px-4 py-2 text-sm'} ${
                                    isFocused
                                        ? 'bg-[#e5e2fb] dark:bg-[#2a3a5c]'
                                        : 'hover:bg-[#f5f5f5] dark:hover:bg-[#2a2d2e]'
                                }`}
                                onClick={() => handleSwitch(branch.name)}
                                onMouseEnter={() => setFocusedIndex(idx)}
                                data-testid={`branch-item-${branch.name}`}
                            >
                                {/* Current branch indicator */}
                                <span className={`w-4 flex-shrink-0 text-center ${isCurrent ? 'text-[#16825d]' : ''}`}>
                                    {isCurrent ? '✓' : ''}
                                </span>
                                <span className="min-w-0 flex flex-col">
                                    <span className={`font-mono truncate ${isCurrent ? 'font-semibold text-[#16825d]' : 'text-[#1e1e1e] dark:text-[#ccc]'}`}>
                                        {branch.name}
                                    </span>
                                    {anchored && branch.lastCommitSubject && (
                                        <span className="truncate text-[10px] text-[#999]" data-testid={`branch-item-subject-${branch.name}`}>
                                            {branch.lastCommitSubject}
                                        </span>
                                    )}
                                </span>
                                {isCurrent && (
                                    <span className="ml-auto text-xs text-[#16825d] flex-shrink-0" data-testid="branch-current-badge">
                                        current
                                    </span>
                                )}
                                {branch.lastCommitDate && !isCurrent && (
                                    <span className="ml-auto text-xs text-[#999] flex-shrink-0">{branch.lastCommitDate}</span>
                                )}
                            </li>
                        );
                    })}
                </ul>

                {/* Load more */}
                {hasMore && !isLoading && (
                    <div className="px-4 py-2 border-t border-[#e0e0e0] dark:border-[#3c3c3c]">
                        <button
                            className="w-full text-xs text-[#5b4bdb] hover:underline py-1 disabled:opacity-50"
                            onClick={handleLoadMore}
                            disabled={isLoadingMore || isSwitching}
                            data-testid="branch-picker-load-more"
                        >
                            {isLoadingMore ? 'Loading…' : 'Load more'}
                        </button>
                    </div>
                )}

                {/* Switching spinner */}
                {isSwitching && (
                    <div className="px-4 py-2 text-xs text-[#999] border-t border-[#e0e0e0] dark:border-[#3c3c3c]" role="status" data-testid="branch-picker-switching">
                        {actionBusyLabel}
                    </div>
                )}
            </div>
        </div>
    );
}
