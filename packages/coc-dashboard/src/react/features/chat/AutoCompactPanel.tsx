/**
 * Auto-compact context controls shared by every chat mode. Drafts outlive the
 * popover; writes are serialized and bound to the exact
 * conversation/workspace/client owner. Refrain job chats show their job's
 * setting read-only; read-only or owner-unresolved views cannot write; providers
 * without compaction cannot be turned on.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { type CocClient } from '../../api/coc-client';
import { AUTO_COMPACT_MAX_CONSECUTIVE_FAILURES, AUTO_COMPACT_THRESHOLD_DEFAULT, type ProcessAutoCompactState } from '@plusplusoneplusplus/coc-shared/coc';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { cn } from '../../ui/cn';
import { formatTokenCount, type ContextAutoCompact, type ContextAutoCompactStatus } from '../../ui/ContextUsagePopover';
import { formatThresholdInput, parseThresholdInput } from '../../utils/autoCompactThreshold';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import type { AutoCompact } from '@plusplusoneplusplus/coc-api';
import { chatRpc } from '../../api/chatRpc';

interface CompactionRecord { state?: string; taskId?: string; error?: string }

const RUNNING_DETAILS = 'Codex: 120s; Copilot/Claude: no overall deadline. Cancellation is queued-only.';
const JOB_MANAGED = 'Set by this job. Edit the job to change it.';
const PROVIDER_UNSUPPORTED = 'This provider does not support compaction.';
const READ_ONLY = 'Read-only in this view.';

/** Refrain job chats (owner-matching job metadata on an Ask/Autopilot chat) follow their job's threshold. */
export function isJobManagedChat(metadata: { workspaceId?: unknown; mode?: unknown; sentinelScheduledJob?: unknown } | undefined): boolean {
    const job = metadata?.sentinelScheduledJob as { jobId?: unknown; processId?: unknown; workspaceId?: unknown } | undefined;
    return !!job && typeof job.jobId === 'string' && typeof job.processId === 'string'
        && job.workspaceId === metadata?.workspaceId && (metadata?.mode === 'ask' || metadata?.mode === 'autopilot');
}

/** The panel's state from the Chat's auto_compact field. */
export function autoCompactState(auto: AutoCompact | undefined): ProcessAutoCompactState {
    if (!auto) {return { enabled: false, thresholdTokens: 0 };}
    const at = auto.lastAt ? timestampDate(auto.lastAt).toISOString() : '';
    return {
        enabled: auto.enabled,
        thresholdTokens: Number(auto.thresholdTokens),
        ...(auto.pausedReason ? { paused: { reason: auto.pausedReason as 'failures' | 'unsupported', at } } : {}),
        ...(auto.lastOutcome ? { lastResult: { outcome: auto.lastOutcome as NonNullable<ProcessAutoCompactState['lastResult']>['outcome'], at, ...(auto.lastError ? { error: auto.lastError } : {}) } } : {}),
    };
}

function validState(state: ProcessAutoCompactState | undefined): ProcessAutoCompactState | undefined {
    return state && typeof state === 'object' && !Array.isArray(state) && !('thresholdPercent' in state)
        && typeof state.enabled === 'boolean' && Number.isSafeInteger(state.thresholdTokens) && state.thresholdTokens > 0 ? state : undefined;
}

export function deriveAutoCompactStatus(state: ProcessAutoCompactState | undefined, compaction: CompactionRecord | undefined): ContextAutoCompactStatus {
    if (!validState(state)?.enabled) return 'off';
    if (state?.taskId && compaction?.taskId === state.taskId && (compaction.state === 'queued' || compaction.state === 'running')) return compaction.state;
    return state?.paused ? 'paused' : 'enabled';
}

