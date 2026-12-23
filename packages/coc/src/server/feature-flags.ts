/** The feature flags request handlers go by, from the server's config. */

import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { DEFAULT_CONFIG } from '../config';
import { coerceChatStyle } from './executors/chat-style-prompt';

export function featureFlags(config: ResolvedCLIConfig | undefined) {
    return {
        canvasExtensionsEnabled: config?.canvasExtensions?.enabled ?? false,
        kustoEnabled: config?.kusto?.enabled ?? false,
        browserControlEnabled: config?.browserControl?.enabled ?? false,
        llmToolSystemOneEnabled: (config?.LLMToolSystemOne?.enabled ?? DEFAULT_CONFIG.LLMToolSystemOne.enabled) === true,
        botManagedConversationsEnabled: config?.features?.botManagedConversations === true,
        chatPadEnabled: config?.features?.chatPad === true,
        defaultChatStyle: coerceChatStyle(config?.features?.defaultChatStyle),
    };
}
