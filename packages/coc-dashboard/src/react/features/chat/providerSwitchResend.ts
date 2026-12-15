import { getProviderLabel, type ChatProvider } from './ProviderBadge';

/**
 * Prompt sent when an orchestrator moves to another provider after hitting a
 * usage limit. The failed user message is already part of the handed-over
 * transcript, so this only asks the new provider to pick it up.
 */
export function providerSwitchResendPrompt(previousProvider: ChatProvider): string {
    return `Continue where you left off. The last turn stopped because ${getProviderLabel(previousProvider)}'s usage limit was reached, `
        + 'so this conversation has moved to you with the earlier messages handed over. Answer the latest user message from them.';
}
