/**
 * Owns the follow-up delivery state machine that decides — for a single
 * `POST /api/processes/:id/message` request — whether a message is steered into
 * a live SDK session, buffered as a pending message for server-side drain, or
 * enqueued as a fresh task. The HTTP route keeps request parsing, attachment
 * processing, and response formatting; this service keeps the decision tree and
 * the writes that follow from it (pending-message append, conversation-turn
 * append, and the realtime event intents the route emits).
 *
 * Extracted from `api-process-routes.ts` so the steer/buffer/enqueue semantics
 * can be reasoned about and unit-tested without the full HTTP stack.
 */

import { randomUUID } from 'crypto';
import type {
    ProcessStore,
    AIProcess,
    AIProcessStatus,
    PendingMessage,
    GenericProcessMetadata,
    TurnSource,
    ChatRelaySource,
    ConversationTurn,
} from '@plusplusoneplusplus/forge';
import type { Attachment } from '../../agents';
import { resolveModelForProvider } from '../../agents';
import { isQueueProcessId, toTaskId } from '@plusplusoneplusplus/forge';
import { CHAT_STYLES, DEFAULT_CHAT_STYLE, getRalphContext, isChatStyle, type ChatStyle, type FileAttachmentMeta } from '@plusplusoneplusplus/coc-native';
import type { QueueExecutorBridge } from '../core/api-handler';
import type { ChatProvider } from '../tasks/task-types';
import {
    normalizeChatMode,
    normalizeChatModeOrDefault,
    resolveChatProvider,
    VALID_CHAT_PROVIDERS,
} from '../tasks/task-types';
import { getStoppedChatResumeUnavailableMessage } from '@plusplusoneplusplus/coc-native';
import { buildFollowUpChatModeDisplayBlock, prependChatModeDirective } from '../executors/chat-mode-directive';
import { readActiveProviderSession, turnProviderAttribution } from './active-provider-session';
import {
    ProcessOperationAdmission,
    processOperationAdmission,
} from './process-operation-admission';
import { pendingMessageTask } from './queued-pending-message';
import { recordSteeredUserTurn } from './idle-pending-delivery';
import { truncateDisplayName } from '../shared/queue-utils';
import { resolveFollowUpMode } from '../executors/follow-up-mode';
import { emitMessageQueued, emitPendingMessageAdded, emitMessageSteering } from '../streaming/sse-handler';
import { isAgentIdleOnBackgroundTasks as agentIdleOnBackgroundTasks } from '../streaming/background-tasks-registry';
import { cleanupChatAttachmentTempDir } from '../executors/chat-image-policy';
import type { SteeringBoundary } from '@plusplusoneplusplus/coc-shared/coc';
import { hasLiveAskUser } from '../llm-tools/ask-user-resume';
import { routeFollowUp } from '@plusplusoneplusplus/coc-native';
import { isOrchestratorMetadata } from './relay-sender';

/** Non-terminal statuses where a task may still be executing (mirrors the route). */
const NONTERMINAL_STATUSES: Set<string> = new Set(['queued', 'running', 'cancelling', 'created']);

/** Reasoning-effort values accepted on a per-turn override. */
const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);

/** Delivery modes accepted from the client. */
/** `steer` is the tool-facing name for `immediate`. */
const VALID_DELIVERY_MODES = ['immediate', 'enqueue', 'steer'];

function carriesDeliveryId(context: unknown, deliveryId: string, triggerId?: string): boolean {
    return typeof context === 'object' && context !== null
        && 'deliveryId' in context && context.deliveryId === deliveryId
        && (triggerId === undefined || ('triggerId' in context && context.triggerId === triggerId));
}

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh';

/**
 * Normalized scalar follow-up fields derived purely from the request body and
 * the conversation provider. Does not include content/attachments, which the
 * route assembles separately.
 */
export interface NormalizedFollowUpFields {
    browserDemo?: { inputAllowed: false };
    /** Interaction mode override; legacy `plan` normalizes to Ask, `ralph` is dropped. */
    mode?: string;
    /** Delivery mode; defaults to `enqueue` when absent. */
    deliveryMode: 'immediate' | 'enqueue';
    /** De-duplicated, non-empty selected skill names. */
    selectedSkillNames?: string[];
    /** Client-provided optimistic ID echoed back on realtime events. */
    optimisticId?: string;
    /** Model override that is safe to send to the provider (provider default when undefined). */
    model?: string;
    /** True when the requested model was invalid for the provider and was dropped. */
    modelCoerced: boolean;
    /** Original requested model, when present (used for the coercion log line). */
    requestedModel?: string;
    /** Per-turn reasoning-effort override; unknown values are dropped. */
    effort?: ReasoningEffort;
    /**
     * Style selected for this turn. Unlike the effort override, an unknown
     * value is a client error (HTTP 400) rather than silently dropped, so a
     * style the user picked is never quietly ignored. An omitted field falls
     * back to the `defaultChatStyle` the caller passed in — the server-wide
     * `features.defaultChatStyle`, or `'default'` when the caller has no config
     * to read.
     */
    chatStyle: ChatStyle;
    /** Time zone of the device the user wrote on. */
    timeZone?: string;
    /**
     * Concrete provider the caller asked to run this turn on, when it named one.
     * Undefined means "use the conversation's active provider" — what every
     * client that predates provider switching sends. This value travels with
     * the message from here on; nothing downstream re-reads the provider from
     * mutable process metadata, so a metadata change after the message was
     * accepted cannot retarget it.
     */
    requestedProvider?: ChatProvider;
    /** True when {@link requestedProvider} differs from the active provider. */
    isProviderSwitch: boolean;
}

export type NormalizeFollowUpResult =
    | { ok: true; value: NormalizedFollowUpFields }
    | { ok: false; error: string; code?: string };

/**
 * Normalize the optional scalar fields of a follow-up request body. Pure — the
 * only provider-aware step is model validation, which is itself pure. The single
 * client error (invalid `deliveryMode`) is returned rather than thrown so the
 * route owns the HTTP status.
 */
