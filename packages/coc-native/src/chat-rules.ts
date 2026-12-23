/**
 * What a chat may do and what a change to it stores
 * (`rust/core/src/processes/chat_rules.rs`): compaction and rewind guards,
 * usage after a compaction, queued messages that can join a running turn,
 * answers to a chat's questions, title and metadata patches, the provider
 * session that continues it, and which automation sent a turn. Pure; the
 * caller reads and writes the chat.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The exact addon slice this capability requires. */
export type NativeChatRulesAddon = Pick<typeof Bindings, 'chatRuleRun'>;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeChatRules(): NativeChatRulesAddon {
    const addon = loadNativeAddon() as NativeChatRulesAddon | null;
    if (typeof addon?.chatRuleRun === 'function') {return addon;}
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the chat rules capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** A refused request, with the HTTP status and code it answers with. */
export class ChatRuleError extends Error {
    constructor(readonly status: number, message: string, readonly code?: string, readonly fields?: string[]) {
        super(message);
        this.name = 'ChatRuleError';
    }
}

interface Refusal { status: number; message: string; code: string | null; fields?: string[] }

function run<T>(op: { op: string } & Record<string, unknown>): T {
    return JSON.parse(loadNativeChatRules().chatRuleRun(JSON.stringify(op))) as T;
}

/** {@link run}, throwing a {@link ChatRuleError} when the rule refuses. */
function check<T>(op: { op: string } & Record<string, unknown>): T {
    const answer = run<{ error?: Refusal } | null>(op);
    if (answer?.error) {
        const { status, message, code, fields } = answer.error;
        throw new ChatRuleError(status, message, code ?? undefined, fields);
    }
    return answer as T;
}

/** The provider session a chat continues with. */
export interface ChatSessionBinding {
    provider: string;
    sessionId?: string;
    segmentId: string;
    firstTurnIndex: number;
    boundAt?: string;
}

/** Whether a chat has settled: its status and how many messages wait. */
export interface ChatIdleState {
    status: string;
    pending: number;
}

/** Throws unless the chat is idle and has a provider session to compact. */
export function checkCompactable(chat: ChatIdleState & { sessionId?: string }): void {
    check({ op: 'compactGuard', ...chat });
}

/** Throws unless the chat can go back to `target`; `bound` when its session is recorded. */
export function checkRewindable(chat: ChatIdleState & {
    bound: boolean;
    binding: ChatSessionBinding;
    target?: { turnIndex: number; role: string; segmentId?: string; provider?: string; sdkEventId?: string };
}): void {
    check({ op: 'rewindGuard', ...chat });
}

export interface ChatContextUsage {
    currentTokens?: number;
    conversationTokens?: number;
    tokenLimit?: number;
    systemTokens?: number;
    toolDefinitionsTokens?: number;
}

/**
 * The context usage to store after a compaction: what the provider measured,
 * else the stored value less the removed tokens. Undefined to store nothing.
 */
export function usageAfterCompaction(
    prior: Pick<ChatContextUsage, 'currentTokens' | 'conversationTokens'>,
    result: { success?: boolean; contextUsage?: Record<string, unknown> } | undefined,
    tokensRemoved: number,
): ChatContextUsage | undefined {
    return run<ChatContextUsage | null>({
        op: 'compactionUsage',
        prior: { currentTokens: prior.currentTokens, conversationTokens: prior.conversationTokens },
        result: { success: result?.success, contextUsage: result?.contextUsage },
        tokensRemoved,
    }) ?? undefined;
}

/** What the steering rule reads of a queued message. */
export interface SteerableMessage {
    id: string;
    content: string;
    images?: readonly unknown[];
    attachments?: readonly unknown[];
    fileAttachmentMeta?: readonly unknown[];
    skillNames?: readonly unknown[];
    resumeSessionId?: string;
    queuePriority?: string;
    respectQueueBarriers?: boolean;
    relayRequestId?: string;
    context?: object;
    provider?: string;
}

/** Why a queued message cannot join the running turn as a steer; undefined when it can. */
export function pendingSteerRefusal(message: SteerableMessage, provider?: string): string | undefined {
    // Only the counts cross: images can hold megabytes.
    const count = (items?: readonly unknown[]) => ({ length: items?.length ?? 0 });
    const { id, content, resumeSessionId, queuePriority, respectQueueBarriers, relayRequestId } = message;
    return run<string | null>({
        op: 'steerRefusal', provider,
        message: {
            id, content, resumeSessionId, queuePriority, respectQueueBarriers, relayRequestId, provider: message.provider,
            images: count(message.images), attachments: count(message.attachments),
            fileAttachmentMeta: count(message.fileAttachmentMeta), skillNames: count(message.skillNames),
            context: { browserDemo: !!(message.context as { browserDemo?: unknown } | undefined)?.browserDemo },
        },
    }) ?? undefined;
}

/**
 * Checks a batch of answers to a chat's questions and rebuilds each from the
 * fields it may carry. Throws a {@link ChatRuleError} on the first bad one.
 */
export function readQuestionAnswers<T>(answers: readonly object[]): T[] {
    return check<{ answers: T[] }>({ op: 'answers', answers }).answers;
}

/** The title and whole metadata a patch stores; throws a {@link ChatRuleError} on a bad patch. */
export function planChatPatch(
    patch: { customTitle?: unknown; metadata?: unknown },
    metadata: object | undefined | null,
    browserEnabled: boolean,
): { customTitle?: string; metadata?: Record<string, unknown> } {
    return check({ op: 'chatPatch', patch, metadata, browserEnabled });
}

/** The session that continues a chat: `stored`, or one made from an older chat's fields. */
export function activeChatSession<T extends ChatSessionBinding>(stored: T | undefined | null, provider: unknown, sessionId: string | undefined | null): T {
    return run({ op: 'activeSession', stored, provider, sessionId });
}

/** The session to record once a provider reports its id; `segmentId` names a new segment. */
export function advanceChatSession<T extends ChatSessionBinding>(
    current: T | undefined,
    input: { provider: string; sessionId: string; turnIndex: number; now: string; segmentId: string },
): { binding: T; startedNewSegment: boolean } {
    return run({ op: 'advanceSession', current, ...input });
}

/** A well-formed pull request auto-fix marker, without unknown fields. */
export function readPrAutoFix<T>(value: unknown): T | undefined {
    return run<T | null>({ op: 'prAutoFix', value }) ?? undefined;
}

/** Which automation a queued message came from; undefined for a person's. */
export function readAutomationSource<T>(context: Record<string, unknown> | undefined): T | undefined {
    const { source, cronId, wakeupId, triggerId, deliveryId, prAutoFix } = context ?? {};
    if (!source) {return undefined;}
    return run<T | null>({ op: 'automationSource', context: { source, cronId, wakeupId, triggerId, deliveryId, prAutoFix } }) ?? undefined;
}
