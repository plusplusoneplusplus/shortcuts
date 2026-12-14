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
    options: { deferMissingModels?: boolean } = {},
): Promise<StoredEffortTierEntry> {
    const action = `Choose an available model or update the '${key}' effort tier for '${provider}'.`;
    let models: Array<IModelInfo & { policy?: { state: string } }>;
    try {
        models = await sdkServiceRegistry.getOrThrow(provider).listModels();
    } catch {
        // Discovery is best-effort: a transient catalog failure must not block admission.
        // Keep the selected tier and let the execution provider report its real error.
        return explicitEffort ? { ...configured, reasoningEffort: explicitEffort } : configured;
    }
    const defaultTier = getDefaultEffortTiers(provider)?.[key];
    const candidates = [configured, defaultTier];
    for (const entry of candidates) {
        const candidate = entry && explicitEffort ? { ...entry, reasoningEffort: explicitEffort } : entry;
        if (!candidate || resolveModelForProvider(provider, candidate.model).coerced) {continue;}
        const model = models.find(m => m.id === candidate.model && m.policy?.state !== 'disabled');
        if (!model) {continue;}
        const efforts = getSupportedReasoningEfforts(model);
        if (candidate.reasoningEffort && !efforts?.some(e => e === candidate.reasoningEffort)) {continue;}
        return candidate;
    }
    // Admission can see an incomplete catalog during CLI startup or sign-in.
    // Absence is inconclusive here; positive disabled/effort metadata remains authoritative.
    if (options.deferMissingModels && candidates.every(entry => !entry || !models.some(model => model.id === entry.model))) {
        return explicitEffort ? { ...configured, reasoningEffort: explicitEffort } : configured;
    }
    throw new Error(`No compatible Auto model is available for '${provider}' effort tier '${key}' (configured model '${configured.model}'). ${action}`);
}