export function normalizeFollowUpInput(
    body: Record<string, unknown>,
    provider: ChatProvider,
    defaultChatStyle: ChatStyle = DEFAULT_CHAT_STYLE,
): NormalizeFollowUpResult {
    // Requested provider. Omitted keeps the active provider. `auto` is
    // deliberately rejected rather than resolved: a follow-up must name one
    // concrete provider so the message carries an unambiguous target through
    // queueing and retry.
    let requestedProvider: ChatProvider | undefined;
    if (body.provider !== undefined && body.provider !== null) {
        requestedProvider = resolveChatProvider(body.provider);
        if (!requestedProvider) {
            return {
                ok: false,
                code: 'INVALID_PROVIDER',
                error: `Invalid provider: must be one of ${[...VALID_CHAT_PROVIDERS].join(', ')}`,
            };
        }
    }
    // The provider that will actually run the turn — what the model override
    // must be valid for. Validating against the conversation provider instead
    // would let a model belonging to the old provider reach the new one.
    const targetProvider: ChatProvider = requestedProvider ?? provider;

    // Mode: legacy `plan` is accepted as Ask; `ralph` is not a per-turn override.
    const normalizedMode = normalizeChatMode(body.mode);
    const mode: string | undefined = normalizedMode === 'ralph' ? undefined : normalizedMode;

    // Delivery mode (immediate | enqueue; steer = immediate), default to 'enqueue'.
    if (body.deliveryMode !== undefined && body.deliveryMode !== null) {
        if (typeof body.deliveryMode !== 'string' || !VALID_DELIVERY_MODES.includes(body.deliveryMode)) {
            return { ok: false, error: `Invalid deliveryMode: must be one of ${VALID_DELIVERY_MODES.join(', ')}` };
        }
    }
    const deliveryMode: 'immediate' | 'enqueue' = body.deliveryMode === 'immediate' || body.deliveryMode === 'steer' ? 'immediate' : 'enqueue';

    // Selected skills: de-dup non-empty strings.
    const requestedSkillNames = Array.isArray(body.skillNames) ? body.skillNames as unknown[] : undefined;
    const selectedSkillNames: string[] | undefined = requestedSkillNames
        ? [...new Set(requestedSkillNames.filter((value): value is string => typeof value === 'string' && value.trim().length > 0))]
        : undefined;

    const optimisticId: string | undefined = typeof body.optimisticId === 'string' ? body.optimisticId : undefined;

    // Model override, validated against the conversation provider.
    const rawModelOverride: string | undefined = typeof body.model === 'string' && body.model.trim().length > 0 ? body.model.trim() : undefined;
    const resolvedModelOverride = resolveModelForProvider(targetProvider, rawModelOverride);

    // Per-turn reasoning-effort override; unknown values are silently dropped so
    // a stale client never breaks an otherwise-valid follow-up.
    const effort: ReasoningEffort | undefined =
        typeof body.reasoningEffort === 'string' && VALID_EFFORTS.has(body.reasoningEffort)
            ? (body.reasoningEffort as ReasoningEffort)
            : undefined;

    // Per-turn chat style. Omitted falls back to the server-wide default;
    // present-but-unknown is rejected so a client never silently gets a
    // different style than the one it asked for.
    if (body.chatStyle !== undefined && body.chatStyle !== null && !isChatStyle(body.chatStyle)) {
        return { ok: false, error: `Invalid chatStyle: must be one of ${CHAT_STYLES.join(', ')}` };
    }
    const chatStyle: ChatStyle = isChatStyle(body.chatStyle) ? body.chatStyle : defaultChatStyle;
    if (body.browserDemo !== undefined && (
        !body.browserDemo || typeof body.browserDemo !== 'object' || Array.isArray(body.browserDemo)
        || !('inputAllowed' in body.browserDemo) || body.browserDemo.inputAllowed !== false
        || Object.keys(body.browserDemo).length !== 1
    )) {
        return { ok: false, error: 'Invalid browserDemo: expected { inputAllowed: false }' };
    }

    return {
        ok: true,
        value: {
            chatStyle,
            ...(typeof body.timeZone === 'string' && body.timeZone ? { timeZone: body.timeZone } : {}),
            ...(body.browserDemo !== undefined ? { browserDemo: { inputAllowed: false as const } } : {}),
            ...(mode ? { mode } : {}),
            deliveryMode,
            ...(selectedSkillNames ? { selectedSkillNames } : {}),
            ...(optimisticId !== undefined ? { optimisticId } : {}),
            ...(resolvedModelOverride.model ? { model: resolvedModelOverride.model } : {}),
            modelCoerced: resolvedModelOverride.coerced,
            ...(resolvedModelOverride.requestedModel ? { requestedModel: resolvedModelOverride.requestedModel } : {}),
            ...(effort ? { effort } : {}),
            ...(requestedProvider ? { requestedProvider } : {}),
            isProviderSwitch: requestedProvider !== undefined && requestedProvider !== provider,
        },
    };
}

/**
 * Whether a conversation is idle enough to accept a provider switch. A switch
 * starts a brand-new native session, so it can only happen between turns —
 * never steered into or buffered behind an in-flight one.
 *
 * `taskStatus` is the status of the queue task that owns this process, when one
 * exists; the process status is the fallback for the restart case where the
 * task is gone but the process never reached a terminal state.
 */
export function isIdleForProviderSwitch(
    proc: Pick<AIProcess, 'status'> & { pendingAskUser?: unknown },
    taskStatus?: string,
): boolean {
    if (taskStatus === 'running' || taskStatus === 'queued') return false;
    if (!taskStatus && NONTERMINAL_STATUSES.has(proc.status)) return false;
    // A waiting ask_user batch means the provider owns an open turn even though
    // nothing is streaming. A detached batch has no open turn behind it.
    if (Array.isArray(proc.pendingAskUser) && hasLiveAskUser(proc.pendingAskUser)) return false;
    return true;
}

/**
 * Fully-resolved input for a single follow-up delivery: normalized scalar
 * fields plus the content/attachment values the route computed from the body.
 */
