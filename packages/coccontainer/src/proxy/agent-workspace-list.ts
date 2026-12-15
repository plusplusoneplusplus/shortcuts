/**
 * Reading an agent's workspace list over ProjectService.ListRepos (`all`,
 * Connect JSON). Agents must run a CoC with the RPC: the old
 * GET /api/workspaces route is gone.
 */

import type { RemoteWorkspace } from './workspaces';

export const LIST_REPOS_RPC_PATH = '/rpc/coc.v1.ProjectService/ListRepos';
export const LIST_REPOS_RPC_BODY = JSON.stringify({ all: true });

export interface AgentCallResult {
    status: number;
    body: string;
}

/** Sends one request to the agent; `body` is JSON text for a POST. */
export type AgentCall = (method: 'GET' | 'POST', path: string, body?: string) => Promise<AgentCallResult>;

/** ListRepos `{ repos }`, legacy `{ workspaces }`, or a bare array; undefined when it is none of them. */
export function parseWorkspaceList(text: string): RemoteWorkspace[] | undefined {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return undefined; }
    if (Array.isArray(parsed)) {return parsed as RemoteWorkspace[];}
    if (parsed && typeof parsed === 'object') {
        const obj = parsed as { repos?: unknown; workspaces?: unknown };
        if (Array.isArray(obj.repos)) {return obj.repos as RemoteWorkspace[];}
        if (Array.isArray(obj.workspaces)) {return obj.workspaces as RemoteWorkspace[];}
        // ListRepos with no repos is `{}` in Connect JSON.
        if (Object.keys(obj).length === 0) {return [];}
    }
    return undefined;
}

/** The agent's workspaces, or undefined when ListRepos did not answer with a list. */
export async function listAgentWorkspaces(call: AgentCall): Promise<RemoteWorkspace[] | undefined> {
    const rpc = await call('POST', LIST_REPOS_RPC_PATH, LIST_REPOS_RPC_BODY);
    if (!rpc || rpc.status !== 200) {return undefined;}
    return parseWorkspaceList(rpc.body);
}
