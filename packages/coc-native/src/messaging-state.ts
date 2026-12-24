/**
 * What the Teams and WhatsApp bridges save and remember: selections, channel
 * bindings, request receipts, the notice ledger, the Teams connection history,
 * and images waiting for their instructions. Also tells CoC's own messages,
 * echoed by a connector, from requests.
 *
 * Synchronous, as the server TypeScript it replaced was; behavior and file
 * formats are pinned to that code by `rust/core/tests/messaging_state.rs`.
 * There is no JavaScript fallback. Callers own the paths, and the receipts and
 * ledger rows they read: they change a row, then save the whole list.
 */

import path from 'node:path';

import type { MessagingPlatform } from './connector';
import type { InboundImage } from './inbound-image-download';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';
import { decodeGraphHtmlEntities } from './teams/graph/inbound-image';

const EXPORTS = [
    'saveMessagingFile', 'NativeWhatsAppSelection', 'readWhatsAppReceipts', 'NativeTeamsUserStates',
    'teamsChannelBinding', 'bindTeamsChannel', 'NativeTeamsAttempts', 'readJobNoticeLedger', 'isChatJobOrigin',
    'jobNoticesToKeep', 'desktopResultMarker', 'desktopResultLabel', 'chatEchoText', 'chatEchoForms',
    'pendingImageRules', 'NativePendingImages',
] as const;

type NativeStateAddon = Pick<typeof Bindings, typeof EXPORTS[number]>;

let checked: unknown;

function native(): NativeStateAddon {
    const addon = loadNativeAddon() as unknown;
    if (addon !== checked) {
        const candidate = addon as NativeStateAddon | null;
        if (!candidate || !EXPORTS.every(name => typeof candidate[name] === 'function')) {
            throw new NativeAddonLoadError(
                `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the messaging state capability.\n` +
                    'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
            );
        }
        checked = addon;
    }
    return addon as NativeStateAddon;
}

// ============================================================================
// WhatsApp
// ============================================================================

/** The WhatsApp account's selected repo and chats, and the ids of its own messages. Saved on every change. */
export class WhatsAppSelection {
    private readonly selection: Bindings.NativeWhatsAppSelection;

    constructor(file: string) {
        this.selection = new (native().NativeWhatsAppSelection)(file);
    }

    get selectedRepo(): string | null { return this.selection.selectedRepo(); }

    topic(workspaceId: string): string | null { return this.selection.topic(workspaceId); }

    selectRepo(workspaceId: string): void { this.selection.selectRepo(workspaceId); }

    selectTopic(workspaceId: string, processId: string | null): void { this.selection.selectTopic(workspaceId, processId); }

    isOutbound(messageId: string): boolean { return this.selection.isOutbound(messageId); }

    recordOutbound(messageId: string): void { this.selection.recordOutbound(messageId); }
}

/** One WhatsApp request and the chat it is bound to. */
export interface WhatsAppReceipt {
    groupJid: string;
    workspaceId: string;
    processId: string;
    taskId: string;
    inboundId: string;
    outboundIds: string[];
    nextPart: number;
    status: 'queued' | 'sending' | 'delivered';
    admissionPending?: true;
    answerHash?: string;
    header?: string;
    /** Relayed ask_user question message ids, so late quote-replies are recognized. */
    questionIds?: string[];
    /** Captionless media and instruction-request IDs that quote this turn. */
    sourceMessageIds?: string[];
    releaseState?: 'releasing' | 'released';
    /**
     * A completion notice for a handed-off job (`inboundId` is the notice's own
     * message id). A quote-reply continues the job without changing the
     * selected repo/topic.
     */
    notice?: boolean;
}

/** A workspace's saved receipts; none without a file. Throws when any is malformed. */
export function readWhatsAppReceipts(file: string, workspaceId: string): WhatsAppReceipt[] {
    return JSON.parse(native().readWhatsAppReceipts(file, workspaceId)) as WhatsAppReceipt[];
}

/** Replaces a bridge's file of saved rows, whole or not at all. */
export function saveMessagingRows(file: string, rows: readonly object[]): void {
    native().saveMessagingFile(file, JSON.stringify(rows));
}

