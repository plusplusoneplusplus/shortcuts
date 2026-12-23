/**
 * `query_pull_request` LLM tool — read GitHub / Azure DevOps pull requests for
 * a repository the caller names explicitly.
 *
 * Two modes, chosen by `ids`: get (one or more IDs → full details per ID) and
 * query (no IDs → a filtered page of summaries). `coc-server` answers it when
 * it serves the agents' tools (`rust/server/src/pull_request_lookup.rs`); else
 * `query-pull-requests-service.ts` does, and this module only validates, runs
 * and shapes the `{ success, ... }` result.
 *
 * Read-only and stateless. The workspace and process are bound at
 * construction and never come from tool arguments; requests use this server's
 * own credentials. Errors come back as `{ success: false, code, error }`
 * results, never throws.
 */

import type { Tool } from '../../agents';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { nativeTool } from './native-tool';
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
    const query = async (args: unknown, signal: AbortSignal | undefined) => {
        try {
            return JSON.stringify(await runPrQuery(parsePrQueryRequest(args), { createClient, signal }));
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
    };
    return {
        tool: nativeTool<QueryPullRequestArgs>(QUERY_PULL_REQUEST_TOOL_NAME, {
            invocationHost: invocation => ({ 'pullRequests.query': (args: unknown) => query(args, invocation?.signal) }),
            served: true,
        }),
    };
}
