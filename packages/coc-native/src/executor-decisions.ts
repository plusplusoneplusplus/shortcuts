/**
 * The chat executors' decisions, run natively (`rust/core/src/executors`).
 *
 * Was coc `server/executors/`: `conversation-handoff.ts` (whole: the bounded
 * `<conversation_handoff>` block of a reconstructed continuation, its budget
 * and markers), the pure half of `prompt-builder.ts` (which addon tools a
 * repo's disabled list keeps and their tool guidance, the ask_user conflict
 * check, the `tavily_web_search` guidance) and the pure half of
 * `skill-config-resolver.ts` (the `preferences.json` disabled-skill list and
 * its strict check, disabled-list merging, the unified skill layers), the
 * pure half of `chat-turn-context-builder.ts` (the project thread guidance,
 * the turn's tool guidance and prompt prefix, the canvas extension catalog,
 * the `/browser` command check and note, whether an orchestrator's thread
 * list goes out in full) and of `process-lifecycle-runner.ts` (the status a
 * turn settles in, its token fields, the `.plan.md` a conversation created,
 * the plan path guard, dream run ids and a failed follow-up's error). The
 * exported names and shapes are the old ones where they moved whole.
 *
 * coc keeps building the tools, the store and file reads, `JSON.parse` of
 * `preferences.json`, the per-folder checks and the process lifecycle's
 * store writes, callbacks and events.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The slice of the addon this capability needs. */
export interface NativeExecutorDecisionsAddon {
    executorDecisionConstants: typeof Bindings.executorDecisionConstants;
    executorBuildConversationHandoff: typeof Bindings.executorBuildConversationHandoff;
    executorHandoffTokenBudget: typeof Bindings.executorHandoffTokenBudget;
    executorEstimateHandoffTokens: typeof Bindings.executorEstimateHandoffTokens;
    executorHandoffOmittedHistory: typeof Bindings.executorHandoffOmittedHistory;
    executorApplyLlmToolPreferences: typeof Bindings.executorApplyLlmToolPreferences;
    executorAskUserConflict: typeof Bindings.executorAskUserConflict;
    executorGlobalDisabledSkills: typeof Bindings.executorGlobalDisabledSkills;
    executorMergeSkillNames: typeof Bindings.executorMergeSkillNames;
    executorUnifiedSkillLayers: typeof Bindings.executorUnifiedSkillLayers;
    executorTurnGuidance: typeof Bindings.executorTurnGuidance;
    executorTurnText: typeof Bindings.executorTurnText;
    executorBrowserModeRequested: typeof Bindings.executorBrowserModeRequested;
    executorBrowserModePrompt: typeof Bindings.executorBrowserModePrompt;
    executorProjectThreadsDigestFull: typeof Bindings.executorProjectThreadsDigestFull;
    executorScanForPlanFile: typeof Bindings.executorScanForPlanFile;
    executorIsPlanFilePath: typeof Bindings.executorIsPlanFilePath;
    executorSettledStatus: typeof Bindings.executorSettledStatus;
    executorIsTerminalStatus: typeof Bindings.executorIsTerminalStatus;
    executorLifecycleTokenUpdates: typeof Bindings.executorLifecycleTokenUpdates;
    executorDreamProcessIds: typeof Bindings.executorDreamProcessIds;
    executorFollowUpFailure: typeof Bindings.executorFollowUpFailure;
}

const ADDON_FUNCTIONS: readonly (keyof NativeExecutorDecisionsAddon)[] = [
    'executorDecisionConstants',
    'executorBuildConversationHandoff',
    'executorHandoffTokenBudget',
    'executorEstimateHandoffTokens',
    'executorHandoffOmittedHistory',
    'executorApplyLlmToolPreferences',
    'executorAskUserConflict',
    'executorGlobalDisabledSkills',
    'executorMergeSkillNames',
    'executorUnifiedSkillLayers',
    'executorTurnGuidance',
    'executorTurnText',
    'executorBrowserModeRequested',
    'executorBrowserModePrompt',
    'executorProjectThreadsDigestFull',
    'executorScanForPlanFile',
    'executorIsPlanFilePath',
    'executorSettledStatus',
    'executorIsTerminalStatus',
    'executorLifecycleTokenUpdates',
    'executorDreamProcessIds',
    'executorFollowUpFailure',
];