export interface FollowUpMessageInput {
    /** AI-facing content (skill tokens preserved). */
    content: string;
    /** Content as shown in the conversation bubble (skills directive prepended). */
    displayContent: string;
    /** Opaque origin request identifier; not derived from sender or message content. */
    relayRequestId?: string;
    /** The name coc-server gave a person's message: what waits has it as its id, and a steered turn's receipt has it. */
    messageId?: string;
    /**
     * Server-assigned stable request receipt (tracked posts). It becomes the
     * relay request ID, pending-message ID and queue task ID so results can be recovered.
     */
    requestReceiptId?: string;
    /** Content with appended text-attachment context, for the executor/enqueue prompt. */
    contentWithContext?: string;
    attachments?: Attachment[];
    /** Validated image data URLs for durable persistence. */
    images?: string[];
    imageTempDir?: string;
    fileAttachmentMeta?: FileAttachmentMeta[];
    selectedSkillNames?: string[];
    mode?: string;
    /** An explicit cross-chat mode selection must run in a new turn. */
    modeBoundary?: boolean;
    chatStyle?: ChatStyle;
    browserDemo?: { inputAllowed: false };
    model?: string;
    effort?: ReasoningEffort;
    deliveryMode: 'immediate' | 'enqueue';
    /** Strict-resume SDK session ID for a cancelled-chat continuation. */
    resumeSessionId?: string;
    optimisticId?: string;
    /** True when the user's large paste was externalized to a temp-file reference. */
    pasteExternalized: boolean;
    /** Process metadata to persist only after this request wins admission. */
    metadataUpdate?: GenericProcessMetadata;
    /** The metadata `metadataUpdate` was made from; the chat's current one when absent. */
    metadataMadeFrom?: GenericProcessMetadata;
    /**
     * Concrete provider this message runs on, resolved once when the request
     * was accepted (the requested provider, or the conversation's active one
     * when the client named none). Every delivery path carries this value with
     * the message — the pending-message buffer, the queue payload, and the
     * drained replay — so nothing downstream has to re-read the provider from
     * process metadata that may since have changed.
     */
    provider?: ChatProvider;
    /** Trusted automation attribution, never accepted from an HTTP body. */
    turnSource?: TurnSource;
    /**
     * The chat that sent this message with `send_message`. Display-only: it is
     * stored as the user turn's `turnSource` and never changes delivery or
     * automation behavior. Never accepted from an HTTP body.
     */
    relayFrom?: ChatRelaySource;
}

/** Which delivery branch handled the message. */
export type DeliveryPath = 'steered' | 'buffered' | 'enqueued' | 'direct-executed';

/**
 * Realtime event intents the service produces; the route emits them once, in
 * order, so emission is not duplicated across the extraction boundary.
 */
export type DeliveryEvent =
    | { kind: 'pending-message-added'; pendingMessage: PendingMessage }
    | { kind: 'message-queued'; turnIndex: number; deliveryMode: 'immediate' | 'enqueue'; delivered: 'steered' | 'queued'; queuePosition: number; optimisticId?: string }
    | { kind: 'message-steering'; turnIndex: number; optimisticId?: string; boundary?: SteeringBoundary; userTurn?: ConversationTurn };

export interface DeliveryResult {
    path: DeliveryPath;
    /** A durable receipt already covers this server-owned message; no new events. */
    reused?: boolean;
    /** Appended user-turn index, or -1 when the message was buffered. */
    turnIndex: number;
    /** Pending message identifier when the follow-up was buffered. */
    pendingMessageId?: string;
    /** Queue task assigned to a newly enqueued follow-up, if available. */
    taskId?: string;
    pasteExternalized: boolean;
    events: DeliveryEvent[];
    boundary?: SteeringBoundary;
    userTurn?: ConversationTurn;
}

/** Emit accepted admission intents; reused receipts contain no intents. */
export function emitDeliveryEvents(store: ProcessStore, processId: string, events: DeliveryEvent[]): void {
    for (const event of events) {
        switch (event.kind) {
            case 'pending-message-added':
                emitPendingMessageAdded(store, processId, event.pendingMessage);
                break;
            case 'message-queued':
                emitMessageQueued(store, processId, event);
                break;
            case 'message-steering':
                emitMessageSteering(store, processId, event);
                break;
        }
    }
}

/** A permanent routing/admission rejection; transient storage errors remain retryable. */
export class ReviewDeliveryRejectedError extends Error {}

/** The parent chat was stopped; server-owned messages never resume it. */
export class ReviewParentStoppedError extends ReviewDeliveryRejectedError {}

/** Definitive rejection before a tracked remote follow-up enters durable delivery. */
export class RemoteFollowUpRejectedError extends ReviewDeliveryRejectedError {}

export class FollowUpModeTransitionError extends Error {}

function validateFollowUpModeBoundary(proc: AIProcess, mode: string | undefined): void {
    const current = normalizeChatModeOrDefault(proc.metadata?.mode);
    if (mode !== 'ask' && mode !== 'autopilot') {
        throw new FollowUpModeTransitionError('A follow-up mode must be ask or autopilot.');
    }
    if ((getRalphContext(proc) || current === 'ralph') && mode !== current) {
        throw new FollowUpModeTransitionError('Cannot change the mode of a Ralph conversation through send_message.');
    }
    if (mode === 'autopilot' && (isOrchestratorMetadata(proc)
        || (proc as AIProcess & { payload?: { readonly?: boolean } }).payload?.readonly === true)) {
        throw new FollowUpModeTransitionError('This conversation must remain read-only.');
    }
}

/** Thrown when the underlying enqueue/dispatch fails; the route maps it to 500. */
export class FollowUpDeliveryError extends Error {
    constructor(public readonly originalError?: unknown) {
        super('Failed to enqueue follow-up');
        this.name = 'FollowUpDeliveryError';
    }
}

/** Thrown when a cross-provider request loses the idle admission race. */
export class ProviderSwitchRequiresIdleError extends Error {
    constructor() {
        super('Cannot switch providers while this conversation is busy. Wait for the current response to finish, then try again.');
        this.name = 'ProviderSwitchRequiresIdleError';
    }
}

export interface ProcessMessageDeliveryDeps {
    store: ProcessStore;
    bridge: QueueExecutorBridge;
    admission?: ProcessOperationAdmission;
    /** Clock provider — injectable for deterministic timestamps in tests. */
    now?: () => Date;
    /** ID provider — injectable for deterministic pending-message IDs in tests. */
    newId?: () => string;
    /** Aggregate queue snapshot for automation identity reconciliation. */
    listTasks?: () => import('@plusplusoneplusplus/forge').QueuedTask[];
}

