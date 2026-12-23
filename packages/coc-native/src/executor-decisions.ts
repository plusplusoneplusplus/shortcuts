/**
 * The chat executors' decisions, run natively (`rust/core/src/executors`).
 *
 * Was coc `server/executors/`: `conversation-handoff.ts` (whole: the bounded
 * `<conversation_handoff>` block of a reconstructed continuation, its budget
 * and markers), the pure half of `prompt-builder.ts` (which addon tools a
 * repo's disabled list keeps and their tool guidance, the ask_user conflict
 * check, the `tavily_web_search` guidance) and the pure half of
 * `skill-config-resolver.ts` (the `preferences.json` disabled-skill list and
 * its strict check, disabled-list merging, the unified skill layers). The
 * exported names and shapes are the old ones where they moved whole.
 *
 * coc keeps building the tools, the store and file reads, `JSON.parse` of
 * `preferences.json` and the per-folder checks.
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
