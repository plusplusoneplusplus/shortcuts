/** PR file metadata and actions adapt to the shared review navigator; diff transport stays provider-owned. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FileChange } from '../git/diff/FileTree';
import { SideBySideDiffViewer } from '../git/diff/SideBySideDiffViewer';
import type { DiffLine, UnifiedDiffViewerHandle } from '../git/diff/UnifiedDiffViewer';
import { DiffFindWidget } from '../git/diff/DiffFindWidget';
import { useDiffFind } from '../git/diff/useDiffFind';
import { useDiffFindShortcut } from '../git/diff/useDiffFindShortcut';
import { extractFileDiffFromCombined } from '../git/diff/diffSource';
import type { DiffSource } from '../git/diff/diffSource';
import { FileDiffPanel, type ReviewContentSearchTarget } from '../git/diff/FileDiffPanel';
import { useReviewContentSearchController } from '../git/diff/useReviewContentSearchController';
import { reviewFileKey } from '../git/diff/gitReviewFiles';
import { ReviewFiles, type ReviewFileRenderContext } from '../git/diff/ReviewFiles';
import { useCloneBaseUrl } from '../../repos/cloneRouting';
import { usePrReviewProgress } from '../git/diff/usePrReviewProgress';
import type { ReviewProgressClientKey } from '../git/diff/reviewProgressApi';

export interface PrFilesPanelProps {
    files: FileChange[];
    /**
     * Combined unified diff text for the whole PR. Sliced per-file (lazily,
     * for the selected file only) to drive the inline diff panel. When
     * omitted/empty the panel shows a prompt instead of a diff.
     */
    diffText?: string;
    /** When true (small viewports), the split stacks vertically. */
    isMobile?: boolean;
    /** Workspace ID — enables the shared review diff panel. */
    workspaceId?: string;
    /** Concrete clone owner used for selection attachment routing. */
    attachmentDestinationId?: string;
    /** Explicit pop-out action — opens the separate review window for the file. */
    onPopOut?: (filePath: string) => void;
    /**
     * PR diff source. When supplied (and not on mobile) the right pane renders
     * the shared {@link FileDiffPanel} — the same component the pop-out review
     * window uses — so the inline tab gets split/unified, full-file context,
     * minimap, hunk navigation, inline comments and mark-reviewed.
     *
     * Without it (or on mobile) the slim `SideBySideDiffViewer` panel sliced
     * from `diffText` is rendered instead.
     */
    diffSource?: DiffSource;
    /** PR head SHA — scopes review progress; changing it resets reviewed/visited. */
    headSha?: string;
    /**
     * Persistence key for review progress. Must be the SAME key the pop-out
     * review window uses ({originId, workspaceId, repoId, prId}) so reviewed
     * state is shared between the two surfaces by construction. Omit to keep
     * progress in-memory only.
     */
    reviewPersistence?: ReviewProgressClientKey;
}

// ── Main component ──────────────────────────────────────────────────

/** Reset all transient selection and progress on exact owner/comparison changes. */
export function PrFilesPanel(props: PrFilesPanelProps) {
    const endpoint = useCloneBaseUrl(props.attachmentDestinationId ?? props.diffSource?.routingTarget ?? props.workspaceId);
    const identity = JSON.stringify([props.workspaceId, props.attachmentDestinationId, endpoint, props.diffSource?.routingTarget,
        props.diffSource?.cacheKey, props.diffSource?.fileContextRefs, props.headSha, props.reviewPersistence]);
    return <PrFilesBody key={identity} {...props} identity={identity} />;
}