export function describeAutoCompact(state: ProcessAutoCompactState | undefined, status: ContextAutoCompactStatus, usedTokens: number | undefined): string | undefined {
    if (!state?.enabled) return undefined;
    if (status === 'queued') return 'Queued after earlier messages.';
    if (status === 'running') return 'Compacting in the background...';
    const last = state.lastResult;
    if (state.paused?.reason === 'unsupported') return 'Paused: this provider does not support compaction.';
    if (state.paused) return `Paused after ${AUTO_COMPACT_MAX_CONSECUTIVE_FAILURES} unsuccessful attempts${last?.error ? `: ${last.error}` : '.'}`;
    if (usedTokens === undefined) return 'Usage not reported yet; checks after a response once available.';
    switch (last?.outcome) {
        case 'succeeded': {
            const freed = last.tokensBefore !== undefined && last.tokensAfter !== undefined ? last.tokensBefore - last.tokensAfter : undefined;
            return `Auto-compacted${freed !== undefined ? ` · freed ~${formatTokenCount(Math.max(0, freed))} tokens` : ''}.`;
        }
        case 'insufficient': return 'Freed too little. Tries after the next response.';
        case 'failed': return `Failed${last.error ? `: ${last.error}` : '.'} Tries after the next response.`;
        case 'cancelled': return 'Queued compaction cancelled. Checks after the next response.';
        default: return undefined;
    }
}

type SaveState = { kind: 'idle' | 'saving' | 'saved' } | { kind: 'error'; message: string };
type Draft = { enabled: boolean; threshold: string };

export interface AutoCompactPanelProps {
    state: ProcessAutoCompactState | undefined;
    status: ContextAutoCompactStatus;
    tokenLimit: number | undefined;
    usedTokens: number | undefined;
    draftEnabled: boolean;
    draftThreshold: string;
    dirty: boolean;
    saveState: SaveState;
    actionError?: string;
    configurationError?: boolean;
    actionPending?: boolean;
    /** Refrain job chat: the job owns the setting, so the controls are read-only. */
    jobManaged?: boolean;
    /** Read-only view or unresolved owner: no setting writes, resume or cancel. */
    readOnly?: boolean;
    /** The chat's provider cannot compact; turning on is blocked, turning off stays possible. */
    providerUnsupported?: boolean;
    manualCompact?: { onCompact: () => Promise<void>; disabled: boolean; pending: boolean };
    onDraftChange: (draft: { enabled?: boolean; threshold?: string }) => void;
    onSave: () => void;
    onCancelQueued: () => void;
    onResume: () => void;
}

