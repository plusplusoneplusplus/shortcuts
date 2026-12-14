/**
 * RalphStartPanel — shown below a completed grilling-phase process,
 * or when a goal.md / *.goal.md file was created during the conversation.
 *
 * Source of the goal spec (independent of endpoint):
 * - **File-based:** when `goalFilePath` is set, reads the goal spec from that
 *   file via `/api/fs/blob`. This is preferred whenever a goal file exists,
 *   because the file is the authoritative spec — the last assistant turn is
 *   often a short synthesis/confirmation that drops detail.
 * - **Turn-based fallback:** when no `goalFilePath` is provided, extracts the
 *   goal spec from the last assistant turn (looking for a `## Goal` block).
 *
 * Endpoint (independent of source):
 * - When `useLaunchEndpoint` is true, posts to `/api/ralph-launch` (mints a
 *   fresh Ralph session — used when a goal file was authored outside any
 *   grilling-phase process).
 * - Otherwise, posts to `/api/processes/:id/ralph-start` (continues a
 *   completed grilling-phase process).
 */
import { useState, useEffect, useRef } from 'react';
import type { RalphSessionRecord } from '@plusplusoneplusplus/coc-client';
import { useCocClient } from '../../repos/cloneRouting';
import { cn } from '../../ui/cn';
import type { ClientConversationTurn } from '../../types/dashboard';
import { ModalJobAiControls, useModalJobAiSelection } from '../../shared/ModalJobAiControls';
import {
    getRalphExecutionRepoApiBase,
    getRalphExecutionRepoSourceApiBase,
    isLocalRalphRepoGroupSource,
    isSameRalphExecutionTarget,
    RalphExecutionRepoSelector,
    type RalphExecutionRepoSource,
    useRalphExecutionRepoTargets,
} from '../../shared/RalphExecutionRepoSelector';
import {
    WorktreeLaunchControls,
    useWorktreeLaunchControls,
    useWorktreeCapability,
} from '../../shared/WorktreeLaunchControls';
import { isGitWorktreeExecutionEnabled } from '../../utils/config';
import { useRalphSessionView } from './useRalphSessionView';
import { chatSettings } from '../../api/chatSettings';

/**
 * Pointer persisted onto the **source** chat's process metadata
 * (`metadata.ralphLaunchedSession`) after a direct goal.md launch. It lets the
 * banner recover and re-render the launched session's live state when the
 * source chat is reopened — including after a reload and when the run targets a
 * different/remote repo than the source chat.
 */
export interface RalphLaunchedSession {
    sessionId: string;
    /** Execution target workspace (where the Ralph session record lives). */
    workspaceId: string;
    /** The running execution process id the status link opens. */
    executionProcessId: string;
    launchedAt: string;
}

export interface RalphStartPanelProps {
    approvedGoalSpec?: string;
    approvedTargetKey?: string;
    goalRevision?: string;
    processId: string;
    workspaceId?: string;
    /** Clone-qualified dashboard identity for the source workspace. */
    sourceSelectionId?: string;
    /** Pop-out fallback when the initiating window carries only a clone URL. */
    sourceBaseUrl?: string;
    turns: ClientConversationTurn[];
    onStarted: (newProcessId: string, workspaceId?: string) => void;
    /**
     * Optional path to a goal spec file. When set, the panel loads the goal
     * text from this file instead of extracting it from the conversation
     * turns. Independent of which endpoint is called.
     */
    goalFilePath?: string;
    /**
     * When true, confirm posts to `/api/ralph-launch` (mints a fresh session).
     * When false/unset, confirm posts to `/api/processes/:id/ralph-start`
     * (continues the referenced grilling-phase process). Default: false.
     */
    useLaunchEndpoint?: boolean;
    /**
     * Pointer (from the source chat's `metadata.ralphLaunchedSession`) to the
     * most recently launched session. When present and readable, the banner
     * shows that session's live state alongside Start Ralph. Path 2 only.
     */
    launchedSession?: RalphLaunchedSession;
}

