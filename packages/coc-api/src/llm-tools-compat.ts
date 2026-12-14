/**
 * The old per-repo LLM tools config REST calls (GET/PUT
 * /api/workspaces/:id/llm-tools-config) over ExtensionService
 * (EXTENSION_KIND_LLM_TOOL), keeping the REST answer's shape, so the
 * dashboard's tool settings move onto the RPC without changing their shapes.
 * Browser-safe.
 */
import { create } from '@bufbuild/protobuf';
import type { Client } from '@connectrpc/connect';
import { ExtensionKind, ExtensionSchema, LlmToolPolicySchema, type Extension, type ExtensionService } from './gen/coc/v1/extension_pb';

/** The REST shapes (coc-client contracts/preferences.ts). */
export interface LlmToolParamRecord { name: string; type: string; required: boolean }
export interface LlmToolRecord {
    name: string;
    label: string;
    description: string;
    enabledByDefault: boolean;
    params?: LlmToolParamRecord[];
    approvalGateable?: boolean;
}
export interface LlmToolsConfigRecord {
    tools: LlmToolRecord[];
    disabledLlmTools: string[];
    approvalRequiredLlmTools?: string[];
    conversationRetrievalAvailable: boolean;
}
export interface LlmToolsConfigUpdateRecord {
    disabledLlmTools?: readonly string[];
    approvalRequiredLlmTools?: readonly string[];
}

export interface LlmToolsFacade {
    getLlmToolsConfig(workspaceId: string): Promise<LlmToolsConfigRecord>;
    /** At least one list; omitted lists stay as they are. */
    updateLlmToolsConfig(workspaceId: string, update: LlmToolsConfigUpdateRecord): Promise<LlmToolsConfigRecord>;
}

export function llmToolRecord(e: Extension): LlmToolRecord {
    const t = e.llmTool;
    return {
        name: e.name,
        label: t?.label ?? e.name,
        description: e.description,
        enabledByDefault: t?.enabledByDefault ?? true,
        ...(t?.paramsKnown ? { params: t.params.map(p => ({ name: p.name, type: p.type, required: p.required })) } : {}),
        approvalGateable: t?.approvalGateable ?? false,
    };
}

export function createLlmToolsFacade(rpc: Client<typeof ExtensionService>): LlmToolsFacade {
    const read = async (repoId: string): Promise<LlmToolsConfigRecord> => {
        const res = await rpc.listExtensions({ kinds: [ExtensionKind.LLM_TOOL], repoId });
        return {
            tools: res.extensions.map(llmToolRecord),
            disabledLlmTools: [...(res.llmToolPolicy?.disabled ?? [])],
            approvalRequiredLlmTools: [...(res.llmToolPolicy?.approvalRequired ?? [])],
            conversationRetrievalAvailable: res.conversationRetrievalAvailable,
        };
    };
    return {
        getLlmToolsConfig: read,
        async updateLlmToolsConfig(repoId, update) {
            const paths: string[] = [];
            if (update.disabledLlmTools) {paths.push('llm_tool_policy.disabled');}
            if (update.approvalRequiredLlmTools) {paths.push('llm_tool_policy.approval_required');}
            await rpc.updateExtension({
                repoId,
                extension: create(ExtensionSchema, {
                    kind: ExtensionKind.LLM_TOOL,
                    llmToolPolicy: create(LlmToolPolicySchema, {
                        disabled: [...(update.disabledLlmTools ?? [])],
                        approvalRequired: [...(update.approvalRequiredLlmTools ?? [])],
                    }),
                }),
                updateMask: { paths },
            });
            return read(repoId);
        },
    };
}