/**
 * Owns the steer/buffer/enqueue decision for a single follow-up. The route
 * resolves the process, parses the body, processes attachments, and assembles a
 * {@link FollowUpMessageInput}; this service decides the path, performs the
 * store writes, and returns the turn index plus event intents to emit.
 */
export class ProcessMessageDeliveryService {
    private readonly store: ProcessStore;
    private readonly bridge: QueueExecutorBridge;
    private readonly admission: ProcessOperationAdmission;
    private readonly now: () => Date;
    private readonly newId: () => string;
    private readonly listTasks?: ProcessMessageDeliveryDeps['listTasks'];

    constructor(deps: ProcessMessageDeliveryDeps) {
        this.store = deps.store;
        this.bridge = deps.bridge;
        this.admission = deps.admission ?? processOperationAdmission;
        this.now = deps.now ?? (() => new Date());
        this.newId = deps.newId ?? (() => randomUUID());
        this.listTasks = deps.listTasks;
    }

    async deliver(proc: AIProcess, input: FollowUpMessageInput): Promise<DeliveryResult> {
        return this.admission.runExclusive(proc.id, async (contended) => {
            // Header plus the next turn index when the store can read them
            // alone: a full read of a long chat is megabytes and every send
            // paid for it here, inside the per-chat admission lock.
            const slim = typeof this.store.getProcessInfo === 'function'
                && typeof this.store.getNextTurnIndex === 'function';
            const workspaceId = proc.metadata?.workspaceId;
            const currentProc = (slim
                ? await this.store.getProcessInfo!(proc.id, workspaceId)
                : await this.store.getProcess(proc.id, workspaceId)) ?? proc;
            const nextTurnIndex = slim ? await this.store.getNextTurnIndex!(currentProc.id) : undefined;
            const currentBinding = readActiveProviderSession(currentProc);
            if (input.modeBoundary) {
                validateFollowUpModeBoundary(currentProc, input.mode);
                if (!this.bridge.enqueue && (NONTERMINAL_STATUSES.has(currentProc.status)
                    || ['running', 'queued'].includes(this.bridge.findTaskByProcessId?.(currentProc.id)?.status ?? ''))) {
                    throw new FollowUpModeTransitionError('Cannot safely queue a mode change while this conversation is busy.');
                }
            }
            const isProviderSwitch = input.provider !== undefined
                && input.provider !== currentBinding.provider;
            if (isProviderSwitch && (
                contended
                || !isIdleForProviderSwitch(
                    currentProc,
                    this.bridge.findTaskByProcessId?.(currentProc.id)?.status,
                )
            )) {
                throw new ProviderSwitchRequiresIdleError();
            }
            const admittedInput = input.requestReceiptId ? { ...input, relayRequestId: input.requestReceiptId } : input;
            return await this.deliverAdmitted(currentProc, admittedInput, undefined, {}, undefined, nextTurnIndex);
        });
    }

    /**
     * Trusted remote admission uses a destination-owned receipt, never steering or
     * direct execution. Validate ownership/session again under mutation admission
     * and during asynchronous queue routing. Provider switching is excluded.
     */
    async deliverRemoteFollowUpOnce(
        workspaceId: string, processId: string, receiptId: string,
        body: { content: string; mode?: string; model?: string; reasoningEffort?: ReasoningEffort },
    ): Promise<DeliveryResult> {
        if (!receiptId.trim() || !this.bridge.enqueue || !this.bridge.enqueueAdmitted || !this.bridge.getTask) {
            throw new RemoteFollowUpRejectedError('Durable follow-up admission is unavailable');
        }
        return this.admission.runExclusive(processId, async () => {
            const proc = await this.store.getProcess(processId, workspaceId);
            if (!proc || proc.id !== processId || proc.metadata?.workspaceId !== workspaceId) {
                throw new RemoteFollowUpRejectedError('Remote follow-up owner is unavailable');
            }
            const existing = this.followUpReceipt(proc, receiptId);
            if (existing) return existing;
            const binding = readActiveProviderSession(proc);
            const validate = (current: AIProcess | undefined) => {
                if (!current || current.id !== processId || current.type !== 'chat' || current.archived
                    || current.metadata?.workspaceId !== workspaceId
                    || normalizeChatModeOrDefault(current.metadata?.mode) === 'ralph'
                    || getStoppedChatResumeUnavailableMessage(current)
                    || (current.status === 'cancelled' && !readActiveProviderSession(current).sessionId)
                    || readActiveProviderSession(current).provider !== binding.provider
                    || readActiveProviderSession(current).sessionId !== binding.sessionId
                    || readActiveProviderSession(current).segmentId !== binding.segmentId) {
                    throw new RemoteFollowUpRejectedError('Remote follow-up target is unavailable or changed');
                }
                if (body.mode !== undefined) {
                    try {
                        validateFollowUpModeBoundary(current, normalizeChatMode(body.mode));
                    } catch (error) {
                        if (error instanceof FollowUpModeTransitionError) { throw new RemoteFollowUpRejectedError(error.message); }
                        throw error;
                    }
                }
            };
            validate(proc);
            const normalized = normalizeFollowUpInput(body, binding.provider as ChatProvider);
            if (!normalized.ok || !body.content.trim()
                || (body.mode !== undefined && !['ask', 'autopilot', 'plan'].includes(body.mode))) {
                throw new RemoteFollowUpRejectedError('Invalid tracked follow-up');
            }
            const fields = normalized.value;
            const mode = normalizeChatModeOrDefault(fields.mode, normalizeChatModeOrDefault(proc.metadata?.mode));
            return this.deliverAdmitted(proc, {
                content: body.content,
                displayContent: prependChatModeDirective(body.content, buildFollowUpChatModeDisplayBlock({
                    mode, previousMode: normalizeChatModeOrDefault(proc.metadata?.mode), process: proc,
                })),
                mode, model: fields.model, effort: fields.effort,
                modeBoundary: body.mode !== undefined,
                provider: binding.provider as ChatProvider,
                ...(proc.status === 'cancelled' ? { resumeSessionId: binding.sessionId } : {}),
                relayRequestId: receiptId, requestReceiptId: receiptId,
                // A cross-chat follow-up steers into the running turn, like a local one.
                deliveryMode: 'immediate', pasteExternalized: false,
            }, receiptId, { respectQueueBarriers: true }, validate);
        });
    }

