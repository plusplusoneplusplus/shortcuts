import {
    getDefaultEffortTiers,
    resolveModelForProvider,
    sdkServiceRegistry,
    type EffortTierDefaultKey,
    type IModelInfo,
    type StoredEffortTierEntry,
} from '@plusplusoneplusplus/coc-agent-sdk';
import { getSupportedReasoningEfforts } from '@plusplusoneplusplus/coc-shared';
import type { ChatProvider } from './task-types';

/** Validate automatic tier choices against the destination provider, never explicit models. */
export async function availableEffortTier(
    provider: ChatProvider,
    key: EffortTierDefaultKey,
    configured: StoredEffortTierEntry,
    explicitEffort?: string,
): Promise<StoredEffortTierEntry> {
    const action = `Choose an available model or update the '${key}' effort tier for '${provider}'.`;
    let models: Array<IModelInfo & { policy?: { state: string } }>;
    try {
        models = await sdkServiceRegistry.getOrThrow(provider).listModels();
    } catch (error) {
        throw new Error(`Could not validate Auto model for '${provider}': ${error instanceof Error ? error.message : String(error)}. ${action}`);
    }
    const defaultTier = getDefaultEffortTiers(provider)?.[key];
    const candidates = [configured, defaultTier, ...models.map(model => ({
        model: model.id, reasoningEffort: defaultTier?.reasoningEffort ?? configured.reasoningEffort,
    }))];
    for (const entry of candidates) {
        const candidate = entry && explicitEffort ? { ...entry, reasoningEffort: explicitEffort } : entry;
        if (!candidate || resolveModelForProvider(provider, candidate.model).coerced) {continue;}
        const model = models.find(m => m.id === candidate.model && m.policy?.state !== 'disabled');
        if (!model) {continue;}
        const efforts = getSupportedReasoningEfforts(model);
        if (candidate.reasoningEffort && !efforts?.some(e => e === candidate.reasoningEffort)) {continue;}
        return candidate;
    }
    throw new Error(`No compatible Auto model is available for '${provider}' effort tier '${key}' (configured model '${configured.model}'). ${action}`);
}