export function AutoCompactPanel(props: AutoCompactPanelProps) {
    const { state, status, tokenLimit, usedTokens, draftEnabled, draftThreshold, dirty, saveState, actionError } = props;
    const threshold = parseThresholdInput(draftThreshold);
    const invalid = threshold === undefined;
    const id = useId();
    const runtime = describeAutoCompact(state, status, usedTokens);
    const locked = !!props.jobManaged || !!props.readOnly;
    const switchDisabled = locked || (!!props.providerUnsupported && !draftEnabled);
    const warning = tokenLimit === undefined ? 'Context limit unknown; this threshold may not fire before the window fills.' : undefined;
    let message: string | undefined;
    if (invalid) message = 'Enter a positive k value, up to 3 decimals, within the safe token range.';
    else if (saveState.kind === 'error') message = `Could not save: ${saveState.message}`;
    else if (actionError) message = actionError;
    else if (saveState.kind === 'saving') message = 'Saving...';
    else if (props.configurationError) message = 'Stored threshold is invalid. Set a token threshold to configure this chat.';
    else if (status === 'queued' || status === 'running' || status === 'paused') message = runtime;
    else if (props.providerUnsupported) message = PROVIDER_UNSUPPORTED;
    else if (locked) message = runtime ?? (props.readOnly ? READ_ONLY : JOB_MANAGED);
    else if (warning) message = warning;
    else if (dirty) message = 'Unsaved. Press Enter or leave the input to retry.';
    else if (runtime) message = runtime;
    else if (saveState.kind === 'saved') message = 'Saved. Checked after next response.';
    else if (draftEnabled) message = `Runs after a response goes over ${draftThreshold}k tokens.`;
    const error = invalid || saveState.kind === 'error' || !!actionError || props.configurationError;

    return (
        <section aria-label="Auto-compact for this chat" data-testid="auto-compact-panel"
            className="mt-2 pt-2 border-t border-[#e0e0e0] dark:border-[#3c3c3c] text-[#1e1e1e] dark:text-[#cccccc]">
            <div className="flex min-w-0 items-center gap-1.5" data-testid="auto-compact-row">
                <button type="button" role="switch" aria-checked={draftEnabled} aria-label="Auto-compact" disabled={switchDisabled}
                    aria-describedby={`${id}-status`} data-testid="auto-compact-switch" onClick={() => props.onDraftChange({ enabled: !draftEnabled })}
                    className={cn('relative inline-flex h-4 w-7 flex-shrink-0 items-center rounded-full transition-colors disabled:opacity-50 focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-[#5b4bdb]',
                        draftEnabled ? 'bg-[#5b4bdb] dark:bg-[#8577f5]' : 'bg-[#c8c8c8] dark:bg-[#5a5a5a]')}>
                    <span aria-hidden="true" className={cn('inline-block h-3 w-3 rounded-full bg-white transition-transform', draftEnabled ? 'translate-x-3.5' : 'translate-x-0.5')} />
                </button>
                <label htmlFor={`${id}-input`} className="min-w-0">Auto-compact at</label>
                <span className={cn('inline-flex flex-shrink-0 items-center rounded border bg-white dark:bg-[#252526]', !draftEnabled && 'opacity-60',
                    invalid ? 'border-[#f14c4c]' : 'border-[#c8c8c8] dark:border-[#3c3c3c]')}>
                    <input id={`${id}-input`} type="text" inputMode="decimal" value={draftThreshold} disabled={!draftEnabled || locked}
                        aria-label="Auto-compact threshold in k tokens" aria-invalid={invalid || undefined} aria-describedby={`${id}-status`}
                        data-testid="auto-compact-input" onChange={event => props.onDraftChange({ threshold: event.target.value })}
                        onBlur={props.onSave} onKeyDown={event => {
                            if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); props.onSave(); }
                        }}
                        className="w-12 min-w-0 px-1 py-0.5 bg-transparent text-right tabular-nums focus-visible:outline focus-visible:outline-1 focus-visible:outline-[#5b4bdb]" />
                    <span aria-hidden="true" className="pr-1 text-[#848484] dark:text-[#999999]">k</span>
                </span>
                {props.manualCompact && <button type="button" title="Compact now" aria-label="Compact now"
                    aria-busy={props.manualCompact.pending || undefined} disabled={props.manualCompact.disabled || props.manualCompact.pending}
                    onClick={() => { void props.manualCompact?.onCompact(); }}
                    className="inline-flex h-5 w-5 flex-shrink-0 items-center justify-center rounded hover:bg-black/10 dark:hover:bg-white/10 disabled:opacity-40 focus-visible:outline focus-visible:outline-1 focus-visible:outline-[#5b4bdb]">
                    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
                        className={props.manualCompact.pending ? 'animate-spin' : undefined}>
                        {props.manualCompact.pending ? <path d="M13 8a5 5 0 1 1-5-5" /> : <path d="M1 3l4 5-4 5M15 3l-4 5 4 5M5 8h6" />}
                    </svg>
                </button>}
            </div>
            <div id={`${id}-status`} role="status" aria-live="polite" data-testid="auto-compact-status" data-status={status}
                className={cn('mt-1 min-h-[1em] flex items-baseline gap-2', error ? 'text-[#f14c4c] dark:text-[#f48771]' : 'text-[#848484] dark:text-[#999999]')}>
                <span title={status === 'running' ? RUNNING_DETAILS : undefined}>{message}</span>
                {status === 'queued' && <button type="button" disabled={props.readOnly || props.actionPending || saveState.kind === 'saving'} data-testid="auto-compact-cancel" onClick={props.onCancelQueued}
                    className="underline flex-shrink-0 disabled:opacity-50">Cancel</button>}
                {status === 'paused' && <button type="button" disabled={props.readOnly || props.actionPending || saveState.kind === 'saving'} data-testid="auto-compact-resume" onClick={props.onResume}
                    className="underline flex-shrink-0 disabled:opacity-50">Resume</button>}
            </div>
        </section>
    );
}