function PrFilesBody({
    files,
    diffText,
    isMobile = false,
    workspaceId,
    attachmentDestinationId,
    onPopOut,
    diffSource,
    headSha,
    reviewPersistence,
    identity,
}: PrFilesPanelProps & { identity: string }) {
    const [activePath, setActivePath] = useState<string>(files[0]?.path ?? '');
    const [contentSearchTarget, setContentSearchTarget] = useState<ReviewContentSearchTarget>();
    const fetchFileContent = diffSource?.fetchFileContent;
    const controller = useReviewContentSearchController(identity, files.map(file => ({ id: reviewFileKey(file), path: file.path })),
        fetchFileContent ? file => fetchFileContent(file.path) : undefined, diffText);
    useEffect(() => setContentSearchTarget(undefined), [controller]);

    // Review progress — same hook and same persistence key as the pop-out review
    // window, so marking a file reviewed here shows up there and vice versa.
    const reviewProgressOptions = useMemo(
        () => (reviewPersistence ? { persistence: reviewPersistence } : undefined),
        [reviewPersistence],
    );
    const reviewProgress = usePrReviewProgress(headSha, reviewProgressOptions);
    const { markVisited, setLastSelectedFile, isReviewed, toggleReviewed } = reviewProgress;

    // Whatever file the diff pane is showing counts as visited (the inline tab
    // auto-selects the first file, so there is no "nothing selected" state to
    // wait for like the pop-out has). Wait for hydration first — the fetched
    // record replaces the sets wholesale, so marking before it lands would be
    // silently overwritten.
    const progressHydrated = reviewProgress.state.hydrated;
    useEffect(() => {
        if (!progressHydrated) return;
        if (activePath) markVisited(activePath);
        setLastSelectedFile(activePath || null);
    }, [activePath, progressHydrated, markVisited, setLastSelectedFile]);

    // Desktop renders the shared FileDiffPanel (full review chrome); mobile
    // keeps the slim viewer so the stacked layout stays light.
    const useSharedPanel = (!isMobile || !!contentSearchTarget) && !!diffSource && !!workspaceId;

    function renderDiff({ file, paths, select, target, toggleViewed }: ReviewFileRenderContext) {
        if (useSharedPanel && diffSource && workspaceId) {
            return <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" data-testid="pr-shared-diff-panel">
                <FileDiffPanel key={`pr-${diffSource.cacheKey}-${file.path}`} workspaceId={workspaceId}
                    attachmentDestinationId={attachmentDestinationId} filePath={file.path}
                    source={{ ...diffSource, files: paths, fetchFileList: undefined }} showSourceLabel={false} onNavigateToFile={select}
                    initialHunkTarget={target} contentSearchTarget={contentSearchTarget}
                    headerActions={<PrPopOutButton filePath={file.path} onPopOut={onPopOut} />}
                    isReviewed={isReviewed(file.path)} onToggleReviewed={toggleViewed} />
            </div>;
        }
        return <PrInlineDiffPanel key={file.path} filePath={file.path}
            diff={diffText ? extractFileDiffFromCombined(diffText, file.path) : null}
            hasFiles={files.length > 0} onPopOut={onPopOut} />;
    }
    return <div className="flex h-full min-h-0 min-w-0 flex-1" data-testid="pr-files-panel">
        <ReviewFiles identity={identity} files={files} defaultView="tree" selectedPath={activePath}
            onSelect={path => { setContentSearchTarget(undefined); setActivePath(path); }}
            contentSearch={controller && workspaceId ? { controller, onOpenMatch: (file, match) => setContentSearchTarget({ ...match, filePath: file.path }) } : undefined}
            reviewedFiles={reviewProgress.state.reviewedFiles} onToggleReviewed={toggleReviewed}
            rowDetails={file => !isReviewed(file.path)
                ? <PrReviewMark path={file.path} visitedFiles={reviewProgress.state.visitedFiles} />
                : null}
            renderFile={renderDiff}
            renderEmpty={<PrInlineDiffPanel filePath="" diff={null} hasFiles={files.length > 0} onPopOut={onPopOut} />} />
    </div>;
}

/** "Pop out" action — shared by the slim inline header and FileDiffPanel's header slot. */
function PrPopOutButton({ filePath, onPopOut }: { filePath: string; onPopOut?: (filePath: string) => void }) {
    if (!onPopOut || !filePath) return null;
    return (
        <button
            type="button"
            onClick={() => onPopOut(filePath)}
            title="Open this file in the pop-out review window"
            className="inline-flex h-5 shrink-0 items-center gap-1 rounded border border-gray-300 bg-white px-1.5 text-[10px] font-semibold uppercase leading-none text-gray-600 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
            data-testid="pr-diff-popout"
        >
            ⧉ Pop out
        </button>
    );
}

// ── Inline diff panel ────────────────────────────────────────────────

