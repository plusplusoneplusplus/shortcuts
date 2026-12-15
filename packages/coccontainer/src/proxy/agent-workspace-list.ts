/**
 * Reading an agent's workspace list. Current agents serve it over
 * ProjectService.ListRepos (`all`, Connect JSON); agents from before the RPC
 * move only have GET /api/workspaces, so a non-200 RPC answer falls back to it.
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

/** The agent's workspaces, or undefined when neither the RPC nor the legacy route answered with a list. */
export async function listAgentWorkspaces(call: AgentCall): Promise<RemoteWorkspace[] | undefined> {
    const rpc = await call('POST', LIST_REPOS_RPC_PATH, LIST_REPOS_RPC_BODY);
    if (rpc && rpc.status === 200) {
        const list = parseWorkspaceList(rpc.body);
        if (list) {return list;}
    }
    const legacy = await call('GET', '/api/workspaces');
    if (!legacy || legacy.status !== 200) {return undefined;}
    return parseWorkspaceList(legacy.body);
}
