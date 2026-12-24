/**
 * Per-repo LLM tool settings (which tools are off, which need approval),
 * served by ExtensionService (EXTENSION_KIND_LLM_TOOL, rpc/llm-tool-extensions.ts).
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { DEFAULT_CONFIG } from '../../config';
import {
    readApprovalRequiredLlmTools,
    readEffectiveDisabledLlmTools,
    readRepoPreferences,
    toApprovalPreferences,
    validatePerRepoPreferences,
    updateRepoPreferences,
} from '../preferences-handler';
import type { ApiRouteContext } from '../routes/api-shared';
import { getEffectiveDefaultDisabledTools, llmToolSettingsList, type LlmToolMeta } from '@plusplusoneplusplus/coc-native';

export interface LlmToolsConfig {
    tools: LlmToolMeta[];
    disabledLlmTools: string[];
    approvalRequiredLlmTools: string[];
    conversationRetrievalAvailable: boolean;
}

export interface LlmToolsConfigUpdate {
    disabledLlmTools?: string[];
    approvalRequiredLlmTools?: string[];
}

export class LlmToolsConfigError extends Error {
    constructor(message: string, readonly code: 'not-found' | 'invalid' | 'unavailable') {
        super(message);
    }
}

export interface LlmToolsConfigOps {
    read(workspaceId: string): Promise<LlmToolsConfig>;
    /** Omitted lists stay as they are; at least one is required. */
    write(workspaceId: string, update: LlmToolsConfigUpdate): Promise<LlmToolsConfig>;
}

export interface LlmToolsConfigOpsOptions {
    store: ProcessStore;
    dataDir?: string;
    cronEnabled?: boolean;
    getLiveFeatureFlags?: ApiRouteContext['getLiveFeatureFlags'];
}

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

export function createLlmToolsConfigOps(options: LlmToolsConfigOpsOptions): LlmToolsConfigOps {
    const { store, dataDir } = options;
    // Registry entries for the settings UI, with parameter summaries and approval gateability.
    const tools = () => llmToolSettingsList(llmToolFlags(options.getLiveFeatureFlags?.(), options.cronEnabled ?? false));
    const requireWorkspace = async (id: string) => {
        if (!id) {throw new LlmToolsConfigError('repo id is required', 'invalid');}
        if (!(await store.getWorkspaces()).some(w => w.id === id)) {throw new LlmToolsConfigError(`workspace ${id} not found`, 'not-found');}
    };

    return {
        async read(workspaceId) {
            await requireWorkspace(workspaceId);
            return {
                tools: tools(),
                disabledLlmTools: dataDir ? readEffectiveDisabledLlmTools(dataDir, workspaceId) : getEffectiveDefaultDisabledTools(),
                approvalRequiredLlmTools: dataDir ? readApprovalRequiredLlmTools(dataDir, workspaceId) : [],
                conversationRetrievalAvailable: canSearchConversations(store),
            };
        },

        async write(workspaceId, update) {
            await requireWorkspace(workspaceId);
            if (!dataDir) {throw new LlmToolsConfigError('dataDir not configured', 'unavailable');}
            const hasDisabled = update.disabledLlmTools !== undefined;
            const hasApproval = update.approvalRequiredLlmTools !== undefined;
            if (!hasDisabled && !hasApproval) {throw new LlmToolsConfigError('nothing to update', 'invalid');}
            for (const list of [update.disabledLlmTools, update.approvalRequiredLlmTools]) {
                if (list !== undefined && (!Array.isArray(list) || list.some(e => typeof e !== 'string'))) {
                    throw new LlmToolsConfigError('tool lists must be arrays of strings', 'invalid');
                }
            }
            const merged = await updateRepoPreferences(dataDir, workspaceId, current => validatePerRepoPreferences({
                ...current,
                ...(hasDisabled ? { disabledLlmTools: update.disabledLlmTools } : {}),
                ...(hasApproval ? toApprovalPreferences(update.approvalRequiredLlmTools!) : {}),
            }));
            return {
                tools: tools(),
                disabledLlmTools: merged.disabledLlmTools ?? getEffectiveDefaultDisabledTools(),
                approvalRequiredLlmTools: readApprovalRequiredLlmTools(dataDir, workspaceId),
                conversationRetrievalAvailable: canSearchConversations(store),
            };
        },
    };
}
