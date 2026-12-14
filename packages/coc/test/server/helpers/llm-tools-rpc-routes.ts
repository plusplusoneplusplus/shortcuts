/**
 * The old `/api/workspaces/:id/llm-tools-config` GET/PUT routes as test-only
 * routes that answer through ExtensionService (EXTENSION_KIND_LLM_TOOL) over
 * `createLlmToolsConfigOps`, in the old wire's statuses and shapes (via
 * coc-api's `createLlmToolsFacade`).
 *
 * The REST routes are gone; this keeps the LLM tool settings suites'
 * scenarios running end to end over the RPC.
 */

import { createClient, createRouterTransport, Code, ConnectError } from '@connectrpc/connect';
import { ExtensionService, createLlmToolsFacade } from '@plusplusoneplusplus/coc-api';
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
