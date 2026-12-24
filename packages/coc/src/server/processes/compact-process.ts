/**
 * Compacts (summarizes) a chat's live provider session to shrink the model's
 * context-window usage on the NEXT turn. Shared by `POST /api/processes/:id/compact`
 * and the Teams/WhatsApp `compact` command. Busy conversations admit a durable
 * task after existing buffered/queued turns; idle compaction returns its result.
 *
 * Non-destructive to CoC's stored transcript: the provider session's history is
 * summarized in place and a display-only result turn is appended.
 *
 * Failures throw `APIError`:
 *   - process has no SDK session               → 400
 *   - busy without a queue bridge              → 409 CONVERSATION_NOT_IDLE
 *   - provider does not support compaction     → 422 COMPACT_UNSUPPORTED
 *   - any other provider failure               → 500
 */

import type {
    AIProcess, AIProcessStatus, GenericProcessMetadata, ProcessCompactionState, ProcessStore,
} from '@plusplusoneplusplus/forge';
import { randomUUID } from 'crypto';
import type { QueueExecutorBridge } from '../core/api-handler';
import { conversationExecutionAdmission, processOperationAdmission } from './process-operation-admission';
import { pendingMessageTask } from './queued-pending-message';
import { checkCompactable, usageAfterCompaction, type ChatContextUsage } from '@plusplusoneplusplus/coc-native';
import { APIError, badRequest, nativeRule, internalError } from '../errors';
import { serverTurns } from '../executors/server-turns';
import { type ChatProvider } from '../tasks/task-types';
import { readActiveProviderSession, turnProviderAttribution } from './active-provider-session';

function resolveCompactionInstructions(customInstructions?: string): string | undefined {
    return customInstructions?.trim() ? customInstructions : undefined;
}

/** Terminal statuses: the only ones idle enough to compact. */
const IDLE_STATUSES: Set<string> = new Set(['completed', 'failed', 'cancelled']);
const compactionAdmissions = new WeakMap<object, Map<string, Promise<CompactProcessOutcome>>>();

/** The queue capabilities durable compaction admission needs. */
export type CompactionQueueBridge = Pick<QueueExecutorBridge,
    'enqueue' | 'enqueueAdmitted' | 'findCompactionTask' | 'findTaskByProcessId' | 'getTask' | 'cancelQueuedTask'>;

export interface CompactProcessOutcome {
    /** The provider's raw compaction result (the route's JSON response). */
    result: any;
    /** Context tokens before compaction, when known. */
    tokensBefore?: number;
    /** Context tokens after compaction, when known. */
    tokensAfter?: number;
    /** Present when admitted for later execution. */
    taskId?: string;
}

/** A finite, non-negative number, or `undefined` for anything else. */
function usageNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** The guard error that prevents compacting `proc` right now, if any. */
export function compactGuardError(proc: AIProcess): APIError | undefined {
    try {
        nativeRule(() => checkCompactable({
            status: proc.status, pending: proc.pendingMessages?.length ?? 0, sessionId: readActiveProviderSession(proc).sessionId,
        }));
    } catch (error) {
        if (error instanceof APIError) {return error;}
        throw error;
    }
    return undefined;
}

export async function compactProcess(
    store: Pick<ProcessStore, 'updateProcess' | 'emitProcessEvent' | 'appendConversationTurn'>,
    proc: AIProcess,
    customInstructions?: string,
    bridge?: CompactionQueueBridge,
    onQueued?: (taskId: string) => void | Promise<void>,
    options?: { trigger?: 'auto'; admissionHeld?: boolean },
): Promise<CompactProcessOutcome> {
    // Acquire execution before mutation admission: turns need mutation admission
    // again at their boundary. Waiting in the reverse order would deadlock.
    if (options?.admissionHeld) return admitCompaction(store, proc, customInstructions, bridge, onQueued, options);
    const inline = !bridge;
    const key = `${proc.metadata?.workspaceId ?? ''}\0${proc.id}\0${bridge ? 'admission' : 'execution'}`;
    // Dedupe before waiting for execution ownership, including idle requests.
    let admissions = compactionAdmissions.get(store);
    if (!admissions) { admissions = new Map(); compactionAdmissions.set(store, admissions); }
    const existing = admissions.get(key);
    if (existing) return existing;
    const operation = () => admitCompaction(store, proc, customInstructions, bridge, onQueued, options);
    const pending = inline ? conversationExecutionAdmission(store).runExclusive(proc.id, operation) : operation();
    admissions.set(key, pending);
    try { return await pending; }
    finally { if (admissions.get(key) === pending) admissions.delete(key); }
}

