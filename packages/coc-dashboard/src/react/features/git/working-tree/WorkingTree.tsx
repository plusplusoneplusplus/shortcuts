/**
 * WorkingTree — displays staged, unstaged, and untracked changes with per-file stage/unstage/discard/delete actions.
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { useWorkspaceOwner } from '../../../repos/workspaceOwnerContext';
import { useCommitContextOwner } from '../../chat/gitCommitContext';
import { createWorkingTreeFileContextPayload, gitFileContextScopeError } from '../../chat/gitFileContext';
import { useCocClient } from '../../../repos/cloneRouting';
import { Button, Dialog, Spinner } from '../../../ui';
import { copyText } from '../../../utils/format';
import type { DiffComment } from '../../../../comments/diff-comment-types';
import { FlatFileList, FileTreeView, buildFileTree, compactFolders, STATUS_COLORS, STATUS_LABELS, normalizeStatus } from '../diff/FileTree';
import type { FileChange, FileNode } from '../diff/FileTree';
import { useFilesViewMode } from '../hooks/useFilesViewMode';
import { CommitMessageModal, type CommitMode, type CommitScope, type GeneratedCommitMessage } from './CommitMessageModal';
import { gitService } from '../gitService';
import { isTouchOnly } from '../commits/commitListTypes';
import { commentsApi } from '../../../api/comments';
import { readWorkingTree } from '../gitModels';
import { tr } from '../../../../i18n';
import { Tr } from '../../../../i18n/Tr';

// ── Types ──

export interface WorkingTreeChange {
    filePath: string;
    originalPath?: string;
    /** Single-char status from API (M/A/D/R/C/U/?) */
    status: string;
    /** Also exposed as oldPath by the normalized API */
    oldPath?: string;
    stage: 'staged' | 'unstaged' | 'untracked';
    repositoryRoot: string;
    repositoryName: string;
    /** Counts for this section only; absent when unavailable or binary. */
    additions?: number;
    deletions?: number;
    isBinary?: boolean;
}

interface WorkingTreeProps {
    workspaceId: string;
    attachmentDestinationId?: string;
    repoRoot?: string;
    /** Callback to trigger a full git data refresh in the parent. */
    onRefresh?: () => void;
    /** Callback when a file row is clicked — opens it in the right panel. */
    onFileSelect?: (filePath: string, stage: 'staged' | 'unstaged' | 'untracked') => void;
    /** Currently selected file path for highlighting. */
    selectedFilePath?: string | null;
    /** Increment this counter to trigger a working-changes re-fetch from the parent. */
    refreshKey?: number;
    /** Callback when the "all comments" button is clicked in the header. */
    onAllCommentsClick?: () => void;
    /** Callback when the "all changes" button is clicked — opens every diff in one view. */
    onAllChangesClick?: () => void;
    /** Dense split-workspace skin: flat row instead of a padded card, "Local" tag, shortened summary and file-count. */
    compact?: boolean;
}

// ── Helpers ──

function basename(filePath: string): string {
    return filePath.replace(/\\/g, '/').replace(/\/$/, '').split('/').pop() ?? filePath;
}

/** Convert an absolute path to a repo-relative path with '/' separators. */
export function repoRelative(absPath: string, repositoryRoot: string): string {
    const root = repositoryRoot.replace(/\\/g, '/').replace(/\/$/, '');
    const abs = absPath.replace(/\\/g, '/');
    return abs.startsWith(root + '/') ? abs.slice(root.length + 1) : abs;
}

/** Working changes attach the current disk file, never an index or historical substitute. */
export function workingChangeContextPayload(change: WorkingTreeChange | undefined, workspaceId: string,
    ownerRoutingRef: string | null | undefined, workspaceRoot?: string) {
    if (!change || normalizeStatus(change.status) === 'D') return null;
    const payload = createWorkingTreeFileContextPayload({
        ownerWorkspaceId: workspaceId, ownerRoutingRef,
        resourceId: workspaceRoot ? repoRelative(change.filePath, workspaceRoot) : change.filePath,
    });
    return payload && !gitFileContextScopeError(payload, ownerRoutingRef) ? payload : null;
}

/**
 * Display path for one absolute path belonging to `c`: relative to the repo root, and (when the change set spans
 * multiple repos) prefixed with the repo name so same-named files from different repos stay distinct.
 */
function displayFor(absPath: string, c: WorkingTreeChange, multiRepo: boolean): string {
    const rel = repoRelative(absPath, c.repositoryRoot);
    return multiRepo ? `${c.repositoryName}/${rel}` : rel;
}

