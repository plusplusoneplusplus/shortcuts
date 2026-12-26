/**
 * UnifiedFileHistory — the read-only Git history of one right-panel file tab.
 *
 * It replaces the file view while open; the panel keeps the file's `PreviewPane` mounted underneath, so unsaved edits
 * survive. Picking a commit shows that file's diff in the same place through the Git tab's `FileDiffPanel`, with the
 * path the file had in that commit (and its older path for a rename).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import type { Commit } from '@plusplusoneplusplus/coc-api';
import { Button, Spinner } from '../../../ui';
import { formatRelativeTime } from '../../../utils/format';
import { FileDiffPanel } from '../../git/diff/FileDiffPanel';
import { createCommitDiffSource, getGitReviewClient } from '../../git/diff/diffSource';
import { gitService } from '../../git/gitService';
import { locale, tr } from '../../../../i18n';

/** The file's path at a history commit (renames move it). */
const pathOf = (c: Commit): string => c.file?.path ?? '';
const dateOf = (c: Commit): Date => (c.committedAt ? timestampDate(c.committedAt) : new Date(0));

export const FILE_HISTORY_PAGE_SIZE = 50;

export interface UnifiedFileHistoryProps {
    /** Workspace that owns the file tab. */
    workspaceId: string;
    /** Concrete local/remote route that owns the file tab. */
    routingRef?: string | null;
    /** Repo-relative path of the file as it is now. */
    filePath: string;
    /** Return to the file view. */
    onClose: () => void;
}

type HistoryState =
    | { status: 'loading' }
    | { status: 'error'; message: string }
    | { status: 'loaded'; commits: Commit[]; hasMore: boolean; loadingMore: boolean; moreError: string | null };

function errorMessage(reason: unknown): string {
    return reason instanceof Error ? reason.message : String(reason);
}

