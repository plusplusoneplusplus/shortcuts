/**
 * Chat Turn Policy Resolver
 *
 * Single source of truth for the per-turn *model policy*: which model runs the
 * turn, which reasoning effort it runs at, and whether a Copilot long-context
 * tier is requested.
 *
 * Both the first-turn path (`ChatBaseExecutor.execute`) and the continuation
 * path (`FollowUpExecutor.executeFollowUp`) resolve this the same way:
 *
 *   model   = explicit task/turn model
 *           > per-repo default model for the turn's default-model mode
 *           > provider default (undefined)
 *
 *   effort  = lowest level the model takes, when the caller fixes it (`lowestEffort`, project orchestrators)
 *           > explicit per-turn effort
 *           > provider-scoped persisted default (models.providers[p].reasoningEfforts)
 *           > global persisted default — Copilot legacy only (models.reasoningEfforts)
 *           > SDK default (model catalog default, then FALLBACK_REASONING_EFFORT_ORDER)
 *
 *   tier    = Copilot-only, and only when the resolved model's catalog metadata
 *             advertises a long-context tier.
 *
 * The two paths differ only in their warning text and in how they react to a
 * model that does not support the requested effort. Both are injected, so this
 * module changes no observable behavior on either path.
 */

import type { ModelInfo } from '@plusplusoneplusplus/coc-native';
import { resolveModelForProvider } from '@plusplusoneplusplus/coc-agent-sdk';
import { getSupportedReasoningEfforts, KNOWN_REASONING_EFFORTS, resolveReasoningSelection } from '@plusplusoneplusplus/coc-native';
import { getCopilotContextTierForModel } from '@plusplusoneplusplus/coc-agent-sdk';
import type { ChatProvider } from '../tasks/task-types';
import { loadConfigFile } from '../../config';
import { resolveDefaultModel } from '../preferences-handler';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';

// ============================================================================
// Types
// ============================================================================

/** Effort shape accepted by `resolveReasoningSelection`. */
export type RequestedReasoningEffort = Parameters<typeof resolveReasoningSelection>[0]['requestedEffort'];

/** Which per-repo default-model slot this turn reads. */
export type DefaultModelMode = Parameters<typeof resolveDefaultModel>[2];

/** Reported when `resolveModelForProvider` drops an unsupported model. */
export interface CoercedModelReport {
    /** The model the caller asked for, before coercion. */
    requestedModel: string | undefined;
    /** Whether the coerced model came from the per-repo default rather than the task. */
    source: 'requested' | 'default';
}

export interface ChatTurnModelInput {
    provider: ChatProvider;
    /** Explicit model for this turn (task config / follow-up override / process metadata). */
    requestedModel: string | undefined;
    dataDir?: string;
    workspaceId?: string;
    /** Per-repo default-model slot to fall back to when no explicit model is set. */
    defaultModelMode: DefaultModelMode;
    /** Invoked (once per coercion) so each path keeps its own warning wording. */
    onCoerced?: (report: CoercedModelReport) => void;
}

export interface ChatTurnPolicyInput extends ChatTurnModelInput {
    /** Explicit per-turn effort override; wins over any persisted preference. */
    requestedEffort: RequestedReasoningEffort;
    /**
     * Run at the lowest effort the resolved model takes, ignoring any per-turn
     * or persisted pick (project orchestrators). A model with no known levels
     * runs at its own default.
     */
    lowestEffort?: boolean;
    /** Resolves catalog metadata for the resolved model (provider-aware). */
    getModelMetadata: (modelId: string | undefined) => Promise<ModelInfo | undefined>;
    /**
     * Invoked when `resolveReasoningSelection` throws. Return a selection to
     * recover (the follow-up path drops an unsupported per-turn effort), or
     * re-throw to fail the turn (the first-turn path).
     */
    onReasoningSelectionError?: (
        err: unknown,
        ctx: { modelId: string | undefined; requestedEffort: RequestedReasoningEffort; modelMetadata: ModelInfo | undefined },
    ) => ReturnType<typeof resolveReasoningSelection>;
}

export interface ChatTurnPolicy {
    /**
     * Model chosen by {@link resolveChatTurnModel}, before reasoning selection
     * had a chance to rewrite it. This is the identity callers should hand to
     * sub-agents (e.g. Ralph grill planning) so they run the same model the
     * user picked.
     */
    resolvedModel: string | undefined;
    /** Model actually sent to the SDK. `undefined` means "provider default". */
    modelId: string | undefined;
    /** Reasoning effort sent to the SDK, when one applies. */
    reasoningEffort: ReturnType<typeof resolveReasoningSelection>['reasoningEffort'];
    /** Copilot long-context tier, when the model advertises one. */
    contextTier: ReturnType<typeof getCopilotContextTierForModel>;
    /** Catalog metadata for the resolved model — reused by callers for logging. */
    modelMetadata: ModelInfo | undefined;
    /**
     * The model is the per-repo default, not one picked for this chat, so a
     * provider may run the turn on its Auto model when the account lost it.
     */
    modelIsDefault: boolean;
}