/**
 * Path shown in the tree/list for a change. Absolute `filePath` is kept for git actions; this is only the display key
 * used for tree-building and the changeLookup map, so both stay consistent.
 */
export function relDisplayPath(c: WorkingTreeChange, multiRepo = false): string {
    return displayFor(c.filePath, c, multiRepo);
}

/** True when the change set spans more than one distinct repository root. */
export function hasMultipleRepos(changes: WorkingTreeChange[]): boolean {
    return new Set(changes.map(c => c.repositoryRoot)).size > 1;
}

/** Convert WorkingTreeChange[] to FileChange[] for shared components. */
function toFileChanges(changes: WorkingTreeChange[], multiRepo: boolean): FileChange[] {
    return changes.map(c => {
        const oldAbs = c.oldPath ?? c.originalPath;
        return {
            path: relDisplayPath(c, multiRepo),
            status: c.status,
            oldPath: oldAbs !== undefined ? displayFor(oldAbs, c, multiRepo) : undefined,
        };
    });
}

// ── Sub-component: action buttons for file rows ──

interface ActionButtonProps {
    label: string;
    title: string;
    onClick: () => void;
    disabled: boolean;
    colorClass: string;
    testId: string;
}

function ActionButton({ label, title, onClick, disabled, colorClass, testId }: ActionButtonProps) {
    return (
        <button
            className={`tap-target w-5 h-5 flex items-center justify-center rounded font-bold text-xs ${colorClass} disabled:opacity-40 disabled:cursor-not-allowed transition-colors`}
            title={title}
            onClick={(e) => { e.stopPropagation(); onClick(); }}
            disabled={disabled}
            data-testid={testId}
        >
            {label}
        </button>
    );
}

/** Accessible counts stay visible independently of the hover actions. */
function FileLineCounts({ change }: { change: WorkingTreeChange }) {
    const { additions, deletions, isBinary, stage } = change;
    const available = typeof additions === 'number' && Number.isSafeInteger(additions) && additions >= 0
        && typeof deletions === 'number' && Number.isSafeInteger(deletions) && deletions >= 0;
    const label = isBinary ? tr('git.binaryFileLineCountsUnavailable')
        : available ? tr('git.stageAdditionsLinesAddedDeletionsLines', { stage, additions, deletions })
            : tr('git.stageLineCountsUnavailable', { stage });
    return (
        <span role="img" aria-label={label} title={label} className="inline-flex gap-1 whitespace-nowrap text-[10px] tabular-nums flex-shrink-0">
            {available && !isBinary ? <>
                <span aria-hidden="true" className="text-success dark:text-success-dark">+{additions}</span>
                <span aria-hidden="true" className="text-danger dark:text-danger-dark">−{deletions}</span>
            </> : <span aria-hidden="true" className="text-ink-faint">{isBinary ? tr('git.binary2') : '—'}</span>}
        </span>
    );
}

/** Renders the action buttons (stage/unstage/discard/delete/copy) for a file row. */
function FileActions({
    change,
    onAction,
    busy,
}: {
    change: WorkingTreeChange;
    onAction: (action: 'stage' | 'unstage' | 'discard' | 'delete') => void;
    busy: boolean;
}) {
    const [copied, setCopied] = useState(false);

    const handleCopyPath = (e: React.MouseEvent) => {
        e.stopPropagation();
        void copyText(change.filePath).then(ok => {
            if (!ok) return;
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
        });
    };

    return (
        <span className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity flex-shrink-0">
            <button
                className="tap-target w-5 h-5 flex items-center justify-center rounded text-[10px] text-ink-faint hover:bg-hover dark:hover:bg-line-dark transition-colors"
                title={copied ? tr('common.copiedExclaim') : tr('git.copyPath')}
                onClick={handleCopyPath}
                data-testid={`copy-path-btn-${change.filePath}`}
            >
                {copied ? '✓' : '⧉'}
            </button>

            {change.stage === 'unstaged' && (
                <>
                    <ActionButton
                        label="+"
                        title={tr('git.stage')}
                        onClick={() => onAction('stage')}
                        disabled={busy}
                        colorClass="text-success hover:bg-[#d4edda] dark:hover:bg-[#1a3a22]"
                        testId={`stage-btn-${change.filePath}`}
                    />
                    <ActionButton
                        label="↩"
                        title={tr('git.discardChanges')}
                        onClick={() => onAction('discard')}
                        disabled={busy}
                        colorClass="text-danger hover:bg-[#fdecea] dark:hover:bg-[#3c2020]"
                        testId={`discard-btn-${change.filePath}`}
                    />
                </>
            )}
            {change.stage === 'staged' && (
                <ActionButton
                    label="−"
                    title={tr('git.unstage')}
                    onClick={() => onAction('unstage')}
                    disabled={busy}
                    colorClass="text-[#f57c00] hover:bg-[#fff3e0] dark:hover:bg-[#3a2800]"
                    testId={`unstage-btn-${change.filePath}`}
                />
            )}
            {change.stage === 'untracked' && (
                <>
                    <ActionButton
                        label="+"
                        title={tr('git.stageAdd')}
                        onClick={() => onAction('stage')}
                        disabled={busy}
                        colorClass="text-success hover:bg-[#d4edda] dark:hover:bg-[#1a3a22]"
                        testId={`stage-btn-${change.filePath}`}
                    />
                    <ActionButton
                        label="✕"
                        title={tr('git.deleteFile')}
                        onClick={() => onAction('delete')}
                        disabled={busy}
                        colorClass="text-danger hover:bg-[#fdecea] dark:hover:bg-[#3c2020]"
                        testId={`delete-btn-${change.filePath}`}
                    />
                </>
            )}
            {busy && <Spinner size="sm" />}
        </span>
    );
}