/**
 * Map a launched session's record to the slim banner status. Executing shows
 * the iteration count; terminal collapses the various terminal reasons into the
 * three outcome buckets named in the spec (complete / failed / cancelled).
 */
function deriveLaunchedStatus(record: RalphSessionRecord): { label: string; iteration?: string } {
    if (record.phase !== 'complete') {
        return { label: 'Ralph executing', iteration: `${record.currentIteration}/${record.maxIterations}` };
    }
    if (record.terminalReason === 'RALPH_COMPLETE') return { label: 'Ralph complete' };
    if (record.terminalReason === 'CANCELLED') return { label: 'Ralph cancelled' };
    return { label: 'Ralph failed' };
}

/** Extract goal spec from last assistant turn: find block starting with ## Goal, or use full content. */
function extractGoalSpec(turns: ClientConversationTurn[]): string {
    const lastAssistant = [...turns].reverse().find(t => t.role === 'assistant');
    if (!lastAssistant) return '';
    const content = typeof lastAssistant.content === 'string' ? lastAssistant.content : '';
    const goalIdx = content.indexOf('## Goal');
    if (goalIdx >= 0) return content.slice(goalIdx).trim();
    return content.trim();
}

function renderRalphGlyph() {
    return (
        <span
            className="shrink-0 inline-flex h-[18px] w-[18px] items-center justify-center rounded-md bg-purple-600 text-white dark:bg-purple-500"
            aria-hidden="true"
        >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M13.4 8a5.4 5.4 0 1 1-1.58-3.82" />
                <path d="M13.4 2.8v3.5H9.9" />
                <path d="M2.6 8a5.4 5.4 0 0 1 9.22-3.82" />
                <path d="M2.6 13.2V9.7h3.5" />
            </svg>
        </span>
    );
}

