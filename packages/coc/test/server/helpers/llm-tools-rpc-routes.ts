/**
 * The old `/api/workspaces/:id/llm-tools-config` GET/PUT routes as test-only
 * routes that answer through ExtensionService (EXTENSION_KIND_LLM_TOOL) over
 * `createLlmToolsConfigOps`, in the old wire's statuses and shapes (the
 * REST-shape conversion lives here, test-only).
 *
 * The REST routes are gone; this keeps the LLM tool settings suites'
 * scenarios running end to end over the RPC.
 */

import { create } from '@bufbuild/protobuf';
import { createClient, createRouterTransport, Code, ConnectError, type Client } from '@connectrpc/connect';
import { ExtensionKind, ExtensionSchema, ExtensionService, LlmToolPolicySchema, type Extension } from '@plusplusoneplusplus/coc-api';
import { createExtensionService } from '../../../src/server/rpc/extension-service';
import { createLlmToolExtensions } from '../../../src/server/rpc/llm-tool-extensions';
import { createLlmToolsConfigOps, type LlmToolsConfigOpsOptions } from '../../../src/server/llm-tools/llm-tools-config-ops';
import type { SkillOps } from '../../../src/server/skills/skill-ops';
import { sendJSON } from '../../../src/server/core/api-handler';
import { parseBodyOrReject } from '../../../src/server/shared/handler-utils';
import type { Route } from '../../../src/server/types';

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400,
    [Code.NotFound]: 404,
    [Code.FailedPrecondition]: 400,
};

function llmToolRecord(e: Extension) {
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

/** The old GET/PUT llm-tools-config answers, over ExtensionService. */
function createLlmToolsFacade(rpc: Client<typeof ExtensionService>) {
    const read = async (repoId: string) => {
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
        async updateLlmToolsConfig(repoId: string, update: { disabledLlmTools?: readonly string[]; approvalRequiredLlmTools?: readonly string[] }) {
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

export function llmToolsFacadeFor(options: LlmToolsConfigOpsOptions) {
    const llmTools = createLlmToolExtensions(createLlmToolsConfigOps(options));
    const transport = createRouterTransport(router => {
        router.service(ExtensionService, createExtensionService({ dataDir: options.dataDir ?? '', isEnabled: () => false, skills: {} as SkillOps, llmTools }));
    });
    return createLlmToolsFacade(createClient(ExtensionService, transport));
}

/** Registers the old GET/PUT llm-tools-config routes, answered over the RPC. */
export function registerLlmToolsRpcRoutes(routes: Route[], options: LlmToolsConfigOpsOptions): void {
    const facade = llmToolsFacadeFor(options);
    const pattern = /^\/api\/workspaces\/([^/]+)\/llm-tools-config$/;
    const fail = (res: Parameters<Route['handler']>[1], error: unknown) => {
        if (!(error instanceof ConnectError)) {throw error;}
        sendJSON(res, STATUS[error.code] ?? 500, { error: error.rawMessage });
    };
    routes.push({
        method: 'GET',
        pattern,
        handler: async (_req, res, match) => {
            try {
                sendJSON(res, 200, await facade.getLlmToolsConfig(decodeURIComponent(match![1])));
            } catch (error) { fail(res, error); }
        },
    });
    routes.push({
        method: 'PUT',
        pattern,
        handler: async (req, res, match) => {
            const body = await parseBodyOrReject(req, res);
            if (body === null) {return;}
            try {
                sendJSON(res, 200, await facade.updateLlmToolsConfig(decodeURIComponent(match![1]), body));
            } catch (error) { fail(res, error); }
        },
    });
}