// ── Sub-component: section ──

interface SectionProps {
    title: string;
    count: number;
    children: React.ReactNode;
    defaultExpanded?: boolean;
    onStageAll?: () => void;
    onUnstageAll?: () => void;
    stagingAll?: boolean;
    testId?: string;
}

function Section({ title, count, children, defaultExpanded = true, onStageAll, onUnstageAll, stagingAll, testId }: SectionProps) {
    const [expanded, setExpanded] = useState(defaultExpanded);

    useEffect(() => {
        if (count > 0 && !expanded) setExpanded(true);
    // Only auto-expand when count goes from 0 to >0
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [count > 0]);

    return (
        <div data-testid={testId}>
            <div
                role="button"
                tabIndex={0}
                className="w-full flex items-center gap-1.5 pl-7 pr-4 py-1.5 bg-transparent border-b border-line dark:border-line-dark text-left cursor-pointer hover:bg-[#ececec] dark:hover:bg-hover-dark transition-colors"
                onClick={() => setExpanded(prev => !prev)}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setExpanded(prev => !prev); } }}
                data-testid={`${testId}-header`}
            >
                <span className="text-[10px] text-ink-faint flex-shrink-0">{expanded ? '▼' : '▶'}</span>
                <span className="text-xs font-medium tracking-wide text-ink-soft dark:text-ink-dark-faint flex-1">
                    {title}
                </span>
                <span className="text-xs text-ink-faint flex-shrink-0 mr-1">{count}</span>
                {onStageAll && count > 0 && (
                    <button
                        className="tap-target text-[10px] px-1.5 py-0.5 rounded border border-accent text-accent hover:bg-accent hover:text-white dark:border-accent-dark dark:text-accent-dark dark:hover:bg-accent-dark dark:hover:text-white transition-colors disabled:opacity-40 flex-shrink-0"
                        onClick={(e) => { e.stopPropagation(); onStageAll(); }}
                        disabled={stagingAll}
                        title={tr('git.stageAll')}
                        data-testid={`${testId}-stage-all`}
                    >
                        {tr('git.all')}
                    </button>
                )}
                {onUnstageAll && count > 0 && (
                    <button
                        className="tap-target text-[10px] px-1.5 py-0.5 rounded border border-[#f57c00] text-[#f57c00] hover:bg-[#f57c00] hover:text-white dark:border-[#ffb74d] dark:text-[#ffb74d] dark:hover:bg-[#ffb74d] dark:hover:text-[#1e1e1e] transition-colors disabled:opacity-40 flex-shrink-0"
                        onClick={(e) => { e.stopPropagation(); onUnstageAll(); }}
                        disabled={stagingAll}
                        title={tr('git.unstageAll')}
                        data-testid={`${testId}-unstage-all`}
                    >
                        {tr('git.all2')}
                    </button>
                )}
            </div>
            {expanded && count === 0 && (
                <div className="pl-10 pr-4 py-1.5 text-xs text-ink-faint italic border-b border-line dark:border-line-dark">
                    {tr('git.noChanges2')}
                </div>
            )}
            {expanded && count > 0 && (
                <div className="pl-5 pr-2 py-1 border-b border-line dark:border-line-dark">
                    {children}
                </div>
            )}
        </div>
    );
}

// ── Main component ──

/**
 * Compact working-tree counts: `+staged ~modified ?untracked`, zero counts omitted, or `✓ clean` when there is
 * nothing.
 */