// ============================================================================
// Model resolution
// ============================================================================

/**
 * Resolve the effective model for a turn: the explicit model when the provider
 * supports it, otherwise the per-repo default for `defaultModelMode`, otherwise
 * the provider default (`undefined`).
 *
 * Each dropped model is reported through `onCoerced` so callers keep their
 * existing log wording.
 */
export function resolveChatTurnModel(input: ChatTurnModelInput): string | undefined {
    return resolveChatTurnModelSource(input).model;
}

/** {@link resolveChatTurnModel}, plus whether the model is the per-repo default. */
function resolveChatTurnModelSource(input: ChatTurnModelInput): { model: string | undefined; fromDefault: boolean } {
    const providerModel = resolveModelForProvider(input.provider, input.requestedModel);
    if (providerModel.coerced) {
        input.onCoerced?.({ requestedModel: providerModel.requestedModel, source: 'requested' });
    }
    if (providerModel.model || !input.dataDir || !input.workspaceId) {
        return { model: providerModel.model, fromDefault: false };
    }

    const defaultModel = resolveDefaultModel(input.dataDir, input.workspaceId, input.defaultModelMode);
    const resolvedDefault = resolveModelForProvider(input.provider, defaultModel);
    if (resolvedDefault.coerced) {
        input.onCoerced?.({ requestedModel: resolvedDefault.requestedModel, source: 'default' });
    }
    return { model: resolvedDefault.model, fromDefault: !!resolvedDefault.model };
}

// ============================================================================
// Reasoning effort resolution
// ============================================================================

/**
 * Look up the persisted reasoning-effort preference for a model.
 *
 * Provider-scoped settings (`models.providers[provider].reasoningEfforts`) win.
 * The legacy top-level `models.reasoningEfforts` map is Copilot-only and is
 * consulted only when the provider has no settings block at all.
 */
export function resolvePersistedReasoningEffort(
    provider: ChatProvider,
    modelId: string | undefined,
): string | undefined {
    if (!modelId) return undefined;
    const cfg = loadConfigFile();
    const providerSettings = cfg?.models?.providers?.[provider];
    const effortMap: Record<string, string> = providerSettings
        ? (providerSettings.reasoningEfforts ?? {})
        : (provider === 'copilot' ? (cfg?.models?.reasoningEfforts ?? {}) : {});
    return effortMap[modelId];
}

// ============================================================================
// Combined policy
// ============================================================================

/**
 * Resolve the full per-turn model policy (model + reasoning effort + Copilot
 * context tier) shared by first turns and follow-ups.
 */
export async function resolveChatTurnPolicy(input: ChatTurnPolicyInput): Promise<ChatTurnPolicy> {
    const { model: modelId, fromDefault } = resolveChatTurnModelSource(input);

    const modelMetadata = await input.getModelMetadata(modelId);

    let selection: ReturnType<typeof resolveReasoningSelection> | undefined;
    if (input.lowestEffort) {
        const supported = getSupportedReasoningEfforts(modelMetadata) ?? [];
        const lowest = KNOWN_REASONING_EFFORTS.find(effort => supported.includes(effort));
        selection = resolveReasoningSelection({ modelId, requestedEffort: lowest, model: modelMetadata });
    }

    if (!selection) {
        let requestedEffort: RequestedReasoningEffort = input.requestedEffort;
        let persistedEffort = false;
        if (!requestedEffort) {
            const persisted = resolvePersistedReasoningEffort(input.provider, modelId);
            if (persisted) {
                requestedEffort = persisted as NonNullable<RequestedReasoningEffort>;
                persistedEffort = true;
            }
        }
        try {
            selection = resolveReasoningSelection({ modelId, requestedEffort, model: modelMetadata });
        } catch (err) {
            if (persistedEffort) {
                // A saved preference the model can't take (it changed, or the
                // account lost the model's metadata) never fails the turn: run
                // at the model's own default instead.
                getLogger().warn(
                    LogCategory.AI,
                    `[ChatTurnPolicy] Ignoring saved ${input.provider} effort "${requestedEffort}" for ${modelId ?? 'the default model'}: ${err instanceof Error ? err.message : String(err)}`,
                );
                selection = resolveReasoningSelection({ modelId, requestedEffort: undefined, model: modelMetadata });
            } else {
                if (!input.onReasoningSelectionError) throw err;
                selection = input.onReasoningSelectionError(err, { modelId, requestedEffort, modelMetadata });
            }
        }
    }

    // Copilot long-context tier: requested only when the selected Copilot
    // model's catalog metadata advertises one. Never sent for other providers.
    const contextTier = input.provider === 'copilot'
        ? getCopilotContextTierForModel(modelMetadata)
        : undefined;

    return {
        resolvedModel: modelId,
        modelId: selection.modelId,
        reasoningEffort: selection.reasoningEffort,
        contextTier,
        modelMetadata,
        modelIsDefault: fromDefault && selection.modelId === modelId,
    };
}