    private followUpReceipt(proc: AIProcess, receiptId: string): DeliveryResult | undefined {
        const directTask = this.bridge.getTask?.(receiptId);
        const pendingTask = this.bridge.getTask?.(`pending-${proc.id}-${receiptId}`);
        const pending = proc.pendingMessages?.find(message => message.id === receiptId || message.relayRequestId === receiptId);
        const turn = proc.conversationTurns?.find(message => message.relayRequestId === receiptId);
        if ((directTask && !this.isReviewTask(directTask, proc, receiptId))
            || (pendingTask && !this.isReviewTask(pendingTask, proc, receiptId))
            || (pending && (pending.id !== receiptId || pending.relayRequestId !== receiptId))
            || (turn && turn.role !== 'user')) {
            throw new Error('Remote follow-up receipt conflicts with persisted work');
        }
        const task = directTask ?? pendingTask;
        if (!task && !pending && !turn) return undefined;
        return { path: pending ? 'buffered' : 'enqueued', reused: true, turnIndex: turn?.turnIndex ?? -1,
            ...(pending ? { pendingMessageId: pending.id } : {}), ...(task ? { taskId: task.id } : {}),
            pasteExternalized: false, events: [] };
    }

    /**
     * Admit a server-owned review or PR repair once, using a stable receipt ID.
     * The existing request correlation persists through pending-message drain and
     * execution. This entry point always queues and never resumes a stopped parent.
     */
    async deliverOnce(
        workspaceId: string,
        processId: string,
        receiptId: string,
        input: Pick<FollowUpMessageInput, 'content' | 'displayContent' | 'turnSource'> & {
            respectQueueBarriers?: boolean;
            /** Join the chat's running turn when it can take a steer; otherwise queue as usual. */
            steer?: boolean;
        },
        validateAdmission?: (process: AIProcess | undefined) => void,
    ): Promise<DeliveryResult> {
        return this.deliverReceipt(workspaceId, processId, receiptId, input, 'review', validateAdmission);
    }

    /** Caller validates the PR binding and holds its PR-qualified writer receipt. */
    async deliverPrRepairOnce(
        workspaceId: string, processId: string, receiptId: string,
        input: Pick<FollowUpMessageInput, 'content' | 'displayContent' | 'turnSource'>,
    ): Promise<DeliveryResult> {
        return this.deliverReceipt(workspaceId, processId, receiptId, input, 'pr-repair');
    }

    private async deliverReceipt(
        workspaceId: string, processId: string, receiptId: string,
        input: Pick<FollowUpMessageInput, 'content' | 'displayContent' | 'turnSource'> & { respectQueueBarriers?: boolean; steer?: boolean },
        kind: 'review' | 'pr-repair',
        validateAdmission?: (process: AIProcess | undefined) => void,
    ): Promise<DeliveryResult> {
        const prRepair = kind === 'pr-repair';
        if (prRepair && input.turnSource?.source !== 'trigger') {
            throw new ReviewDeliveryRejectedError('PR automation requires a trigger-owned delivery identity');
        }
        if (!receiptId.trim()) throw new ReviewDeliveryRejectedError('A stable review receipt is required');
        if (!this.bridge.enqueue || !this.bridge.getTask) {
            throw new ReviewDeliveryRejectedError('Durable review delivery requires queue admission and lookup');
        }
        if (validateAdmission && !this.bridge.enqueueAdmitted) {
            throw new ReviewDeliveryRejectedError('Guarded delivery requires admitted queue routing');
        }
        return this.admission.runExclusive(processId, async () => {
            let proc = await this.store.getProcess(processId, workspaceId);
            if (!proc || proc.metadata?.workspaceId !== workspaceId) {
                throw new ReviewDeliveryRejectedError('Review parent is unavailable in its originating workspace');
            }
            if (input.turnSource?.source === 'trigger' && (
                !prRepair || input.turnSource.deliveryId !== receiptId
                || !input.turnSource.triggerId
            )) {
                throw new ReviewDeliveryRejectedError('A trigger delivery must be a PR repair with its delivery identity');
            }
            validateAdmission?.(proc);
            const pending = proc.pendingMessages?.find(message => message.relayRequestId === receiptId
                || (input.turnSource && message.context?.deliveryId === receiptId));
            const turn = proc.conversationTurns?.find(message => message.role === 'user'
                && (message.relayRequestId === receiptId || (input.turnSource && message.turnSource?.deliveryId === receiptId)));
            const task = this.bridge.getTask!(receiptId) ?? (input.turnSource ? this.listTasks?.().find(task =>
                carriesDeliveryId(task.payload.context, receiptId)) : undefined);
            const matchesWake = task?.type === 'chat' && task.processId === processId
                && task.payload.processId === processId && task.payload.workspaceId === workspaceId
                && carriesDeliveryId(task.payload.context, receiptId, input.turnSource?.triggerId);
            if (task && (input.turnSource ? !matchesWake : !this.isReviewTask(task, proc, receiptId))) {
                throw new ReviewDeliveryRejectedError('Review receipt conflicts with another queue task');
            }

            if (pending || turn || task) {
                return {
                    path: pending ? 'buffered' : 'enqueued', reused: true,
                    turnIndex: turn?.turnIndex ?? -1,
                    ...(pending ? { pendingMessageId: pending.id } : {}),
                    ...(task ? { taskId: task.id } : {}),
                    pasteExternalized: false, events: [],
                };
            }
            if (proc.status === 'cancelled' || proc.status === 'cancelling') {
                throw new ReviewParentStoppedError('Review parent has been stopped');
            }
            const mode = prRepair ? 'autopilot' : await resolveFollowUpMode(this.store, processId);
            if (validateAdmission) {
                proc = await this.store.getProcess(processId, workspaceId);
                validateAdmission(proc);
                if (!proc) throw new ReviewDeliveryRejectedError('Review parent is unavailable');
            }
            return this.deliverAdmitted(proc, {
                ...input, relayRequestId: receiptId, deliveryMode: input.steer && !prRepair ? 'immediate' : 'enqueue', pasteExternalized: false,
                mode,
            }, receiptId, prRepair ? { queuePriority: 'high', respectQueueBarriers: true }
                : input.respectQueueBarriers ? { respectQueueBarriers: true } : {}, validateAdmission);
        });
    }