export function UnifiedFileHistory({ workspaceId, routingRef, filePath, onClose }: UnifiedFileHistoryProps) {
    const [state, setState] = useState<HistoryState>({ status: 'loading' });
    const [selected, setSelected] = useState<Commit | null>(null);
    // Answers for a previous owner/path (or a reload) are dropped.
    const requestRef = useRef(0);

    const fetchPage = useCallback(
        (skip: number) => gitService(getGitReviewClient(workspaceId, routingRef))
            .listCommits({ repoId: workspaceId, path: filePath, pageSize: FILE_HISTORY_PAGE_SIZE, pageToken: skip ? String(skip) : '' })
            .then(r => ({ commits: r.commits, hasMore: r.nextPageToken !== '' })),
        [workspaceId, routingRef, filePath],
    );

    const load = useCallback(() => {
        const request = ++requestRef.current;
        setState({ status: 'loading' });
        setSelected(null);
        fetchPage(0).then(
            page => {
                if (request === requestRef.current) {
                    setState({ status: 'loaded', commits: page.commits, hasMore: page.hasMore, loadingMore: false, moreError: null });
                }
            },
            reason => {
                if (request === requestRef.current) setState({ status: 'error', message: errorMessage(reason) });
            },
        );
    }, [fetchPage]);

    useEffect(() => {
        load();
        return () => { requestRef.current++; };
    }, [load]);

    const loadMore = useCallback(() => {
        if (state.status !== 'loaded' || state.loadingMore) return;
        const request = requestRef.current;
        const skip = state.commits.length;
        setState({ ...state, loadingMore: true, moreError: null });
        fetchPage(skip).then(
            page => {
                if (request !== requestRef.current) return;
                setState(prev => prev.status === 'loaded'
                    ? { ...prev, commits: [...prev.commits, ...page.commits], hasMore: page.hasMore, loadingMore: false }
                    : prev);
            },
            reason => {
                if (request !== requestRef.current) return;
                setState(prev => prev.status === 'loaded' ? { ...prev, loadingMore: false, moreError: errorMessage(reason) } : prev);
            },
        );
    }, [state, fetchPage]);

    const source = useMemo(() => selected && createCommitDiffSource(workspaceId, selected.sha, {
        commit: { subject: selected.subject },
        files: [pathOf(selected)],
        ...(routingRef === undefined ? {} : { routingTarget: routingRef }),
        ...(selected.file?.oldPath ? { renames: { [pathOf(selected)]: selected.file.oldPath } } : {}),
    }), [workspaceId, routingRef, selected]);

    if (selected && source) {
        return (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" data-testid="file-history-diff">
                <div
                    className="flex flex-shrink-0 items-center gap-2 border-b border-[#e5e5e5] px-2 py-1 text-[11px] text-ink-soft dark:border-[#333] dark:text-ink-dark-muted"
                    data-testid="file-history-diff-header"
                >
                    <span className="min-w-0 truncate" title={selected.subject}>{selected.subject}</span>
                    {selected.file?.oldPath && (
                        <span className="ml-auto flex-shrink-0 truncate text-[10px] text-ink-faint" title={`${selected.file.oldPath} → ${pathOf(selected)}`}>
                            {tr('repoDetail.renamedFromOldPath', { oldPath: selected.file.oldPath })}
                        </span>
                    )}
                </div>
                <div className="min-h-0 flex-1 overflow-auto">
                    <FileDiffPanel
                        key={`${selected.sha}:${pathOf(selected)}`}
                        workspaceId={workspaceId}
                        filePath={pathOf(selected)}
                        source={source}
                        showChatToggle={false}
                        onBack={() => setSelected(null)}
                        backLabel={tr('repoDetail.history')}
                        backTestId="file-history-diff-back"
                    />
                </div>
            </div>
        );
    }

    return (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" data-testid="file-history">
            <div className="flex flex-shrink-0 items-center gap-2 border-b border-[#e5e5e5] px-2 py-1 dark:border-[#333]">
                <button
                    type="button"
                    className="rounded px-1.5 py-0.5 text-[11px] text-accent hover:bg-hover-soft dark:text-accent-dark dark:hover:bg-[#37373d]"
                    onClick={onClose}
                    data-testid="file-history-back"
                >
                    {tr('repoDetail.file2')}
                </button>
                <span className="min-w-0 truncate text-[11px] text-ink-soft dark:text-ink-dark-muted" title={filePath}>
                    {tr('repoDetail.historyOfFilePath', { filePath })}
                </span>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto" data-testid="file-history-list">
                {state.status === 'loading' && (
                    <div className="flex items-center gap-2 px-3 py-3 text-xs text-ink-faint" data-testid="file-history-loading">
                        <Spinner size="sm" />{' '}{tr('repoDetail.loadingHistory')}
                    </div>
                )}
                {state.status === 'error' && (
                    <div className="flex flex-col items-start gap-2 px-3 py-3 text-xs" data-testid="file-history-error">
                        <span className="text-[#a1260d] dark:text-danger-dark" role="alert">{state.message}</span>
                        <Button variant="secondary" size="sm" onClick={load}>{tr('common.retry')}</Button>
                    </div>
                )}
                {state.status === 'loaded' && state.commits.length === 0 && (
                    <div className="px-3 py-3 text-xs italic text-ink-faint" data-testid="file-history-empty">
                        {tr('repoDetail.noCommitsOnThisBranchChanged')}
                    </div>
                )}
                {state.status === 'loaded' && state.commits.map(commit => (
                    <button
                        key={commit.sha}
                        type="button"
                        className="flex w-full flex-col gap-0.5 border-b border-line px-3 py-1.5 text-left hover:bg-hover-soft dark:border-line-dark dark:hover:bg-hover-dark"
                        onClick={() => setSelected(commit)}
                        title={commit.file?.oldPath ? `${commit.subject}\n${commit.file.oldPath} → ${pathOf(commit)}` : commit.subject}
                        data-testid={`file-history-row-${commit.shortSha}`}
                    >
                        <span className="flex min-w-0 items-center gap-2 text-[13px] text-[#1f1f1f] dark:text-ink-dark">
                            <span className="flex-shrink-0 font-mono text-[11px] text-accent dark:text-accent-dark">{commit.shortSha}</span>
                            <span className="min-w-0 truncate">{commit.subject}</span>
                        </span>
                        <span className="flex min-w-0 items-center gap-2 text-[11px] text-ink-faint">
                            <span className="min-w-0 truncate">{commit.author}</span>
                            <span className="flex-shrink-0" title={dateOf(commit).toLocaleString(locale)}>{formatRelativeTime(dateOf(commit).toISOString())}</span>
                        </span>
                    </button>
                ))}
                {state.status === 'loaded' && state.moreError && (
                    <div className="px-3 py-2 text-xs text-[#a1260d] dark:text-danger-dark" role="alert" data-testid="file-history-more-error">
                        {state.moreError}
                    </div>
                )}
                {state.status === 'loaded' && state.hasMore && (
                    <div className="px-3 py-2">
                        <Button variant="secondary" size="sm" onClick={loadMore} disabled={state.loadingMore} data-testid="file-history-more">
                            {state.loadingMore ? tr('common.loading') : tr('repoDetail.loadMore')}
                        </Button>
                    </div>
                )}
            </div>
        </div>
    );
}
