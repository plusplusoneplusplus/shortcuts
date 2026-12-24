/**
 * The chat executors' policies, run natively (`rust/core/src/executors`).
 *
 * Was coc `server/executors/`: `tool-call-ledger.ts` (whole), the pure half
 * of `chat-image-policy.ts` (failure texts, which attachments are images, the
 * Copilot vision check and the temp-folder cleanup), the reasoning half of
 * `chat-turn-policy-resolver.ts` and the fixed rules of
 * `llm-tool-approval-gate.ts` (which tools are gated, card labels, texts)
 * and the title model policy of `title-generator.ts`. The exported names and shapes are the old ones where they moved whole.
 *
 * coc keeps the WSL transport check and connector image revalidation, the
 * model resolution, config read and metadata fetch of the turn policy, and
 * the approval gate's handler wrapping, prompt and session approvals, and
 * the title service's provider call.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type { ReasoningEffort } from './generated-model-types';
import type * as Bindings from './native-bindings';

/** The slice of the addon this capability needs. */
export interface NativeExecutorPoliciesAddon {
    executorToolLedgerList: typeof Bindings.executorToolLedgerList;
    executorChatImageFailureText: typeof Bindings.executorChatImageFailureText;
    executorChatImageIndexes: typeof Bindings.executorChatImageIndexes;
    executorCopilotImageModelFailure: typeof Bindings.executorCopilotImageModelFailure;
    executorCleanupChatAttachmentTempDir: typeof Bindings.executorCleanupChatAttachmentTempDir;
    executorResolveTurnReasoning: typeof Bindings.executorResolveTurnReasoning;
    executorPersistedReasoningEffort: typeof Bindings.executorPersistedReasoningEffort;
    executorLlmToolApprovalConstants: typeof Bindings.executorLlmToolApprovalConstants;
    executorLlmToolGatedTools: typeof Bindings.executorLlmToolGatedTools;
    executorLlmToolApprovalLabel: typeof Bindings.executorLlmToolApprovalLabel;
    executorTitleGenerationPolicy: typeof Bindings.executorTitleGenerationPolicy;
    executorTitleModelMismatch: typeof Bindings.executorTitleModelMismatch;
}

const ADDON_FUNCTIONS: readonly (keyof NativeExecutorPoliciesAddon)[] = [
    'executorToolLedgerList',
    'executorChatImageFailureText',
    'executorChatImageIndexes',
    'executorCopilotImageModelFailure',
    'executorCleanupChatAttachmentTempDir',
    'executorResolveTurnReasoning',
    'executorPersistedReasoningEffort',
    'executorLlmToolApprovalConstants',
    'executorLlmToolGatedTools',
    'executorLlmToolApprovalLabel',
    'executorTitleGenerationPolicy',
    'executorTitleModelMismatch',
];

