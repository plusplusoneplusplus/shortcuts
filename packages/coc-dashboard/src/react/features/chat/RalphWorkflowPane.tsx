/**
 * RalphWorkflowPane — right-pane visualization of a Ralph session journal.
 *
 * Renders the iteration timeline alongside the raw session file browser. Data
 * fetching and URL routing stay in the container/router layers.
 */

import type React from 'react';
import { useEffect, useState } from 'react';
import { cn } from '../../ui/cn';
import { formatRelativeTime } from '../../utils/format';
import { MarkdownView } from '../../shared/MarkdownView';
import { renderMarkdown } from '../../../shared/markdown/renderMarkdown';
import type {
    CleanupWorktreeResponse,
    ParsedProgressSection,
    RalphContinueRequest,
    RalphFinalCheckRecord,
    RalphResumeAiDefaults,
    RalphResumeRequest,
    RalphLoopRecord,
    RalphSessionFile,
    RalphSessionRecord,
    RalphSubmitRecord,
    RalphTerminalReason,
    WorktreeMetadata,
} from '@plusplusoneplusplus/coc-client';
import { RalphWorkflowNode } from './RalphWorkflowNode';
import { RalphFinalCheckNode } from './RalphFinalCheckNode';
import { RalphSubmitNode } from './RalphSubmitNode';
import { RalphAwaitingInputNode, type RalphInputAnswer } from './RalphAwaitingInputNode';
import { WorktreeChip } from '../../shared/WorktreeChip';
import { useCocClient } from '../../repos/cloneRouting';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { RALPH_MULTI_LOOP } from '../../featureFlags';
import { ModalJobAiControls, type ResolvedModalJobAiSelection, useModalJobAiSelection } from '../../shared/ModalJobAiControls';
import { gitApi } from '../../api/git';

/** Combined view fetched from the server. */
export interface RalphSessionView {
    record: RalphSessionRecord;
    sections: ParsedProgressSection[];
    files?: RalphSessionFile[];
    resumeDefaults?: RalphResumeAiDefaults;
    /** True when a queued/running Ralph task still exists for this session. */
    hasInFlightTask?: boolean;
}

export interface RalphWorkflowPaneProps {
    workspaceId: string;
    sessionId: string;
    /** When undefined the pane shows a loading state. When `null` an empty
     *  state ("session not found"). */
    view: RalphSessionView | null | undefined;
    /** Click handler for an iteration node — wired to the chat detail
     *  switch in commit 7. */
    onSelectIteration?: (iteration: number) => void;
    /** The iteration whose chat the main pane shows; highlighted in the list. */
    selectedIteration?: number | null;
    /** Click handler for a final-check node — called with the recorded
     *  final-check `processId` so the host can open that chat process. */
    onSelectFinalCheck?: (processId: string) => void;
    /** Click handler for a PR-submit node — called with the recorded
     *  submit `processId` so the host can open that chat process. */
    onSelectSubmit?: (processId: string) => void;
    /** Override the Submit PR handler (used by tests). When omitted, calls
     *  `workspaces.submitRalphPr` on the selected clone's server directly. */
    onSubmitPr?: () => Promise<void>;
    onClose?: () => void;
    /** Override clock for tests. */
    now?: number;
    /** Default additional iterations applied when the user clicks "Continue loop"
     *  without providing an explicit override. Falls back to 20. */
    continueDefaultIterations?: number;
    /** Override the continue handler (used by tests). */
    onContinue?: (additionalIterations: number, aiSelection?: ResolvedModalJobAiSelection) => Promise<void>;
    /** Default additional iterations for "New Loop". Falls back to continueDefaultIterations or 20. */
    newLoopDefaultIterations?: number;
    /** Override the new-loop handler (used by tests). When omitted, falls back to the API call. */
    onNewLoop?: (newGoal: string, additionalIterations: number) => Promise<void>;
    /** Override the resume handler (used by tests). When omitted, calls the API directly. */
    onResume?: (aiSelection?: ResolvedModalJobAiSelection) => Promise<void>;
    /** Optional file name decoded from the Ralph session deep-link. */
    selectedFileName?: string;
    /** Called when the user selects a session file. Router wiring is owned by the deep-link slice. */
    onSelectFile?: (fileName: string) => void;
    /**
     * Override the worktree cleanup handler (used by tests). When omitted, the
     * pane calls `git.cleanupWorktree` on the selected clone's server directly.
     */
    onCleanupWorktree?: (worktreeId: string) => Promise<CleanupWorktreeResponse>;
    /**
     * Override the awaiting-input answer handler (used by tests / the
     * container). When omitted, calls `workspaces.submitRalphInput` directly.
     */
    onSubmitInput?: (answers: RalphInputAnswer[], note: string | undefined) => Promise<void>;
    /** Override the "Stop session" handler. When omitted, calls `workspaces.stopRalphSession`. */
    onStopSession?: () => Promise<void>;
}

