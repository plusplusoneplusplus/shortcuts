/** What the settings page's list of LLM tools depends on (`rpc/extension-context.ts`). */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { DEFAULT_CONFIG } from '../../config';
import type { ApiRouteContext } from '../routes/api-shared';

type LiveFeatureFlags = ReturnType<NonNullable<ApiRouteContext['getLiveFeatureFlags']>>;

/** The flags that hide tools from the settings list. */
export function llmToolFlags(flags: LiveFeatureFlags | undefined, cronEnabled: boolean) {
    return {
        cronEnabled,
        canvasExtensionsEnabled: flags?.canvasExtensionsEnabled ?? false,
        kustoEnabled: flags?.kustoEnabled ?? false,
        browserControlEnabled: flags?.browserControlEnabled ?? false,
        llmToolSystemOneEnabled: flags?.llmToolSystemOneEnabled ?? DEFAULT_CONFIG.LLMToolSystemOne.enabled,
        chatPadEnabled: flags?.chatPadEnabled === true,
    };
}

/** Whether chats can read other conversations. */
export const canSearchConversations = (store: ProcessStore): boolean => typeof store.searchConversations === 'function';