let cached: NativeExecutorPoliciesAddon | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeExecutorPolicies(): NativeExecutorPoliciesAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && ADDON_FUNCTIONS.every(name => typeof addon[name] === 'function')) {
        return (cached = addon as unknown as NativeExecutorPoliciesAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the executor policies capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** `JSON.stringify` of an optional value; `undefined` stays absent. */
function optJson(value: unknown): string | undefined {
    return value === undefined ? undefined : JSON.stringify(value);
}

// ============================================================================
// Tool-call ledger
// ============================================================================

export type LedgerScope = 'current' | 'any';

export interface LedgerEntry {
    id: string;
    name: string;
    status: 'running' | 'completed' | 'failed';
    result?: string;
    error?: string;
    /** True when the call belongs to the in-flight turn. */
    current: boolean;
}

export interface ToolCallLedger {
    /** Tool calls in time order (oldest first), excluding `excludeId`. */
    list(opts: { excludeId?: string; scope: LedgerScope }): Promise<LedgerEntry[]>;
}

/** The timeline item fields the ledger reads. */
export interface LedgerTimelineItem {
    type: string;
    toolCall?: {
        id?: unknown;
        name?: unknown;
        toolName?: unknown;
        parentToolCallId?: unknown;
        result?: unknown;
        error?: unknown;
    } | null;
}

export interface ToolCallLedgerSources {
    /** Live timeline buffer of the in-flight turn (undefined when no turn is streaming). */
    getLiveTimeline: () => readonly LedgerTimelineItem[] | undefined;
    /** Stored conversation turns for the same process. */
    getStoredTurns: () => Promise<readonly { timeline?: readonly LedgerTimelineItem[] | null }[] | undefined>;
}

const TOOL_ITEM_TYPES = new Set(['tool-start', 'tool-complete', 'tool-failed']);

function slimTimeline(items: readonly LedgerTimelineItem[]): unknown[] {
    return items.filter(item => TOOL_ITEM_TYPES.has(item.type)).map(({ type, toolCall: c }) => ({
        type,
        toolCall: c && typeof c === 'object'
            ? { id: c.id, name: c.name, toolName: c.toolName, parentToolCallId: c.parentToolCallId, result: c.result, error: c.error }
            : null,
    }));
}

/**
 * Read-only view of one process's tool calls, used by the `system_one` tool.
 * The current turn comes from the live streaming timeline buffer (store
 * writes are throttled, so the buffer is the source of truth mid-turn);
 * earlier turns from the stored conversation.
 */
export function createToolCallLedger(sources: ToolCallLedgerSources): ToolCallLedger {
    return {
        async list({ excludeId, scope }) {
            const live = slimTimeline(sources.getLiveTimeline() ?? []);
            const stored = scope === 'any'
                ? ((await sources.getStoredTurns()) ?? []).map(turn => slimTimeline(turn.timeline ?? []))
                : undefined;
            return JSON.parse(loadNativeExecutorPolicies().executorToolLedgerList(
                JSON.stringify(live), optJson(stored), optJson(excludeId),
            )) as LedgerEntry[];
        },
    };
}

// ============================================================================
// Chat image policy
// ============================================================================

export type ChatImageFailureKind = 'storage' | 'provider' | 'wsl' | 'model' | 'unknownModel';

let failureText: Record<ChatImageFailureKind, string> | undefined;

function chatImageFailureText(): Record<ChatImageFailureKind, string> {
    return (failureText ??= JSON.parse(loadNativeExecutorPolicies().executorChatImageFailureText()));
}

/** Fixed messages safe to send through either messaging answer relay. */
export const CHAT_IMAGE_FAILURE_TEXT: Readonly<Record<ChatImageFailureKind, string>> = Object.freeze(
    Object.defineProperties({} as Record<ChatImageFailureKind, string>, Object.fromEntries(
        (['storage', 'provider', 'wsl', 'model', 'unknownModel'] as const).map(kind =>
            [kind, { enumerable: true, get: () => chatImageFailureText()[kind] }]),
    )),
);

/** The attachment fields the image policy reads. */
export interface ChatImageAttachmentLike {
    type?: unknown;
    path?: unknown;
}

function slimAttachments(attachments: readonly ChatImageAttachmentLike[]): Bindings.ExecutorImageAttachment[] {
    return attachments.map(a => ({ kind: typeof a.type === 'string' ? a.type : undefined, path: String(a.path) }));
}

/** The image file attachments (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`). */
export function getChatImageAttachments<T extends ChatImageAttachmentLike>(attachments: readonly T[] | undefined): T[] {
    if (!attachments) return [];
    return loadNativeExecutorPolicies().executorChatImageIndexes(slimAttachments(attachments)).map(i => attachments[i]);
}

/** Copilot's catalog advertises vision; provider-default identity is unknown. */
export function assertCopilotImageModel(
    modelId: string | undefined,
    model: { id?: unknown; capabilities?: { supports?: { vision?: unknown } } } | undefined,
): void {
    const failure = loadNativeExecutorPolicies().executorCopilotImageModelFailure(
        modelId || undefined,
        optJson(model ? { id: model.id, vision: model.capabilities?.supports?.vision } : undefined),
    ) as ChatImageFailureKind | null;
    if (failure) throw new Error(chatImageFailureText()[failure]);
}

/**
 * Remove a turn's attachment temp folder, keeping the images it admitted (by
 * name, or by the extension of a decodable image data URL in `images`) so
 * local children can still read them. Returns `true` when the folder could
 * not be listed (anything but a missing folder); the caller logs it.
 */
export function cleanupChatImageTempDir(
    tempDir: string | undefined,
    attachments?: readonly ChatImageAttachmentLike[],
    images?: readonly unknown[],
): boolean {
    if (!tempDir) return false;
    return loadNativeExecutorPolicies().executorCleanupChatAttachmentTempDir(
        process.cwd(),
        tempDir,
        slimAttachments(attachments ?? []),
        // Persisted history can be damaged; anything but a string is no image.
        (images ?? []).map(image => typeof image === 'string' ? image : null),
    );
}

// ============================================================================
// Turn reasoning policy
// ============================================================================

export interface TurnReasoningInput {
    provider: string;
    /** The resolved model; `undefined` is the provider default. */
    modelId: string | undefined;
    /** Catalog metadata for the model. */
    model: unknown;
    /** Explicit per-turn effort. */
    requestedEffort: string | undefined;
    /** The chat's own effort, for a message that names none; never fails the turn. */
    chatEffort?: string;
    /** Run at the lowest effort the model takes (project orchestrators). */
    lowestEffort?: boolean;
    /**
     * The config file's `models` block. Read only when neither `lowestEffort`
     * nor `requestedEffort` is set and there is a model; load it lazily.
     */
    models?: unknown;
}

export type TurnReasoningOutcome =
    | {
        modelId?: string;
        reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh';
        contextTier?: 'long_context';
        /** Set when a saved preference the model can't take was ignored. */
        warning?: string;
    }
    | {
        /** The reasoning selection's refusal. */
        error: string;
        requestedEffort?: string;
        /** `true` for a refused per-turn or saved effort the caller may recover from. */
        recoverable: boolean;
        /** The tier, kept when the caller recovers. */
        contextTier?: 'long_context';
    };

/** Whether the reasoning resolution reads the persisted `models` block. */
export function turnReasoningReadsPersistedEffort(input: Pick<TurnReasoningInput, 'modelId' | 'requestedEffort' | 'lowestEffort'>): boolean {
    return !input.lowestEffort && !input.requestedEffort && !!input.modelId;
}

/**
 * The turn's reasoning effort and Copilot long-context tier: the lowest
 * effort the model takes when fixed, else the per-turn effort, else the
 * chat's own, else the persisted provider-scoped (or legacy Copilot) default, else the SDK default.
 */
export function resolveTurnReasoning(input: TurnReasoningInput): TurnReasoningOutcome {
    return JSON.parse(loadNativeExecutorPolicies().executorResolveTurnReasoning(JSON.stringify({
        provider: input.provider,
        modelId: input.modelId,
        model: input.model,
        requestedEffort: input.requestedEffort,
        chatEffort: input.chatEffort,
        lowestEffort: input.lowestEffort === true,
        models: input.models,
    }))) as TurnReasoningOutcome;
}

/**
 * The persisted effort for a model in the config's `models` block:
 * `providers[provider].reasoningEfforts` when the provider has a settings
 * block, else the legacy top-level map for Copilot only.
 */
export function persistedReasoningEffort(provider: string, modelId: string | undefined, models: unknown): string | undefined {
    return loadNativeExecutorPolicies().executorPersistedReasoningEffort(provider, modelId, optJson(models)) ?? undefined;
}

/** The `Error` a refused reasoning selection threw before the port. */
export function reasoningSelectionError(message: string): Error {
    return Object.assign(new Error(message), { code: 'InvalidArg' });
}

// ============================================================================
// LLM tool approval gate
// ============================================================================

export interface LlmToolApprovalConstants {
    /** Max size of the pretty-printed args sent to the SPA. */
    LLM_TOOL_APPROVAL_ARGS_CAP: number;
    /** What the model gets back when the call is not allowed. */
    LLM_TOOL_DENIED_MESSAGE: string;
    LLM_TOOL_UNATTENDED_DENIED_MESSAGE: string;
    KUSTO_COMMAND_APPROVAL_REQUIRED_MESSAGE: string;
    /** The Kusto management command tool, always gated. */
    KUSTO_COMMAND_TOOL: string;
}

let approvalConstants: LlmToolApprovalConstants | undefined;

/** The approval gate's fixed texts and limits. */
export function llmToolApprovalConstants(): LlmToolApprovalConstants {
    return (approvalConstants ??= JSON.parse(loadNativeExecutorPolicies().executorLlmToolApprovalConstants()));
}

/**
 * The tools of a turn the approval gate holds: the gateable names of
 * `approvalRequired`, plus Kusto commands whenever the turn has that tool.
 */
export function gatedLlmTools(approvalRequired: readonly string[], toolNames: readonly string[]): Set<string> {
    return new Set(loadNativeExecutorPolicies().executorLlmToolGatedTools([...approvalRequired], [...toolNames]));
}

/** The approval card's label for a tool (its settings label, else its name). */
export function llmToolApprovalLabel(toolName: string): string {
    return loadNativeExecutorPolicies().executorLlmToolApprovalLabel(toolName);
}

// ============================================================================
// Title model policy
// ============================================================================

/** Who names a chat and with which model (and effort). */
export interface TitleGenerationPolicy {
    /** The provider that names the chat. */
    provider: 'copilot' | 'codex' | 'claude';
    model: string;
    reasoningEffort?: ReasoningEffort;
}

/**
 * The title policy for a chat of `provider`: its own provider with the
 * cheapest model it offers (Codex at low effort). Freehand has no known
 * cheap model, so Copilot names its chats. Throws for a provider with no
 * title model.
 */
export function titleGenerationPolicy(provider: string): TitleGenerationPolicy {
    const policy = loadNativeExecutorPolicies().executorTitleGenerationPolicy(provider);
    if (!policy) throw new Error(`No title generation model for provider '${provider}'`);
    return {
        provider: policy.provider as TitleGenerationPolicy['provider'],
        model: policy.model,
        ...(policy.reasoningEffort ? { reasoningEffort: policy.reasoningEffort as ReasoningEffort } : {}),
    };
}

/**
 * The error message for a title produced by another model than the policy
 * asked for (a silent provider fallback), or `undefined`.
 */
export function titleModelMismatch(effectiveModel: string | undefined, expected: string): string | undefined {
    return loadNativeExecutorPolicies().executorTitleModelMismatch(effectiveModel || undefined, expected) ?? undefined;
}
