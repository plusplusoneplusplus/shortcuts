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
    writeRepoPreferences,
} from '../preferences-handler';
import type { ApiRouteContext } from '../routes/api-shared';
import { getEffectiveDefaultDisabledTools, getEffectiveLlmToolRegistry, isLlmToolApprovalGateable, type LlmToolMeta } from './llm-tool-registry';
import { withToolParameterMetadata } from './llm-tool-parameter-schemas';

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

/** Registry entries for the settings UI: parameter summaries plus approval gateability. */
function buildSettingsToolList(registry: readonly LlmToolMeta[]): LlmToolMeta[] {
    return withToolParameterMetadata(registry).map(tool => ({
        ...tool,
        approvalGateable: isLlmToolApprovalGateable(tool.name),
    }));
}

export function createLlmToolsConfigOps(options: LlmToolsConfigOpsOptions): LlmToolsConfigOps {
    const { store, dataDir } = options;
    const tools = () => {
        const flags = options.getLiveFeatureFlags?.();
        return buildSettingsToolList(getEffectiveLlmToolRegistry({
            cronEnabled: options.cronEnabled ?? false,
            canvasEnabled: flags?.canvasEnabled ?? false,
            canvasExtensionsEnabled: flags?.canvasExtensionsEnabled ?? false,
            kustoEnabled: flags?.kustoEnabled ?? false,
            browserControlEnabled: flags?.browserControlEnabled,
            llmToolSystemOneEnabled: flags?.llmToolSystemOneEnabled ?? DEFAULT_CONFIG.LLMToolSystemOne.enabled,
            toolScriptingEnabled: flags?.toolScriptingEnabled ?? DEFAULT_CONFIG.features.toolScripting,
            queryPullRequestToolEnabled: flags?.queryPullRequestToolEnabled ?? DEFAULT_CONFIG.features.queryPullRequestTool,
            chatPadEnabled: flags?.chatPadEnabled === true,
        }));
    };
    const requireWorkspace = async (id: string) => {
        if (!id) {throw new LlmToolsConfigError('repo id is required', 'invalid');}
        if (!(await store.getWorkspaces()).some(w => w.id === id)) {throw new LlmToolsConfigError(`workspace ${id} not found`, 'not-found');}
    };
    const conversationRetrievalAvailable = () => typeof store.searchConversations === 'function';

    return {
        async read(workspaceId) {
            await requireWorkspace(workspaceId);
            return {
                tools: tools(),
                disabledLlmTools: dataDir ? readEffectiveDisabledLlmTools(dataDir, workspaceId) : getEffectiveDefaultDisabledTools(),
                approvalRequiredLlmTools: dataDir ? readApprovalRequiredLlmTools(dataDir, workspaceId) : [],
                conversationRetrievalAvailable: conversationRetrievalAvailable(),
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
            const merged = validatePerRepoPreferences({
                ...readRepoPreferences(dataDir, workspaceId),
                ...(hasDisabled ? { disabledLlmTools: update.disabledLlmTools } : {}),
                ...(hasApproval ? toApprovalPreferences(update.approvalRequiredLlmTools!) : {}),
            });
            writeRepoPreferences(dataDir, workspaceId, merged);
            return {
                tools: tools(),
                disabledLlmTools: merged.disabledLlmTools ?? getEffectiveDefaultDisabledTools(),
                approvalRequiredLlmTools: readApprovalRequiredLlmTools(dataDir, workspaceId),
                conversationRetrievalAvailable: conversationRetrievalAvailable(),
            };
        },
    };
}