// ============================================================================
// Teams
// ============================================================================

export interface TeamsUserState {
    /** Selected workspace/repo ID. */
    selectedRepo: string | null;
    /** Explicitly selected topic (process ID). */
    selectedTopic: string | null;
    /** Last topic that received a message from this user. */
    lastActiveTopic: string | null;
}

/** Each Teams user's selection. A state it returned follows later updates. */
export class TeamsUserStateStore {
    private readonly users: Bindings.NativeTeamsUserStates;
    private readonly live = new Map<string, TeamsUserState>();

    constructor(dataDir: string) {
        this.users = new (native().NativeTeamsUserStates)(path.join(dataDir, 'teams-user-state.json'));
    }

    /** The user's state, with nothing selected at first. */
    get(user: string): TeamsUserState {
        return this.live.get(user) ?? this.follow(user, this.users.get(user));
    }

    /** Changes the given fields and saves; saving is best effort. */
    update(user: string, patch: Partial<TeamsUserState>): TeamsUserState {
        const changes = Object.entries(patch).filter(([, value]) => value !== undefined)
            .map(([field, value]) => ({ field, value: value ?? undefined }));
        return this.follow(user, this.users.update(user, changes));
    }

    private follow(user: string, state: TeamsUserState): TeamsUserState {
        const live = Object.assign(this.live.get(user) ?? {}, state);
        this.live.set(user, live);
        return live;
    }
}

export interface TeamsChannelIdentity {
    accountKey: string;
    teamId: string;
    channelId: string;
}

export interface TeamsChannelChat { workspaceId: string; processId: string }

/** The saved channel bindings can't be relied on. */
export class TeamsChannelBindingError extends Error {
    constructor() {
        super('Teams channel binding is unavailable. Configure an available workspace and chat.');
        this.name = 'TeamsChannelBindingError';
    }
}

/** The chat a channel is bound to. Throws on malformed or contradicting bindings. */
export function readTeamsChannelBinding(file: string, { accountKey, teamId, channelId }: TeamsChannelIdentity): TeamsChannelChat | null {
    const { unavailable, chat } = native().teamsChannelBinding(file, { accountKey, teamId, channelId });
    if (unavailable) throw new TeamsChannelBindingError();
    return chat ?? null;
}

/** Binds a channel to a chat, in place of any it had. */
export function saveTeamsChannelBinding(file: string, { accountKey, teamId, channelId }: TeamsChannelIdentity, chat: TeamsChannelChat): void {
    if (!native().bindTeamsChannel(file, { accountKey, teamId, channelId }, chat)) throw new TeamsChannelBindingError();
}

export type TeamsAttemptStage = 'started' | 'authenticating' | 'resolving' | 'starting-polling' | 'connected';
export type TeamsAttemptResult = 'disconnected' | 'superseded' | 'failed' | 'interrupted';
export type TeamsFailureCategory = 'configuration' | 'authentication' | 'resolution' | 'polling' | 'unknown';
export type TeamsEventType = 'poll-failed' | 'inbound-observed' | 'inbound-skipped'
    | 'dispatch-command' | 'dispatch-queued' | 'dispatch-follow-up' | 'dispatch-failed'
    | 'reply-attempt' | 'reply-accepted' | 'reply-rejected';
export type TeamsSkipReason = 'initial' | 'unchanged' | 'own' | 'empty' | 'bot';
export type TeamsActivityFailureCategory = 'polling' | 'dispatch' | 'send';

export interface TeamsAttemptEvent {
    at: string;
    type: TeamsEventType;
    category?: TeamsSkipReason | TeamsActivityFailureCategory;
}

export interface TeamsAttempt {
    id: string;
    startedAt: string;
    phases: Array<{ stage: TeamsAttemptStage; at: string }>;
    endedAt?: string;
    result?: TeamsAttemptResult;
    failureCategory?: TeamsFailureCategory;
    stage: TeamsAttemptStage;
    events: TeamsAttemptEvent[];
    totals: Record<string, number>;
    pollSuccessCount: number;
    lastPollSuccessAt?: string;
    lastSendSuccessAt?: string;
    pollDegraded: boolean;
    sendDegraded: boolean;
    degraded: boolean;
}