export function RalphStartPanel({
    goalRevision,
    approvedGoalSpec,
    approvedTargetKey,
    processId,
    workspaceId,
    sourceSelectionId,
    sourceBaseUrl,
    turns,
    onStarted,
    goalFilePath,
    useLaunchEndpoint,
    launchedSession,
}: RalphStartPanelProps) {
    const [open, setOpen] = useState(false);
    const source: RalphExecutionRepoSource = {
        workspaceId,
        selectionId: sourceSelectionId,
        baseUrl: sourceBaseUrl,
    };
    const repoSelection = useRalphExecutionRepoTargets({ open, source });
    const selectedWorkspaceId = repoSelection.selectedTarget?.workspaceId ?? workspaceId;
    const aiSelection = useModalJobAiSelection({ workspaceId: selectedWorkspaceId, mode: 'ralph' });
    useEffect(() => {
        if (open && approvedTargetKey && repoSelection.targets.some(target => target.key === approvedTargetKey)) {
            repoSelection.setSelectedKey(approvedTargetKey);
        }
    }, [open, approvedTargetKey, repoSelection.targets]);
    const [goalSpec, setGoalSpec] = useState('');
    const [starting, setStarting] = useState(false);
    const admissionInFlight = useRef(false);
    const ownerKey = JSON.stringify([processId, workspaceId, sourceSelectionId, sourceBaseUrl]);
    const ownerRef = useRef(ownerKey);
    ownerRef.current = ownerKey;
    const [error, setError] = useState<string | null>(null);
    const [loadingFile, setLoadingFile] = useState(false);
    const worktreeFeatureEnabled = isGitWorktreeExecutionEnabled();
    const worktree = useWorktreeLaunchControls({ open });
    const selectedTargetApiBase = repoSelection.selectedTarget
        ? getRalphExecutionRepoApiBase(repoSelection.selectedTarget)
        : undefined;
    const worktreeSupported = useWorktreeCapability(selectedTargetApiBase, { enabled: worktreeFeatureEnabled });

    // Route source metadata persistence from the exact resolved target. A local
    // source deliberately uses the page-origin client, while a remote source
    // carries its URL directly instead of depending on the clone registry.
    const sourceClientRef = repoSelection.sourceTarget?.local
        ? undefined
        : repoSelection.sourceTarget?.baseUrl
            ? { id: workspaceId, baseUrl: repoSelection.sourceTarget.baseUrl, remote: {} }
            : sourceBaseUrl
                ? { id: workspaceId, baseUrl: sourceBaseUrl, remote: {} }
                : undefined;
    const sourceClient = useCocClient(sourceClientRef);
    const canPersistSourceMetadata = repoSelection.sourceTarget?.local === true
        || isLocalRalphRepoGroupSource(source)
        || !!sourceClientRef;
    // Reflect the just-launched session immediately (local-state wins over the
    // persisted prop so the banner is correct even before metadata round-trips
    // and regardless of whether navigation later happens). Latest launch only.
    const [localLaunched, setLocalLaunched] = useState<RalphLaunchedSession | undefined>(undefined);
    useEffect(() => {
        setLocalLaunched(undefined);
        setOpen(false);
        setGoalSpec('');
        setError(null);
        setLoadingFile(false);
    }, [ownerKey]);
    const effectiveLaunched = localLaunched ?? launchedSession;
    // Read the launched session's live state from the TARGET repo's server,
    // routed remote-safely inside the hook via getCocClientForWorkspace.
    const { view: launchedView } = useRalphSessionView(
        effectiveLaunched?.workspaceId ?? '',
        effectiveLaunched?.sessionId ?? null,
    );

    async function handleOpen() {
        setError(null);
        setOpen(true);
        if (approvedGoalSpec) {
            setGoalSpec(approvedGoalSpec);
        } else if (goalFilePath) {
            // File-based flow: fetch goal content from disk
            setLoadingFile(true);
            try {
                const sourceApiBase = getRalphExecutionRepoSourceApiBase(source, repoSelection.sourceTarget);
                if (!sourceApiBase) {
                    throw new Error(
                        repoSelection.sourceWarning
                        ?? 'The source workspace is unavailable. Reconnect it before reading the goal file.',
                    );
                }
                const resp = await fetch(
                    `${sourceApiBase}/fs/blob?path=${encodeURIComponent(goalFilePath)}`,
                );
                if (!resp.ok) throw new Error(`Failed to read goal file (HTTP ${resp.status})`);
                const data = await resp.json();
                if (ownerRef.current === ownerKey) setGoalSpec(typeof data.content === 'string' ? data.content : '');
            } catch (err) {
                if (ownerRef.current === ownerKey) {
                    setError(err instanceof Error ? err.message : 'Failed to read goal file');
                    setGoalSpec('');
                }
            } finally {
                if (ownerRef.current === ownerKey) setLoadingFile(false);
            }
        } else {
            // Turn-based flow: extract from last assistant turn
            setGoalSpec(extractGoalSpec(turns));
        }
    }

    async function handleConfirm() {
        if (admissionInFlight.current) return;
        const trimmed = goalSpec.trim();
        if (!trimmed) { setError('Goal spec cannot be empty.'); return; }
        const selectedTarget = repoSelection.selectedTarget;
        if (!selectedTarget) { setError('Choose a repository before starting Ralph.'); return; }
        admissionInFlight.current = true;
        setStarting(true);
        setError(null);
        try {
            // Endpoint is controlled by `useLaunchEndpoint`, independent of
            // whether the goal came from a file. Grilling-phase callers pass a
            // `goalFilePath` to load the file's content but keep the
            // ralph-start endpoint so the existing process/session is reused.
            const sameSourceTarget = isSameRalphExecutionTarget(repoSelection.sourceTarget, selectedTarget);
            const targetApiBase = getRalphExecutionRepoApiBase(selectedTarget);
            const url = useLaunchEndpoint || !sameSourceTarget
                ? `${targetApiBase}/ralph-launch`
                : `${targetApiBase}/processes/${encodeURIComponent(processId)}/ralph-start`;
            const resolvedAi = aiSelection.resolved;
            const config: Record<string, unknown> = {};
            if (resolvedAi.model) config.model = resolvedAi.model;
            if (resolvedAi.reasoningEffort) config.reasoningEffort = resolvedAi.reasoningEffort;
            if (resolvedAi.effortTier) config.effortTier = resolvedAi.effortTier;
            const body: Record<string, unknown> = { goalSpec: trimmed, workspaceId: selectedTarget.workspaceId };
            if (goalRevision) body.goalRevision = goalRevision;
            if (resolvedAi.provider) body.provider = resolvedAi.provider;
            if (resolvedAi.autoProviderRouting) body.autoProviderRouting = true;
            if (Object.keys(config).length > 0) body.config = config;
            if (worktree.request) body.worktree = worktree.request;
            const crossOwnerApproval = goalRevision && !useLaunchEndpoint && !sameSourceTarget;
            const sourceApiBase = crossOwnerApproval
                ? getRalphExecutionRepoSourceApiBase(source, repoSelection.sourceTarget) : undefined;
            const approvalUrl = sourceApiBase
                ? `${sourceApiBase}/processes/${encodeURIComponent(processId)}/ralph-start/approval` : undefined;
            if (crossOwnerApproval) {
                if (!approvalUrl) throw new Error('The grilling owner is unavailable; reconnect before Start');
                const capability = await fetch(`${targetApiBase}/ralph-launch/capabilities`);
                const support = capability.ok ? await capability.json() : undefined;
                if (support?.version !== 1 || support.approvedStart !== true) {
                    throw new Error('The execution server does not support native Ralph Start admission; no launch was attempted');
                }
                if (ownerRef.current !== ownerKey) return;
                const approval = await fetch(approvalUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ targetKey: selectedTarget.key, goalSpec: trimmed, goalRevision }) });
                const receipt = await approval.json();
                if (!approval.ok) throw new Error(receipt.error ?? 'Start approval rejected');
                if (receipt.execution) {
                    if (ownerRef.current === ownerKey) {
                        onStarted(receipt.execution.processId, receipt.execution.workspaceId);
                        setOpen(false);
                    }
                    return;
                }
                body.requestId = receipt.requestId;
                if (selectedTarget.serverId === repoSelection.sourceTarget?.serverId) body.spawnedFromProcessId = processId;
            }
            if (ownerRef.current !== ownerKey) return;
            const resp = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            if (!resp.ok) {
                const text = await resp.text();
                let msg = text;
                try {
                    const parsed = JSON.parse(text);
                    if (parsed?.error) msg = parsed.error;
                } catch { /* use raw text */ }
                throw new Error(msg || `HTTP ${resp.status}`);
            }
            const result = await resp.json();
            if (crossOwnerApproval && approvalUrl) {
                const accepted = await fetch(approvalUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ action: 'admitted', requestId: body.requestId, execution: {
                        workspaceId: selectedTarget.workspaceId, sessionId: result.sessionId,
                        processId: result.processId, remote: selectedTarget.serverId !== repoSelection.sourceTarget?.serverId,
                    } }) });
                if (!accepted.ok) throw new Error('Execution was admitted, but source tracking could not be saved. Reopen this review to recover the same admission; do not launch another job.');
            }

            // Any launch that hits `/ralph-launch` mints a fresh session and
            // returns its id — this covers both the direct launch path
            // (`useLaunchEndpoint`) and a grilling-phase launch into a target
            // that differs from the source chat (`!sameSourceTarget`, e.g. an
            // SSH remote repo). Persist a pointer onto the SOURCE chat's process
            // metadata so the banner can recover/track this session on reopen +
            // reload, then reflect it locally right away (latest-only).
            // Best-effort: a failed patch must not block navigation.
            if ((useLaunchEndpoint || !sameSourceTarget) && result?.sessionId) {
                const pointer: RalphLaunchedSession = {
                    sessionId: result.sessionId,
                    workspaceId: selectedTarget.workspaceId,
                    executionProcessId: result.processId,
                    launchedAt: new Date().toISOString(),
                };
                if (canPersistSourceMetadata) {
                    try {
                        await chatSettings(sourceClient).patchMetadata(processId, {
                            set: { ralphLaunchedSession: pointer },
                        });
                    } catch (persistErr) {
                        console.warn('Failed to persist ralphLaunchedSession pointer:', persistErr);
                    }
                }
                if (ownerRef.current === ownerKey) setLocalLaunched(pointer);
            }
            if (ownerRef.current === ownerKey) {
                onStarted(result.processId, selectedTarget.workspaceId);
                setOpen(false);
            }
        } catch (err) {
            if (ownerRef.current === ownerKey) setError(err instanceof Error ? err.message : 'Failed to start Ralph');
        } finally {
            admissionInFlight.current = false;
            setStarting(false);
        }
    }

    const goalFileName = goalFilePath
        ? goalFilePath.replace(/^.*[/\\]/, '')
        : undefined;

    if (!open) {
        const bannerText = goalFileName
            ? `Goal spec: ${goalFileName}`
            : 'Goal spec ready for execution';

        // Native admissions retain their identity even when the target is
        // unreachable. Legacy goal launches can still open another review.
        if (effectiveLaunched && (launchedView?.record || approvedGoalSpec)) {
            const status = launchedView?.record ? deriveLaunchedStatus(launchedView.record) : { label: 'Ralph admitted', iteration: undefined };
            return (
                <div className="border-t border-[#e0e0e0] dark:border-[#3c3c3c] px-4 py-2" data-testid="ralph-start-banner">
                    <div className="flex items-center gap-2 text-xs text-[#1f2328] dark:text-[#c9d1d9]">
                        {renderRalphGlyph()}
                        <button
                            type="button"
                            data-testid="ralph-launched-link"
                            onClick={() => onStarted(effectiveLaunched.executionProcessId, effectiveLaunched.workspaceId)}
                            className="min-w-0 flex-1 truncate text-left font-medium text-purple-700 hover:underline dark:text-purple-300"
                            title="Open the running Ralph execution"
                        >
                            <span data-testid="ralph-launched-status">
                                {status.label}
                                {status.iteration ? ` — iteration ${status.iteration}` : ''}
                            </span>
                        </button>
                        {!approvedGoalSpec && <button
                            type="button"
                            data-testid="ralph-start-btn"
                            onClick={handleOpen}
                            className="shrink-0 inline-flex h-[22px] items-center rounded-md bg-purple-600 px-2 text-[11px] font-medium text-white hover:bg-purple-700 dark:bg-purple-500 dark:hover:bg-purple-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-500/40"
                        >
                            Start Ralph
                        </button>}
                    </div>
                </div>
            );
        }

        return (
            <div className="border-t border-[#e0e0e0] dark:border-[#3c3c3c] px-4 py-2" data-testid="ralph-start-banner">
                <button
                    type="button"
                    data-testid="ralph-start-btn"
                    onClick={handleOpen}
                    className={cn(
                        'group flex w-full items-center gap-2 rounded-lg border border-[#d0d7de] bg-[#f6f8fa] px-3 py-1.5 text-left text-xs',
                        'text-[#1f2328] transition-colors hover:border-purple-300 hover:bg-purple-50/60',
                        'dark:border-[#3c3c3c] dark:bg-[#161b22] dark:text-[#c9d1d9] dark:hover:border-purple-500/60 dark:hover:bg-purple-500/10',
                        'focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-500/40',
                    )}
                >
                    {renderRalphGlyph()}
                    <span className="shrink-0 font-semibold">Ralph ready</span>
                    <span
                        className="min-w-0 flex-1 truncate text-[#57606a] dark:text-[#8b949e]"
                        data-testid="ralph-start-description"
                        title={bannerText}
                    >
                        {bannerText}
                    </span>
                    <span className="shrink-0 inline-flex h-[22px] items-center rounded-md bg-purple-600 px-2 text-[11px] font-medium text-white group-hover:bg-purple-700 dark:bg-purple-500 dark:group-hover:bg-purple-400">
                        Start Ralph
                    </span>
                </button>
            </div>
        );
    }

    return (
        <div className="border-t border-[#e0e0e0] dark:border-[#3c3c3c] px-4 py-3 space-y-2" data-testid="ralph-start-panel">
            <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-[#1e1e1e] dark:text-[#cccccc]">
                    🔄 Review Goal Spec
                </h3>
                <button
                    type="button"
                    onClick={() => setOpen(false)}
                    className="text-xs text-[#848484] hover:text-[#1e1e1e] dark:hover:text-[#cccccc]"
                    aria-label="Cancel"
                >
                    ✕
                </button>
            </div>
            <p className="text-xs text-[#848484]">
                Edit the goal spec below, then click <strong>Confirm &amp; Start</strong> to begin the Ralph execution loop.
            </p>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:gap-4">
                <div className="flex-1 min-w-0">
                    <RalphExecutionRepoSelector
                        groups={repoSelection.groups}
                        loading={repoSelection.loading}
                        loadError={repoSelection.loadError}
                        warnings={repoSelection.warnings}
                        sourceWarning={repoSelection.sourceWarning}
                        selectedKey={repoSelection.selectedKey}
                        onSelectedKeyChange={repoSelection.setSelectedKey}
                        disabled={starting || loadingFile || !!approvedTargetKey}
                        testIdPrefix="ralph-start"
                    />
                </div>
                <div className="flex-1 min-w-0">
                    <div className="block text-xs text-[#848484] mb-1">
                        Agent:
                    </div>
                    <ModalJobAiControls
                        selection={aiSelection}
                        disabled={starting || loadingFile}
                        testIdPrefix="ralph-start"
                    />
                </div>
            </div>
            <WorktreeLaunchControls
                available={worktreeFeatureEnabled}
                supported={worktreeSupported}
                isGitRepo={repoSelection.selectedTarget?.isGitRepo}
                enabled={worktree.enabled}
                onEnabledChange={worktree.setEnabled}
                baseRef={worktree.baseRef}
                onBaseRefChange={worktree.setBaseRef}
                disabled={starting || loadingFile}
                testIdPrefix="ralph-start"
            />
            <textarea
                data-testid="ralph-goal-spec-input"
                value={goalSpec}
                onChange={e => setGoalSpec(e.target.value)}
                disabled={starting || loadingFile}
                rows={10}
                className="w-full rounded-md border border-[#d0d0d0] dark:border-[#4a4a4a] bg-white dark:bg-[#1e1e1e] text-sm text-[#1e1e1e] dark:text-[#cccccc] p-2 font-mono resize-y focus:outline-none focus:ring-2 focus:ring-purple-500/30"
                placeholder={loadingFile ? 'Loading goal file…' : '## Goal\n...'}
            />
            {error && <p className="text-xs text-[#f14c4c]" data-testid="ralph-start-error">{error}</p>}
            <div className="flex items-center gap-2">
                <button
                    type="button"
                    data-testid="ralph-confirm-start-btn"
                    onClick={handleConfirm}
                    disabled={starting || loadingFile || repoSelection.loading || !repoSelection.selectedTarget}
                    className={cn(
                        'inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium text-white transition-colors',
                        starting || loadingFile || repoSelection.loading || !repoSelection.selectedTarget
                            ? 'bg-purple-400 cursor-not-allowed'
                            : 'bg-purple-600 hover:bg-purple-700',
                    )}
                >
                    {starting ? '⏳ Starting…' : '✓ Confirm & Start'}
                </button>
                <button
                    type="button"
                    onClick={() => setOpen(false)}
                    disabled={starting}
                    className="text-sm text-[#5a5a5a] dark:text-[#999] hover:text-[#1e1e1e] dark:hover:text-[#ccc]"
                >
                    Cancel
                </button>
            </div>
        </div>
    );
}
