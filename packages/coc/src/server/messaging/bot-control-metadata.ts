import { botController, readBotControlClaim } from '@plusplusoneplusplus/coc-native';
import type { BotControlMetadata, BotControlSource } from '@plusplusoneplusplus/forge/ai';

/** Call only from authoritative bridge admission/binding paths, never a public request body. */
export function createBotControlMetadata(source: BotControlSource): BotControlMetadata {
    const controller = botController(source);
    return {
        state: 'active',
        source,
        controllerKey: controller.key,
        controllerLabel: controller.label,
    };
}

/** Authorization must verify the URL against the owning workspace's live binding. */
export type AuthorizeBotThreadUrl = (source: BotControlSource, url: string) => boolean;

export class BotControlValidationError extends Error {}

export function validateBotControlMetadata(
    value: unknown,
    authorizeThreadUrl?: AuthorizeBotThreadUrl,
): BotControlMetadata {
    const controller = readBotControlClaim(value);
    if (typeof controller === 'string') throw new BotControlValidationError(controller);
    const metadata = createBotControlMetadata(controller.source);
    const { externalThreadUrl: url } = value as { externalThreadUrl?: string };
    if (url !== undefined) {
        if (!authorizeThreadUrl?.(controller.source, url)) {
            throw new BotControlValidationError('Unauthorized bot control thread URL');
        }
        metadata.externalThreadUrl = url;
    }
    return metadata;
}
