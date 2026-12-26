import type { AIProcess, ConversationTurn } from '@plusplusoneplusplus/forge';
import { computeConversationCostEstimate } from '@plusplusoneplusplus/coc-native';

export function getProcessDefaultModel(process: AIProcess): string | undefined {
    const model = process.metadata?.model
        ?? (process as AIProcess & { config?: { model?: unknown } }).config?.model;
    return typeof model === 'string' && model.trim() ? model.trim() : undefined;
}

export function buildLiveConversationCostEstimate(
    process: AIProcess | undefined,
    turns: readonly ConversationTurn[] | undefined,
): AIProcess['conversationCostEstimate'] {
    if (!process?.cumulativeTokenUsage) {
        return undefined;
    }
    return computeConversationCostEstimate(
        turns,
        getProcessDefaultModel(process),
    );
}

