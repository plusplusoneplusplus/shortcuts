/**
 * `query_pull_request` LLM tool — read GitHub / Azure DevOps pull requests for
 * a repository the caller names explicitly.
 *
 * Two modes, chosen by `ids`: get (one or more IDs → full details per ID) and
 * query (no IDs → a filtered page of summaries). Provider logic lives in
 * `query-pull-requests-service.ts`; this module only validates, runs and
 * shapes the `{ success, ... }` result.
 *
 * Read-only and stateless. The workspace and process are bound at
 * construction and never come from tool arguments; requests use this server's
 * own credentials. Errors come back as `{ success: false, code, error }`
 * results, never throws.
 */

import { defineTool } from '../../agents';
import type { Tool } from '../../agents';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { llmToolDefinition } from '@plusplusoneplusplus/coc-native';
import {
    createPrProviderClientFactory,
    parsePrQueryRequest,
    PrQueryError,
    runPrQuery,
    type CreatePrProviderClient,
} from '../git/query-pull-requests-service';

export const QUERY_PULL_REQUEST_TOOL_NAME = 'query_pull_request';

export interface QueryPullRequestToolDeps {
    /** Server data directory holding `providers.json`. */
    dataDir: string;
    /** The calling chat's workspace (logging only; never used for routing). */
    workspaceId: string;
    /** The calling chat's process id (logging only). */
    processId: string;
    /** Injectable provider client factory (tests). Defaults to this server's credentials. */
    createClient?: CreatePrProviderClient;
}

export interface QueryPullRequestArgs {
    provider?: string;
    repository?: string;
    ids?: number | number[];
    status?: string;
    author?: string;
    ci?: string;
    limit?: number;
    cursor?: string;
}

export function createQueryPullRequestTool(deps: QueryPullRequestToolDeps): { tool: Tool<QueryPullRequestArgs> } {
    const createClient = deps.createClient ?? createPrProviderClientFactory(deps.dataDir);
    const tool = defineTool<QueryPullRequestArgs>(QUERY_PULL_REQUEST_TOOL_NAME, {
        ...llmToolDefinition(QUERY_PULL_REQUEST_TOOL_NAME),
        handler: async (args, invocation) => {
            try {
                const request = parsePrQueryRequest(args);
                const result = await runPrQuery(request, { createClient, signal: invocation?.signal });
                return JSON.stringify(result);
            } catch (err) {
                const error = err instanceof PrQueryError
                    ? err
                    : new PrQueryError('provider-unavailable', 'The pull request request failed unexpectedly.');
                if (!(err instanceof PrQueryError)) {
                    getLogger().warn(LogCategory.AI,
                        `query_pull_request: unexpected failure (workspace=${deps.workspaceId}, process=${deps.processId}): ${err instanceof Error ? err.name : typeof err}`);
                }
                return JSON.stringify({ success: false, code: error.code, error: error.message });
            }
        },
    });
    return { tool };
}