    /** Persist a server notice without an AI request or any change to queue state. */
    async deliverNoticeOnce(
        workspaceId: string, processId: string, receiptId: string, content: string,
    ): Promise<'deferred' | 'delivered'> {
        if (!receiptId.trim()) throw new ReviewDeliveryRejectedError('A stable notice receipt is required');
        return this.admission.runExclusive(processId, async () => {
            const proc = await this.store.getProcess(processId, workspaceId);
            if (!proc || proc.metadata?.workspaceId !== workspaceId) {
                throw new ReviewDeliveryRejectedError('Notice parent is unavailable in its originating workspace');
            }
            const existing = proc.conversationTurns?.find(turn => turn.relayRequestId === receiptId);
            if (existing) {
                if (existing.role !== 'assistant' || !existing.displayOnly) {
                    throw new ReviewDeliveryRejectedError('Notice receipt conflicts with another conversation turn');
                }
                return 'delivered';
            }
            const task = this.bridge.findTaskByProcessId?.(processId);
            if (NONTERMINAL_STATUSES.has(proc.status) || (task && NONTERMINAL_STATUSES.has(task.status))
                || proc.pendingAskUser || proc.pendingAskUserAnswer) return 'deferred';
            const appended = await this.store.appendConversationTurn(processId, turnIndex => ({
                role: 'assistant', content, timestamp: this.now(), turnIndex,
                timeline: [], displayOnly: true, relayRequestId: receiptId,
            }));
            if (!appended) throw new ReviewDeliveryRejectedError('Notice parent is unavailable');
            return 'delivered';
        });
    }

    /**
     * Steer a server notice (e.g. "your PR conflicts again") into the chat's
     * running turn, once per receipt, through the same steer and record path
     * as queued messages steered into a long turn. Never buffers or starts a
     * turn: when no turn is running (or it cannot take a steer) the caller's
     * normal delivery applies. True when the turn took it, now or before.
     * With `message` it is one of the chat's messages, whose receipt and sender
     * its turn carries and which never goes ahead of those that wait.
     */
    async steerNoticeOnce(
        workspaceId: string, processId: string, receiptId: string, content: string, message?: { relayFrom?: ChatRelaySource },
    ): Promise<boolean> {
        if (!receiptId.trim()) throw new ReviewDeliveryRejectedError('A stable notice receipt is required');
        return this.admission.runExclusive(processId, async () => {
            const proc = await this.store.getProcess(processId, workspaceId);
            if (!proc || proc.metadata?.workspaceId !== workspaceId) {
                throw new ReviewDeliveryRejectedError('Notice parent is unavailable in its originating workspace');
            }
            if (proc.conversationTurns?.some(turn => turn.role === 'user'
                && (turn.steered === true && turn.optimisticId === receiptId || message && turn.relayRequestId === receiptId))) {
                return true;
            }
            if (message && proc.pendingMessages?.length) return false;
            const task = this.bridge.findTaskByProcessId?.(processId);
            if (proc.status !== 'running' || task?.status !== 'running' || !this.bridge.steerProcess
                || this.bridge.findCompactionTask?.(processId) || proc.metadata?.compaction?.state === 'queued'
                || proc.metadata?.compaction?.state === 'running'
                || hasLiveAskUser(proc.pendingAskUser) || proc.pendingAskUserAnswer) return false;
            const steered = await this.bridge.steerProcess(processId, content, receiptId);
            if (!steered) return false;
            await recordSteeredUserTurn(this.store, proc, { id: receiptId, content, ...(message ? { ...message, relayRequestId: receiptId } : {}) }, steered, this.now);
            return true;
        });
    }

    private isReviewTask(task: import('@plusplusoneplusplus/forge').QueuedTask, proc: AIProcess, receiptId: string): boolean {
        return task.type === 'chat' && task.processId === proc.id
            && task.payload.processId === proc.id
            && task.payload.workspaceId === proc.metadata?.workspaceId
            && task.payload.relayRequestId === receiptId;
    }