interface PrInlineDiffPanelProps {
    /** Path of the currently selected file (drives the diff shown). */
    filePath: string;
    /** Per-file diff slice for the selected file, or null when unavailable. */
    diff: string | null;
    /** Whether the PR has any changed files (drives the empty-state copy). */
    hasFiles: boolean;
    onPopOut?: (filePath: string) => void;
}

/**
 * Slim right-hand panel — the mobile / no-source fallback. Renders the
 * selected file's diff with the shared {@link SideBySideDiffViewer} sliced from
 * the combined diff, so the stacked mobile layout stays light and needs no
 * per-file fetch. Desktop uses {@link FileDiffPanel} instead.
 */
function PrInlineDiffPanel({ filePath, diff, hasFiles, onPopOut }: PrInlineDiffPanelProps) {
    const viewerRef = useRef<UnifiedDiffViewerHandle>(null);
    const scrollContainerRef = useRef<HTMLDivElement>(null);
    // Search scope is exactly what the viewer rendered for the selected file —
    // `onLinesReady` reports that model, so the "N of M" count always matches
    // what the user can see.
    const [diffLines, setDiffLines] = useState<DiffLine[]>([]);

    const scrollActiveMatchIntoView = useCallback((lineIndex: number) => {
        viewerRef.current?.scrollLineIntoView(lineIndex);
    }, []);
    const find = useDiffFind(diffLines, scrollActiveMatchIntoView);
    useDiffFindShortcut(scrollContainerRef, find.openFind);

    return (
        <div
            className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[5px] border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-900"
            data-testid="pr-diff-panel"
        >
            <header className="flex min-h-[30px] shrink-0 items-center justify-between gap-1.5 border-b border-gray-200 bg-gray-50 px-2 py-1 dark:border-gray-700 dark:bg-gray-800/60">
                <span
                    className="min-w-0 truncate font-mono text-[12px] text-gray-700 dark:text-gray-300"
                    title={filePath || undefined}
                    data-testid="pr-diff-panel-path"
                >
                    {filePath || 'Diff'}
                </span>
                <PrPopOutButton filePath={filePath} onPopOut={onPopOut} />
            </header>
            <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
                {/* ── In-diff find widget (Ctrl/Cmd+F) ── */}
                {find.open && diff && (
                    <DiffFindWidget
                        query={find.query}
                        caseSensitive={find.caseSensitive}
                        matchCount={find.matchCount}
                        activeIndex={find.activeIndex}
                        onQueryChange={find.setQuery}
                        onToggleCaseSensitive={find.toggleCaseSensitive}
                        onNext={find.goToNext}
                        onPrev={find.goToPrev}
                        onClose={find.closeFind}
                    />
                )}
                <div
                    ref={scrollContainerRef}
                    className="min-h-0 min-w-0 flex-1 overflow-auto p-1.5 outline-none"
                    data-testid="pr-diff-panel-scroll"
                    tabIndex={-1}
                >
                    {diff ? (
                        <SideBySideDiffViewer
                            ref={viewerRef}
                            diff={diff}
                            fileName={filePath}
                            showLineNumbers
                            onLinesReady={setDiffLines}
                            matchRangesByLine={find.matchRangesByLine}
                            data-testid="pr-inline-diff"
                        />
                    ) : (
                        <div
                            className="flex h-full items-center justify-center px-3 py-6 text-center text-[12px] text-gray-500 dark:text-gray-400"
                            data-testid="pr-diff-panel-empty"
                        >
                            {hasFiles
                                ? 'Select a file to view its diff.'
                                : 'No file changes in this pull request.'}
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}

// ── File list views ─────────────────────────────────────────────────

/**
 * Reviewed / visited mark for a file row — mirrors the pop-out file panel's
 * indicator (✓ reviewed, • visited-but-not-reviewed, nothing otherwise).
 */
function PrReviewMark({ path, visitedFiles }: { path: string; visitedFiles: ReadonlySet<string> }) {
    return visitedFiles.has(path) ? <span className="shrink-0 text-[11px] text-gray-400" title="Visited (not reviewed)"
        data-testid={`pr-file-visited-${path}`}>•</span> : null;
}