/** Tell open pages the chat's new context usage. Best effort: they also read it with the chat. */
function emitUsage(store: Pick<ProcessStore, 'emitProcessEvent'>, id: string, usage: ChatContextUsage): void {
    try {
        store.emitProcessEvent(id, {
            type: 'token-usage',
            ...(usage.tokenLimit != null ? { sessionTokenLimit: usage.tokenLimit } : {}),
            ...(usage.currentTokens != null ? { sessionCurrentTokens: usage.currentTokens } : {}),
            ...(usage.systemTokens != null ? { sessionSystemTokens: usage.systemTokens } : {}),
            ...(usage.toolDefinitionsTokens != null ? { sessionToolTokens: usage.toolDefinitionsTokens } : {}),
            ...(usage.conversationTokens != null ? { sessionConversationTokens: usage.conversationTokens } : {}),
        });
    } catch { /* the stored chat is the durable path */ }
}

function compactionError(message: string, unsupported: boolean): APIError {
    return unsupported
        ? new APIError(422, message, 'COMPACT_UNSUPPORTED')
        : internalError(`Failed to compact SDK session: ${message}`);
}

/** coc-server runs the chats of this provider: it compacts this one and stores what comes of it. */
async function compactInServer(
    store: Pick<ProcessStore, 'emitProcessEvent'>, proc: AIProcess, instructions?: string,
): Promise<CompactProcessOutcome> {
    const done = await serverTurns().compact(proc.id, proc.status, instructions).catch((error: Error) => {
        throw compactionError(error.message, false);
    });
    if ('error' in done) throw compactionError(done.error, done.unsupported);
    const usage = done.usage ?? undefined;
    if (usage) emitUsage(store, proc.id, usage);
    return { result: done.result, tokensBefore: usageNumber(proc.currentTokens), tokensAfter: usage?.currentTokens };
}