/**
 * The machine's history of Teams bridge connections, newest first, in the
 * `documents` table. It holds fixed names, counts and times, never message
 * content. Changes apply only to the attempt that is live.
 */
export class TeamsAttemptStore {
    private readonly attempts: Bindings.NativeTeamsAttempts;

    constructor(db: NativeDatabase, private readonly now: () => Date = () => new Date()) {
        this.attempts = withSqliteError(() =>
            new (native().NativeTeamsAttempts)(nativeDatabaseHandle(db), now().getTime()));
    }

    list(): TeamsAttempt[] {
        return JSON.parse(this.run(now => this.attempts.list(now))) as TeamsAttempt[];
    }

    /** Opens an attempt, superseding the live one, and returns its id. */
    start(): string { return this.run(now => this.attempts.start(now)); }

    phase(id: string, stage: Exclude<TeamsAttemptStage, 'started'>): void {
        this.run(now => this.attempts.phase(id, stage, now));
    }

    finish(id: string, result: TeamsAttemptResult, category?: TeamsFailureCategory): void {
        this.run(now => this.attempts.finish(id, result, category, now));
    }

    poll(id: string, outcome: 'success' | 'failure'): void {
        this.run(now => this.attempts.poll(id, outcome === 'success', now));
    }

    send(id: string, outcome: 'accepted' | 'rejected'): void {
        this.run(now => this.attempts.send(id, outcome === 'accepted', now));
    }

    event(id: string, type: TeamsEventType, reason?: TeamsSkipReason): void {
        this.run(now => this.attempts.event(id, type, reason, now));
    }

    private run<T>(operation: (now: number) => T): T {
        return withSqliteError(() => operation(this.now().getTime()));
    }
}

// ============================================================================
// Job notices
// ============================================================================

/** Where a handed-off job came from: the connector and its group/channel key. No secrets, no paths. */
export interface MessagingJobOrigin {
    connector: MessagingPlatform;
    chatKey: string;
    /** Original Teams thread root for questions and parent results; child notices remain top-level. */
    threadId?: string;
    /** Private authority for desktop handoffs; never renderer/process provenance. */
    desktopMirror?: { workspaceId: string; processId: string; requestId: string; bindingId: string };
}

export function isMessagingJobOrigin(value: unknown): value is MessagingJobOrigin {
    return !!value && typeof value === 'object' && native().isChatJobOrigin(JSON.stringify(value));
}

/**
 * A workspace's notice ledger rows. Without `file`, imports the Teams rows of
 * `archivedFile` into it once. Throws when any row is malformed.
 */
export function readJobNoticeLedger<Row>(file: string, archivedFile: string, workspaceId: string): Row[] {
    return JSON.parse(native().readJobNoticeLedger(file, archivedFile, workspaceId)) as Row[];
}

/** The rows that stay when one is added at `now`: the newest within retention. */
export function jobNoticesToKeep<Row extends { createdAt: string }>(rows: readonly Row[], now: number): Row[] {
    return native().jobNoticesToKeep(rows.map(row => Date.parse(row.createdAt)), now).map(index => rows[index]);
}

/** The receipt and part a message names if CoC may have sent it as a desktop result. */
export function readDesktopResultMarker(connector: MessagingPlatform, text: string): { receipt: string; part: number; total: number } | null {
    return native().desktopResultMarker(connector === 'teams', text);
}

/** How a Teams desktop result part names its receipt. */
export function desktopResultLabel(receipt: string): string {
    return native().desktopResultLabel(receipt);
}

/** True when `text` is how the connector echoes back the chunk CoC sent. */
export function chunkEchoMatches(connector: MessagingPlatform, chunk: string, text: string): boolean {
    const { chatEchoForms, chatEchoText } = native();
    const incoming = chatEchoText(text);
    const forms = chatEchoForms(connector === 'teams', chunk);
    return forms.some(form => chatEchoText(form) === incoming)
        || forms.slice(1).some(form => chatEchoText(decodeGraphHtmlEntities(form)) === incoming);
}