export function CompactWorkingTreeSummary({ staged, modified, untracked }: { staged: number; modified: number; untracked: number }) {
    if (staged + modified + untracked === 0) {
        return (
            <span data-testid="working-tree-clean">
                <Tr k="git.clean2" tags={{ span: <span className="text-success dark:text-success-dark" aria-hidden="true" /> }} /></span>
        );
    }
    return (
        <span className="inline-flex items-center gap-1.5 font-mono tabular-nums">
            {staged > 0 && <span className="text-success dark:text-success-dark" data-testid="working-tree-count-staged">+{staged}</span>}
            {modified > 0 && <span className="text-[#b45309] dark:text-[#e2c08d]" data-testid="working-tree-count-modified">~{modified}</span>}
            {untracked > 0 && <span className="text-ink-soft dark:text-ink-dark-faint" data-testid="working-tree-count-untracked">?{untracked}</span>}
        </span>
    );
}

export function WorkingTree({ workspaceId, attachmentDestinationId, repoRoot, onRefresh, onFileSelect, selectedFilePath, refreshKey, onAllCommentsClick, onAllChangesClick, compact }: WorkingTreeProps) {
    const [changes, setChanges] = useState<WorkingTreeChange[]>([]);
    const [changesLoaded, setChangesLoaded] = useState(false);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    /** Set of filePaths currently being acted on */
    const [busyFiles, setBusyFiles] = useState<Set<string>>(new Set());
    const [stagingAll, setStagingAll] = useState(false);
    const [discardingAll, setDiscardingAll] = useState(false);
    /** The loss waiting for a yes on a touch screen; the dialog is open while set. */
    const [pendingLoss, setPendingLoss] = useState<{ question: string; confirmLabel: string; run: () => void } | null>(null);
    const [workingChangesExpanded, setWorkingChangesExpanded] = useState(false);
    const [allWorkingComments, setAllWorkingComments] = useState<DiffComment[]>([]);
    /** Total untracked count and whether the server capped the untracked list. */
    const [untrackedTotal, setUntrackedTotal] = useState(0);
    const [untrackedTruncated, setUntrackedTruncated] = useState(false);
    /** Scope shown when the Commit… dialog opens; the dialog is open while set. */
    const [commitDialogScope, setCommitDialogScope] = useState<CommitScope | null>(null);

    // Route every working-tree call to the selected clone's server: a remote clone hits its own origin; a
    // local/unknown id resolves to the default.
    const owner = useWorkspaceOwner(workspaceId);
    const sourceOwner = useCommitContextOwner(workspaceId, attachmentDestinationId);
    const cloneClient = useCocClient(owner?.selectionId ?? (attachmentDestinationId === workspaceId ? undefined : attachmentDestinationId ?? workspaceId));

    // Only the newest read may paint: a refresh can overlap a slower earlier read.
    const changesRequestRef = useRef(0);
    const fetchChanges = useCallback(() => {
        const request = ++changesRequestRef.current;
        return readWorkingTree(cloneClient, workspaceId)
            .then(data => {
                if (request !== changesRequestRef.current) return;
                setChanges(data.changes ?? []);
                setChangesLoaded(Array.isArray(data.changes));
                setError(null);
                setUntrackedTruncated(data.untrackedTruncated ?? false);
                setUntrackedTotal(data.untrackedTotal ?? 0);
            })
            .catch(err => { if (request === changesRequestRef.current) setError(err.message || tr('git.failedToLoadChanges')); });
    }, [workspaceId, cloneClient]);

    useEffect(() => {
        setLoading(true);
        setError(null);
        fetchChanges().finally(() => setLoading(false));
    }, [workspaceId, fetchChanges]);

    // Fetch working-tree comment count for the badge in the header.
    useEffect(() => {
        commentsApi(cloneClient).listAll(workspaceId, 'diff', { newRef: 'working-tree' })
            .then(comments => setAllWorkingComments(comments as DiffComment[]))
            .catch(() => setAllWorkingComments([]));
    }, [workspaceId, cloneClient]);

    // Re-fetch when parent increments refreshKey (e.g. Refresh button click)
    const refreshKeyMountedRef = useRef(false);
    useEffect(() => {
        if (!refreshKeyMountedRef.current) {
            refreshKeyMountedRef.current = true;
            return;
        }
        if (refreshKey !== undefined) {
            fetchChanges();
        }
    }, [refreshKey, fetchChanges]);

    useEffect(() => {
        if (changes.length > 0 && !workingChangesExpanded) setWorkingChangesExpanded(true);
        // Only auto-expand when count goes from 0 to >0
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [changes.length > 0]);

    const setBusy = (filePath: string, busy: boolean) => {
        setBusyFiles(prev => {
            const next = new Set(prev);
            if (busy) next.add(filePath); else next.delete(filePath);
            return next;
        });
    };

    const handleAction = useCallback(async (
        action: 'stage' | 'unstage' | 'discard' | 'delete',
        filePath: string
    ) => {
        setBusy(filePath, true);
        setActionError(null);
        try {
            const op = action === 'delete' ? 'deleteUntracked' : action;
            const result = await gitService(cloneClient).run({ repoId: workspaceId, op: { case: op, value: { paths: [filePath] } } });
            if (!result.success) throw new Error(result.message || tr('git.actionFailed', { action }));
            await fetchChanges();
            onRefresh?.();
        } catch (err: any) {
            setActionError(err.message || tr('git.actionFailed', { action }));
        } finally {
            setBusy(filePath, false);
        }
    }, [workspaceId, cloneClient, fetchChanges, onRefresh]);

    const handleStageAll = useCallback(async (files: WorkingTreeChange[]) => {
        setStagingAll(true);
        setActionError(null);
        try {
            const result = await gitService(cloneClient).run({ repoId: workspaceId, op: { case: 'stage', value: { paths: files.map(f => f.filePath) } } });
            if (!result.success) {
                throw new Error(result.errors.join(', ') || result.message || tr('git.stageFailed'));
            }
            await fetchChanges();
            onRefresh?.();
        } catch (err: any) {
            setActionError(err.message || tr('git.stageAllFailed'));
        } finally {
            setStagingAll(false);
        }
    }, [workspaceId, cloneClient, fetchChanges, onRefresh]);

    const handleUnstageAll = useCallback(async (files: WorkingTreeChange[]) => {
        setStagingAll(true);
        setActionError(null);
        try {
            const result = await gitService(cloneClient).run({ repoId: workspaceId, op: { case: 'unstage', value: { paths: files.map(f => f.filePath) } } });
            if (!result.success) {
                throw new Error(result.errors.join(', ') || result.message || tr('git.unstageFailed'));
            }
            await fetchChanges();
            onRefresh?.();
        } catch (err: any) {
            setActionError(err.message || tr('git.unstageAllFailed'));
        } finally {
            setStagingAll(false);
        }
    }, [workspaceId, cloneClient, fetchChanges, onRefresh]);

    // Discard every visible change (staged, unstaged, untracked) in one server call. On failure we still refresh so
    // the tree reflects any partial completion, then surface the error — partial failures must not look like success.
    const handleDiscardAll = useCallback(async () => {
        setDiscardingAll(true);
        setActionError(null);
        try {
            const result = await gitService(cloneClient).run({ repoId: workspaceId, op: { case: 'discardAll', value: {} } });
            if (!result.success) {
                setActionError(result.errors.length ? result.errors.join('; ') : tr('git.discardAllFailed'));
            }
        } catch (err: any) {
            setActionError(err.message || tr('git.discardAllFailed'));
        } finally {
            // Always re-read so the tree reflects any partial completion, even on error.
            await fetchChanges();
            onRefresh?.();
            setDiscardingAll(false);
        }
    }, [workspaceId, cloneClient, fetchChanges, onRefresh]);

    // Discarding and deleting can't be undone. Discard All always asks first; for a single file only touch screens do,
    // because a finger easily hits the wrong button.
    const confirmLossOnTouch = (question: string, confirmLabel: string, run: () => void) => {
        if (isTouchOnly()) setPendingLoss({ question, confirmLabel, run });
        else run();
    };

    const staged    = changes.filter(c => c.stage === 'staged');
    const unstaged  = changes.filter(c => c.stage === 'unstaged');
    const untracked = changes.filter(c => c.stage === 'untracked');
    const totalCount = staged.length + unstaged.length + untracked.length;

    // Smart commit: staged files only when any are staged, otherwise everything.
    // The server recomputes the real scope; this is only the dialog's first guess.
    const openCommitDialog = () => {
        const untrackedCount = untrackedTruncated ? untrackedTotal : untracked.length;
        setCommitDialogScope(staged.length > 0
            ? { mode: 'staged', fileCount: new Set(staged.map(c => c.filePath)).size }
            : { mode: 'all', fileCount: new Set(unstaged.map(c => c.filePath)).size + untrackedCount });
    };
    const generateCommitMessage = useCallback(async (): Promise<GeneratedCommitMessage> => {
        const r = await gitService(cloneClient).run({ repoId: workspaceId, op: { case: 'generateMessage', value: {} } });
        const scope = { mode: (r.commitMode || 'staged') as CommitMode, fileCount: r.fileCount };
        // "Nothing to commit" carries the scope the server saw, for the dialog.
        if (!r.success) throw Object.assign(new Error(r.message || tr('git.couldNotGenerateACommitMessage')), { body: scope });
        return { message: r.generatedMessage, ...scope };
    }, [cloneClient, workspaceId]);
    const commitWorkingTree = useCallback(async (message: string) => {
        const result = await gitService(cloneClient).run({ repoId: workspaceId, op: { case: 'commit', value: { message } } });
        if (!result.success) throw new Error(result.message || tr('git.commitFailed2'));
        setCommitDialogScope(null);
        setActionError(null);
        await fetchChanges();
        onRefresh?.();
    }, [cloneClient, workspaceId, fetchChanges, onRefresh]);

    // Flat/tree toggle for working-tree file lists (shared repo preference)
    const { mode: wtViewMode, setMode: setWtViewMode } = useFilesViewMode(workspaceId);

    /** Whether the change set spans multiple repos (affects display-path prefixing). */
    const multiRepo = hasMultipleRepos(changes);

    /**
     * The selected file's display path. `selectedFilePath` from the parent is the absolute `filePath`, so it must be
     * mapped to the same relative display path the rows use, otherwise the selected row would never highlight.
     */
    const selectedChange = selectedFilePath
        ? changes.find(c => c.filePath === selectedFilePath)
        : undefined;
    const selectedDisplayPath = selectedChange
        ? relDisplayPath(selectedChange, multiRepo)
        : selectedFilePath ?? null;

    /** Render a section's file list using shared components. */
    const renderSectionFiles = (sectionChanges: WorkingTreeChange[]) => {
        const fileChanges = toFileChanges(sectionChanges, multiRepo);
        // A partially staged path occurs in both sections with different actions.
        const changeLookup = new Map(sectionChanges.map(c => [relDisplayPath(c, multiRepo), c]));
        const rowDrag = (file: FileChange) => workingChangeContextPayload(changeLookup.get(file.path), workspaceId, sourceOwner, repoRoot ?? owner?.rootPath);
        const handleSelect = (filePath: string) => {
            const change = changeLookup.get(filePath);
            if (change && onFileSelect) onFileSelect(change.filePath, change.stage);
        };
        const renderFileActionsForPath = (filePath: string) => {
            const change = changeLookup.get(filePath);
            if (!change) return null;
            return (
                <span className="flex items-center gap-1.5 flex-shrink-0">
                    <FileLineCounts change={change} />
                    <FileActions
                        change={change}
                        onAction={action => {
                            const run = () => { void handleAction(action, change.filePath); };
                            const path = relDisplayPath(change, multiRepo);
                            if (action === 'discard') confirmLossOnTouch(tr('git.discardFileQuestion', { path }), tr('git.discard'), run);
                            else if (action === 'delete') confirmLossOnTouch(tr('git.deleteFileQuestion', { path }), tr('common.delete'), run);
                            else run();
                        }}
                        busy={busyFiles.has(change.filePath)}
                    />
                </span>
            );
        };

        if (wtViewMode === 'tree') {
            return (
                <FileTreeView
                    nodes={compactFolders(buildFileTree(fileChanges))}
                    rowDrag={rowDrag}
                    onFileSelectSimple={onFileSelect ? handleSelect : undefined}
                    selectedFilePath={selectedDisplayPath}
                    fileCommentMap={new Map()}
                    fileTestIdPrefix="working-tree-file-row"
                    renderActions={(node) => renderFileActionsForPath(node.path)}
                />
            );
        }

        return (
            <FlatFileList
                files={fileChanges}
                rowDrag={rowDrag}
                onFileSelect={onFileSelect ? handleSelect : () => {}}
                selectedFilePath={selectedDisplayPath}
                fileTestIdPrefix="working-tree-file-row"
                renderActions={(file) => renderFileActionsForPath(file.path)}
            />
        );
    };

    if (loading) {
        return (
            <div className="flex items-center gap-2 px-4 py-2 text-xs text-ink-faint" data-testid="working-tree-loading">
                <Spinner size="sm" />{' '}{tr('git.loadingChanges')}
            </div>
        );
    }

    if (error) {
        return (
            <div className="px-4 py-2 text-xs text-danger dark:text-danger-dark" data-testid="working-tree-error">
                {error}
            </div>
        );
    }

    // Keep fetching while hidden so refresh can restore the section. Errors
    // and omitted change lists are not evidence of a clean working tree.
    if (changesLoaded && totalCount === 0 && untrackedTotal === 0 && !actionError) return null;

    return (
        <section
            className={compact
                ? 'working-tree border-l-[3px] border-l-success dark:border-l-success-dark bg-white dark:bg-page-dark overflow-hidden'
                : 'working-tree rounded-md border border-success/30 dark:border-success-dark/35 border-l-[3px] border-l-success dark:border-l-success-dark bg-white dark:bg-page-dark overflow-hidden'}
            data-testid="working-tree"
            aria-label={tr('git.workingChanges')}
        >
            {actionError && (
                <div className="px-4 py-1.5 text-xs text-danger dark:text-danger-dark bg-[#fdecea] dark:bg-[#3c2020] border-b border-line dark:border-line-dark" data-testid="working-tree-action-error">
                    {actionError}
                </div>
            )}

            <div data-testid="working-changes-group">
                <div
                    role="button"
                    tabIndex={0}
                    aria-expanded={workingChangesExpanded}
                    className={`w-full flex items-center text-left cursor-pointer transition-colors bg-success/[0.05] dark:bg-success-dark/[0.08] hover:bg-success/[0.09] dark:hover:bg-success-dark/[0.14] ${compact ? 'gap-1.5 px-1.5 py-0.5' : 'gap-2 px-2.5 py-1'}`}
                    onClick={() => setWorkingChangesExpanded(prev => !prev)}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setWorkingChangesExpanded(prev => !prev); } }}
                    data-testid="working-changes-header"
                >
                    <span className="text-[10px] text-ink-faint dark:text-ink-dark-muted flex-shrink-0 w-3 text-center">{workingChangesExpanded ? '▼' : '▶'}</span>
                    <span className="flex-1 min-w-0 flex items-center gap-1.5">
                        <span
                            className="inline-flex items-center px-1.5 py-px rounded-full font-mono font-semibold uppercase tracking-[0.06em] text-[9px] leading-[1.4] text-success dark:text-success-dark bg-[#dafbe1] dark:bg-success-dark/15 border border-success/30 dark:border-success-dark/35 whitespace-nowrap flex-shrink-0"
                            data-testid="working-tree-badge"
                        >
                            {compact ? tr('git.local') : tr('git.localTree')}
                        </span>
                        <span
                            className="text-[10.5px] text-ink-soft dark:text-ink-dark-faint truncate min-w-0"
                            data-testid="working-tree-summary"
                            title={tr('git.countStagedCount2ModifiedCount3Untracked', { count: staged.length, count2: unstaged.length, count3: untracked.length })}
                        >
                            {compact
                                ? <CompactWorkingTreeSummary staged={staged.length} modified={unstaged.length} untracked={untracked.length} />
                                : tr('git.countStagedCount2ModifiedCount3Untracked', { count: staged.length, count2: unstaged.length, count3: untracked.length })}
                        </span>
                    </span>
                    {/* The compact summary already carries every count, so the total is dropped there. */}
                    {!compact && (
                        <span
                            className="ml-auto inline-flex items-center justify-center rounded-full bg-white dark:bg-page-dark border border-success/35 dark:border-success-dark/40 text-success dark:text-success-dark font-mono font-semibold text-[10px] tabular-nums whitespace-nowrap flex-shrink-0 min-w-[44px] px-1.5 py-0.5"
                            data-testid="working-tree-file-count"
                            title={tr('git.totalCountFiles', { totalCount })}
                        >
                            {tr('git.totalCountFiles', { totalCount })}
                        </span>
                    )}
                    <button
                        onClick={(e) => { e.stopPropagation(); openCommitDialog(); }}
                        disabled={totalCount === 0 || stagingAll || discardingAll}
                        title={staged.length > 0 ? tr('git.commitTheStagedFilesWithAn') : tr('git.stageAndCommitAllChangesWith')}
                        className="ml-1 inline-flex items-center gap-1 tap-target justify-center text-[10.5px] px-1.5 py-0.5 rounded border border-success/35 dark:border-success-dark/40 text-success dark:text-success-dark hover:bg-success hover:text-white dark:hover:bg-success-dark dark:hover:text-[#1e1e1e] transition-colors flex-shrink-0 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                        data-testid="working-tree-commit-btn"
                    >
                        {compact ? tr('git.commit3') : tr('git.commit4')}
                    </button>
                    {onAllChangesClick && totalCount > 0 && (
                        <button
                            onClick={(e) => { e.stopPropagation(); onAllChangesClick(); }}
                            title={tr('git.showAllWorkingChangesInOne')}
                            className="ml-1 inline-flex items-center gap-1 tap-target justify-center text-[10.5px] px-1.5 py-0.5 rounded border border-transparent hover:border-accent/35 dark:hover:border-accent-dark/35 text-ink-soft dark:text-ink-dark-muted hover:text-accent dark:hover:text-accent-dark transition-colors flex-shrink-0"
                            data-testid="working-tree-all-changes-btn"
                        >
                            {compact ? '≡' : tr('git.allDiffs')}
                        </button>
                    )}
                    {onAllCommentsClick && (
                        <button
                            onClick={(e) => { e.stopPropagation(); onAllCommentsClick(); }}
                            title={tr('git.showAllWorkingTreeComments')}
                            className="ml-1 inline-flex items-center gap-1 tap-target justify-center text-[10.5px] px-1.5 py-0.5 rounded border border-transparent hover:border-accent/35 dark:hover:border-accent-dark/35 text-ink-soft dark:text-ink-dark-muted hover:text-accent dark:hover:text-accent-dark transition-colors flex-shrink-0"
                            data-testid="working-tree-all-comments-btn"
                        >
                            💬 {compact ? (allWorkingComments.length || '') : tr('git.commentsCount', { count: allWorkingComments.length > 0 ? allWorkingComments.length : '' })}
                        </button>
                    )}
                </div>
                {workingChangesExpanded && (
                    <div className="border-t border-line dark:border-line-dark" data-testid="working-changes-content">
                        {totalCount > 0 && (
                            <div
                                className="flex items-center justify-end gap-1.5 pl-7 pr-4 py-1.5 border-b border-line dark:border-line-dark"
                                data-testid="working-tree-bulk-actions"
                            >
                                <button
                                    className="tap-target text-[10px] px-1.5 py-0.5 rounded border border-danger text-danger hover:bg-danger hover:text-white dark:border-danger-dark dark:text-danger-dark dark:hover:bg-danger-dark dark:hover:text-[#1e1e1e] transition-colors disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-1 flex-shrink-0"
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        setPendingLoss({ question: tr('git.discardAllQuestion'), confirmLabel: tr('git.discard'), run: () => { void handleDiscardAll(); } });
                                    }}
                                    disabled={discardingAll || stagingAll}
                                    title={tr('git.discardAllChangesStagedUnstagedAnd')}
                                    data-testid="working-tree-discard-all"
                                >
                                    {discardingAll && <Spinner size="sm" />}
                                    {discardingAll ? tr('git.discarding') : tr('git.discardAll')}
                                </button>
                            </div>
                        )}
                        <Section
                            title={tr('git.staged')}
                            count={staged.length}
                            onUnstageAll={() => handleUnstageAll(staged)}
                            stagingAll={stagingAll}
                            testId="working-tree-staged"
                        >
                            {renderSectionFiles(staged)}
                        </Section>

                        <Section
                            title={tr('git.changes')}
                            count={unstaged.length}
                            onStageAll={() => handleStageAll(unstaged)}
                            stagingAll={stagingAll}
                            testId="working-tree-unstaged"
                        >
                            {renderSectionFiles(unstaged)}
                        </Section>

                        <Section
                            title={tr('git.untracked')}
                            count={untrackedTruncated ? untrackedTotal : untracked.length}
                            onStageAll={() => handleStageAll(untracked)}
                            stagingAll={stagingAll}
                            defaultExpanded={false}
                            testId="working-tree-untracked"
                        >
                            {renderSectionFiles(untracked)}
                            {untrackedTruncated && (
                                <div
                                    className="pl-5 pr-2 py-1.5 text-[11px] text-ink-faint dark:text-ink-dark-muted italic"
                                    data-testid="working-tree-untracked-truncated"
                                >
                                    {tr('git.untrackedTotalMoreUntrackedFilesNotShown', { untrackedTotal: untrackedTotal - untracked.length })}
                                </div>
                            )}
                        </Section>
                    </div>
                )}
            </div>
            {pendingLoss && (
                <Dialog
                    id="git-discard-confirm-dialog"
                    open
                    onClose={() => setPendingLoss(null)}
                    title={pendingLoss.confirmLabel}
                    footer={
                        <>
                            <Button variant="secondary" onClick={() => setPendingLoss(null)}>{tr('common.cancel')}</Button>
                            <Button
                                variant="danger"
                                data-testid="git-discard-confirm-btn"
                                onClick={() => { setPendingLoss(null); pendingLoss.run(); }}
                            >
                                {pendingLoss.confirmLabel}
                            </Button>
                        </>
                    }
                >
                    <p className="break-words">{pendingLoss.question}</p>
                </Dialog>
            )}
            {commitDialogScope && (
                <CommitMessageModal
                    initialScope={commitDialogScope}
                    generate={generateCommitMessage}
                    commit={commitWorkingTree}
                    onCancel={() => setCommitDialogScope(null)}
                />
            )}
        </section>
    );
}