async function admitCompaction(
    store: Pick<ProcessStore, 'updateProcess' | 'emitProcessEvent' | 'appendConversationTurn'>,
    proc: AIProcess,
    customInstructions?: string,
    bridge?: CompactionQueueBridge,
    onQueued?: (taskId: string) => void | Promise<void>,
    options?: { trigger?: 'auto'; admissionHeld?: boolean },
    executionHeld = false,
): Promise<CompactProcessOutcome> {
    const auto = options?.trigger === 'auto';
    if (bridge) {
        const fullStore = store as ProcessStore;
        const admit = async (): Promise<CompactProcessOutcome | AIProcess> => {
            const current = await fullStore.getProcess(proc.id, proc.metadata?.workspaceId) ?? proc;
            const pending = current.metadata?.compaction;
            const task = bridge.findCompactionTask?.(current.id)
                ?? (pending?.taskId ? bridge.getTask?.(pending.taskId) : undefined);
            if (task?.status === 'queued' || task?.status === 'running') {
                return { taskId: task.id, result: { state: task.status, taskId: task.id } };
            }
            const owningTask = bridge.findTaskByProcessId?.(current.id);
            const busy = !IDLE_STATUSES.has(current.status) || !!current.pendingMessages?.length
                || owningTask?.status === 'queued' || owningTask?.status === 'running';
            // Automatic compaction always runs as a background queue task.
            if (!busy && !auto) return current;
            if (!bridge.enqueue) throw compactGuardError(current) ?? internalError('Queue unavailable');
            // An admitted first turn may not have reported its session yet. Execution validates its latest binding.
            if (!readActiveProviderSession(current).sessionId && !owningTask) {
                throw badRequest('Process has no SDK session to compact');
            }
            for (const message of auto ? [] : current.pendingMessages ?? []) {
                const input = pendingMessageTask(current, message);
                if (!bridge.getTask?.(input.id!)) await (bridge.enqueueAdmitted ?? bridge.enqueue).call(bridge, input);
            }
            const taskId = randomUUID();
            const instructions = resolveCompactionInstructions(customInstructions) ?? customInstructions;
            let queued = current.metadata;
            try {
                await (bridge.enqueueAdmitted ?? bridge.enqueue).call(bridge, {
                    id: taskId, processId: current.id, type: 'chat', priority: 'normal',
                    payload: { kind: 'compact', processId: current.id,
                        workspaceId: current.metadata?.workspaceId, workingDirectory: current.workingDirectory,
                        customInstructions: instructions, ...(auto ? { trigger: 'auto' } : {}) },
                    config: { retryOnFailure: false, retryAttempts: 0, pauseOnFailure: false, timeoutMs: 0, cancelRunning: false },
                    displayName: 'Compact conversation',
                });
                queued = {
                    ...current.metadata, type: current.metadata?.type ?? 'chat',
                    compaction: { state: 'queued', taskId, priorStatus: current.status,
                        startedAt: new Date().toISOString(), ...(instructions ? { customInstructions: instructions } : {}) },
                    ...(auto && current.metadata?.autoCompact
                        ? { autoCompact: { ...(current.metadata.autoCompact as object), taskId } } : {}),
                };
                await fullStore.updateProcess(current.id, { metadata: queued }, current.metadata);
                // Buffered work follows an automatic boundary, retaining its
                // original receipt/order ahead of messages admitted afterwards.
                if (auto) for (const message of current.pendingMessages ?? []) {
                    const input = pendingMessageTask(current, message);
                    if (!bridge.getTask?.(input.id!)) await (bridge.enqueueAdmitted ?? bridge.enqueue).call(bridge, input);
                }
                await onQueued?.(taskId);
            } catch (error) {
                bridge.cancelQueuedTask?.(taskId);
                await fullStore.updateProcess(current.id, { metadata: current.metadata }, queued).catch(() => {});
                throw error;
            }
            return { taskId, result: { state: 'queued', taskId } };
        };
        const admitted = await (options?.admissionHeld ? admit() : processOperationAdmission.runExclusive(proc.id, admit));
        if (!('id' in admitted)) return admitted;
        if (executionHeld) return admitCompaction(store, admitted, customInstructions);
        // Recheck admission after waiting: queued turns or an automatic boundary
        // may have arrived while the prior executor was cleaning up.
        return conversationExecutionAdmission(store).runExclusive(proc.id, () =>
            admitCompaction(store, admitted, customInstructions, bridge, onQueued, options, true));
    }
    const guard = compactGuardError(proc);
    if (guard) throw guard;
    const id = proc.id;
    const instructions = resolveCompactionInstructions(customInstructions);
    const activeBinding = readActiveProviderSession(proc);
    const provider = activeBinding.provider as ChatProvider;
    if (serverTurns().compacts(provider)) return compactInServer(store, proc, instructions);

    // ── Persist in-progress compacting state (AC-01) ──
    // Mark the process running and record compaction metadata BEFORE the
    // SDK call so the chat list, other browser tabs, and reloads all show
    // the conversation as compacting — not only the originating tab's
    // local React state. `store.updateProcess` fires a 'process-updated'
    // event through `store.onProcessChange`, so no manual broadcast is
    // needed. `proc.status` is guaranteed terminal here (idle guard
    // above), so it is the correct state to restore on settle.
    const priorStatus = proc.status;
    const startedAt = new Date().toISOString();
    // The store writes the metadata fields that changed and does not merge inside them,
    // so spread the existing metadata wholesale and only own `compaction`.
    const baseMeta = (proc.metadata ?? { type: proc.type ?? 'chat' }) as GenericProcessMetadata;
    const writeCompaction = async (status: AIProcessStatus, compaction: ProcessCompactionState, fields?: Partial<AIProcess>) => {
        const current = 'getProcess' in store ? await (store as ProcessStore).getProcess(id) : undefined;
        return store.updateProcess(id, { status, metadata: { ...(current?.metadata ?? baseMeta),
            compaction: { ...(baseMeta.compaction?.taskId && ['queued', 'running'].includes(baseMeta.compaction.state) ? { taskId: baseMeta.compaction.taskId } : {}), ...compaction } }, ...(fields ?? {}) }, current?.metadata ?? baseMeta);
    };

    await writeCompaction('running', {
        state: 'running',
        priorStatus,
        startedAt,
        ...(instructions ? { customInstructions: instructions } : {}),
    });

    const { sdkServiceRegistry, isCompactUnsupportedError } = await import('../../agents');
    try {
        await serverTurns().closeWarm([id]).catch((error: unknown) => {
            throw new Error(`Could not release the warm chat process in coc-server: ${error instanceof Error ? error.message : String(error)}`);
        });
        const sdkService = sdkServiceRegistry.getOrThrow(provider);
        const result = await (proc.workingDirectory
            // Claude runs the compaction in the chat's folder, as its turns do.
            ? sdkService.compactSession(activeBinding.sessionId!, instructions, { workingDirectory: proc.workingDirectory })
            : sdkService.compactSession(activeBinding.sessionId!, instructions));
        const messagesRemoved = result?.messagesRemoved ?? 0;
        const tokensRemoved = result?.tokensRemoved ?? 0;
        // Summary text the provider generated for this compaction, kept
        // verbatim (no truncation) so the chat can reveal it behind the
        // "Show summary" disclosure. Providers that produce none (Codex
        // keeps its summary in the rewritten rollout) leave it undefined
        // and the disclosure is simply not rendered.
        const summaryContent = typeof result?.summaryContent === 'string' && result.summaryContent.trim()
            ? result.summaryContent
            : undefined;
        // ── Refresh the stored context-window usage (AC-05) ──
        // Without this the meter stays frozen at the pre-compaction
        // number until the next turn ends, contradicting the "freed ~N
        // tokens" result turn we are about to append.
        const usage = usageAfterCompaction(proc, result, tokensRemoved);
        // Best-effort multi-tab nicety only: a terminal-status process
        // has no SSE subscriber, so the durable delivery is the store
        // write above plus the client's post-compaction refresh. Emitted
        // BEFORE the terminal-status restore so a tab still streaming the
        // compacting window can receive it. Session fields only — no
        // turnIndex, no tokenUsage — so it can never rewrite a turn.
        if (usage) {
            emitUsage(store, id, usage);
        }
        // Restore the prior terminal status and record the completed
        // result so the UI can drop the in-progress bubble.
        await writeCompaction(priorStatus, {
            state: 'completed',
            priorStatus,
            startedAt,
            completedAt: new Date().toISOString(),
            ...(instructions ? { customInstructions: instructions } : {}),
            messagesRemoved,
            tokensRemoved,
            ...(summaryContent ? { summary: summaryContent } : {}),
        }, usage);
        // ── Persist a display-only result turn (AC-03) ──
        // Append (never rewrite/remove) a visible assistant-style turn so
        // completion is recorded in the transcript itself, not only as a
        // transient toast. `displayOnly` keeps it out of the provider
        // model's prompt history on future follow-ups (see
        // buildConversationHandoff); appendConversationTurn
        // broadcasts the change via the store's process-updated path.
        await store.appendConversationTurn(id, (turnIndex) => ({
            role: 'assistant' as const,
            content: `Context compacted — removed ${messagesRemoved} message${messagesRemoved === 1 ? '' : 's'}, freed ~${tokensRemoved} tokens`,
            timestamp: new Date(),
            turnIndex,
            timeline: [],
            displayOnly: true,
            ...turnProviderAttribution(provider, activeBinding.segmentId),
            // Stored per-turn (not only in `metadata.compaction`) so a
            // second `/compact` cannot erase the first summary.
            ...(summaryContent ? { compactionSummary: summaryContent } : {}),
        }));
        return { result, tokensBefore: usageNumber(proc.currentTokens), tokensAfter: usage?.currentTokens };
    } catch (err: any) {
        // Failure also restores the prior terminal status and clears the
        // in-progress marker (recorded as failed for the UI).
        await writeCompaction(priorStatus, {
            state: 'failed',
            priorStatus,
            startedAt,
            completedAt: new Date().toISOString(),
            ...(instructions ? { customInstructions: instructions } : {}),
            error: err?.message ? String(err.message) : String(err),
        });
        throw compactionError(err?.message || String(err), isCompactUnsupportedError(err));
    }
}

/** Cancels the queued operation only. A running turn or compaction is never aborted here. */
export async function cancelQueuedCompaction(store: ProcessStore, proc: AIProcess, bridge: QueueExecutorBridge): Promise<boolean> {
    return processOperationAdmission.runExclusive(proc.id, async () => {
        const current = await store.getProcess(proc.id, proc.metadata?.workspaceId);
        const compaction = current?.metadata?.compaction;
        if (!current || compaction?.state !== 'queued' || !compaction.taskId) return false;
        if (!bridge.cancelQueuedTask?.(compaction.taskId)) return false;
        await store.updateProcess(proc.id, { metadata: { ...current.metadata!, compaction: {
            ...compaction, state: 'cancelled', completedAt: new Date().toISOString(),
        } } }, current.metadata);
        return true;
    });
}