const PHASE_BADGE: Record<RalphSessionRecord['phase'], { label: string; cls: string }> = {
    grilling: { label: 'Clarifying', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200' },
    executing: { label: 'Executing', cls: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-200' },
    'awaiting-input': { label: 'Awaiting input', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200' },
    complete: { label: 'Complete', cls: 'bg-zinc-200 text-zinc-700 dark:bg-zinc-700 dark:text-zinc-200' },
};

const TERMINAL_LABEL: Record<RalphTerminalReason, string> = {
    RALPH_COMPLETE: 'Completed',
    MANUAL_VERIFICATION_ONLY: 'Manual verification needed',
    CAP_REACHED: 'Iteration cap reached',
    CANCELLED: 'Cancelled',
    NO_SIGNAL: 'Stopped — no signal',
    USER_STOPPED: 'Stopped by user',
};

/**
 * Client-side mirror of the server's `RALPH_RESUME_HARD_CAP`. The route
 * re-validates, so this only saves a round-trip on obviously bad input.
 */
const RALPH_MAX_ITERATIONS_CAP = 500;

function singleLine(s: string, max = 140): string {
    const flat = s.replace(/\s+/g, ' ').trim();
    return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}

function isMarkdownSessionFile(name: string): boolean {
    const lower = name.toLowerCase();
    return lower.endsWith('.md') || lower.endsWith('.markdown');
}

function isJsonSessionFile(name: string): boolean {
    return name.toLowerCase().endsWith('.json');
}

interface SessionFileText {
    content: string;
    warning?: string;
}

function formatSessionFileText(file: RalphSessionFile): SessionFileText {
    if (!isJsonSessionFile(file.name)) {
        return { content: file.content };
    }

    try {
        return { content: JSON.stringify(JSON.parse(file.content), null, 2) };
    } catch (err) {
        if (err instanceof SyntaxError) {
            return {
                content: file.content,
                warning: 'Invalid JSON; showing raw text.',
            };
        }
        throw err;
    }
}

export function buildRalphResumeRequest(
    selection: ResolvedModalJobAiSelection | undefined,
): RalphResumeRequest | undefined {
    if (!selection) {
        return undefined;
    }
    const config: NonNullable<RalphResumeRequest['config']> = {};
    if (selection.model) config.model = selection.model;
    if (selection.reasoningEffort) config.reasoningEffort = selection.reasoningEffort;
    if (selection.effortTier) config.effortTier = selection.effortTier;

    const request: RalphResumeRequest = {};
    if (selection.provider) request.provider = selection.provider;
    if (selection.autoProviderRouting) request.autoProviderRouting = true;
    if (Object.keys(config).length > 0) request.config = config;

    return Object.keys(request).length > 0 ? request : undefined;
}

export function buildRalphContinueRequest(
    additionalIterations: number,
    selection: ResolvedModalJobAiSelection | undefined,
): RalphContinueRequest {
    const request: RalphContinueRequest = { additionalIterations };
    const ai = buildRalphResumeRequest(selection);
    if (ai?.provider) request.provider = ai.provider;
    if (ai?.config) request.config = ai.config;
    if (ai?.autoProviderRouting) request.autoProviderRouting = ai.autoProviderRouting;
    return request;
}

function hasRecoverableAiDefaults(defaults: RalphResumeAiDefaults | undefined): boolean {
    return Boolean(
        defaults?.provider
            || defaults?.model
            || defaults?.reasoningEffort
            || defaults?.effortTier
            || defaults?.autoProviderRouting,
    );
}

interface RalphSessionFileBrowserProps {
    sessionId: string;
    files: RalphSessionFile[];
    selectedFileName?: string;
    onSelectFile?: (fileName: string) => void;
}

function RalphSessionFileBrowser(props: RalphSessionFileBrowserProps): React.ReactElement {
    const { sessionId, files, selectedFileName: selectedFileNameProp, onSelectFile } = props;
    const [localSelectedFileName, setLocalSelectedFileName] = useState<string | null>(selectedFileNameProp ?? null);
    // `null` means "follow the layout default" (expanded); a click pins it.
    // Collapsing only takes effect while stacked — side by side the files have
    // their own column and are never in the timeline's way.
    const [filesOpen, setFilesOpen] = useState<boolean | null>(null);
    const filesExpanded = filesOpen ?? true;

    useEffect(() => {
        setLocalSelectedFileName(selectedFileNameProp ?? null);
    }, [selectedFileNameProp, sessionId]);

    const selectedFile = files.find((file) => file.name === localSelectedFileName) ?? files[0] ?? null;
    const selectedText = selectedFile && !isMarkdownSessionFile(selectedFile.name)
        ? formatSessionFileText(selectedFile)
        : null;

    const handleSelectFile = (fileName: string) => {
        setLocalSelectedFileName(fileName);
        onSelectFile?.(fileName);
    };

    return (
        <section
            className={cn(
                // Stacked under the timeline the files get a height budget so a
                // long file cannot push the timeline off screen; side by side
                // they take a fixed share of the pane instead.
                'flex min-h-0 max-h-[45%] w-full flex-col border-t border-zinc-200 bg-zinc-50/70 dark:border-zinc-800 dark:bg-zinc-950',
                '[@container_ralph-pane_(min-width:900px)]:max-h-none [@container_ralph-pane_(min-width:900px)]:w-[58%] [@container_ralph-pane_(min-width:900px)]:border-l [@container_ralph-pane_(min-width:900px)]:border-t-0',
            )}
            data-testid="ralph-session-files"
            aria-label="Ralph session files"
        >
            <button
                type="button"
                onClick={() => setFilesOpen(!filesExpanded)}
                aria-expanded={filesExpanded}
                data-testid="ralph-session-files-toggle"
                className="flex w-full shrink-0 items-center justify-between border-b border-zinc-200 px-3 py-2 text-left hover:bg-zinc-100 dark:border-zinc-800 dark:hover:bg-zinc-900"
            >
                <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-zinc-600 dark:text-zinc-300">
                    <span aria-hidden className="text-[10px] text-zinc-400 dark:text-zinc-500">
                        {filesExpanded ? '\u25be' : '\u25b8'}
                    </span>
                    Session files
                </h3>
                <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                    {files.length} {files.length === 1 ? 'file' : 'files'}
                </span>
            </button>

            <div
                className={cn(
                    'flex min-h-0 flex-1 flex-col',
                    !filesExpanded && '[@container_ralph-pane_(max-width:899px)]:hidden',
                )}
                data-testid="ralph-session-files-body"
            >
            {files.length === 0 ? (
                <div
                    className="flex flex-1 items-center justify-center px-4 py-6 text-xs italic text-zinc-500 dark:text-zinc-400"
                    data-testid="ralph-session-files-empty"
                >
                    No session files available.
                </div>
            ) : (
                <div className="flex min-h-0 flex-1 flex-col [@container_ralph-pane_(min-width:560px)]:flex-row">
                    <nav
                        className={cn(
                            // Narrow, the list is a horizontal strip so file
                            // switching stays one click away without spending
                            // half the pane on a sidebar.
                            'shrink-0 overflow-x-auto border-b border-zinc-200 bg-white p-2 dark:border-zinc-800 dark:bg-zinc-950',
                            '[@container_ralph-pane_(min-width:560px)]:max-h-none [@container_ralph-pane_(min-width:560px)]:w-40 [@container_ralph-pane_(min-width:560px)]:overflow-x-hidden [@container_ralph-pane_(min-width:560px)]:overflow-y-auto [@container_ralph-pane_(min-width:560px)]:border-b-0 [@container_ralph-pane_(min-width:560px)]:border-r',
                            '[@container_ralph-pane_(min-width:900px)]:w-48',
                        )}
                        aria-label="Ralph session file list"
                        data-testid="ralph-session-file-list"
                    >
                        <ul className="flex flex-row gap-1 [@container_ralph-pane_(min-width:560px)]:flex-col">
                            {files.map((file) => {
                                const active = file.name === selectedFile?.name;
                                return (
                                    <li key={file.name}>
                                        <button
                                            type="button"
                                            onClick={() => handleSelectFile(file.name)}
                                            className={cn(
                                                'truncate whitespace-nowrap rounded px-2 py-1.5 text-left font-mono text-[11px] transition-colors',
                                                '[@container_ralph-pane_(min-width:560px)]:w-full',
                                                active
                                                    ? 'bg-violet-100 text-violet-800 ring-1 ring-violet-200 dark:bg-violet-900/40 dark:text-violet-100 dark:ring-violet-700'
                                                    : 'text-zinc-600 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-900',
                                            )}
                                            aria-current={active ? 'true' : undefined}
                                            data-testid="ralph-session-file-item"
                                        >
                                            {file.name}
                                        </button>
                                    </li>
                                );
                            })}
                        </ul>
                    </nav>

                    <div className="min-w-0 flex-1 overflow-auto bg-white p-3 dark:bg-zinc-950" data-testid="ralph-session-file-content">
                        {selectedFile && isMarkdownSessionFile(selectedFile.name) ? (
                            <MarkdownView html={renderMarkdown(selectedFile.content)} />
                        ) : selectedFile && selectedText ? (
                            <div className="flex min-h-full flex-col gap-2">
                                {selectedText.warning && (
                                    <p className="text-xs text-amber-700 dark:text-amber-300" data-testid="ralph-session-file-warning">
                                        {selectedText.warning}
                                    </p>
                                )}
                                <pre
                                    className="m-0 flex-1 whitespace-pre-wrap break-words rounded border border-zinc-200 bg-zinc-50 p-3 font-mono text-xs text-zinc-800 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100"
                                    data-testid="ralph-session-file-text"
                                >
                                    {selectedText.content}
                                </pre>
                            </div>
                        ) : (
                            <p className="text-xs italic text-zinc-500 dark:text-zinc-400">
                                Select a file to view its contents.
                            </p>
                        )}
                    </div>
                </div>
            )}
            </div>
        </section>
    );
}

export function RalphWorkflowPane(props: RalphWorkflowPaneProps): React.ReactElement {
    const {
        workspaceId,
        sessionId,
        view,
        onSelectIteration,
        selectedIteration = null,
        onSelectFinalCheck,
        onSelectSubmit,
        onSubmitPr,
        onClose,
        continueDefaultIterations = 20,
        onContinue,
        newLoopDefaultIterations,
        onNewLoop,
        onResume,
        selectedFileName,
        onSelectFile,
        onCleanupWorktree,
        onSubmitInput,
        onStopSession,
    } = props;

    // AC-07: Ralph continue/new-loop/resume target the selected clone's server.
    const cloneClient = useCocClient(workspaceId);

    const [continueState, setContinueState] = useState<'idle' | 'confirm' | 'submitting'>('idle');
    const [continueError, setContinueError] = useState<string | null>(null);

    // AC-06: worktree cleanup from the run-visibility chip. `worktreeCleaned`
    // holds the updated record after a successful cleanup so the chip flips to
    // `cleaned` without a refetch.
    const [worktreeCleaned, setWorktreeCleaned] = useState<WorktreeMetadata | null>(null);
    const [cleaningWorktree, setCleaningWorktree] = useState(false);
    const [worktreeCleanupError, setWorktreeCleanupError] = useState<string | null>(null);

    const [newLoopState, setNewLoopState] = useState<'idle' | 'confirm' | 'submitting'>('idle');
    const [newLoopGoal, setNewLoopGoal] = useState('');
    const [newLoopError, setNewLoopError] = useState<string | null>(null);

    const [resumeState, setResumeState] = useState<'idle' | 'confirm' | 'submitting'>('idle');
    const [resumeError, setResumeError] = useState<string | null>(null);

    const [submitPrPending, setSubmitPrPending] = useState(false);
    const [submitPrError, setSubmitPrError] = useState<string | null>(null);

    // AC-03: inline, session-scoped edit of the total iteration cap.
    //  - `capDraft` is the raw input text (kept as a string so a half-typed
    //    value isn't coerced mid-keystroke).
    //  - `capPending` holds a value parked behind the "this stops the loop"
    //    confirmation.
    //  - `capOverride` holds the cap returned by a successful POST so the
    //    header updates without waiting for a journal refetch; the effect
    //    below drops it once the fetched record catches up.
    const [capState, setCapState] = useState<'idle' | 'editing' | 'confirming' | 'submitting'>('idle');
    const [capDraft, setCapDraft] = useState('');
    const [capPending, setCapPending] = useState<number | null>(null);
    const [capError, setCapError] = useState<string | null>(null);
    const [capOverride, setCapOverride] = useState<number | null>(null);

    const fetchedMaxIterations = view ? view.record.maxIterations : undefined;
    useEffect(() => {
        setCapOverride(null);
        setCapState('idle');
        setCapPending(null);
        setCapDraft('');
        setCapError(null);
    }, [fetchedMaxIterations, sessionId]);

    const resumeDefaults = view && view !== null ? view.resumeDefaults : undefined;
    const resumeAiSelection = useModalJobAiSelection({
        workspaceId,
        mode: 'ralph',
        initialSelection: resumeDefaults,
    });
    const continueAiSelection = useModalJobAiSelection({
        workspaceId,
        mode: 'ralph',
        initialSelection: resumeDefaults,
    });

    if (view === undefined) {
        return (
            <div
                data-testid="ralph-workflow-pane-loading"
                className="flex h-full items-center justify-center text-sm text-zinc-500 dark:text-zinc-400"
            >
                Loading Ralph session…
            </div>
        );
    }

    if (view === null) {
        return (
            <div
                data-testid="ralph-workflow-pane-empty"
                className="flex h-full flex-col items-center justify-center gap-2 text-sm text-zinc-500 dark:text-zinc-400"
            >
                <p>Ralph session not found.</p>
                <p className="text-xs">Session id: <code className="font-mono">{sessionId}</code></p>
            </div>
        );
    }

    const { record, sections } = view;
    const phase = PHASE_BADGE[record.phase];
    const sectionByIter = new Map<number, ParsedProgressSection>();
    for (const s of sections) sectionByIter.set(s.iteration, s);

    const recordByIter = new Map<number, typeof record.iterations[number]>();
    for (const r of record.iterations) recordByIter.set(r.iteration, r);

    // Render one node per known iteration, in order. Use the union of both
    // sources so we don't drop nodes when only one side has the entry.
    const allIters = Array.from(new Set<number>([
        ...record.iterations.map(r => r.iteration),
        ...sections.map(s => s.iteration),
    ])).sort((a, b) => a - b);

    const isContinuable = record.phase === 'complete'
        && (record.terminalReason === 'CAP_REACHED'
            || record.terminalReason === 'NO_SIGNAL');

    const isRalphComplete = record.phase === 'complete'
        && record.terminalReason === 'RALPH_COMPLETE';

    // Submit PR is offered for ANY completed session regardless of terminal
    // reason. The button locks while a submit is queued/running (server also
    // guards with a 409) or while the request itself is in flight.
    const submits = record.submits ?? [];
    const hasActiveSubmit = submits.some(
        (s) => s.status === 'queued' || s.status === 'running',
    );
    const canSubmitPr = record.phase === 'complete';

    const handleSubmitPr = async () => {
        setSubmitPrPending(true);
        setSubmitPrError(null);
        try {
            if (onSubmitPr) {
                await onSubmitPr();
            } else {
                await cloneClient.workspaces.submitRalphPr(workspaceId, sessionId);
            }
        } catch (err) {
            setSubmitPrError(err instanceof Error ? err.message : String(err));
        } finally {
            setSubmitPrPending(false);
        }
    };

    // ── AC-03: total iteration cap editor ───────────────────────────────────
    // The cap is session-scoped: this writes only the session journal via the
    // max-iterations route, never the repo-level preference.
    const displayedMaxIterations = capOverride ?? record.maxIterations;
    const canEditMaxIterations = record.phase !== 'complete';

    const openCapEditor = () => {
        setCapError(null);
        setCapPending(null);
        setCapDraft(String(displayedMaxIterations));
        setCapState('editing');
    };

    const closeCapEditor = () => {
        setCapState('idle');
        setCapPending(null);
        setCapDraft('');
    };

    const submitCap = async (value: number) => {
        setCapState('submitting');
        setCapError(null);
        try {
            const res = await cloneClient.request<{ maxIterations?: number }>(
                `/workspaces/${encodeURIComponent(workspaceId)}/ralph-sessions/${encodeURIComponent(sessionId)}/max-iterations`,
                { method: 'POST', body: { maxIterations: value } },
            );
            setCapOverride(typeof res?.maxIterations === 'number' ? res.maxIterations : value);
            closeCapEditor();
        } catch (err) {
            // Surface the server's message verbatim and leave the header on the
            // previous cap — nothing changed server-side.
            setCapError(getSpaCocClientErrorMessage(err, 'Failed to update the iteration cap'));
            closeCapEditor();
        }
    };

    /** Validate the draft, then either park it behind the stop-confirmation or send it. */
    const requestCapChange = async (raw: string) => {
        const trimmed = raw.trim();
        const value = Number(trimmed);
        if (
            trimmed === ''
            || !Number.isFinite(value)
            || !Number.isInteger(value)
            || value < 1
            || value > RALPH_MAX_ITERATIONS_CAP
        ) {
            // Client guard mirrors the route: stay in edit mode so the value can
            // be corrected, and fire no request.
            setCapError(`Iteration cap must be a whole number between 1 and ${RALPH_MAX_ITERATIONS_CAP}`);
            setCapState('editing');
            return;
        }
        setCapError(null);
        if (value <= record.currentIteration) {
            // Effectively a stop action — confirm before writing it.
            setCapPending(value);
            setCapState('confirming');
            return;
        }
        await submitCap(value);
    };

    const handleCapKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            void requestCapChange(capDraft);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            setCapError(null);
            closeCapEditor();
        }
    };

    const handleCapBlur = () => {
        // Only a blur out of an active edit submits; blur caused by the editor
        // being swapped for the confirmation must not re-fire.
        if (capState !== 'editing') return;
        if (capDraft.trim() === '' || Number(capDraft) === displayedMaxIterations) {
            closeCapEditor();
            return;
        }
        void requestCapChange(capDraft);
    };

    // Stuck = still in the executing phase but no queued/running task backs it
    // (the iteration was cancelled, or the server crashed mid-loop). Gate on the
    // server-computed in-flight signal rather than the iteration counter: a
    // freshly launched first iteration also has currentIteration=0 /
    // iterations=[] and must NOT be offered Resume while it is genuinely
    // running. `=== false` keeps Resume hidden when an older/remote server omits
    // the field, preserving prior behavior (no false positives).
    const isStuckExecuting = record.phase === 'executing'
        && view.hasInFlightTask === false;

    const handleResumeConfirmed = async () => {
        setResumeState('submitting');
        setResumeError(null);
        const resolvedResumeSelection = resumeAiSelection.dirty || !hasRecoverableAiDefaults(resumeDefaults)
            ? resumeAiSelection.resolved
            : undefined;
        try {
            if (onResume) {
                await onResume(resolvedResumeSelection);
            } else {
                await cloneClient.workspaces.resumeRalphSession(
                    workspaceId,
                    sessionId,
                    buildRalphResumeRequest(resolvedResumeSelection),
                );
            }
            setResumeState('idle');
        } catch (err) {
            setResumeError(err instanceof Error ? err.message : String(err));
            setResumeState('confirm');
        }
    };

    const handleSubmitInput = async (answers: RalphInputAnswer[], note: string | undefined) => {
        if (onSubmitInput) {
            await onSubmitInput(answers, note);
            return;
        }
        await cloneClient.workspaces.submitRalphInput(workspaceId, sessionId, { answers, ...(note ? { note } : {}) });
    };

    const handleStopSession = async () => {
        if (onStopSession) {
            await onStopSession();
            return;
        }
        await cloneClient.workspaces.stopRalphSession(workspaceId, sessionId);
    };

    const handleContinueConfirmed = async () => {
        setContinueState('submitting');
        setContinueError(null);
        const resolvedContinueSelection = continueAiSelection.dirty || !hasRecoverableAiDefaults(resumeDefaults)
            ? continueAiSelection.resolved
            : undefined;
        try {
            if (onContinue) {
                await onContinue(continueDefaultIterations, resolvedContinueSelection);
            } else {
                await cloneClient.workspaces.continueRalphSession(
                    workspaceId,
                    sessionId,
                    buildRalphContinueRequest(continueDefaultIterations, resolvedContinueSelection),
                );
            }
            setContinueState('idle');
        } catch (err) {
            setContinueError(err instanceof Error ? err.message : String(err));
            setContinueState('confirm');
        }
    };

    const resolvedNewLoopIterations = newLoopDefaultIterations ?? continueDefaultIterations;

    const handleNewLoopConfirmed = async () => {
        const trimmed = newLoopGoal.trim();
        if (!trimmed) return;
        setNewLoopState('submitting');
        setNewLoopError(null);
        try {
            if (onNewLoop) {
                await onNewLoop(trimmed, resolvedNewLoopIterations);
            } else {
                await cloneClient.workspaces.startNewRalphLoop(workspaceId, sessionId, {
                    newGoal: trimmed,
                    additionalIterations: resolvedNewLoopIterations,
                });
            }
            setNewLoopState('idle');
            setNewLoopGoal('');
        } catch (err) {
            setNewLoopError(err instanceof Error ? err.message : String(err));
            setNewLoopState('confirm');
        }
    };

    // Build a map of loop-start iterations → loop record for generic
    // multi-loop dividers. Only populated when multi-loop is enabled and there
    // are multiple loops (preserves the existing RALPH_MULTI_LOOP semantics).
    const loopStartMap = new Map<number, RalphLoopRecord>();
    if (RALPH_MULTI_LOOP && record.loops && record.loops.length > 1) {
        for (const loop of record.loops) {
            if (loop.loopIndex > 1) loopStartMap.set(loop.startIteration, loop);
        }
    }

    // Identify gap-fix loops from final-check metadata. These dividers are not
    // gated behind RALPH_MULTI_LOOP — a gap-fix loop is the visible outcome of
    // a final check, so its divider follows final-check visibility. Maps the
    // loop's start iteration → loop record so the divider can render in place.
    const finalChecks = record.finalChecks ?? [];
    const gapFixLoopIndexes = new Set<number>();
    for (const check of finalChecks) {
        if (check.gapLoopStarted && typeof check.gapLoopIndex === 'number') {
            gapFixLoopIndexes.add(check.gapLoopIndex);
        }
    }
    const gapFixDividerMap = new Map<number, RalphLoopRecord>();
    for (const loop of record.loops ?? []) {
        if (gapFixLoopIndexes.has(loop.loopIndex)) {
            gapFixDividerMap.set(loop.startIteration, loop);
        }
    }

    // Group final checks by the iteration they validate so each renders right
    // after its source iteration (and therefore before the first iteration of
    // any gap-fix loop it starts).
    const finalChecksBySource = new Map<number, RalphFinalCheckRecord[]>();
    for (const check of finalChecks) {
        const list = finalChecksBySource.get(check.sourceIteration);
        if (list) list.push(check);
        else finalChecksBySource.set(check.sourceIteration, [check]);
    }
    for (const list of finalChecksBySource.values()) {
        list.sort((a, b) => a.checkIndex - b.checkIndex);
    }

    // Unified, ordered task list: each iteration node followed by the
    // final-check nodes that validate it. Orphan final checks (whose source
    // iteration is unknown) are appended at the end so nothing is dropped.
    type TimelineItem =
        | { kind: 'iteration'; iter: number }
        | { kind: 'finalCheck'; check: RalphFinalCheckRecord }
        | { kind: 'submit'; submit: RalphSubmitRecord }
        | { kind: 'awaitingInput' };
    const timelineItems: TimelineItem[] = [];
    const placedCheckIndexes = new Set<number>();
    // The open question batch sits right after the iteration that asked; the
    // SPA hides it when the server doesn't report `awaiting-input`.
    const pendingInput = record.phase === 'awaiting-input' ? record.pendingInput : undefined;
    let awaitingInputPlaced = false;
    for (const iter of allIters) {
        timelineItems.push({ kind: 'iteration', iter });
        if (pendingInput && iter === pendingInput.iteration) {
            timelineItems.push({ kind: 'awaitingInput' });
            awaitingInputPlaced = true;
        }
        for (const check of finalChecksBySource.get(iter) ?? []) {
            timelineItems.push({ kind: 'finalCheck', check });
            placedCheckIndexes.add(check.checkIndex);
        }
    }
    for (const check of [...finalChecks].sort((a, b) => a.checkIndex - b.checkIndex)) {
        if (!placedCheckIndexes.has(check.checkIndex)) {
            timelineItems.push({ kind: 'finalCheck', check });
        }
    }
    if (pendingInput && !awaitingInputPlaced) {
        timelineItems.push({ kind: 'awaitingInput' });
    }
    // PR submits always happen after the session completed, so their nodes go
    // at the end of the timeline in submit order.
    for (const submit of [...submits].sort((a, b) => a.submitIndex - b.submitIndex)) {
        timelineItems.push({ kind: 'submit', submit });
    }

    // The pane sits in the middle column of the workspace shell, so its own
    // inline size — not the viewport's — decides the layout. Naming the
    // container keeps nested queries from binding to a closer one.
    return (
        <div
            data-testid="ralph-workflow-pane"
            className="flex h-full flex-col overflow-hidden bg-white dark:bg-zinc-950 [container-type:inline-size] [container-name:ralph-pane]"
        >
            {/* Header strip */}
            <div className="flex flex-wrap items-start gap-2 border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
                <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                        <h2
                            className="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100"
                            title={record.originalGoal}
                        >
                            Ralph: {singleLine(record.originalGoal, 80)}
                        </h2>
                        <span
                            className={cn('rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wide', phase.cls)}
                            data-testid="ralph-workflow-phase"
                        >
                            {phase.label}
                        </span>
                    </div>
                    {/* Facts and actions share a line once the pane is wide
                        enough; narrow, the buttons drop to their own row so
                        they stop interleaving with the timestamps. */}
                    <div className="mt-1 flex flex-col gap-1 [@container_ralph-pane_(min-width:560px)]:flex-row [@container_ralph-pane_(min-width:560px)]:flex-wrap [@container_ralph-pane_(min-width:560px)]:items-center [@container_ralph-pane_(min-width:560px)]:gap-3">
                        <div className="flex flex-wrap items-center gap-3 text-xs text-zinc-500 dark:text-zinc-400">
                            <span data-testid="ralph-workflow-iteration-count" className="inline-flex items-center gap-1">
                                Iteration {record.currentIteration} /{' '}
                                {canEditMaxIterations && (capState === 'editing' || capState === 'submitting') ? (
                                    <input
                                        type="number"
                                        data-testid="ralph-workflow-max-iterations-input"
                                        aria-label="Total iteration cap"
                                        value={capDraft}
                                        min={1}
                                        max={RALPH_MAX_ITERATIONS_CAP}
                                        step={1}
                                        autoFocus
                                        disabled={capState === 'submitting'}
                                        onChange={(e) => setCapDraft(e.target.value)}
                                        onKeyDown={handleCapKeyDown}
                                        onBlur={handleCapBlur}
                                        className="w-16 rounded border border-blue-400 bg-white px-1 py-0.5 text-xs text-zinc-800 disabled:opacity-50 dark:border-blue-500 dark:bg-zinc-900 dark:text-zinc-100"
                                    />
                                ) : canEditMaxIterations ? (
                                    <button
                                        type="button"
                                        data-testid="ralph-workflow-max-iterations-edit"
                                        onClick={openCapEditor}
                                        title="Change the total iteration cap"
                                        className="rounded px-0.5 underline decoration-dotted underline-offset-2 hover:bg-zinc-100 hover:text-zinc-800 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                                    >
                                        {displayedMaxIterations}
                                    </button>
                                ) : (
                                    displayedMaxIterations
                                )}
                            </span>
                            {capState === 'confirming' && capPending !== null && (
                                <span
                                    className="inline-flex items-center gap-1 text-[11px] text-amber-700 dark:text-amber-300"
                                    data-testid="ralph-workflow-max-iterations-confirm"
                                >
                                    Loop will stop after iteration {capPending}
                                    <button
                                        type="button"
                                        data-testid="ralph-workflow-max-iterations-confirm-apply"
                                        onClick={() => { void submitCap(capPending); }}
                                        className="rounded border border-amber-500 px-1.5 py-0.5 hover:bg-amber-100 dark:border-amber-400 dark:hover:bg-amber-900/40"
                                    >
                                        Apply
                                    </button>
                                    <button
                                        type="button"
                                        data-testid="ralph-workflow-max-iterations-confirm-cancel"
                                        onClick={closeCapEditor}
                                        className="rounded border border-zinc-300 px-1.5 py-0.5 hover:bg-zinc-100 dark:border-zinc-600 dark:hover:bg-zinc-800"
                                    >
                                        Cancel
                                    </button>
                                </span>
                            )}
                            {capError && (
                                <span
                                    className="text-[11px] text-red-700 dark:text-red-300"
                                    data-testid="ralph-workflow-max-iterations-error"
                                >
                                    {capError}
                                </span>
                            )}
                            {RALPH_MULTI_LOOP && record.loops && record.loops.length > 1 && (
                                <span data-testid="ralph-workflow-loop-count">
                                    Loop {record.loops.length}
                                </span>
                            )}
                            <span>Started {formatRelativeTime(record.startedAt)}</span>
                            {record.completedAt && record.terminalReason && (
                                <span data-testid="ralph-workflow-terminal-reason">
                                    {TERMINAL_LABEL[record.terminalReason] ?? record.terminalReason} ·{' '}
                                    {formatRelativeTime(record.completedAt)}
                                </span>
                            )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                            {isContinuable && continueState === 'idle' && (
                                <button
                                    type="button"
                                    onClick={() => { setContinueError(null); setContinueState('confirm'); }}
                                    data-testid="ralph-workflow-continue"
                                    className="rounded border border-blue-500 bg-blue-50 px-2 py-0.5 text-[11px] text-blue-700 hover:bg-blue-100 dark:border-blue-400 dark:bg-blue-900/30 dark:text-blue-200 dark:hover:bg-blue-900/50"
                                >
                                    ↻ Continue loop
                                </button>
                            )}
                            {isStuckExecuting && resumeState === 'idle' && (
                                <button
                                    type="button"
                                    onClick={() => { setResumeError(null); setResumeState('confirm'); }}
                                    data-testid="ralph-workflow-resume"
                                    className="rounded border border-amber-500 bg-amber-50 px-2 py-0.5 text-[11px] text-amber-700 hover:bg-amber-100 dark:border-amber-400 dark:bg-amber-900/30 dark:text-amber-200 dark:hover:bg-amber-900/50"
                                >
                                    ↻ Resume
                                </button>
                            )}
                            {RALPH_MULTI_LOOP && isRalphComplete && newLoopState === 'idle' && (
                                <button
                                    type="button"
                                    onClick={() => { setNewLoopError(null); setNewLoopGoal(''); setNewLoopState('confirm'); }}
                                    data-testid="ralph-workflow-new-loop"
                                    className="rounded border border-violet-500 bg-violet-50 px-2 py-0.5 text-[11px] text-violet-700 hover:bg-violet-100 dark:border-violet-400 dark:bg-violet-900/30 dark:text-violet-200 dark:hover:bg-violet-900/50"
                                >
                                    ＋ New loop
                                </button>
                            )}
                            {canSubmitPr && (
                                <button
                                    type="button"
                                    onClick={handleSubmitPr}
                                    disabled={hasActiveSubmit || submitPrPending}
                                    data-testid="ralph-workflow-submit-pr"
                                    className="rounded border border-emerald-500 bg-emerald-50 px-2 py-0.5 text-[11px] text-emerald-700 hover:bg-emerald-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-emerald-400 dark:bg-emerald-900/30 dark:text-emerald-200 dark:hover:bg-emerald-900/50"
                                >
                                    {hasActiveSubmit || submitPrPending ? 'Submitting PR…' : '⇗ Submit PR'}
                                </button>
                            )}
                            {submitPrError && (
                                <span
                                    className="text-[11px] text-red-700 dark:text-red-300"
                                    data-testid="ralph-workflow-submit-pr-error"
                                >
                                    {submitPrError}
                                </span>
                            )}
                        </div>
                    </div>
                    {record.worktree && (() => {
                        const worktree = worktreeCleaned ?? record.worktree;
                        // Mirror the server's cleanup guard: a session is still
                        // "running" (so cleanup is refused) while it has an
                        // in-flight task or has not reached a terminal state.
                        const worktreeRunning =
                            view.hasInFlightTask === true ||
                            (record.phase !== 'complete' && !record.terminalReason);
                        const handleCleanupWorktree = async () => {
                            setCleaningWorktree(true);
                            setWorktreeCleanupError(null);
                            try {
                                const res = onCleanupWorktree
                                    ? await onCleanupWorktree(worktree.id)
                                    : await gitApi(cloneClient).cleanupWorktree(workspaceId, worktree.id);
                                setWorktreeCleaned(res.worktree);
                            } catch (err) {
                                setWorktreeCleanupError(
                                    getSpaCocClientErrorMessage(err, 'Failed to clean up worktree'),
                                );
                            } finally {
                                setCleaningWorktree(false);
                            }
                        };
                        return (
                            <div className="mt-1.5">
                                <WorktreeChip
                                    worktree={worktree}
                                    testId="ralph-workflow-worktree-chip"
                                    onCleanup={handleCleanupWorktree}
                                    canCleanup={!worktreeRunning}
                                    cleanupDisabledReason="This Ralph session is still running."
                                    cleaningUp={cleaningWorktree}
                                    cleanupError={worktreeCleanupError ?? undefined}
                                />
                            </div>
                        );
                    })()}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                    {/* Cancel is a stub for now — wired in a later commit. */}
                    <button
                        type="button"
                        disabled
                        title="Cancel (not implemented yet)"
                        className="cursor-not-allowed rounded border border-zinc-200 bg-zinc-50 px-2 py-1 text-xs text-zinc-400 dark:border-zinc-700 dark:bg-zinc-900"
                    >
                        Cancel
                    </button>
                    {onClose && (
                        <button
                            type="button"
                            onClick={onClose}
                            data-testid="ralph-workflow-close"
                            className="rounded border border-zinc-200 px-2 py-1 text-xs text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                        >
                            Close
                        </button>
                    )}
                </div>
            </div>

            <div className="flex min-h-0 flex-1 flex-col [@container_ralph-pane_(min-width:900px)]:flex-row" data-testid="ralph-workflow-body">
                {/* Timeline */}
                <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3" data-testid="ralph-workflow-timeline">
                    {isStuckExecuting && resumeState !== 'idle' && (
                        <div
                            className="mb-3 rounded border border-amber-300 bg-amber-50 p-3 text-xs dark:border-amber-700 dark:bg-amber-950/40"
                            data-testid="ralph-workflow-resume-confirm"
                        >
                            <p className="mb-2 font-semibold text-amber-900 dark:text-amber-100">
                                Resume this Ralph session?
                            </p>
                            <p className="mb-2 text-amber-800 dark:text-amber-200">
                                The session appears stuck (no task is running). Resuming will enqueue
                                iteration {record.currentIteration + 1} to pick up where it left off.
                            </p>
                            {resumeError && (
                                <p className="mb-2 text-red-700 dark:text-red-300" data-testid="ralph-workflow-resume-error">
                                    {resumeError}
                                </p>
                            )}
                            <div className="mb-2">
                                <div className="mb-1 text-[11px] font-medium text-amber-900 dark:text-amber-100">
                                    Agent:
                                </div>
                                <ModalJobAiControls
                                    selection={resumeAiSelection}
                                    disabled={resumeState === 'submitting'}
                                    testIdPrefix="ralph-workflow-resume"
                                />
                            </div>
                            <div className="flex justify-end gap-2">
                                <button
                                    type="button"
                                    onClick={() => { setResumeState('idle'); setResumeError(null); }}
                                    disabled={resumeState === 'submitting'}
                                    className="rounded border border-zinc-300 px-2 py-1 text-xs text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-600 dark:text-zinc-200 dark:hover:bg-zinc-800"
                                    data-testid="ralph-workflow-resume-cancel"
                                >
                                    Cancel
                                </button>
                                <button
                                    type="button"
                                    onClick={handleResumeConfirmed}
                                    disabled={resumeState === 'submitting'}
                                    className="rounded border border-amber-500 bg-amber-600 px-2 py-1 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-50"
                                    data-testid="ralph-workflow-resume-confirm-button"
                                >
                                    {resumeState === 'submitting' ? 'Resuming…' : 'Resume'}
                                </button>
                            </div>
                        </div>
                    )}
                    {isContinuable && continueState !== 'idle' && (
                        <div
                            className="mb-3 rounded border border-blue-300 bg-blue-50 p-3 text-xs dark:border-blue-700 dark:bg-blue-950/40"
                            data-testid="ralph-workflow-continue-confirm"
                        >
                            <p className="mb-2 font-semibold text-blue-900 dark:text-blue-100">
                                Continue this Ralph loop for {continueDefaultIterations} more iterations?
                            </p>
                            <p className="mb-2 text-blue-800 dark:text-blue-200">
                                New cap will be {record.maxIterations + continueDefaultIterations}. The journal
                                continues in the same progress.md.
                            </p>
                            {continueError && (
                                <p className="mb-2 text-red-700 dark:text-red-300" data-testid="ralph-workflow-continue-error">
                                    {continueError}
                                </p>
                            )}
                            <div className="mb-2">
                                <div className="mb-1 text-[11px] font-medium text-blue-900 dark:text-blue-100">
                                    Agent:
                                </div>
                                <ModalJobAiControls
                                    selection={continueAiSelection}
                                    disabled={continueState === 'submitting'}
                                    testIdPrefix="ralph-workflow-continue"
                                />
                            </div>
                            <div className="flex justify-end gap-2">
                                <button
                                    type="button"
                                    onClick={() => { setContinueState('idle'); setContinueError(null); }}
                                    disabled={continueState === 'submitting'}
                                    className="rounded border border-zinc-300 px-2 py-1 text-xs text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-600 dark:text-zinc-200 dark:hover:bg-zinc-800"
                                    data-testid="ralph-workflow-continue-cancel"
                                >
                                    Cancel
                                </button>
                                <button
                                    type="button"
                                    onClick={handleContinueConfirmed}
                                    disabled={continueState === 'submitting'}
                                    className="rounded border border-blue-500 bg-blue-600 px-2 py-1 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                                    data-testid="ralph-workflow-continue-confirm-button"
                                >
                                    {continueState === 'submitting' ? 'Continuing…' : 'Continue'}
                                </button>
                            </div>
                        </div>
                    )}
                    {RALPH_MULTI_LOOP && isRalphComplete && newLoopState !== 'idle' && (
                        <div
                            className="mb-3 rounded border border-violet-300 bg-violet-50 p-3 text-xs dark:border-violet-700 dark:bg-violet-950/40"
                            data-testid="ralph-workflow-new-loop-confirm"
                        >
                            <p className="mb-2 font-semibold text-violet-900 dark:text-violet-100">
                                Start a new loop with a different goal?
                            </p>
                            <p className="mb-2 text-violet-800 dark:text-violet-200">
                                The session journal and all prior iterations are preserved. Budget: {resolvedNewLoopIterations} iterations.
                            </p>
                            <textarea
                                rows={3}
                                placeholder="Describe the new goal…"
                                value={newLoopGoal}
                                onChange={e => setNewLoopGoal(e.target.value)}
                                disabled={newLoopState === 'submitting'}
                                data-testid="ralph-workflow-new-loop-goal"
                                className="mb-2 w-full resize-none rounded border border-violet-300 bg-white px-2 py-1 text-xs text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:ring-1 focus:ring-violet-400 disabled:opacity-50 dark:border-violet-600 dark:bg-zinc-900 dark:text-zinc-100 dark:placeholder:text-zinc-500"
                            />
                            {newLoopError && (
                                <p className="mb-2 text-red-700 dark:text-red-300" data-testid="ralph-workflow-new-loop-error">
                                    {newLoopError}
                                </p>
                            )}
                            <div className="flex justify-end gap-2">
                                <button
                                    type="button"
                                    onClick={() => { setNewLoopState('idle'); setNewLoopError(null); setNewLoopGoal(''); }}
                                    disabled={newLoopState === 'submitting'}
                                    className="rounded border border-zinc-300 px-2 py-1 text-xs text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-600 dark:text-zinc-200 dark:hover:bg-zinc-800"
                                    data-testid="ralph-workflow-new-loop-cancel"
                                >
                                    Cancel
                                </button>
                                <button
                                    type="button"
                                    onClick={handleNewLoopConfirmed}
                                    disabled={newLoopState === 'submitting' || !newLoopGoal.trim()}
                                    className="rounded border border-violet-500 bg-violet-600 px-2 py-1 text-xs font-medium text-white hover:bg-violet-700 disabled:opacity-50"
                                    data-testid="ralph-workflow-new-loop-confirm-button"
                                >
                                    {newLoopState === 'submitting' ? 'Starting…' : 'Start new loop'}
                                </button>
                            </div>
                        </div>
                    )}
                    {timelineItems.length === 0 ? (
                        <div className="text-xs italic text-zinc-500 dark:text-zinc-400">
                            Waiting for the first iteration to complete…
                        </div>
                    ) : (
                        <ol className="flex flex-col gap-2">
                            {timelineItems.map(item => {
                                if (item.kind === 'awaitingInput') {
                                    return pendingInput ? (
                                        <li key="awaiting-input">
                                            <RalphAwaitingInputNode
                                                pendingInput={pendingInput}
                                                onSubmit={handleSubmitInput}
                                                onStop={handleStopSession}
                                            />
                                        </li>
                                    ) : null;
                                }
                                if (item.kind === 'submit') {
                                    return (
                                        <li key={`submit-${item.submit.submitIndex}`}>
                                            <RalphSubmitNode
                                                submit={item.submit}
                                                onSelect={onSelectSubmit}
                                            />
                                        </li>
                                    );
                                }
                                if (item.kind === 'finalCheck') {
                                    return (
                                        <li key={`fc-${item.check.checkIndex}`}>
                                            <RalphFinalCheckNode
                                                check={item.check}
                                                onSelect={onSelectFinalCheck}
                                            />
                                        </li>
                                    );
                                }
                                const iter = item.iter;
                                // Gap-fix dividers (from final-check metadata) take
                                // precedence over generic multi-loop dividers and use
                                // explicit gap-fix wording.
                                const gapFixDivider = gapFixDividerMap.get(iter);
                                const loopDivider = gapFixDivider ?? loopStartMap.get(iter);
                                const isGapFixDivider = Boolean(gapFixDivider);
                                return (
                                    <li key={`iter-${iter}`}>
                                        {loopDivider && (
                                            <div
                                                className="mb-2 mt-3 flex items-center gap-2"
                                                data-testid={`ralph-loop-divider-${loopDivider.loopIndex}`}
                                            >
                                                <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wider text-violet-600 dark:text-violet-400">
                                                    {isGapFixDivider
                                                        ? `Gap fix loop ${loopDivider.loopIndex}`
                                                        : `Loop ${loopDivider.loopIndex}`}
                                                </span>
                                                <span className="min-w-0 truncate text-[10px] text-zinc-500 dark:text-zinc-400">
                                                    {singleLine(loopDivider.goal, 100)}
                                                </span>
                                                <span className="h-px flex-1 bg-violet-200 dark:bg-violet-800" />
                                            </div>
                                        )}
                                        <RalphWorkflowNode
                                            iteration={iter}
                                            record={recordByIter.get(iter)}
                                            section={sectionByIter.get(iter)}
                                            isCurrent={record.phase === 'executing' && iter === record.currentIteration}
                                            isSelected={iter === selectedIteration}
                                            onClick={onSelectIteration}
                                        />
                                    </li>
                                );
                            })}
                        </ol>
                    )}
                </div>
                <RalphSessionFileBrowser
                    sessionId={sessionId}
                    files={view.files ?? []}
                    selectedFileName={selectedFileName}
                    onSelectFile={onSelectFile}
                />
            </div>
        </div>
    );
}