    private async deliverAdmitted(proc: AIProcess, input: FollowUpMessageInput, reviewReceiptId?: string, scheduling: Pick<PendingMessage, 'queuePriority' | 'respectQueueBarriers'> = {},
        validateAdmission?: (process: AIProcess | undefined) => void,
        /** From the store when `proc` was read without its turns. */
        nextTurnIndex?: number): Promise<DeliveryResult> {
        const id = proc.id;
        const priorStatus = proc.status;
        const compactionPending = !!this.bridge.findCompactionTask?.(id)
            || proc.metadata?.compaction?.state === 'queued'
            || proc.metadata?.compaction?.state === 'running';
        const activeBinding = readActiveProviderSession(proc);
        const events: DeliveryEvent[] = [];
        const requestCorrelation = input.relayRequestId !== undefined
            ? { relayRequestId: input.relayRequestId }
            : {};
        const reviewContext = {
            ...(input.browserDemo ? { browserDemo: input.browserDemo } : {}),
        };

        // Turn index this message will occupy — the cutoff a reconstructed
        // continuation quotes history strictly before. Captured before the
        // append so the executor can be told about the message it is running
        // even when the append has not landed yet, and read from the accepted
        // snapshot so it can never overshoot and quote the message back to the
        // provider as if it were history. Stores allocate past the highest
        // index, so a gap (a replaced streaming placeholder, a purged turn)
        // must not make the predicted index point at an older turn.
        const historyCutoffTurnIndex = nextTurnIndex ?? (proc.conversationTurns ?? [])
            .reduce((next, turn) => Math.max(next, turn.turnIndex + 1), proc.conversationTurns?.length ?? 0);

        let path: DeliveryPath = 'enqueued';
        let buffered = false;
        let pendingMessageId: string | undefined;
        let taskId: string | undefined;
        let steerSucceeded = false;
        let steeringId: string | undefined;
        let steeringBoundary: SteeringBoundary | undefined;
        let steeredUserTurn: ConversationTurn | undefined;

        // Buffer a follow-up as a pending message for server-side drain. The user
        // turn is NOT appended here — it is deferred until drainPendingMessages
        // appends it after the in-flight assistant response, preserving correct
        // [user, assistant, user, assistant] ordering. The append is atomic so
        // concurrent follow-ups cannot lose each other's pending messages.
        const bufferAsPendingMessage = async () => {
            validateAdmission?.(proc);
            buffered = true;
            path = 'buffered';
            const pendingMessage = {
                id: reviewReceiptId ?? input.requestReceiptId ?? input.messageId ?? this.newId(),
                ...requestCorrelation,
                ...scheduling,
                ...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}),
                content: input.browserDemo ? input.contentWithContext ?? input.content : input.content,
                displayContent: input.displayContent,
                ...(input.images ? { images: input.images } : {}),
                ...(input.pasteExternalized ? { pasteExternalized: true } : {}),
                ...(input.model ? { model: input.model } : {}),
                ...(input.provider ? { provider: input.provider } : {}),
                ...(input.chatStyle ? { chatStyle: input.chatStyle } : {}),
                ...(input.effort ? { reasoningEffort: input.effort } : {}),
                ...(input.mode ? { mode: input.mode } : {}),
                ...(input.attachments ? { attachments: input.attachments } : {}),
                ...(input.imageTempDir ? { imageTempDir: input.imageTempDir } : {}),
                ...(input.fileAttachmentMeta ? { fileAttachmentMeta: input.fileAttachmentMeta } : {}),
                ...(input.selectedSkillNames && input.selectedSkillNames.length > 0 ? { skillNames: input.selectedSkillNames } : {}),
                ...(input.turnSource || Object.keys(reviewContext).length ? { context: { ...input.turnSource, ...reviewContext } } : {}),
                ...(input.relayFrom ? { relayFrom: input.relayFrom } : {}),
                createdAt: this.now().toISOString(),
            };
            await this.store.appendPendingMessage(id, pendingMessage);
            pendingMessageId = pendingMessage.id;
            events.push({ kind: 'pending-message-added', pendingMessage });
            if (compactionPending && this.bridge.enqueue) {
                taskId = await (this.bridge.enqueueAdmitted ?? this.bridge.enqueue).call(this.bridge, pendingMessageTask(proc, pendingMessage));
            }
        };

        try {
            if (input.metadataUpdate) {
                await this.store.updateProcess(id, { metadata: { ...input.metadataUpdate,
                    chatStyleContext: proc.metadata?.chatStyleContext,
                    ...(proc.metadata?.compaction ? { compaction: proc.metadata.compaction } : {}) } }, input.metadataMadeFrom ?? proc.metadata);
            }
            const parentTask = this.bridge.findTaskByProcessId?.(id);
            // Only a real mode change needs its own turn. A follow-up that
            // names the mode the chat is already in (an orchestrator passing
            // `mode: "autopilot"` to an autopilot thread) steers like one
            // that names none; the running turn's mode is the chat's mode.
            const changesMode = !!input.modeBoundary
                && normalizeChatModeOrDefault(input.mode) !== normalizeChatModeOrDefault(proc.metadata?.mode);
            const taskRunning = parentTask?.status === 'running';
            // The decision is proved with Verus (coc-native rust/api-core,
            // chat_delivery.rs): a new turn never starts while one is live or a
            // compaction is pending, and a steer only joins a running turn.
            const route = routeFollowUp({
                hasQueue: !!this.bridge.enqueue,
                compactionPending,
                taskExists: !!parentTask,
                taskRunning,
                taskQueued: parentTask?.status === 'queued',
                processLive: NONTERMINAL_STATUSES.has(priorStatus),
                changesMode,
                browserDemo: !!input.browserDemo,
                canSteer: !!this.bridge.steerProcess,
                immediate: input.deliveryMode === 'immediate',
                // A queued (not steered) message also goes in now when the
                // agent's reply is done and only background tasks keep the
                // turn open: the agent is idle, so waiting gains nothing.
                plainWhileIdle: taskRunning && !reviewReceiptId && !input.images?.length && !input.attachments?.length
                    && !input.selectedSkillNames?.length && !input.resumeSessionId && !scheduling.queuePriority
                    && !scheduling.respectQueueBarriers && (!input.provider || input.provider === activeBinding.provider)
                    && agentIdleOnBackgroundTasks(id),
                review: !!reviewReceiptId,
                waitingInput: hasLiveAskUser(proc.pendingAskUser) || !!proc.pendingMessages?.length,
            });
            if (route === 'direct') {
                path = 'direct-executed';
            } else if (route === 'buffer') {
                // Task running/queued, compaction pending, or task not found
                // but process was non-terminal: the server drains on completion.
                await bufferAsPendingMessage();
            } else if (route === 'steer') {
                // A steer joins the running turn and carries no style block;
                // the selection rides metadataUpdate, so the next real turn
                // applies it.
                steeringId = input.optimisticId ?? this.newId();
                // The steer carries what a queued turn would: attached text
                // file contents and the attached files (images) themselves.
                const steerContent = input.contentWithContext ?? input.content;
                const steered = await (input.attachments?.length
                    ? this.bridge.steerProcess!(id, steerContent, steeringId, input.attachments)
                    : this.bridge.steerProcess!(id, steerContent, steeringId));
                if (!steered) {
                    // No live turn accepted it (ended, settling, or provider
                    // cannot steer); buffer for server-side drain. An agent
                    // that is still starting gets it as soon as it can.
                    await bufferAsPendingMessage();
                    this.bridge.steerOnceStarted?.(id, pendingMessageId!);
                } else {
                    steerSucceeded = true;
                    if (typeof steered === 'object') steeringBoundary = steered;
                    path = 'steered';
                }
            } else {
                const displayName = truncateDisplayName(input.content.trim());
                // Terminal status (failed or resumable cancelled) or restart fallback → enqueue.
                const enqueueWsId = (proc.metadata?.workspaceId as string) ?? undefined;
                taskId = await (this.bridge.enqueueAdmitted ?? this.bridge.enqueue)!.call(this.bridge, {
                    ...(reviewReceiptId || input.requestReceiptId
                        ? { id: reviewReceiptId ?? input.requestReceiptId }
                        : isQueueProcessId(id) ? { id: toTaskId(id) } : {}),
                    processId: id,
                    type: 'chat',
                    priority: scheduling.queuePriority ?? 'normal',
                    payload: {
                        kind: 'chat',
                        prompt: input.contentWithContext ?? input.content,
                        ...requestCorrelation,
                        processId: id,
                        ...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}),
                        attachments: input.attachments,
                        imageTempDir: input.imageTempDir,
                        images: input.images,
                        ...(input.fileAttachmentMeta ? { fileAttachmentMeta: input.fileAttachmentMeta } : {}),
                        workingDirectory: proc.workingDirectory,
                        ...(enqueueWsId ? { workspaceId: enqueueWsId } : {}),
                        readonly: (proc as { payload?: { readonly?: boolean } }).payload?.readonly,
                        ...(input.turnSource || Object.keys(reviewContext).length || input.selectedSkillNames?.length ? { context: {
                            ...input.turnSource,
                            ...reviewContext,
                            ...(input.selectedSkillNames?.length ? { skills: input.selectedSkillNames } : {}),
                        } } : {}),
                        ...(input.mode ? { mode: input.mode } : {}),
                        ...(input.model ? { model: input.model } : {}),
                        ...(input.provider ? { provider: input.provider } : {}),
                        ...(input.chatStyle ? { chatStyle: input.chatStyle } : {}),
                        historyCutoffTurnIndex,
                        ...(input.effort ? { reasoningEffort: input.effort } : {}),
                        deliveryMode: input.deliveryMode,
                    },
                    // Mirror the per-turn reasoning-effort into config so executors
                    // that inspect `task.config.reasoningEffort` also see it.
                    config: { ...(input.effort ? { reasoningEffort: input.effort } : {}),
                        ...(scheduling.respectQueueBarriers ? { respectQueueBarriers: true } : {}) },
                    displayName,
                }, ...(validateAdmission ? [validateAdmission] as const : []));
                path = 'enqueued';
            }
        } catch (err) {
            // taskAdded observers may throw after durable admission. Retain that
            // exact receipt rather than rolling back accepted work or replaying it.
            const receiptId = reviewReceiptId ?? input.requestReceiptId;
            const accepted = receiptId ? this.bridge.getTask?.(receiptId) : undefined;
            if (accepted && this.isReviewTask(accepted, proc, receiptId!)) {
                taskId = accepted.id;
            } else {
                if (err instanceof ReviewDeliveryRejectedError) throw err;
                await this.store.updateProcess(id, { status: priorStatus as AIProcessStatus }).catch(() => {});
                throw new FollowUpDeliveryError(err);
            }
        }

        // Persist the user turn and mark the process running atomically. Skipped
        // for the buffered path — the turn is deferred until drainPendingMessages
        // appends it after the current assistant response completes.
        let turnIndex = -1;
        if (!buffered) {
            const appendResult = await this.store.appendConversationTurn(
                id,
                (idx) => ({
                    role: 'user' as const,
                    content: input.displayContent,
                    timestamp: this.now(),
                    turnIndex: idx,
                    // As a waiting message's own turn is marked when it starts.
                    ...(input.messageId ? { relayRequestId: `pending:${input.messageId}` } : {}),
                    ...requestCorrelation,
                    ...(input.turnSource ?? input.relayFrom ? { turnSource: input.turnSource ?? input.relayFrom } : {}),
                    timeline: steerSucceeded ? [{
                        type: 'steering' as const,
                        steeringId,
                        ...(steeringBoundary ? {
                            contentOffset: steeringBoundary.contentOffset,
                            timelineIndex: steeringBoundary.timelineIndex,
                            eventOffset: steeringBoundary.eventOffset,
                        } : {}),
                        timestamp: steeringBoundary ? new Date(steeringBoundary.timestamp) : this.now(),
                    }] : [],
                    ...(steerSucceeded ? { optimisticId: steeringId, steered: true } : {}),
                    images: input.images,
                    ...(input.pasteExternalized ? { pasteExternalized: true } : {}),
                    ...(input.model ? { model: input.model } : {}),
                    ...(input.mode ? { mode: input.mode } : {}),
                    // The segment is only known when this message continues the
                    // active one. A cross-provider message has no segment until
                    // the target provider reports a session, so it stays
                    // unattributed rather than claiming the outgoing segment.
                    ...turnProviderAttribution(
                        input.provider,
                        input.provider === activeBinding.provider ? activeBinding.segmentId : undefined,
                    ),
                }),
                steerSucceeded ? undefined : { additionalUpdates: { status: 'running' } },
            );
            turnIndex = appendResult?.turn.turnIndex ?? nextTurnIndex ?? (proc.conversationTurns?.length ?? 0);
            if (steerSucceeded) steeredUserTurn = appendResult?.turn;
        }
        if (path === 'direct-executed') {
            this.bridge.executeFollowUp(id, input.contentWithContext ?? input.content, input.attachments, input.mode,
                input.deliveryMode, input.images, input.selectedSkillNames, input.model, undefined, input.effort,
                input.resumeSessionId, {
                    ...(input.provider ? { requestedProvider: input.provider } : {}),
                    ...(input.chatStyle ? { chatStyle: input.chatStyle } : {}),
                    ...(input.browserDemo ? { browserDemo: input.browserDemo } : {}),
                    historyCutoffTurnIndex: turnIndex,
                }).catch(() => {
                }).finally(() => {
                    cleanupChatAttachmentTempDir(input.imageTempDir, input.attachments, input.images);
                });
        }

        events.push({
            kind: 'message-queued',
            turnIndex,
            deliveryMode: input.deliveryMode,
            delivered: steerSucceeded ? 'steered' : 'queued',
            queuePosition: input.deliveryMode === 'immediate' ? 0 : 1,
            ...(input.optimisticId !== undefined ? { optimisticId: input.optimisticId } : {}),
        });

        if (steerSucceeded) {
            events.push({
                kind: 'message-steering',
                turnIndex,
                optimisticId: steeringId,
                ...(steeringBoundary ? { boundary: steeringBoundary } : {}),
                ...(steeredUserTurn ? { userTurn: steeredUserTurn } : {}),
            });
        }

        return { path, turnIndex, ...(pendingMessageId ? { pendingMessageId } : {}),
            ...(steeringBoundary ? { boundary: steeringBoundary } : {}),
            ...(steeredUserTurn ? { userTurn: steeredUserTurn } : {}),
            ...(taskId ? { taskId } : {}), pasteExternalized: input.pasteExternalized, events };
    }
}