const STATUS_LABEL: Record<ContextAutoCompactStatus, string> = {
    off: 'auto-compact off', enabled: 'auto-compact on', queued: 'auto-compact queued', running: 'auto-compacting', paused: 'auto-compact paused',
};

interface PanelSession {
    draft: Draft | null;
    saved: ProcessAutoCompactState | undefined;
    saveState: SaveState;
    actionError?: string;
    inFlight: boolean;
    commitPending: boolean;
    actionPending: boolean;
}

export function useChatAutoCompact({ available, jobManaged, readOnly, providerUnsupported, processId, workspaceId, client, metadata, usedTokens, tokenLimit, onState, onCancelQueued, manualCompact }: {
    /** A loaded chat conversation; every chat mode qualifies. */
    available: boolean;
    jobManaged?: boolean;
    readOnly?: boolean;
    providerUnsupported?: boolean;
    processId: string | null | undefined;
    workspaceId: string | undefined;
    client: CocClient;
    metadata: { autoCompact?: ProcessAutoCompactState; compaction?: CompactionRecord } | undefined;
    usedTokens: number | undefined;
    tokenLimit: number | undefined;
    manualCompact?: AutoCompactPanelProps['manualCompact'];
    onState: (state: ProcessAutoCompactState) => void;
    onCancelQueued: () => Promise<void>;
}): ContextAutoCompact | undefined {
    const session = useMemo<PanelSession>(() => ({ draft: null, saved: undefined, saveState: { kind: 'idle' },
        inFlight: false, commitPending: false, actionPending: false }), [client, processId, workspaceId, available, jobManaged, readOnly]);
    const active = useRef<PanelSession>();
    active.current = session;
    const [, render] = useState(0);
    useEffect(() => {
        active.current = session;
        return () => { if (active.current === session) active.current = undefined; };
    }, [session]);
    session.saved = validState(metadata?.autoCompact);
    const draft = () => session.draft ?? { enabled: session.saved?.enabled ?? false, threshold: formatThresholdInput(session.saved?.thresholdTokens ?? AUTO_COMPACT_THRESHOLD_DEFAULT) };
    const dirty = () => !!session.draft && (session.draft.enabled !== (session.saved?.enabled ?? false)
        || parseThresholdInput(session.draft.threshold) !== (session.saved?.thresholdTokens ?? AUTO_COMPACT_THRESHOLD_DEFAULT));
    const notify = () => { if (active.current === session) render(value => value + 1); };

    async function save() {
        if (active.current !== session || !available || jobManaged || readOnly || !processId) return;
        if (session.inFlight || session.actionPending) { session.commitPending = true; return; }
        const submitted = draft();
        // Turning off must remain possible even while the token draft is invalid.
        const tokens = parseThresholdInput(submitted.threshold)
            ?? (!submitted.enabled ? session.saved?.thresholdTokens ?? AUTO_COMPACT_THRESHOLD_DEFAULT : undefined);
        if (tokens === undefined || !dirty()
            || (session.saved?.enabled === submitted.enabled && session.saved.thresholdTokens === tokens)) return;
        session.inFlight = true;
        session.saveState = { kind: 'saving' };
        notify();
        try {
            const { chat } = await chatRpc(client).updateChat({
                chat: { id: processId, autoCompact: { enabled: submitted.enabled, thresholdTokens: BigInt(Math.trunc(tokens)) } },
                updateMask: { paths: ['auto_compact'] },
            });
            const autoCompact = autoCompactState(chat?.autoCompact);
            if (active.current !== session) return;
            session.saved = autoCompact;
            if (session.draft?.enabled === submitted.enabled && session.draft.threshold === submitted.threshold
                && parseThresholdInput(submitted.threshold) !== undefined) session.draft = null;
            session.saveState = { kind: 'saved' };
            onState(autoCompact);
        } catch (error) {
            if (active.current !== session) return;
            session.saveState = { kind: 'error', message: getSpaCocClientErrorMessage(error, 'Request failed.') };
            const latest = draft();
            // Duplicate Enter/blur never retries a failure, but a newer committed
            // setting still gets its own attempt.
            session.commitPending = session.commitPending && (latest.enabled !== submitted.enabled
                || parseThresholdInput(latest.threshold) !== parseThresholdInput(submitted.threshold));
        } finally {
            session.inFlight = false;
            notify();
        }
        if (session.commitPending && active.current === session) { session.commitPending = false; void save(); }
    }

    async function action(kind: 'resume' | 'cancel') {
        if (!processId || readOnly || session.inFlight || session.actionPending || active.current !== session) return;
        session.actionPending = true;
        session.actionError = undefined;
        notify();
        try {
            if (kind === 'cancel') await onCancelQueued();
            else {
                const { chat } = await chatRpc(client).updateChat({ chat: { id: processId }, updateMask: { paths: ['auto_compact.paused'] } });
                if (active.current === session) onState(autoCompactState(chat?.autoCompact));
            }
        } catch (error) {
            if (active.current === session) session.actionError = `Could not ${kind}: ${getSpaCocClientErrorMessage(error, 'Request failed.')}`;
        } finally { session.actionPending = false; notify(); }
        if (session.commitPending && active.current === session) { session.commitPending = false; void save(); }
    }

    if (!available || !processId) return undefined;
    const state = validState(metadata?.autoCompact);
    const status = deriveAutoCompactStatus(state, metadata?.compaction);
    const limit = typeof tokenLimit === 'number' && Number.isFinite(tokenLimit) && tokenLimit > 0 ? tokenLimit : undefined;
    const usage = typeof usedTokens === 'number' && Number.isFinite(usedTokens) && usedTokens >= 0 ? usedTokens : undefined;
    const current = draft();
    return {
        status,
        thresholdTokens: state?.thresholdTokens ?? AUTO_COMPACT_THRESHOLD_DEFAULT,
        label: `${STATUS_LABEL[status]}${status !== 'off' ? ` at ${formatThresholdInput(state?.thresholdTokens ?? AUTO_COMPACT_THRESHOLD_DEFAULT)}k tokens` : ''}`,
        panel: <AutoCompactPanel manualCompact={manualCompact} state={state} status={status} tokenLimit={limit} usedTokens={usage}
            draftEnabled={current.enabled} draftThreshold={current.threshold} dirty={dirty()} saveState={session.saveState}
            actionError={session.actionError} actionPending={session.actionPending} configurationError={!!metadata?.autoCompact && !state}
            jobManaged={jobManaged} readOnly={readOnly} providerUnsupported={providerUnsupported}
            onDraftChange={change => {
                const prior = draft();
                session.draft = { enabled: change.enabled ?? prior.enabled, threshold: change.threshold ?? prior.threshold };
                session.saveState = session.inFlight ? { kind: 'saving' } : { kind: 'idle' };
                notify();
                if (change.enabled !== undefined) void save();
            }}
            onSave={() => { void save(); }} onCancelQueued={() => { void action('cancel'); }} onResume={() => { void action('resume'); }} />,
    };
}