// ============================================================================
// Images waiting for instructions
// ============================================================================

// Rust applies these limits (`pendingImageRules`); a boundary test keeps them equal.
/** Matches the chat image limit; an intended batch is never truncated. */
export const MAX_MESSAGING_IMAGES = 5;
export const PENDING_IMAGE_TTL_MS = 30 * 60_000;
export const MAX_PENDING_IMAGE_CONTEXTS = 256;

export interface PendingImageContext {
    platform: MessagingPlatform;
    conversationId: string;
    threadId?: string;
    senderId: string;
}

/** Resolved routing identity, not display names or the instructions' mode. */
export interface PendingImageScope extends PendingImageContext {
    workspaceId: string;
    chatId: string | null;
}

export type PendingImagesErrorCode = 'expired' | 'binding-changed' | 'batch-limit' | 'capacity' | 'identity' | 'cancelled';

export class PendingImagesError extends Error {
    constructor(readonly code: PendingImagesErrorCode) {
        super(native().pendingImageRules().refusals.find(refusal => refusal.code === code)?.message);
        this.name = 'PendingImagesError';
    }
}

const nativeContext = ({ platform, conversationId, threadId, senderId }: PendingImageContext) =>
    ({ platform, conversationId, threadId, senderId });
const nativeTarget = ({ workspaceId, chatId }: PendingImageScope) => ({ workspaceId, chatId: chatId ?? undefined });

/**
 * One connection's admitted images that came without instructions, in memory
 * only. The images are lazy descriptors: download and storage happen when
 * they are dispatched.
 */
export class PendingImages {
    private readonly pending = new (native().NativePendingImages)();
    private readonly images = new Map<number, InboundImage[]>();

    /** Caller must apply platform admission before retaining a captionless message. */
    add(scope: PendingImageScope, messageId: string, images: readonly InboundImage[]): { duplicate: boolean } {
        const { batch } = this.settle(this.pending.add(nativeContext(scope), nativeTarget(scope), messageId, images.length, Date.now()));
        if (batch === undefined) return { duplicate: true };
        this.images.set(batch, [...(this.images.get(batch) ?? []), ...images]);
        return { duplicate: false };
    }

    /** Non-consuming probe for instruction routing; control commands must not call take. */
    has(context: PendingImageContext): boolean {
        return this.settle(this.pending.has(nativeContext(context))).count > 0;
    }

    /** Count a current binding without consuming; take reports stale/expired batches. */
    count(scope: PendingImageScope): number {
        return this.settle(this.pending.count(nativeContext(scope), nativeTarget(scope), Date.now())).count;
    }

    /** Transfers descriptor ownership once; invalid bindings and expiry reject the whole turn. */
    take(scope: PendingImageScope): InboundImage[] | undefined {
        const { batch } = this.settle(this.pending.take(nativeContext(scope), nativeTarget(scope), Date.now()));
        if (batch === undefined) return undefined;
        const images = this.images.get(batch);
        this.images.delete(batch);
        return images;
    }

    /** Invoke on explicit selection changes, including selecting the same repo/topic. */
    discard(context: PendingImageContext): void {
        this.settle(this.pending.discard(nativeContext(context)));
    }

    /**
     * Clear all pending senders in a conversation thread on explicit repo/topic/create changes
     * (including selecting the same target).
     */
    discardConversation({ platform, conversationId, threadId }: Omit<PendingImageContext, 'senderId'>): void {
        this.settle(this.pending.discardConversation(platform, conversationId, threadId));
    }

    /** Connector shutdown drops descriptors; reconnect/restart requires resending images. */
    dispose(): void {
        this.pending.dispose();
        this.images.clear();
    }

    private settle(outcome: Bindings.NativePendingImageOutcome): Bindings.NativePendingImageOutcome {
        for (const batch of outcome.ended) this.images.delete(batch);
        if (outcome.refusal !== undefined) throw new PendingImagesError(outcome.refusal as PendingImagesErrorCode);
        return outcome;
    }
}
