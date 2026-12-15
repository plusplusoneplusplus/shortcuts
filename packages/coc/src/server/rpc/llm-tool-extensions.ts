/**
 * ExtensionService's LLM tools (EXTENSION_KIND_LLM_TOOL, ids `tool:<name>`):
 * the built-in tools with their per-repo on/off and approval state, over
 * `llm-tools/llm-tools-config-ops.ts`. Tools change as lists: an
 * UpdateExtension with an empty id, kind LLM_TOOL and the masks
 * `llm_tool_policy.disabled` / `llm_tool_policy.approval_required`.
 */

import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import {
    ExtensionKind, ExtensionSchema, LlmToolParamSchema, LlmToolPolicySchema, LlmToolSchema,
    type Extension, type ListExtensionsRequest, type ListExtensionsResponseSchema, type UpdateExtensionRequest,
} from '@plusplusoneplusplus/coc-api';
import type { LlmToolMeta } from '../llm-tools/llm-tool-registry';
import { LlmToolsConfigError, type LlmToolsConfig, type LlmToolsConfigOps } from '../llm-tools/llm-tools-config-ops';

export const llmToolExtensionId = (name: string) => `tool:${name}`;
const POLICY_PATHS = ['llm_tool_policy.disabled', 'llm_tool_policy.approval_required'];

export interface LlmToolExtensions {
    list(req: ListExtensionsRequest): Promise<MessageInitShape<typeof ListExtensionsResponseSchema>>;
    get(repoId: string, name: string): Promise<Extension>;
    update(req: UpdateExtensionRequest): Promise<Record<string, never>>;
}

function toConnect(error: unknown): unknown {
    if (!(error instanceof LlmToolsConfigError)) {return error;}
    const code = error.code === 'not-found' ? Code.NotFound : error.code === 'invalid' ? Code.InvalidArgument : Code.FailedPrecondition;
    return new ConnectError(error.message, code);
}

async function call<T>(fn: () => Promise<T>): Promise<T> {
    try {
        return await fn();
    } catch (error) {
        throw toConnect(error);
    }
}

export function llmToolExtension(tool: LlmToolMeta, config: LlmToolsConfig): Extension {
    return create(ExtensionSchema, {
        id: llmToolExtensionId(tool.name), kind: ExtensionKind.LLM_TOOL, name: tool.name, description: tool.description,
        installed: true, supported: true, enabled: !config.disabledLlmTools.includes(tool.name),
        llmTool: create(LlmToolSchema, {
            label: tool.label,
            enabledByDefault: tool.enabledByDefault,
            params: (tool.params ?? []).map(p => create(LlmToolParamSchema, { name: p.name, type: p.type, required: p.required })),
            paramsKnown: tool.params !== undefined,
            approvalGateable: tool.approvalGateable === true,
            approvalRequired: config.approvalRequiredLlmTools.includes(tool.name),
        }),
    });
}

export function createLlmToolExtensions(ops: LlmToolsConfigOps): LlmToolExtensions {
    return {
        list: (req) => call(async () => {
            const config = await ops.read(req.repoId);
            return {
                extensions: config.tools.map(t => llmToolExtension(t, config)),
                autoUpdate: false,
                llmToolPolicy: create(LlmToolPolicySchema, { disabled: config.disabledLlmTools, approvalRequired: config.approvalRequiredLlmTools }),
                conversationRetrievalAvailable: config.conversationRetrievalAvailable,
            };
        }),

        get: (repoId, name) => call(async () => {
            const config = await ops.read(repoId);
            const tool = config.tools.find(t => t.name === name);
            if (!tool) {throw new ConnectError(`LLM tool '${name}' not found`, Code.NotFound);}
            return llmToolExtension(tool, config);
        }),

        update: (req) => call(async () => {
            const paths = req.updateMask?.paths ?? [];
            const x = req.extension;
            if (x?.id) {throw new ConnectError('LLM tools change as lists: send an empty id with kind LLM_TOOL', Code.InvalidArgument);}
            const bad = paths.find(p => !POLICY_PATHS.includes(p));
            if (!paths.length) {throw new ConnectError('update_mask must name llm_tool_policy.disabled and/or llm_tool_policy.approval_required', Code.InvalidArgument);}
            if (bad) {throw new ConnectError(`cannot update ${bad} of LLM tools`, Code.InvalidArgument);}
            await ops.write(req.repoId, {
                ...(paths.includes(POLICY_PATHS[0]) ? { disabledLlmTools: [...(x?.llmToolPolicy?.disabled ?? [])] } : {}),
                ...(paths.includes(POLICY_PATHS[1]) ? { approvalRequiredLlmTools: [...(x?.llmToolPolicy?.approvalRequired ?? [])] } : {}),
            });
            return {};
        }),
    };
}
