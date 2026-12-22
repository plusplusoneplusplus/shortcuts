import { loadNativeCopilotRequest } from '@plusplusoneplusplus/coc-native';

/** The model named by a Copilot failure, if the CLI rejected it as unavailable. */
export function unavailableCopilotModel(provider: unknown, status: unknown, error: unknown): string | undefined {
    if (provider !== 'copilot' || status !== 'failed' || typeof error !== 'string'
        || !loadNativeCopilotRequest().isCopilotModelUnavailableError(error)) return undefined;
    return /model "([^"]+)" is not available/i.exec(error)?.[1];
}