let cached: NativeExecutorDecisionsAddon | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeExecutorDecisions(): NativeExecutorDecisionsAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && ADDON_FUNCTIONS.every(name => typeof addon[name] === 'function')) {
        return (cached = addon as unknown as NativeExecutorDecisionsAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the executor decisions capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

interface DecisionConstants {
    MAX_HANDOFF_TOKENS: number;
    HANDOFF_CONTEXT_WINDOW_FRACTION: number;
    UNKNOWN_WINDOW_HANDOFF_TOKENS: number;
    EXTENDED_HANDOFF_CONTEXT_WINDOW_FRACTION: number;
    EXTENDED_UNKNOWN_WINDOW_HANDOFF_TOKENS: number;
    IMAGE_MARKER: string;
    TRUNCATION_MARKER: string;
    WEB_SEARCH_GUIDANCE_SUFFIX: string;
}

let constants: DecisionConstants | undefined;
function decisionConstants(): DecisionConstants {
    return (constants ??= JSON.parse(loadNativeExecutorDecisions().executorDecisionConstants()) as DecisionConstants);
}

// ============================================================================
// Conversation handoff
// ============================================================================

type HandoffConstantName = Exclude<keyof DecisionConstants, 'WEB_SEARCH_GUIDANCE_SUFFIX'>;

/**
 * The handoff's budget limits and markers, read from the addon on first use:
 * `MAX_HANDOFF_TOKENS` (hard ceiling), `HANDOFF_CONTEXT_WINDOW_FRACTION`
 * (share of a known window), `UNKNOWN_WINDOW_HANDOFF_TOKENS`, the extended
 * (orchestrator) fraction and unknown-window budget, `IMAGE_MARKER` and
 * `TRUNCATION_MARKER`.
 */
export const CONVERSATION_HANDOFF_CONSTANTS: Readonly<Pick<DecisionConstants, HandoffConstantName>> = Object.freeze(
    Object.defineProperties({} as Pick<DecisionConstants, HandoffConstantName>, Object.fromEntries(
        ([
            'MAX_HANDOFF_TOKENS',
            'HANDOFF_CONTEXT_WINDOW_FRACTION',
            'UNKNOWN_WINDOW_HANDOFF_TOKENS',
            'EXTENDED_HANDOFF_CONTEXT_WINDOW_FRACTION',
            'EXTENDED_UNKNOWN_WINDOW_HANDOFF_TOKENS',
            'IMAGE_MARKER',
            'TRUNCATION_MARKER',
        ] as const).map(name => [name, { enumerable: true, get: () => decisionConstants()[name] }]),
    )),
);

/** The fields of a stored conversation turn the handoff reads. */
export interface HandoffTurnLike {
    role: string;
    content?: unknown;
    turnIndex: number;
    provider?: unknown;
    images?: { length?: unknown } | null;
    deletedAt?: unknown;
    displayOnly?: unknown;
    streaming?: unknown;
    interrupted?: unknown;
    compactionSummary?: unknown;
}

export interface ConversationHandoffInput {
    /** Canonical CoC transcript of the conversation being continued. */
    turns?: readonly HandoffTurnLike[];
    /**
     * Turn index of the current user message; only turns strictly before it
     * are eligible. When omitted, a trailing user turn is treated as the
     * current message and excluded.
     */
    cutoffTurnIndex?: number;
    /** Provider the reconstructed session is being started on. */
    targetProvider: string;
    /** Target model's context window, when known. Drives the budget. */
    contextWindow?: number;
    /** Use the extended budget (half the target window, no 20k ceiling). */
    extendedBudget?: boolean;
}

/** Only the fields the handoff reads cross; images cross as their count. */
function slimTurn(turn: HandoffTurnLike): Record<string, unknown> {
    return {
        role: turn.role,
        content: typeof turn.content === 'string' ? turn.content : undefined,
        turnIndex: turn.turnIndex,
        provider: turn.provider ? String(turn.provider) : undefined,
        images: Number(turn.images?.length ?? 0),
        deletedAt: !!turn.deletedAt,
        displayOnly: !!turn.displayOnly,
        streaming: !!turn.streaming,
        interrupted: !!turn.interrupted,
        compactionSummary: typeof turn.compactionSummary === 'string' ? turn.compactionSummary : undefined,
    };
}

/**
 * Render the `<conversation_handoff>` block for a reconstructed continuation,
 * or `undefined` when there is nothing to hand over.
 */
export function buildConversationHandoff(input: ConversationHandoffInput): string | undefined {
    const turns = input.turns ?? [];
    if (turns.length === 0) return undefined;
    const wire = {
        turns: turns.map(slimTurn),
        cutoffTurnIndex: typeof input.cutoffTurnIndex === 'number' ? input.cutoffTurnIndex : undefined,
        targetProvider: input.targetProvider,
        contextWindow: typeof input.contextWindow === 'number' ? input.contextWindow : undefined,
        extendedBudget: input.extendedBudget === true,
    };
    return loadNativeExecutorDecisions().executorBuildConversationHandoff(JSON.stringify(wire)) ?? undefined;
}

/** Handoff token budget for a target model. */
export function resolveHandoffTokenBudget(contextWindow?: number, extended = false): number {
    const window = typeof contextWindow === 'number' ? contextWindow : undefined;
    return loadNativeExecutorDecisions().executorHandoffTokenBudget(window, extended);
}

/** Extended budget for orchestrator chats: half the target window, no 20k ceiling. */
export function resolveExtendedHandoffTokenBudget(contextWindow?: number): number {
    return resolveHandoffTokenBudget(contextWindow, true);
}

/** Rough token estimate (4 UTF-16 units per token). */
export function estimateHandoffTokens(text: string): number {
    return loadNativeExecutorDecisions().executorEstimateHandoffTokens(text);
}

/** Whether a rendered handoff says that earlier turns were omitted. */
export function conversationHandoffOmittedHistory(handoff?: string): boolean {
    return handoff ? loadNativeExecutorDecisions().executorHandoffOmittedHistory(handoff) : false;
}

// ============================================================================
// Tool preferences
// ============================================================================

/** The guidance suffix of the `tavily_web_search` addon. */
export function webSearchGuidanceSuffix(): string {
    return decisionConstants().WEB_SEARCH_GUIDANCE_SUFFIX;
}

/**
 * Filters the assembled tools + per-addon prose by the disabled LLM tools
 * list (the default disabled list when undefined): a tool is dropped when
 * disabled or removed, and an addon's prose only when none of its tools stay.
 */
export function applyLlmToolPreferences<T extends { name: string }>(
    toolsWithSuffix: ReadonlyArray<{ tools: T[]; suffix: string }>,
    disabledLlmTools: string[] | undefined,
): { tools: T[]; toolGuidance: string } {
    const { masks, toolGuidance } = loadNativeExecutorDecisions().executorApplyLlmToolPreferences(
        toolsWithSuffix.map(entry => ({ toolNames: entry.tools.map(tool => tool.name), suffix: entry.suffix })),
        disabledLlmTools ?? undefined,
    );
    const tools = toolsWithSuffix.flatMap((entry, i) => entry.tools.filter((_, j) => masks[i][j]));
    return { tools, toolGuidance };
}

/**
 * Throws when a session enables both the custom CoC `ask_user` tool and the
 * SDK's native `onUserInputRequest` callback.
 */
export function assertNoAskUserConflict(options: { tools?: readonly { name: string }[]; onUserInputRequest?: unknown }): void {
    const message = loadNativeExecutorDecisions().executorAskUserConflict(
        options.tools?.map(tool => tool.name),
        !!options.onUserInputRequest,
    );
    if (message) throw new Error(message);
}

// ============================================================================
// Skill sources
// ============================================================================

/**
 * The `globalDisabledSkills` of a parsed `preferences.json`. With `strict`,
 * a value that is not an object or a list that is not all strings throws.
 * Without it, any array is taken as is and anything else counts as none.
 */
export function globalDisabledSkillsFromPreferences(prefs: unknown, strict: boolean): string[] {
    return JSON.parse(loadNativeExecutorDecisions().executorGlobalDisabledSkills(JSON.stringify(prefs ?? null), strict)) as string[];
}

/** `existing` then `extra`, each name once (first occurrence wins). */
export function mergeSkillNames(existing: readonly string[] | undefined, extra: readonly string[]): string[] {
    return JSON.parse(loadNativeExecutorDecisions().executorMergeSkillNames(
        existing === undefined ? undefined : JSON.stringify(existing),
        JSON.stringify(extra),
    )) as string[];
}

export interface UnifiedSkillLayers {
    /** Plugin folders, without empty and repeated entries. */
    pluginDirs: string[];
    /** Global folders, empty when the Global plugin is off. */
    globalDirs: string[];
    /** Project, plugin and Global folders in that order, each once. */
    unifiedDirs: string[];
}

/** The unified project > plugin > Global skill layers. */
export function unifiedSkillLayers(
    projectDirs: readonly string[],
    pluginDirs: readonly string[],
    globalDirs: readonly string[],
    globalEnabled: boolean,
): UnifiedSkillLayers {
    return loadNativeExecutorDecisions().executorUnifiedSkillLayers([...projectDirs], [...pluginDirs], [...globalDirs], globalEnabled);
}

// ============================================================================
// Chat turn context
// ============================================================================

/** The project thread guidance texts, by their old export names. */
export interface TurnContextGuidance {
    /** How project threads and orchestrators publish documents. */
    PROJECT_ARTIFACT_GUIDANCE: string;
    /** Project threads show what a user-visible change looks like. */
    UI_SCREENSHOT_GUIDANCE: string;
    /** A blocker written only in the final reply leaves the thread Idle. */
    THREAD_BLOCKED_GUIDANCE: string;
    /** A project thread's final reply: short by default. */
    THREAD_REPLY_GUIDANCE: string;
    /** A task too big for one PR goes on in slices. */
    THREAD_SLICES_GUIDANCE: string;
    /** Threads remove the heavyweight things they created. */
    THREAD_CLEANUP_GUIDANCE: string;
    /** A new thread's first message is its own task. */
    THREAD_OWN_TASK_GUIDANCE: string;
    /** Which tests a thread runs and when it asks about them. */
    THREAD_TESTS_GUIDANCE: string;
    /** How project threads are told to use `set_thread_resolved`. */
    THREAD_RESOLVE_GUIDANCE: string;
    /** A page the agent builds is opened in the browser. */
    OPEN_PAGE_GUIDANCE: string;
    /** Added to it where the server runs the chat's app. */
    APP_PREVIEW_GUIDANCE: string;
    /** What the chat of a commit is told of `add_diff_comment`. */
    ADD_DIFF_COMMENT_GUIDANCE: string;
}

let turnGuidance: TurnContextGuidance | undefined;
function readTurnGuidance(): TurnContextGuidance {
    return (turnGuidance ??= JSON.parse(loadNativeExecutorDecisions().executorTurnGuidance()) as TurnContextGuidance);
}

const TURN_GUIDANCE_NAMES = [
    'PROJECT_ARTIFACT_GUIDANCE', 'UI_SCREENSHOT_GUIDANCE', 'THREAD_BLOCKED_GUIDANCE', 'THREAD_REPLY_GUIDANCE',
    'THREAD_SLICES_GUIDANCE', 'THREAD_CLEANUP_GUIDANCE', 'THREAD_OWN_TASK_GUIDANCE', 'THREAD_TESTS_GUIDANCE',
    'THREAD_RESOLVE_GUIDANCE', 'OPEN_PAGE_GUIDANCE', 'APP_PREVIEW_GUIDANCE', 'ADD_DIFF_COMMENT_GUIDANCE',
] as const;

/** The project thread guidance texts, read from the addon on first use. */
export const TURN_CONTEXT_GUIDANCE: Readonly<TurnContextGuidance> = Object.freeze(
    Object.defineProperties({} as TurnContextGuidance, Object.fromEntries(
        TURN_GUIDANCE_NAMES.map(name => [name, { enumerable: true, get: () => readTurnGuidance()[name] }]),
    )),
);

export interface TurnContextTextInput {
    /** The tool bundle's guidance. */
    baseGuidance: string;
    /** Installed canvas extensions, when they were looked up for this turn. */
    canvasExtensions?: readonly { extensionKey: string; description?: string }[];
    orchestrator: boolean;
    /** The chat is in a project (its folder or a sandbox). */
    projectChat: boolean;
    /** The chat is one of a project's threads. */
    projectThread: boolean;
    /** Names of the turn's tools. */
    toolNames: readonly string[];
    orchestratorGuidance: string;
    /** The tool a thread resolves itself with, and its guidance. */
    threadResolveToolName: string;
    threadResolveGuidance: string;
    /** The orchestrator's thread list for this turn ('' for none). */
    projectThreadsDigest: string;
    /** The browser mode note ('' for none). */
    browserPrompt: string;
}

/**
 * The turn's tool guidance (base, canvas catalog, orchestrator guidance and
 * the project and thread guidance its tools call for) and its prompt prefix
 * (thread list and browser note).
 */
export function buildTurnContextText(input: TurnContextTextInput): { toolGuidance: string; browserPrompt: string } {
    const { toolGuidance, browserPrompt } = loadNativeExecutorDecisions().executorTurnText({
        ...input,
        canvasExtensions: input.canvasExtensions?.map(e => ({
            extensionKey: e.extensionKey,
            ...(e.description !== undefined ? { description: e.description } : {}),
        })),
        toolNames: [...input.toolNames],
    });
    return { toolGuidance, browserPrompt };
}

/** Whether a prompt holds the `/browser` command (`/browser` alone or between spaces, any case). */
export function browserModeRequested(query: string | undefined): boolean {
    return loadNativeExecutorDecisions().executorBrowserModeRequested(query ?? '');
}

/** The browser mode note, naming the runtime's browser when it says which. */
export function browserModePrompt(guidance: string | undefined): string {
    return loadNativeExecutorDecisions().executorBrowserModePrompt(guidance ?? undefined);
}

/** The fields of a stored turn the thread list decision reads. */
export interface DigestTurnLike {
    role?: unknown;
    displayOnly?: unknown;
    timeline?: readonly ({ type?: unknown; compaction?: { phase?: unknown } | null } | null | undefined)[] | null;
}

/**
 * Whether an orchestrator's thread list goes out in full: no valid saved
 * list (`metadata.projectThreadsDigest`: `entries`, `fullAt`,
 * `fullTurnCount`), a session that does not carry history, a transcript
 * shorter than when the list was sent, or a compaction since.
 */
export function projectThreadsDigestIsFull(input: {
    state: unknown;
    sessionCarriesHistory: boolean;
    turns: readonly DigestTurnLike[];
    compaction?: unknown;
}): boolean {
    return loadNativeExecutorDecisions().executorProjectThreadsDigestFull(JSON.stringify({
        state: input.state,
        sessionCarriesHistory: input.sessionCarriesHistory,
        turns: input.turns.map(turn => ({
            role: turn.role,
            displayOnly: turn.displayOnly,
            timeline: (turn.timeline ?? []).filter(item => item?.type === 'compaction')
                .map(item => ({ type: item!.type, compaction: item!.compaction ? { phase: item!.compaction.phase } : undefined })),
        })),
        compaction: input.compaction,
    }));
}

// ============================================================================
// Process lifecycle
// ============================================================================

/** The fields of a stored turn `scanTurnsForPlanFile` reads. */
export interface PlanScanTurnLike {
    timeline?: readonly ({ type?: unknown; toolCall?: unknown } | null | undefined)[] | null;
}

/**
 * Scan conversation turns for a created `.plan.md` file (`create`,
 * `write_file`, `create_file` paths, and `apply_patch` added files).
 */
export function scanTurnsForPlanFile(turns: readonly PlanScanTurnLike[]): string | undefined {
    const calls: unknown[] = [];
    for (const turn of turns) {
        for (const item of turn.timeline ?? []) {
            if (item?.type !== 'tool-complete' || !item.toolCall) continue;
            const call = item.toolCall as Record<string, unknown>;
            calls.push({ toolName: call.toolName, name: call.name, args: call.args, result: call.result });
        }
    }
    if (calls.length === 0) return undefined;
    return loadNativeExecutorDecisions().executorScanForPlanFile(JSON.stringify(calls)) ?? undefined;
}

/**
 * `value` when it is an absolute POSIX path or starts with a Windows drive,
 * so prompt text in `context.files[0]` never becomes a chat's plan path.
 */
export function asPlanFilePath(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    return loadNativeExecutorDecisions().executorIsPlanFilePath(value) ? value : undefined;
}

/** Whether a process status is terminal (`completed`, `failed`, `cancelled`). */
export function isTerminalProcessStatus(status: string | undefined): boolean {
    return status !== undefined && loadNativeExecutorDecisions().executorIsTerminalStatus(status);
}

/**
 * The status a finished (`success`) or failed (`failure`) turn settles in:
 * `cancelled` when a stop was requested or the process is `cancelling`,
 * else `completed` or `failed`; `undefined` when the process is already
 * terminal and is left alone.
 */
export function settledTurnStatus(
    outcome: 'success', currentStatus: string | undefined, cancelRequested: boolean,
): 'completed' | 'cancelled' | undefined;
export function settledTurnStatus(
    outcome: 'failure', currentStatus: string | undefined, cancelRequested: boolean,
): 'failed' | 'cancelled' | undefined;
export function settledTurnStatus(
    outcome: 'success' | 'failure',
    currentStatus: string | undefined,
    cancelRequested: boolean,
): 'completed' | 'failed' | 'cancelled' | undefined {
    return (loadNativeExecutorDecisions().executorSettledStatus(outcome, currentStatus ?? undefined, cancelRequested)
        ?? undefined) as 'completed' | 'failed' | 'cancelled' | undefined;
}

const SESSION_TOKEN_KEYS = ['tokenLimit', 'currentTokens', 'systemTokens', 'toolDefinitionsTokens', 'conversationTokens'] as const;
const CUMULATIVE_TOKEN_KEYS = [
    'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens', 'turnCount',
    'cost', 'actualUsdCost', 'duration', ...SESSION_TOKEN_KEYS,
] as const;

type SessionTokenKey = typeof SESSION_TOKEN_KEYS[number];

/**
 * The session token fields (the turn's usage, else the stored value) and the
 * summed `cumulativeTokenUsage` a finished turn writes. A field neither has
 * is left out.
 */
export function finishedTurnTokenUpdates<C>(
    current: Partial<Record<SessionTokenKey, unknown>> & { cumulativeTokenUsage?: C },
    tokenUsage: object | undefined | null,
): Partial<Record<SessionTokenKey, number>> & { cumulativeTokenUsage?: C } {
    const pick = (value: Record<string, unknown> | undefined) => value && Object.fromEntries(
        [...SESSION_TOKEN_KEYS, 'cumulativeTokenUsage' as const].filter(key => key in value).map(key => [key, value[key]]),
    );
    const out = JSON.parse(loadNativeExecutorDecisions().executorLifecycleTokenUpdates(
        JSON.stringify(pick(current as Record<string, unknown>) ?? {}),
        tokenUsage ? JSON.stringify(tokenUsage) : undefined,
    )) as Record<string, unknown>;
    const updates: Record<string, unknown> = {};
    for (const key of SESSION_TOKEN_KEYS) if (key in out) updates[key] = out[key];
    if ('cumulativeTokenUsage' in out) {
        // Summed fresh, the object has every key, `undefined` where neither side had one.
        const summed = out.cumulativeTokenUsage as Record<string, unknown>;
        updates.cumulativeTokenUsage = tokenUsage
            ? Object.fromEntries(CUMULATIVE_TOKEN_KEYS.map(key => [key, summed[key]]))
            : current.cumulativeTokenUsage;
    }
    return updates as Partial<Record<SessionTokenKey, number>> & { cumulativeTokenUsage?: C };
}

/**
 * The metadata with the dream run's analyzer and critic process ids that a
 * result's `processes` names put on `metadata.dream`, or `undefined` when
 * the metadata has no dream object or the result names neither.
 */
export function updateDreamMetadataFromResult(
    metadata: Record<string, unknown>,
    result: unknown,
): Record<string, unknown> | undefined {
    const dream = metadata.dream;
    const processes = result && typeof result === 'object' && !Array.isArray(result)
        ? (result as Record<string, unknown>).processes
        : undefined;
    const json = (value: unknown) => (value === undefined ? undefined : JSON.stringify(value));
    const ids = loadNativeExecutorDecisions().executorDreamProcessIds(json(dream), json(processes));
    if (!ids) return undefined;
    return {
        ...metadata,
        dream: {
            ...(dream as Record<string, unknown>),
            ...(ids.analyzerProcessId ? { analyzerProcessId: ids.analyzerProcessId } : {}),
            ...(ids.criticProcessId ? { criticProcessId: ids.criticProcessId } : {}),
        },
    };
}

/**
 * The error of a follow-up whose process ended `failed` or `cancelled` (its
 * stored error, else `Follow-up request <status>`), or `undefined`.
 */
export function followUpFailureError(process: { status?: string; error?: unknown } | undefined): Error | undefined {
    if (!process) return undefined;
    const message = loadNativeExecutorDecisions().executorFollowUpFailure(
        process.status ?? undefined,
        process.error === undefined ? undefined : JSON.stringify(process.error),
    );
    return message === null ? undefined : new Error(message);
}
